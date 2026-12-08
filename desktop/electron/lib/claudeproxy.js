'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');

const DEFAULT_PORT = 9184;
const SERVICE_ID = 'ccb-claude-code-proxy';
const HEALTH_PATH = '/__ccb/claude-proxy/health';
const CONFIG_VERSION = 1;

const state = {
	server: null,
	port: DEFAULT_PORT,
	dataDir: path.join(os.homedir(), '.ccb'),
	config: null,
	log: () => {},
	sockets: new Set(),
};

function configFile(dataDir = state.dataDir) {
	return path.join(dataDir, 'claude-proxy.json');
}

function normalizeUpstream(value) {
	let url;
	try {
		url = new URL(String(value || '').trim());
	} catch {
		throw new Error('Claude 上游地址无效');
	}
	const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname.toLowerCase());
	if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
		throw new Error('Claude 上游仅允许 HTTPS（本机联调可用回环 HTTP）');
	}
	if (url.username || url.password || url.search || url.hash) throw new Error('Claude 上游地址不能包含凭据、查询参数或锚点');
	const pathname = url.pathname.replace(/\/+$/, '').replace(/\/v1$/i, '').replace(/\/+$/, '');
	return url.origin + pathname;
}

function normalizeConfig(input) {
	if (!input || typeof input !== 'object') throw new Error('Claude 代理配置无效');
	const models = [...new Set((Array.isArray(input.models) ? input.models : [])
		.map((id) => String(id || '').trim())
		.filter((id) => id && id.length <= 255 && !/[\r\n]/.test(id)))];
	if (!models.length) throw new Error('Claude 代理至少需要一个模型');
	const requestedDefault = String(input.defaultModel || '').trim();
	return {
		version: CONFIG_VERSION,
		upstream: normalizeUpstream(input.upstream || input.anthropicBase),
		models,
		defaultModel: models.includes(requestedDefault) ? requestedDefault : models[0],
	};
}

function saveConfig(config, dataDir = state.dataDir) {
	const normalized = normalizeConfig(config);
	fs.mkdirSync(dataDir, { recursive: true });
	const file = configFile(dataDir);
	const serialized = JSON.stringify(normalized, null, 2) + '\n';
	try {
		if (fs.readFileSync(file, 'utf8') === serialized) return normalized;
	} catch {}
	const tmp = file + '.tmp';
	fs.writeFileSync(tmp, serialized, 'utf8');
	fs.renameSync(tmp, file);
	return normalized;
}

function loadConfig(dataDir = state.dataDir) {
	return normalizeConfig(JSON.parse(fs.readFileSync(configFile(dataDir), 'utf8')));
}

function log(message) {
	try { state.log(message); } catch {}
}

function sendJson(res, status, payload) {
	const body = JSON.stringify(payload);
	res.writeHead(status, {
		'content-type': 'application/json; charset=utf-8',
		'content-length': Buffer.byteLength(body),
		'cache-control': 'no-store',
	});
	res.end(body);
}

function hasCredential(req) {
	return Boolean(req.headers.authorization || req.headers['x-api-key']);
}

function routeId(index) {
	return `ccb/claude-${String(index + 1).padStart(3, '0')}`;
}

function modelRoutes(config) {
	return new Map(config.models.map((id, index) => [routeId(index), id]));
}

function modelCatalog(config) {
	return {
		data: config.models.map((id, index) => ({
			id: routeId(index),
			object: 'model',
			created: 0,
			owned_by: 'ccb',
			display_name: id,
			anthropic_family_tier: 'sonnet',
			...(id === config.defaultModel ? { is_family_default: true } : {}),
		})),
		has_more: false,
	};
}

function translateModel(body, routes) {
	if (!body.length) return body;
	try {
		const payload = JSON.parse(body.toString('utf8'));
		const model = payload && !Array.isArray(payload) && routes.get(payload.model);
		if (!model) return body;
		return Buffer.from(JSON.stringify({ ...payload, model }));
	} catch {
		return body;
	}
}

function upstreamUrl(requestUrl) {
	const base = state.config.upstream.replace(/\/+$/, '') + '/';
	return new URL(String(requestUrl || '').replace(/^\/+/, ''), base);
}

function forward(req, res, body) {
	let target;
	try {
		target = upstreamUrl(req.url);
	} catch {
		sendJson(res, 400, { error: { message: 'Invalid request path' } });
		return;
	}
	const headers = { ...req.headers, host: target.host };
	delete headers.connection;
	delete headers['proxy-connection'];
	if (body) {
		delete headers['transfer-encoding'];
		headers['content-length'] = body.length;
	}
	const transport = target.protocol === 'https:' ? https : http;
	const upstream = transport.request(target, {
		method: req.method,
		headers,
	}, (upstreamRes) => {
		const responseHeaders = { ...upstreamRes.headers };
		delete responseHeaders.connection;
		delete responseHeaders['proxy-connection'];
		res.writeHead(upstreamRes.statusCode || 502, responseHeaders);
		upstreamRes.pipe(res);
	});
	upstream.on('error', (error) => {
		log(`上游请求失败 ${req.method} ${req.url}：${error.message}`);
		if (!res.headersSent) sendJson(res, 502, { error: { message: 'CCB upstream request failed' } });
		else res.destroy(error);
	});
	upstream.setTimeout(10 * 60 * 1000, () => upstream.destroy(new Error('上游请求超时')));
	req.on('aborted', () => upstream.destroy());
	if (body) upstream.end(body);
	else req.pipe(upstream);
}

async function handleRequest(req, res) {
	if (req.method === 'GET' && req.url === HEALTH_PATH) {
		sendJson(res, 200, {
			ok: true,
			service: SERVICE_ID,
			version: CONFIG_VERSION,
			modelCount: state.config.models.length,
			defaultModel: state.config.defaultModel,
		});
		return;
	}
	if (req.method === 'GET' && /^\/v1\/models(?:\?|$)/.test(req.url || '')) {
		if (!hasCredential(req)) {
			sendJson(res, 401, { error: { message: 'Authentication required' } });
			return;
		}
		sendJson(res, 200, modelCatalog(state.config));
		return;
	}
	if (!/^\/v1\//.test(req.url || '')) {
		sendJson(res, 404, { error: { message: 'Not Found' } });
		return;
	}
	if (!hasCredential(req)) {
		sendJson(res, 401, { error: { message: 'Authentication required' } });
		return;
	}
	if (req.method === 'POST' && /^\/v1\/messages(?:\/count_tokens)?(?:\?|$)/.test(req.url || '')) {
		try {
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			forward(req, res, translateModel(Buffer.concat(chunks), modelRoutes(state.config)));
		} catch {
			if (!res.headersSent) sendJson(res, 400, { error: { message: 'Unable to read request body' } });
		}
		return;
	}
	forward(req, res);
}

function trackSocket(socket) {
	state.sockets.add(socket);
	socket.on('close', () => state.sockets.delete(socket));
}

async function start(opts = {}) {
	if (opts.dataDir) state.dataDir = opts.dataDir;
	if (opts.log) state.log = opts.log;
	if (state.server) {
		if (opts.config) state.config = saveConfig(opts.config);
		return { ok: true, already: true, port: state.port };
	}
	state.config = normalizeConfig(opts.config || loadConfig());
	if (opts.config) state.config = saveConfig(state.config);
	state.port = opts.port === undefined ? DEFAULT_PORT : Number(opts.port);
	const server = http.createServer(handleRequest);
	state.server = server;
	server.on('connection', trackSocket);
	server.requestTimeout = 0;
	server.headersTimeout = 60000;
	return new Promise((resolve) => {
		server.once('error', (error) => {
			state.server = null;
			resolve({ ok: false, error: error.message });
		});
		server.listen(state.port, '127.0.0.1', () => {
			state.port = server.address().port;
			log(`CCB Claude 代理已启动：http://127.0.0.1:${state.port}，模型 ${state.config.models.length} 个`);
			resolve({ ok: true, port: state.port });
		});
	});
}

function stop() {
	if (state.server) {
		try { state.server.close(); } catch {}
		state.server = null;
	}
	for (const socket of state.sockets) {
		try { socket.destroy(); } catch {}
	}
	state.sockets.clear();
	return { ok: true };
}

function status() {
	return {
		running: Boolean(state.server),
		port: state.port,
		modelCount: state.config ? state.config.models.length : 0,
		defaultModel: state.config ? state.config.defaultModel : '',
	};
}

module.exports = {
	DEFAULT_PORT,
	SERVICE_ID,
	HEALTH_PATH,
	configFile,
	normalizeConfig,
	saveConfig,
	loadConfig,
	modelCatalog,
	start,
	stop,
	status,
};
