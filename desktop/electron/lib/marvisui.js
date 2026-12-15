'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Cdp, waitFor } = require('./traeui');
const { stopClient } = require('./launcher');

const CCB_PREFIX = 'CCB ';
const ACTION_TIMEOUT_MS = 35000;
let safeStorageAdapter = null;
let sessionFactory = null;

function displayNameOf(modelId) {
	return CCB_PREFIX + modelId;
}

function chatCompletionsUrl(apiBase) {
	const base = String(apiBase || '').replace(/\/+$/, '');
	return base.endsWith('/chat/completions') ? base : base + '/chat/completions';
}

function buildModelPayload(cfg, modelId) {
	return {
		provider: 'custom',
		display_name: displayNameOf(modelId),
		base_url: chatCompletionsUrl(cfg.apiBase),
		api_key: cfg.apiKey,
		model_id: modelId,
	};
}

function safeError(error) {
	return String(error && error.message || error || '未知错误')
		.replace(/([?&]token=)[^&\s]+/gi, '$1[已隐藏]')
		.replace(/sk-[A-Za-z0-9_-]+/g, '[已隐藏]')
		.slice(0, 300);
}

/**
 * 在 Marvis 主页面内建立一条短生命周期 Gateway 连接。动态读取入口模块里的
 * WindowAdapter 文件名，避免版本升级后 hash 改名；token 只存在页面闭包中，不返回 Node。
 */
function buildGatewayScript(actions) {
	return `(async function () {
		var actions = ${JSON.stringify(actions)};
		var ws = null;
		try {
			var entry = Array.from(document.scripts).map(function (s) { return s.src; })
				.find(function (src) { return /\\/assets\\/index-[^/]+\\.js(?:$|[?#])/.test(src); });
			if (!entry) throw new Error('未找到 Marvis 主界面模块');
			var source = await (await fetch(entry)).text();
			var match = source.match(/from\\s*["']\\.\\/(WindowAdapter-[^"']+\\.js)["']/);
			if (!match) throw new Error('当前 Marvis 版本缺少 WindowAdapter');
			var bridge = await import(new URL('./' + match[1], entry).href);
			var token = '';
			var port = 0;
			try { token = bridge.getGatewayToken() || ''; port = Number(bridge.getGatewayPort()) || 0; } catch (e) {}
			if (!token || !port) {
				var raw = await bridge.AiStarter.GetGatewayToken();
				var credentials = JSON.parse(raw && raw.data || '{}');
				token = credentials.token || token;
				port = Number(credentials.port) || port;
			}
			if (!token || !Number.isInteger(port) || port <= 0 || port > 65535) {
				throw new Error('Marvis 未登录或本机 Gateway 尚未就绪，请登录并等待客户端启动完成');
			}
			ws = new WebSocket('ws://127.0.0.1:' + port + '/?token=' + encodeURIComponent(token));
			await new Promise(function (resolve, reject) {
				var timer = setTimeout(function () { reject(new Error('Marvis 本机 Gateway 连接超时')); }, 10000);
				ws.onopen = function () { clearTimeout(timer); resolve(); };
				ws.onerror = function () { clearTimeout(timer); reject(new Error('Marvis 本机 Gateway 连接失败')); };
			});
			var sequence = 0;
			var results = [];
			for (var i = 0; i < actions.length; i++) {
				var item = actions[i];
				var response = await new Promise(function (resolve, reject) {
					var requestId = String(++sequence);
					var timer = setTimeout(function () { reject(new Error('Marvis Gateway 请求超时')); }, ${ACTION_TIMEOUT_MS});
					function finish(fn, value) { clearTimeout(timer); ws.removeEventListener('message', onMessage); fn(value); }
					function onMessage(event) {
						var message;
						try { message = JSON.parse(event.data); } catch (e) { return; }
						if (message.type === 'ack' && String(message.requestId) === requestId) finish(resolve, message.data);
						if (message.type === 'error' && (!message.requestId || String(message.requestId) === requestId)) {
							finish(reject, new Error(message.message || 'Marvis Gateway 请求失败'));
						}
					}
					ws.addEventListener('message', onMessage);
					ws.send(JSON.stringify({ event: 'gateway.action', requestId: requestId,
						payload: { action: item.action, data: item.data || {} } }));
				});
				if (!response || response.code !== 0) {
					var error = new Error(response && response.msg || item.action + ' 失败');
					error.code = response && response.code;
					throw error;
				}
				results.push(response.data);
			}
			return JSON.stringify({ ok: true, results: results });
		} catch (e) {
			return JSON.stringify({ ok: false, error: String(e && e.message || e).slice(0, 300),
				code: e && e.code });
		} finally {
			if (ws) { try { ws.onopen = null; ws.onerror = null; ws.close(); } catch (e) {} }
		}
	})()`;
}

async function runGatewayActions(session, actions) {
	if (!actions.length) return [];
	const timeoutMs = 15000 + actions.length * (ACTION_TIMEOUT_MS + 5000);
	const raw = await session.cdp.evaluateLong(buildGatewayScript(actions), timeoutMs);
	let result;
	try { result = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { result = null; }
	if (!result || result.ok !== true) {
		const error = new Error(safeError(result && result.error || 'Marvis Gateway 返回格式不受支持'));
		if (result && result.code !== undefined) error.code = result.code;
		throw error;
	}
	return result.results;
}

function managedModel(model) {
	return !!(model && model.provider === 'custom' && String(model.display_name || '').startsWith(CCB_PREFIX));
}

function modelData(value) {
	if (value && value.model && value.model.config_id) return value.model;
	return value;
}

async function readSnapshot(session) {
	const [config, list] = await runGatewayActions(session, [
		{ action: 'model.action.config_get', data: {} },
		{ action: 'model.action.list', data: {} },
	]);
	if (config && config.custom_model_enable === false) {
		throw new Error('当前 Marvis 账号或版本未开放自定义模型功能');
	}
	const models = list && Array.isArray(list.models) ? list.models : [];
	const managed = models.filter(managedModel);
	if (!managed.length) return { models: [] };
	const fetched = await runGatewayActions(session, managed.map((model) => ({
		action: 'model.action.get', data: { config_id: model.config_id },
	})));
	const originals = fetched.map(modelData);
	for (const model of originals) {
		if (!model || !model.config_id || !Object.prototype.hasOwnProperty.call(model, 'api_key')) {
			throw new Error('Marvis 未返回已有 CCB 模型的完整配置，已停止写入以避免无法精确回滚');
		}
	}
	return { models: originals };
}

function backupFile(client) {
	return client && client.marvisBackupFile || path.join(os.homedir(), '.ccb', 'marvis-models-backup.json');
}

function storage() {
	if (safeStorageAdapter) return safeStorageAdapter;
	try {
		const electron = require('electron');
		if (electron && electron.safeStorage) return electron.safeStorage;
	} catch {}
	return null;
}

function encryptSnapshot(snapshot) {
	const adapter = storage();
	if (!adapter || !adapter.isEncryptionAvailable()) throw new Error('Windows 安全存储不可用，无法安全备份 Marvis 模型密钥');
	return JSON.stringify({
		version: 1,
		encryption: 'safeStorage.v1',
		data: adapter.encryptString(JSON.stringify(snapshot)).toString('base64'),
	});
}

function decryptSnapshot(text) {
	const envelope = JSON.parse(text);
	const adapter = storage();
	if (envelope.version !== 1 || envelope.encryption !== 'safeStorage.v1' || !adapter || !adapter.isEncryptionAvailable()) {
		throw new Error('Marvis 配置备份无法解密或格式不受支持');
	}
	const snapshot = JSON.parse(adapter.decryptString(Buffer.from(envelope.data, 'base64')));
	if (!snapshot || !Array.isArray(snapshot.models)) throw new Error('Marvis 配置备份内容无效');
	return snapshot;
}

function saveBackupOnce(client, snapshot, log) {
	const file = backupFile(client);
	if (fs.existsSync(file)) return;
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = file + '.tmp';
	fs.writeFileSync(tmp, encryptSnapshot(snapshot), { encoding: 'utf8', mode: 0o600 });
	fs.renameSync(tmp, file);
	log(`已加密备份 Marvis 原有 CCB 模型（${snapshot.models.length} 项）`);
}

function loadBackup(client) {
	const file = backupFile(client);
	if (!fs.existsSync(file)) throw new Error('没有找到 Marvis 配置备份，尚未执行过一键配置');
	return decryptSnapshot(fs.readFileSync(file, 'utf8'));
}

async function restoreSnapshot(session, snapshot) {
	const [list] = await runGatewayActions(session, [{ action: 'model.action.list', data: {} }]);
	const current = (list && Array.isArray(list.models) ? list.models : []).filter(managedModel);
	const currentIds = new Set(current.map((model) => model.config_id));
	const originalIds = new Set(snapshot.models.map((model) => model.config_id));
	const actions = [];
	for (const model of current) {
		if (!originalIds.has(model.config_id)) actions.push({ action: 'model.action.delete', data: { config_id: model.config_id } });
	}
	for (const original of snapshot.models) {
		if (currentIds.has(original.config_id)) {
			actions.push({ action: 'model.action.update', data: { ...original } });
		} else {
			const recreated = { ...original };
			delete recreated.config_id;
			actions.push({ action: 'model.action.create', data: recreated });
		}
	}
	await runGatewayActions(session, actions);
}

async function selectHomeModel(session, configId) {
	const script = `(async function () {
		try {
			var store = window.__STORE__;
			if (!store) return { ok: false, error: 'Marvis 主界面状态尚未就绪' };
			await store.getState().modelConfig.fetchModelList();
			var ref = 'custom:' + ${JSON.stringify(configId)};
			var found = store.getState().modelConfig.models.some(function (m) { return m.config_id === ${JSON.stringify(configId)}; });
			if (!found) return { ok: false, error: '新模型尚未出现在 Marvis 模型列表' };
			store.getState().modelConfig.setHomeSelectedModel(ref);
			return { ok: store.getState().modelConfig.homeSelectedModel === ref };
		} catch (e) { return { ok: false, error: String(e && e.message || e).slice(0, 200) }; }
	})()`;
	return session.cdp.evaluateLong(script, 45000);
}

async function applyMarvisSession(session, cfg, log, client) {
	const snapshot = await readSnapshot(session);
	saveBackupOnce(client, snapshot, log);
	const existing = new Map(snapshot.models.map((model) => [model.display_name, model]));
	const actions = [];
	const validModels = [];
	const skipped = [];
	const warnings = [];
	for (const modelId of cfg.models) {
		const payload = buildModelPayload(cfg, modelId);
		try {
			await runGatewayActions(session, [{ action: 'model.action.validate', data: {
				base_url: payload.base_url, api_key: payload.api_key, model_id: payload.model_id,
			} }]);
		} catch (error) {
			const reason = safeError(error);
			skipped.push({ model: modelId, reason });
			log(`模型 ${modelId} 校验失败，已跳过：${reason}`);
			continue;
		}
		validModels.push(modelId);
		const old = existing.get(payload.display_name);
		actions.push(old
			? { action: 'model.action.update', data: { ...old, ...payload } }
			: { action: 'model.action.create', data: payload });
	}
	const skippedSummary = skipped.slice(0, 3).map((item) => `${item.model}（${item.reason}）`).join('、')
		+ (skipped.length > 3 ? ` 等 ${skipped.length} 个模型` : '');
	if (!validModels.length) throw new Error('Marvis 模型校验全部失败：' + skippedSummary);
	if (skipped.length) warnings.push(`${skipped.length} 个模型未通过校验，已跳过：${skippedSummary}`);
	try {
		await runGatewayActions(session, actions);
	} catch (error) {
		let recovery = '';
		try { await restoreSnapshot(session, snapshot); recovery = '；本轮改动已恢复'; }
		catch (rollbackError) { recovery = '；自动恢复失败：' + safeError(rollbackError); }
		throw new Error('Marvis 模型写入失败：' + safeError(error) + recovery);
	}
	log(`已通过 Marvis 官方 Gateway 写入 ${validModels.length} 个 CCB 模型，其他供应商与原会话保持不变`);

	const defaultModel = validModels.includes(cfg.defaultModel) ? cfg.defaultModel : validModels[0];
	if (cfg.defaultModel && defaultModel !== cfg.defaultModel) {
		warnings.push(`默认模型 ${cfg.defaultModel} 未通过校验，已改用 ${defaultModel}`);
	}
	const wanted = displayNameOf(defaultModel);
	const [list] = await runGatewayActions(session, [{ action: 'model.action.list', data: {} }]);
	const target = (list && list.models || []).find((model) => model.display_name === wanted && model.provider === 'custom');
	if (!target) {
		warnings.push(`模型已保存，但未能在首页选中 ${wanted}，请在 Marvis 模型选择器中手动选择`);
		return { ok: true, models: validModels.length, defaultModel, skipped: skipped.map((item) => item.model), warning: warnings.join('；') };
	}
	const selected = await selectHomeModel(session, target.config_id);
	if (!selected || selected.ok !== true) {
		warnings.push(`模型已保存，但首页默认模型未能确认：${safeError(selected && selected.error || '选择器未就绪')}`);
		return { ok: true, models: validModels.length, defaultModel, skipped: skipped.map((item) => item.model), warning: warnings.join('；') };
	}
	log(`已将当前首页与下一次新对话设为 ${wanted}；Marvis 重启后需重新选择或重新运行一键配置`);
	return { ok: true, models: validModels.length, defaultModel, skipped: skipped.map((item) => item.model), warning: warnings.join('；') || undefined };
}

async function rollbackMarvisSession(session, log, client) {
	const snapshot = loadBackup(client);
	await restoreSnapshot(session, snapshot);
	await runGatewayActions(session, [{ action: 'model.action.list', data: {} }]);
	await session.cdp.evaluateLong(`(async function () {
		if (!window.__STORE__) return false;
		await window.__STORE__.getState().modelConfig.fetchModelList();
		window.__STORE__.getState().modelConfig.setHomeSelectedModel('default');
		return window.__STORE__.getState().modelConfig.homeSelectedModel === 'default';
	})()`, 45000);
	log(`已恢复首次配置前的 ${snapshot.models.length} 个 CCB 条目，并删除后续由 CCB 新增的条目；其他模型未改动`);
	return { ok: true };
}

class PipeTransport {
	constructor(child) {
		this.child = child;
		this.listeners = {};
		this.buffer = Buffer.alloc(0);
		this.sessionId = '';
		child.stdio[4].on('data', (chunk) => this.receive(chunk));
		child.stdio[4].on('close', () => this.emit('close', {}));
		child.stdio[3].on('error', () => this.emit('close', {}));
		child.on('error', () => this.emit('close', {}));
	}
	addEventListener(type, fn) {
		(this.listeners[type] = this.listeners[type] || []).push(fn);
	}
	emit(type, event) {
		for (const fn of this.listeners[type] || []) fn(event);
	}
	receive(chunk) {
		this.buffer = Buffer.concat([this.buffer, chunk]);
		for (;;) {
			const end = this.buffer.indexOf(0);
			if (end < 0) break;
			const data = this.buffer.subarray(0, end).toString('utf8');
			this.buffer = this.buffer.subarray(end + 1);
			if (data) this.emit('message', { data });
		}
	}
	send(text) {
		const message = JSON.parse(text);
		if (this.sessionId && message.method !== 'Target.attachToTarget') message.sessionId = this.sessionId;
		this.child.stdio[3].write(JSON.stringify(message) + '\0');
	}
	close() {
		try { this.child.stdio[3].end(); } catch {}
		try { this.child.stdio[4].destroy(); } catch {}
	}
}

async function createPipeSession(exePath) {
	if (!fs.existsSync(exePath)) throw new Error('未找到 Marvis 程序位置');
	const child = spawn(exePath, ['--remote-debugging-pipe'], {
		detached: true,
		stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
		cwd: path.dirname(exePath),
		env: process.env,
		windowsHide: false,
	});
	child.unref();
	const transport = new PipeTransport(child);
	const cdp = new Cdp(transport);
	const deadline = Date.now() + 90000;
	let target = null;
	while (Date.now() < deadline && !target) {
		try {
			const response = await cdp.send('Target.getTargets', {}, 5000);
			const infos = response.result && response.result.targetInfos || [];
			target = infos.find((item) => item.type === 'page' && /offline-pack.*index|file:.*index/i.test(item.url || ''))
				|| infos.find((item) => item.type === 'page' && !/^devtools:/i.test(item.url || ''));
		} catch {}
		if (!target) await new Promise((resolve) => setTimeout(resolve, 500));
	}
	if (!target) { transport.close(); throw new Error('Marvis 主窗口启动超时'); }
	const attached = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true }, 10000);
	transport.sessionId = attached.result && attached.result.sessionId;
	if (!transport.sessionId) { transport.close(); throw new Error('无法连接 Marvis 主页面'); }
	await cdp.send('Runtime.enable', {});
	await cdp.send('Page.enable', {});
	await waitFor(cdp, `!!(window.__STORE__ && document.querySelector('script[src*="/assets/index-"]'))`, 90000, 'Marvis 主界面');
	return { cdp, close: () => transport.close() };
}

async function withSession(client, detected, log, fn) {
	if (sessionFactory) return fn(await sessionFactory(client, detected));
	const { findLaunchExe } = require('./launcher');
	const exe = findLaunchExe(client, detected);
	if (!exe) throw new Error('未找到程序位置，请点击「详情」手动选择路径');
	const stopped = await stopClient(client);
	if (stopped.unknown) throw new Error('暂时无法确认 Marvis 进程状态，未关闭客户端，请稍后重试');
	if (!stopped.stopped) throw new Error('请先完全退出 Marvis 后重试');
	log(stopped.wasRunning ? '已关闭正在运行的 Marvis，准备安全写入' : '正在启动 Marvis 并等待本机 Gateway');
	return fn(await createPipeSession(exe));
}

async function writeMarvis(cfg, log, client, detected) {
	let session;
	let keepSession = false;
	try {
		return await withSession(client, detected, log, async (created) => {
			session = created;
			const result = await applyMarvisSession(created, cfg, log, client);
			keepSession = true;
			return { ...result, keepRunning: true };
		});
	} finally {
		if (session && !keepSession) session.close();
	}
}

async function rollbackMarvis(log, client, detected) {
	let session;
	let keepSession = false;
	try {
		return await withSession(client, detected, log, async (created) => {
			session = created;
			const result = await rollbackMarvisSession(created, log, client);
			keepSession = true;
			return { ...result, keepRunning: true };
		});
	} finally {
		if (session && !keepSession) session.close();
	}
}

function setMarvisSafeStorage(adapter) {
	safeStorageAdapter = adapter || null;
}

function setMarvisSessionFactory(factory) {
	sessionFactory = factory || null;
}

module.exports = {
	writeMarvis, rollbackMarvis, applyMarvisSession, rollbackMarvisSession,
	buildModelPayload, buildGatewayScript, chatCompletionsUrl, displayNameOf,
	runGatewayActions, readSnapshot, restoreSnapshot, selectHomeModel,
	setMarvisSafeStorage, setMarvisSessionFactory, PipeTransport, createPipeSession,
};
