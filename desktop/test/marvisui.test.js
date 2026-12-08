import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { describe, it, expect, afterEach } from 'vitest';

const require = createRequire(import.meta.url);
const marvis = require('../electron/lib/marvisui');
const writers = require('../electron/lib/writers');
const { CLIENTS } = require('../electron/lib/clients');

const cfg = {
	apiKey: 'sk-ccb-marvis-test',
	apiBase: 'https://code.btluo.com/v1/',
	models: ['glm-5.3', 'claude-opus-5'],
	defaultModel: 'claude-opus-5',
};

const fakeStorage = {
	isEncryptionAvailable: () => true,
	encryptString: (text) => Buffer.from(text, 'utf8').reverse(),
	decryptString: (buf) => Buffer.from(buf).reverse().toString('utf8'),
};

function makeSession(initial = [], failAction = '', failModel = '') {
	let nextId = 100;
	const state = {
		models: initial.map((m) => ({ ...m })),
		actions: [],
		requests: [],
		homeSelectedModel: 'default',
		closed: 0,
	};
	const other = { config_id: 'user-1', provider: 'custom', display_name: '用户模型', model_id: 'user-model', api_key: 'user-key' };
	state.models.push(other);
	const session = {
		state,
		cdp: {
			evaluateLong: async (script) => {
				const match = script.match(/var actions = (.*);\n/);
				if (!match) {
					if (script.includes("setHomeSelectedModel('default')")) {
						state.homeSelectedModel = 'default';
						return true;
					}
					if (script.includes('setHomeSelectedModel(ref)')) {
						const id = script.match(/var ref = 'custom:' \+ (".*?");/);
						if (id) state.homeSelectedModel = 'custom:' + JSON.parse(id[1]);
						return { ok: true };
					}
					throw new Error('未识别的页面脚本');
				}
				const results = [];
				for (const item of JSON.parse(match[1])) {
					state.actions.push(item.action);
					state.requests.push(item);
					const data = item.data || {};
					if (item.action === failAction && (!failModel || data.model_id === failModel)) {
						state.actions.push('FAILED:' + item.action);
						return JSON.stringify({ ok: false, error: '模拟 ' + item.action + ' 失败' });
					}
					let result = {};
					if (item.action === 'model.action.config_get') result = { custom_model_enable: true, retained: 'setting' };
					if (item.action === 'model.action.list') result = { models: state.models.map((m) => ({ ...m })) };
					if (item.action === 'model.action.get') result = { model: { ...state.models.find((m) => m.config_id === data.config_id) } };
					if (item.action === 'model.action.validate') result = { valid: true };
					if (item.action === 'model.action.create') {
						const created = { ...data, config_id: 'new-' + (++nextId) };
						state.models.push(created);
						result = { model: { ...created } };
					}
					if (item.action === 'model.action.update') {
						const index = state.models.findIndex((m) => m.config_id === data.config_id);
						if (index < 0) return JSON.stringify({ ok: false, error: '模型不存在' });
						state.models[index] = { ...data };
						result = { model: { ...state.models[index] } };
					}
					if (item.action === 'model.action.delete') state.models = state.models.filter((m) => m.config_id !== data.config_id);
					results.push(result);
				}
				return JSON.stringify({ ok: true, results });
			},
		},
		close: () => { state.closed++; },
	};
	return session;
}

function tempClient() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-marvis-'));
	return { dir, client: { ...CLIENTS.find((c) => c.id === 'marvis'), marvisBackupFile: path.join(dir, 'backup.json') } };
}

afterEach(() => {
	marvis.setMarvisSafeStorage(null);
	marvis.setMarvisSessionFactory(null);
});

function evaluateGatewayScript(script, responder) {
	class FakeWebSocket {
		constructor(url) {
			this.url = url;
			this.listeners = {};
			this.sent = [];
			queueMicrotask(() => this.onopen && this.onopen());
		}
		addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
		removeEventListener(type, fn) { this.listeners[type] = (this.listeners[type] || []).filter((x) => x !== fn); }
		send(text) {
			this.sent.push(JSON.parse(text));
			queueMicrotask(() => {
				const request = this.sent[this.sent.length - 1];
				const response = responder(request);
				for (const fn of this.listeners.message || []) fn({ data: JSON.stringify({ requestId: request.requestId, ...response }) });
			});
		}
		close() {}
	}
	const executable = script.replace(
		"var bridge = await import(new URL('./' + match[1], entry).href);",
		'var bridge = await importModule();'
	);
	const run = new Function('document', 'fetch', 'importModule', 'WebSocket', `return ${executable}`);
	return run(
		{ scripts: [{ src: 'file:///app/assets/index-test.js' }] },
		async () => ({ text: async () => 'from "./WindowAdapter-test.js"' }),
		async () => ({ getGatewayToken: () => 'not-logged-token', getGatewayPort: () => 10123 }),
		FakeWebSocket
	);
}

function gatewaySession(responder) {
	return { cdp: { evaluateLong: (script) => evaluateGatewayScript(script, responder) } };
}

describe('Marvis 模型写入', () => {
	it('完整 chat completions 地址、模型字段和页面脚本均正确', () => {
		expect(marvis.chatCompletionsUrl('https://x/v1///')).toBe('https://x/v1/chat/completions');
		expect(marvis.chatCompletionsUrl('https://x/v1/chat/completions')).toBe('https://x/v1/chat/completions');
		expect(marvis.buildModelPayload(cfg, 'glm-5.3')).toEqual({
			provider: 'custom', display_name: 'CCB glm-5.3', base_url: 'https://code.btluo.com/v1/chat/completions',
			api_key: cfg.apiKey, model_id: 'glm-5.3',
		});
		const script = marvis.buildGatewayScript([{ action: 'model.action.list', data: {} }]);
		expect(() => new Function('return ' + script)).not.toThrow();
		expect(script).toContain("ws://127.0.0.1:' + port + '/?token=");
		expect(script).toContain("event: 'gateway.action'");
		expect(script).toContain("message.type === 'ack'");
		expect(script).toContain("message.type === 'error'");
		expect(script).toContain('response.code !== 0');
		expect(script).toContain("WindowAdapter-[^\"']+");
	});

	it('Gateway ACK 成功、error 帧和业务 code 非零都按协议处理', async () => {
		const actions = [{ action: 'model.action.list', data: {} }];
		await expect(marvis.runGatewayActions(gatewaySession(() => ({ type: 'ack', data: { code: 0, data: { models: [] } } })), actions)).resolves.toEqual([{ models: [] }]);
		await expect(marvis.runGatewayActions(gatewaySession(() => ({ type: 'error', message: 'gateway rejected' })), actions)).rejects.toThrow('gateway rejected');
		await expect(marvis.runGatewayActions(gatewaySession(() => ({ type: 'ack', data: { code: 403, msg: 'forbidden' } })), actions)).rejects.toThrow('forbidden');
	});

	it('注册真实桌面程序并使用本机官方图标', () => {
		const c = CLIENTS.find((x) => x.id === 'marvis');
		expect(c.writer).toBe('marvis');
		expect(c.requireExe).toBe(true);
		expect(c.exeNames).toEqual(['Marvis.exe']);
		expect(c.exeRequiredSibling).toBe(path.join('resources', 'app.asar'));
		expect(fs.statSync(path.join(__dirname, '../renderer/icons/marvis.png')).size).toBeGreaterThan(100);
	});

	it('写入前校验、保留旧条目未知字段与用户模型、加密首次备份并选择首页模型', async () => {
		const { dir, client } = tempClient();
		const old = { config_id: 'old-1', provider: 'custom', display_name: 'CCB glm-5.3', model_id: 'old-model', base_url: 'https://old/v1/chat/completions', api_key: 'old-secret', unknown: { keep: true } };
		const session = makeSession([old]);
		marvis.setMarvisSafeStorage(fakeStorage);
		const result = await marvis.applyMarvisSession(session, cfg, () => {}, client);
		expect(result).toMatchObject({ ok: true, defaultModel: 'claude-opus-5' });
		expect(session.state.actions.slice(0, 4)).toEqual(['model.action.config_get', 'model.action.list', 'model.action.get', 'model.action.validate']);
		expect(session.state.actions).toContain('model.action.update');
		expect(session.state.actions).toContain('model.action.create');
		const updated = session.state.models.find((m) => m.config_id === 'old-1');
		expect(updated.unknown).toEqual({ keep: true });
		expect(updated.api_key).toBe(cfg.apiKey);
		expect(session.state.models.find((m) => m.config_id === 'user-1').api_key).toBe('user-key');
		expect(session.state.homeSelectedModel).toBe('custom:' + session.state.models.find((m) => m.display_name === 'CCB claude-opus-5').config_id);
		const encrypted = fs.readFileSync(client.marvisBackupFile, 'utf8');
		expect(encrypted).not.toContain('old-secret');
		expect(JSON.parse(encrypted).encryption).toBe('safeStorage.v1');
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('单个模型校验失败时跳过失败项，保留其他模型并回退默认选择', async () => {
		const { dir, client } = tempClient();
		const session = makeSession([], 'model.action.validate', 'claude-opus-5');
		marvis.setMarvisSafeStorage(fakeStorage);
		const logs = [];
		const result = await marvis.applyMarvisSession(session, cfg, (line) => logs.push(line), client);
		expect(result).toMatchObject({ ok: true, models: 1, defaultModel: 'glm-5.3', skipped: ['claude-opus-5'] });
		expect(result.warning).toContain('claude-opus-5');
		expect(result.warning).toContain('模拟 model.action.validate 失败');
		expect(session.state.models.filter((m) => m.display_name.startsWith('CCB ')).map((m) => m.model_id)).toEqual(['glm-5.3']);
		expect(session.state.requests.filter((r) => r.action === 'model.action.create' && r.data.model_id === 'claude-opus-5')).toHaveLength(0);
		expect(session.state.homeSelectedModel).toBe('custom:' + session.state.models.find((m) => m.model_id === 'glm-5.3').config_id);
		expect(logs.join('\n')).toContain('claude-opus-5');
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('所有模型校验失败时不写入任何模型', async () => {
		const { dir, client } = tempClient();
		const session = makeSession([], 'model.action.validate');
		marvis.setMarvisSafeStorage(fakeStorage);
		await expect(marvis.applyMarvisSession(session, cfg, () => {}, client)).rejects.toThrow(/全部失败/);
		expect(session.state.models.filter((m) => m.display_name.startsWith('CCB '))).toHaveLength(0);
		expect(session.state.actions).not.toContain('model.action.create');
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('重复写入保留首次备份，写入失败自动恢复本轮快照', async () => {
		const { dir, client } = tempClient();
		const old = { config_id: 'old-1', provider: 'custom', display_name: 'CCB glm-5.3', model_id: 'old-model', base_url: 'https://old/v1/chat/completions', api_key: 'old-secret', retained: 1 };
		const session = makeSession([old], 'model.action.create');
		marvis.setMarvisSafeStorage(fakeStorage);
		await expect(marvis.applyMarvisSession(session, cfg, () => {}, client)).rejects.toThrow(/本轮改动已恢复/);
		expect(session.state.models.find((m) => m.config_id === 'old-1')).toEqual(old);
		expect(session.state.models.filter((m) => m.display_name.startsWith('CCB '))).toHaveLength(1);
		expect(session.state.models.find((m) => m.config_id === 'user-1')).toBeTruthy();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('回滚恢复首次备份、删除后续新增、恢复官方默认且不动用户模型', async () => {
		const { dir, client } = tempClient();
		marvis.setMarvisSafeStorage(fakeStorage);
		const session = makeSession();
		await marvis.applyMarvisSession(session, cfg, () => {}, client);
		const afterFirst = fs.readFileSync(client.marvisBackupFile, 'utf8');
		await marvis.applyMarvisSession(session, { ...cfg, models: ['new-model'], defaultModel: 'new-model' }, () => {}, client);
		expect(fs.readFileSync(client.marvisBackupFile, 'utf8')).toBe(afterFirst);
		const result = await marvis.rollbackMarvisSession(session, () => {}, client);
		expect(result.ok).toBe(true);
		expect(session.state.models.filter((m) => m.display_name.startsWith('CCB '))).toEqual([]);
		expect(session.state.models.find((m) => m.config_id === 'user-1').display_name).toBe('用户模型');
		expect(session.state.homeSelectedModel).toBe('default');
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('writer 只使用注入会话，成功保留运行和调试管道', async () => {
		const { dir, client } = tempClient();
		const session = makeSession();
		marvis.setMarvisSafeStorage(fakeStorage);
		marvis.setMarvisSessionFactory(async () => session);
		const result = await marvis.writeMarvis(cfg, () => {}, client, {});
		expect(result).toMatchObject({ ok: true, keepRunning: true });
		expect(session.state.closed).toBe(0);
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it('旧模型配置不完整或安全存储不可用时安全停止', async () => {
		const { dir, client } = tempClient();
		const incomplete = { config_id: 'old-1', provider: 'custom', display_name: 'CCB glm-5.3', model_id: 'm' };
		const session = makeSession([incomplete]);
		marvis.setMarvisSafeStorage(fakeStorage);
		await expect(marvis.applyMarvisSession(session, cfg, () => {}, client)).rejects.toThrow(/完整配置/);
		expect(session.state.actions).not.toContain('model.action.update');
		const empty = makeSession();
		marvis.setMarvisSafeStorage({ isEncryptionAvailable: () => false });
		await expect(marvis.applyMarvisSession(empty, cfg, () => {}, client)).rejects.toThrow(/安全存储/);
		expect(empty.state.models).toHaveLength(1);
		fs.rmSync(dir, { recursive: true, force: true });
	});
});

describe('Marvis Chromium 调试管道', () => {
	it('按 NUL 分帧、跨 chunk 拼接并在 attach 后携带 sessionId', () => {
		const child = new EventEmitter();
		const writes = [];
		child.stdio = [null, null, null, { write: (s) => writes.push(s), end() {}, on() {} }, new EventEmitter()];
		child.stdio[4].destroy = () => {};
		const transport = new marvis.PipeTransport(child);
		const messages = [];
		transport.addEventListener('message', (e) => messages.push(e.data));
		child.stdio[4].emit('data', Buffer.from('{"id":1}\0{"id":'));
		child.stdio[4].emit('data', Buffer.from('2}\0'));
		expect(messages).toEqual(['{"id":1}', '{"id":2}']);
		transport.send('{"id":1,"method":"Target.getTargets"}');
		transport.sessionId = 'abc';
		transport.send('{"id":2,"method":"Runtime.enable"}');
		expect(writes[0]).toBe('{"id":1,"method":"Target.getTargets"}\0');
		expect(JSON.parse(writes[1].replace(/\0$/, '')).sessionId).toBe('abc');
		transport.close();
	});
});
