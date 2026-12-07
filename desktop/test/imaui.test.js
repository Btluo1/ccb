import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { it, afterEach } from 'vitest';

const require = createRequire(import.meta.url);
const {
	applyImaSession, rollbackImaSession, normalizeConfig, chatCompletionsUrl,
	setImaSafeStorage, setImaUiRunner,
} = require('../electron/lib/imaui');
const writers = require('../electron/lib/writers');
const { getClient, validateCustomPath } = require('../electron/lib/clients');

const KEY = 'sk-ccb-ima-test-secret';
const OLD_KEY = 'sk-ccb-ima-old-test-secret';

function cfg(overrides = {}) {
	return {
		apiKey: KEY,
		apiBase: 'https://code.btluo.com/v1',
		models: ['codeb-auto', 'glm-5.3'],
		defaultModel: 'glm-5.3',
		...overrides,
	};
}

const fakeStorage = {
	isEncryptionAvailable: () => true,
	encryptString: (value) => Buffer.from(`fake:${Buffer.from(String(value), 'utf8').toString('base64')}`),
	decryptString: (data) => {
		const text = Buffer.from(data).toString('utf8');
		if (!text.startsWith('fake:')) throw new Error('invalid fake ciphertext');
		return Buffer.from(text.slice(5), 'base64').toString('utf8');
	},
};

const cleanups = [];
const defer = (fn) => cleanups.push(fn);

function makeHarness(options = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-ima-'));
	const client = { imaBackupFile: path.join(dir, 'ima-backup.json'), exeNames: ['ima.copilot.exe'] };
	const state = {
		models: new Map(Object.entries(options.models || {
			'user-model': { apiUri: 'https://user.invalid/v1/chat/completions', apiKey: 'user-secret' },
		})),
		preferred: { ask: 'official-ask', copilot: 'official-copilot', ...(options.preferred || {}) },
		calls: [],
		fail: null,
		userSettings: { keep: true, nested: { untouched: 1 } },
	};
	const runner = async (request) => {
		state.calls.push({ ...request });
		if (state.fail && state.fail(request)) {
			state.fail = null;
			throw new Error(`injected ${request.operation} failure`);
		}
		switch (request.operation) {
			case 'inspect':
				return { ok: true, models: [...state.models.keys()], preferred: { ...state.preferred } };
			case 'inspectModel': {
				const model = state.models.get(request.modelName);
				return model
					? { ok: true, exists: true, modelName: request.modelName, apiUri: model.apiUri }
					: { ok: true, exists: false };
			}
			case 'add': {
				if (state.models.has(request.modelName)) return { ok: true, status: 'exists' };
				state.models.set(request.modelName, { apiUri: request.apiUri, apiKey: request.apiKey });
				return { ok: true, status: 'added' };
			}
			case 'update': {
				const current = state.models.get(request.modelName);
				if (!current) {
					if (!request.allowMissing) return { ok: true, status: 'missing' };
					state.models.set(request.modelName, { apiUri: request.apiUri, apiKey: request.apiKey });
					return { ok: true, status: 'added' };
				}
				if (request.expectedApiUri && current.apiUri !== request.expectedApiUri) throw new Error('模型已被修改');
				state.models.set(request.modelName, { apiUri: request.apiUri, apiKey: request.apiKey });
				return { ok: true, status: 'updated' };
			}
			case 'delete': {
				const current = state.models.get(request.modelName);
				if (!current) return { ok: true, status: 'missing' };
				if (request.expectedApiUri && current.apiUri !== request.expectedApiUri) throw new Error('模型已被修改');
				state.models.delete(request.modelName);
				return { ok: true, status: 'deleted' };
			}
			case 'setPreferred': {
				if (!state.models.has(request.modelName) && !/^(?:official|user-choice)/.test(request.modelName)) {
					throw new Error(`模型不存在：${request.modelName}`);
				}
				state.preferred[request.scene] = request.modelName;
				return { ok: true, status: 'updated' };
			}
			default:
				throw new Error('unknown operation');
		}
	};
	setImaSafeStorage(fakeStorage);
	setImaUiRunner(runner);
	defer(() => {
		setImaUiRunner(null);
		setImaSafeStorage(null);
		fs.rmSync(dir, { recursive: true, force: true });
	});
	return { client, state, log: [], runner };
}

const mutatingCalls = (state) => state.calls.filter((call) => ['add', 'update', 'delete'].includes(call.operation));

afterEach(async () => {
	setImaUiRunner(null);
	setImaSafeStorage(null);
	while (cleanups.length) await cleanups.pop()();
});

it('ima 注册支持自定义安装目录，并用 client_extension.dll 排除同名非桌面程序', () => {
	const registered = getClient('ima');
	assert.equal(registered.writer, 'ima');
	assert.equal(registered.exeRequiredSibling, 'client_extension.dll');
	assert.equal(registered.requireExe, true);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-ima-path-'));
	defer(() => fs.rmSync(dir, { recursive: true, force: true }));
	fs.writeFileSync(path.join(dir, 'ima.copilot.exe'), 'fixture');
	fs.writeFileSync(path.join(dir, 'client_extension.dll'), 'fixture');
	assert.equal(validateCustomPath(registered, dir).matched, 'strong');
	fs.rmSync(path.join(dir, 'client_extension.dll'));
	assert.equal(validateCustomPath(registered, dir).matched, 'medium');
	assert.equal(validateCustomPath(registered, path.join(dir, 'ima.copilot.exe')).matched, 'none');
});

it('ima 接入批量 applyConfig / rollbackConfig，不经过关闭进程守卫', async () => {
	const h = makeHarness();
	const registered = getClient('ima');
	const originalBackup = registered.imaBackupFile;
	registered.imaBackupFile = h.client.imaBackupFile;
	defer(() => { registered.imaBackupFile = originalBackup; });
	const applied = await writers.applyConfig('ima', cfg(), {});
	assert.equal(applied.ok, true);
	assert.equal(applied.keepRunning, true);
	assert.equal(h.state.models.has('glm-5.3'), true);
	const rolledBack = await writers.rollbackConfig('ima', {});
	assert.equal(rolledBack.ok, true);
	assert.equal(rolledBack.keepRunning, true);
	assert.equal(h.state.models.has('glm-5.3'), false);
	assert.equal(h.state.models.has('user-model'), true);
});

it('ima 使用完整 chat completions 地址并规范化默认模型', () => {
	assert.equal(chatCompletionsUrl('https://example.test/v1/'), 'https://example.test/v1/chat/completions');
	assert.equal(chatCompletionsUrl('https://example.test/v1/chat/completions'), 'https://example.test/v1/chat/completions');
	const normalized = normalizeConfig(cfg({ models: ['a', 'a', 'b'], defaultModel: 'missing' }));
	assert.deepEqual(normalized.models, ['a', 'b']);
	assert.equal(normalized.defaultModel, 'a');
	assert.throws(() => normalizeConfig(cfg({ apiBase: 'file:///tmp/key' })), /HTTP 或 HTTPS/);
});

it('首次配置保留用户模型和设置，写入两个首选模型，备份不明文保存密钥', async () => {
	const h = makeHarness();
	const result = await applyImaSession('ima.copilot.exe', cfg(), h.log.push.bind(h.log), h.client);
	assert.equal(result.keepRunning, true);
	assert.equal(result.models, 2);
	assert.equal(h.state.models.get('glm-5.3').apiUri, 'https://code.btluo.com/v1/chat/completions');
	assert.equal(h.state.models.get('user-model').apiKey, 'user-secret');
	assert.deepEqual(h.state.preferred, { ask: 'glm-5.3', copilot: 'glm-5.3' });
	assert.deepEqual(h.state.userSettings, { keep: true, nested: { untouched: 1 } });
	const ciphertext = fs.readFileSync(h.client.imaBackupFile, 'utf8');
	assert.equal(ciphertext.includes(KEY), false);
	assert.equal(ciphertext.includes('apiKey'), false);
});

it('重复配置不重复添加或更新 CCB 模型', async () => {
	const h = makeHarness();
	await applyImaSession('ima.copilot.exe', cfg(), h.log.push.bind(h.log), h.client);
	const before = mutatingCalls(h.state).length;
	await applyImaSession('ima.copilot.exe', cfg(), h.log.push.bind(h.log), h.client);
	assert.equal(mutatingCalls(h.state).length, before);
	assert.equal([...h.state.models.keys()].filter((name) => name === 'glm-5.3').length, 1);
});

it('用户已有同名非默认模型会保留并警告，不覆盖其地址和密钥', async () => {
	const h = makeHarness({ models: {
		'codeb-auto': { apiUri: 'https://user.invalid/custom/chat/completions', apiKey: 'user-key' },
		'user-model': { apiUri: 'https://user.invalid/v1/chat/completions', apiKey: 'user-secret' },
	} });
	const result = await applyImaSession('ima.copilot.exe', cfg(), h.log.push.bind(h.log), h.client);
	assert.match(result.warning, /已保留且未覆盖/);
	assert.equal(h.state.models.get('codeb-auto').apiUri, 'https://user.invalid/custom/chat/completions');
	assert.equal(h.state.models.get('codeb-auto').apiKey, 'user-key');
	assert.equal(h.state.models.has('glm-5.3'), true);
	assert.equal(h.state.calls.some((call) => call.operation === 'update' && call.modelName === 'codeb-auto'), false);
});

it('用户已有同名默认模型会在任何写入前停止', async () => {
	const h = makeHarness({ models: {
		'glm-5.3': { apiUri: 'https://user.invalid/v1/chat/completions', apiKey: 'user-key' },
	} });
	await assert.rejects(applyImaSession('ima.copilot.exe', cfg(), h.log.push.bind(h.log), h.client), /同名的默认模型/);
	assert.equal(mutatingCalls(h.state).length, 0);
	assert.equal(fs.existsSync(h.client.imaBackupFile), false);
});

it('配置变化只更新 CCB 管理条目并清理上一轮不再选择的模型', async () => {
	const h = makeHarness();
	await applyImaSession('ima.copilot.exe', cfg(), h.log.push.bind(h.log), h.client);
	await applyImaSession('ima.copilot.exe', cfg({
		apiKey: OLD_KEY, apiBase: 'http://127.0.0.1:18080/v1', models: ['glm-5.3', 'MiniMax-M4'], defaultModel: 'MiniMax-M4',
	}), h.log.push.bind(h.log), h.client);
	assert.equal(h.state.models.has('codeb-auto'), false);
	assert.equal(h.state.models.get('glm-5.3').apiUri, 'http://127.0.0.1:18080/v1/chat/completions');
	assert.equal(h.state.models.get('glm-5.3').apiKey, OLD_KEY);
	assert.equal(h.state.models.has('user-model'), true);
	assert.deepEqual(h.state.preferred, { ask: 'MiniMax-M4', copilot: 'MiniMax-M4' });
});

it('首次配置中途失败会删除本轮新增模型并恢复原始首选模型', async () => {
	const h = makeHarness();
	h.state.fail = (request) => request.operation === 'setPreferred' && request.scene === 'copilot';
	await assert.rejects(applyImaSession('ima.copilot.exe', cfg(), h.log.push.bind(h.log), h.client), /已恢复本次写入前/);
	assert.equal(h.state.models.has('codeb-auto'), false);
	assert.equal(h.state.models.has('glm-5.3'), false);
	assert.equal(h.state.models.has('user-model'), true);
	assert.deepEqual(h.state.preferred, { ask: 'official-ask', copilot: 'official-copilot' });
	assert.equal(fs.existsSync(h.client.imaBackupFile), false);
});

it('重复配置失败会恢复上一轮的地址、密钥、模型集合和默认模型', async () => {
	const h = makeHarness();
	await applyImaSession('ima.copilot.exe', cfg(), h.log.push.bind(h.log), h.client);
	h.state.fail = (request) => request.operation === 'setPreferred' && request.scene === 'copilot';
	await assert.rejects(applyImaSession('ima.copilot.exe', cfg({
		apiKey: OLD_KEY, apiBase: 'http://127.0.0.1:18080/v1', models: ['glm-5.3', 'MiniMax-M4'], defaultModel: 'MiniMax-M4',
	}), h.log.push.bind(h.log), h.client), /已恢复本次写入前/);
	assert.equal(h.state.models.has('MiniMax-M4'), false);
	assert.equal(h.state.models.get('glm-5.3').apiUri, 'https://code.btluo.com/v1/chat/completions');
	assert.equal(h.state.models.get('glm-5.3').apiKey, KEY);
	assert.equal(h.state.models.has('codeb-auto'), true);
	assert.deepEqual(h.state.preferred, { ask: 'glm-5.3', copilot: 'glm-5.3' });
});

it('官方新增已生效但返回失败时，失败恢复仍会删除本轮新增条目', async () => {
	const h = makeHarness();
	let failed = false;
	setImaUiRunner(async (request) => {
		const result = await h.runner(request);
		if (!failed && request.operation === 'add') {
			failed = true;
			throw new Error('injected post-commit add failure');
		}
		return result;
	});
	await assert.rejects(applyImaSession('ima.copilot.exe', cfg(), h.log.push.bind(h.log), h.client), /已恢复本次写入前/);
	assert.equal(h.state.models.has('codeb-auto'), false);
	assert.equal(h.state.models.has('glm-5.3'), false);
	assert.equal(h.state.models.has('user-model'), true);
	assert.equal(fs.existsSync(h.client.imaBackupFile), false);
});

it('官方编辑已生效但返回失败时，失败恢复仍会还原上一轮配置', async () => {
	const h = makeHarness();
	await applyImaSession('ima.copilot.exe', cfg(), h.log.push.bind(h.log), h.client);
	let failed = false;
	setImaUiRunner(async (request) => {
		const result = await h.runner(request);
		if (!failed && request.operation === 'update') {
			failed = true;
			throw new Error('injected post-commit update failure');
		}
		return result;
	});
	await assert.rejects(applyImaSession('ima.copilot.exe', cfg({
		apiKey: OLD_KEY, apiBase: 'http://127.0.0.1:18080/v1',
	}), h.log.push.bind(h.log), h.client), /已恢复本次写入前/);
	assert.equal(h.state.models.get('codeb-auto').apiUri, 'https://code.btluo.com/v1/chat/completions');
	assert.equal(h.state.models.get('codeb-auto').apiKey, KEY);
	assert.equal(h.state.models.get('glm-5.3').apiKey, KEY);
});

it('官方删除已生效但返回失败时，失败恢复仍会还原被删条目', async () => {
	const h = makeHarness();
	await applyImaSession('ima.copilot.exe', cfg(), h.log.push.bind(h.log), h.client);
	let failed = false;
	setImaUiRunner(async (request) => {
		const result = await h.runner(request);
		if (!failed && request.operation === 'delete') {
			failed = true;
			throw new Error('injected post-commit delete failure');
		}
		return result;
	});
	await assert.rejects(applyImaSession('ima.copilot.exe', cfg({
		models: ['glm-5.3'], defaultModel: 'glm-5.3',
	}), h.log.push.bind(h.log), h.client), /已恢复本次写入前/);
	assert.equal(h.state.models.get('codeb-auto').apiUri, 'https://code.btluo.com/v1/chat/completions');
	assert.equal(h.state.models.get('codeb-auto').apiKey, KEY);
	assert.equal(h.state.models.has('glm-5.3'), true);
});

it('首选模型已生效但返回失败时，失败恢复仍会还原原始选择', async () => {
	const h = makeHarness();
	let failed = false;
	setImaUiRunner(async (request) => {
		const result = await h.runner(request);
		if (!failed && request.operation === 'setPreferred') {
			failed = true;
			throw new Error('injected post-commit preferred failure');
		}
		return result;
	});
	await assert.rejects(applyImaSession('ima.copilot.exe', cfg(), h.log.push.bind(h.log), h.client), /已恢复本次写入前/);
	assert.deepEqual(h.state.preferred, { ask: 'official-ask', copilot: 'official-copilot' });
	assert.equal(h.state.models.has('codeb-auto'), false);
	assert.equal(h.state.models.has('glm-5.3'), false);
});

it('回滚首选模型恢复失败时，不覆盖用户后来切换的另一场景', async () => {
	const h = makeHarness();
	await applyImaSession('ima.copilot.exe', cfg(), h.log.push.bind(h.log), h.client);
	h.state.preferred.ask = 'user-choice';
	let failed = false;
	setImaUiRunner(async (request) => {
		const result = await h.runner(request);
		if (!failed && request.operation === 'setPreferred' && request.scene === 'copilot') {
			failed = true;
			throw new Error('injected rollback preferred failure');
		}
		return result;
	});
	await assert.rejects(rollbackImaSession('ima.copilot.exe', h.log.push.bind(h.log), h.client), /已恢复 CCB 首选模型/);
	assert.equal(h.state.preferred.ask, 'user-choice');
	assert.equal(h.state.preferred.copilot, 'glm-5.3');
	assert.equal(h.state.models.has('codeb-auto'), true);
	assert.equal(h.state.models.has('glm-5.3'), true);
	assert.equal(fs.existsSync(h.client.imaBackupFile), true);
});

it('回滚只删除 CCB 管理模型，保留用户后加模型并恢复两个原始首选模型', async () => {
	const h = makeHarness();
	await applyImaSession('ima.copilot.exe', cfg(), h.log.push.bind(h.log), h.client);
	h.state.models.set('user-added', { apiUri: 'https://user.invalid/added/chat/completions', apiKey: 'added-secret' });
	const result = await rollbackImaSession('ima.copilot.exe', h.log.push.bind(h.log), h.client);
	assert.equal(result.keepRunning, true);
	assert.equal(h.state.models.has('codeb-auto'), false);
	assert.equal(h.state.models.has('glm-5.3'), false);
	assert.equal(h.state.models.has('user-model'), true);
	assert.equal(h.state.models.has('user-added'), true);
	assert.deepEqual(h.state.preferred, { ask: 'official-ask', copilot: 'official-copilot' });
	assert.equal(fs.existsSync(h.client.imaBackupFile), false);
});

it('用户后续修改 CCB 条目会阻止配置和回滚，避免覆盖', async () => {
	const h = makeHarness();
	await applyImaSession('ima.copilot.exe', cfg(), h.log.push.bind(h.log), h.client);
	h.state.models.set('glm-5.3', { apiUri: 'https://user.invalid/changed/chat/completions', apiKey: 'user-changed' });
	await assert.rejects(applyImaSession('ima.copilot.exe', cfg(), h.log.push.bind(h.log), h.client), /已被修改/);
	await assert.rejects(rollbackImaSession('ima.copilot.exe', h.log.push.bind(h.log), h.client), /已被修改/);
	assert.equal(h.state.models.get('glm-5.3').apiKey, 'user-changed');
	assert.equal(h.state.models.has('codeb-auto'), true);
	assert.equal(fs.existsSync(h.client.imaBackupFile), true);
});

it('回滚不覆盖用户配置后手动切换的首选模型', async () => {
	const h = makeHarness();
	await applyImaSession('ima.copilot.exe', cfg(), h.log.push.bind(h.log), h.client);
	h.state.preferred.ask = 'user-choice';
	await rollbackImaSession('ima.copilot.exe', h.log.push.bind(h.log), h.client);
	assert.equal(h.state.preferred.ask, 'user-choice');
	assert.equal(h.state.preferred.copilot, 'official-copilot');
});

it('安全存储不可用时不会执行任何云端写操作', async () => {
	const h = makeHarness();
	setImaSafeStorage({ isEncryptionAvailable: () => false });
	await assert.rejects(applyImaSession('ima.copilot.exe', cfg(), h.log.push.bind(h.log), h.client), /安全存储不可用/);
	assert.equal(mutatingCalls(h.state).length, 0);
	assert.equal(h.state.calls.some((call) => call.operation === 'setPreferred'), false);
});

it('错误和日志不回显 API Key', async () => {
	const h = makeHarness();
	let injected = true;
	setImaUiRunner(async (request) => {
		if (request.operation === 'add' && injected) {
			injected = false;
			throw new Error(`transport rejected ${request.apiKey}`);
		}
		statefulRunner(h.state, request);
		return request.operation === 'inspect'
			? { ok: true, models: [...h.state.models.keys()], preferred: { ...h.state.preferred } }
			: { ok: true, exists: false };
	});
	await assert.rejects(applyImaSession('ima.copilot.exe', cfg(), h.log.push.bind(h.log), h.client), (error) => {
		assert.equal(error.message.includes(KEY), false);
		assert.match(error.message, /已隐藏/);
		return true;
	});
	assert.equal(h.log.join('\n').includes(KEY), false);
});

function statefulRunner(state, request) {
	if (request.operation === 'add') state.models.set(request.modelName, { apiUri: request.apiUri, apiKey: request.apiKey });
}

it('本地 mock 中转站接受写入后的默认模型，不请求真实付费接口', async () => {
	const requests = [];
	const server = http.createServer((req, res) => {
		let body = '';
		req.on('data', (chunk) => { body += chunk; });
		req.on('end', () => {
			requests.push({ url: req.url, authorization: req.headers.authorization, body: JSON.parse(body) });
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ id: 'local-mock', choices: [{ message: { role: 'assistant', content: 'mock ok' } }] }));
		});
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	defer(() => new Promise((resolve) => server.close(resolve)));
	const address = server.address();
	const h = makeHarness();
	await applyImaSession('ima.copilot.exe', cfg({
		apiBase: `http://127.0.0.1:${address.port}/v1`, models: ['glm-5.3'], defaultModel: 'glm-5.3',
	}), h.log.push.bind(h.log), h.client);
	const saved = h.state.models.get('glm-5.3');
	const response = await fetch(saved.apiUri, {
		method: 'POST',
		headers: { authorization: `Bearer ${saved.apiKey}`, 'content-type': 'application/json' },
		body: JSON.stringify({ model: h.state.preferred.ask, messages: [{ role: 'user', content: 'local mock only' }] }),
	});
	assert.equal(response.status, 200);
	assert.equal(requests.length, 1);
	assert.equal(requests[0].url, '/v1/chat/completions');
	assert.equal(requests[0].body.model, 'glm-5.3');
	assert.equal(requests[0].authorization, `Bearer ${KEY}`);
});
