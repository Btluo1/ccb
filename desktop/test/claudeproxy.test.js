import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

const require = createRequire(import.meta.url);
const proxy = require('../electron/lib/claudeproxy');

const TMP = path.join(os.homedir(), '.ccb-test-claude-proxy');
const API_KEY = 'sk-ccb-claude-proxy-unit-secret';
let upstream;
let upstreamPort;
let upstreamRequests = [];
let baseUrl;

function listen(server) {
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, '127.0.0.1', resolve);
	});
}

function close(server) {
	return new Promise((resolve) => server.close(resolve));
}

beforeEach(async () => {
	fs.rmSync(TMP, { recursive: true, force: true });
	upstreamRequests = [];
	upstream = http.createServer((req, res) => {
		const chunks = [];
		req.on('data', (chunk) => chunks.push(chunk));
		req.on('end', () => {
			upstreamRequests.push({
				method: req.method,
				url: req.url,
				authorization: req.headers.authorization,
				anthropicVersion: req.headers['anthropic-version'],
				body: Buffer.concat(chunks).toString('utf8'),
			});
			res.writeHead(200, {
				'content-type': 'application/json',
				'anthropic-request-id': 'req-claude-proxy-unit',
			});
			res.end(JSON.stringify({ id: 'msg-unit', content: [{ type: 'text', text: 'ok' }] }));
		});
	});
	await listen(upstream);
	upstreamPort = upstream.address().port;
	const started = await proxy.start({
		port: 0,
		dataDir: TMP,
		config: {
			upstream: `http://127.0.0.1:${upstreamPort}/v1`,
			models: ['glm-5.3', 'gpt-5.2', 'claude-sonnet-4-6'],
			defaultModel: 'glm-5.3',
		},
	});
	expect(started.ok).toBe(true);
	baseUrl = `http://127.0.0.1:${started.port}`;
});

afterEach(async () => {
	proxy.stop();
	await close(upstream);
	fs.rmSync(TMP, { recursive: true, force: true });
});

describe('Claude 本地目录与 Anthropic Messages 转发器', () => {
	it('发现目录使用可验证的本地路由，保留真实名称、顺序和默认项', async () => {
		const response = await fetch(`${baseUrl}/v1/models?limit=1000`, {
			headers: { authorization: `Bearer ${API_KEY}` },
		});
		expect(response.status).toBe(200);
		const catalog = await response.json();
		expect(catalog.data.map((model) => model.id)).toEqual(['ccb/claude-001', 'ccb/claude-002', 'ccb/claude-003']);
		expect(catalog.data.map((model) => model.display_name)).toEqual(['glm-5.3', 'gpt-5.2', 'claude-sonnet-4-6']);
		expect(catalog.data.every((model) => model.anthropic_family_tier === 'sonnet')).toBe(true);
		expect(catalog.data.filter((model) => model.is_family_default).map((model) => model.display_name)).toEqual(['glm-5.3']);
		expect(catalog.has_more).toBe(false);
		expect(upstreamRequests).toEqual([]);

		const health = await (await fetch(baseUrl + proxy.HEALTH_PATH)).json();
		expect(health).toMatchObject({ service: proxy.SERVICE_ID, modelCount: 3, defaultModel: 'glm-5.3' });
	});

	it('仅把本地路由字段还原为真实上游模型，其余消息字段和鉴权保持不变', async () => {
		const body = JSON.stringify({
			model: 'ccb/claude-001', max_tokens: 128, stream: false,
			messages: [{ role: 'user', content: '你好，请回复确认。' }],
		});
		const response = await fetch(`${baseUrl}/v1/messages`, {
			method: 'POST',
			headers: {
				authorization: `Bearer ${API_KEY}`,
				'anthropic-version': '2023-06-01',
				'content-type': 'application/json',
			},
			body,
		});
		expect(response.status).toBe(200);
		expect(response.headers.get('anthropic-request-id')).toBe('req-claude-proxy-unit');
		expect((await response.json()).content[0].text).toBe('ok');
		expect(upstreamRequests).toHaveLength(1);
		expect(upstreamRequests[0]).toMatchObject({
			method: 'POST', url: '/v1/messages',
			authorization: `Bearer ${API_KEY}`,
			anthropicVersion: '2023-06-01',
		});
		expect(JSON.parse(upstreamRequests[0].body)).toEqual({
			model: 'glm-5.3', max_tokens: 128, stream: false,
			messages: [{ role: 'user', content: '你好，请回复确认。' }],
		});
		expect(fs.readFileSync(proxy.configFile(TMP), 'utf8')).not.toContain(API_KEY);
	});

	it('count_tokens 请求同样还原真实上游模型', async () => {
		const response = await fetch(`${baseUrl}/v1/messages/count_tokens`, {
			method: 'POST',
			headers: {
				authorization: `Bearer ${API_KEY}`,
				'content-type': 'application/json',
			},
			body: JSON.stringify({
				model: 'ccb/claude-002',
				messages: [{ role: 'user', content: 'token count' }],
			}),
		});
		expect(response.status).toBe(200);
		expect(upstreamRequests).toHaveLength(1);
		expect(upstreamRequests[0].url).toBe('/v1/messages/count_tokens');
		expect(JSON.parse(upstreamRequests[0].body)).toEqual({
			model: 'gpt-5.2',
			messages: [{ role: 'user', content: 'token count' }],
		});
	});

	it('未带凭据不能读取目录或转发，非 /v1 路径不开放', async () => {
		expect((await fetch(`${baseUrl}/v1/models`)).status).toBe(401);
		expect((await fetch(`${baseUrl}/v1/messages`, { method: 'POST' })).status).toBe(401);
		expect((await fetch(`${baseUrl}/other`, { headers: { authorization: `Bearer ${API_KEY}` } })).status).toBe(404);
		expect(upstreamRequests).toEqual([]);
	});

	it('配置规整会去除重复 /v1、去重模型并回退无效默认项', () => {
		const config = proxy.normalizeConfig({
			upstream: 'https://code.btluo.com/v1///',
			models: ['glm-5.3', 'glm-5.3', 'gpt-5.2'],
			defaultModel: 'not-listed',
		});
		expect(config).toEqual({
			version: 1,
			upstream: 'https://code.btluo.com',
			models: ['glm-5.3', 'gpt-5.2'],
			defaultModel: 'glm-5.3',
		});
		expect(() => proxy.normalizeConfig({ upstream: 'http://example.com', models: ['x'] })).toThrow('HTTPS');
	});
});
