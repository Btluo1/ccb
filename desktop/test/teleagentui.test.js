import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

const require = createRequire(import.meta.url);
const teleagent = require('../electron/lib/teleagentui');
const { getClient, validateCustomPath } = require('../electron/lib/clients');
const writers = require('../electron/lib/writers');

const {
	PROVIDER_ID, HOME_KEY, CONTEXT_LIMIT, OUTPUT_LIMIT,
	applyTeleAgentSession, rollbackTeleAgentSession, writeTeleAgent,
	encodeRpcRequest, decodeRpcMessage, encodeRpcResponse, createModelPayload,
	buildRpcScript, waitForOwner, setTeleAgentSafeStorage, setTeleAgentSessionFactory,
} = teleagent;

const clone = (value) => value == null ? value : JSON.parse(JSON.stringify(value));
const cleanups = [];
const defer = (fn) => cleanups.push(fn);
const SECRET_PREFIX = 'teleagent-test-encryption\0';
const fakeSafeStorage = {
	isEncryptionAvailable: () => true,
	encryptString: (text) => Buffer.from(SECRET_PREFIX + text, 'utf8'),
	decryptString: (buffer) => {
		const text = Buffer.from(buffer).toString('utf8');
		if (!text.startsWith(SECRET_PREFIX)) throw new Error('invalid test ciphertext');
		return text.slice(SECRET_PREFIX.length);
	},
};

function merge(target, patch) {
	if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return clone(patch);
	const result = target && typeof target === 'object' && !Array.isArray(target) ? clone(target) : {};
	for (const [key, value] of Object.entries(patch)) {
		result[key] = value && typeof value === 'object' && !Array.isArray(value)
			? merge(result[key], value) : clone(value);
	}
	return result;
}

function createNative(options = {}) {
	const state = {
		config: clone(options.config || { provider: {} }),
		homeRaw: options.homeRaw || null,
		credentials: new Map(Object.entries(options.credentials || {})),
		revisions: new Map(),
		calls: [],
		failMethod: '',
		failMessage: 'injected native failure',
		closed: false,
		ownerState: options.ownerState || 'OWNER_ACTIVE',
	};
	if (!state.config.provider) state.config.provider = {};
	let revisionCounter = 10;

	function bump(id) {
		const revision = String(++revisionCounter);
		state.revisions.set(id, revision);
		return revision;
	}

	function view(id) {
		const provider = state.config.provider[id];
		if (!provider) return null;
		const blacklist = Array.isArray(provider.blacklist) ? provider.blacklist : [];
		return {
			id,
			name: provider.name || id,
			custom: id.startsWith('custom-'),
			disabled: !!provider.disabled,
			authType: provider.authType == null ? 2 : provider.authType,
			credentialConfigured: state.credentials.has(id),
			availableAuthTypes: [2],
			baseUrl: provider.options && provider.options.baseURL || provider.baseUrl || '',
			models: Object.entries(provider.models || {}).map(([modelId, model]) => ({
				id: modelId,
				name: model.name || modelId,
				family: model.family || '',
				reasoning: !!model.reasoning,
				attachment: !!model.attachment,
				contextLimit: Number(model.limit && model.limit.context || 0),
				outputLimit: Number(model.limit && model.limit.output || 0),
				blacklisted: blacklist.includes(modelId),
				optionsJson: '{}', costJson: '{}',
			})),
			revision: state.revisions.get(id) || '1',
			env: [], links: {}, key: '', catalogState: '', optionsJson: '{}',
		};
	}

	function providerRequired(id) {
		const provider = view(id);
		if (!provider) throw new Error(`provider not found: ${id}`);
		return provider;
	}

	async function unary(request) {
		if (request.service !== 'ais.v1.ProviderConfigService') throw new Error('unexpected service');
		const method = request.method;
		const input = decodeRpcMessage(method, false, request.payload);
		state.calls.push({ method, input: clone(input) });
		try {
			if (state.failMethod === method) throw new Error(state.failMessage);
			let output = {};
			if (method === 'GetGlobalConfigJson') {
				output = { configJson: JSON.stringify(state.config) };
			} else if (method === 'PatchGlobalConfigJson') {
				state.config = merge(state.config, JSON.parse(input.patchJson));
			} else if (method === 'ListProviders') {
				output = { providers: Object.keys(state.config.provider).map(view).filter(Boolean) };
			} else if (method === 'GetProvider') {
				output = { provider: providerRequired(input.providerId) };
			} else if (method === 'CreateProvider') {
				if (state.config.provider[input.providerId]) throw new Error('provider already exists');
				if (!input.models.length) throw new Error('at least one model required');
				state.config.provider[input.providerId] = {
					name: input.name,
					authType: input.authType,
					options: { baseURL: input.baseUrl },
					models: Object.fromEntries(input.models.map((model) => [model.modelId, {
						name: model.name,
						limit: { context: Number(model.contextLimit), output: Number(model.outputLimit) },
					}])),
				};
				if (input.apiKey) state.credentials.set(input.providerId, input.apiKey);
				bump(input.providerId);
				output = { provider: providerRequired(input.providerId) };
			} else if (method === 'UpdateProvider') {
				const current = providerRequired(input.providerId);
				if (current.revision !== input.expectedRevision) throw new Error('revision conflict');
				const provider = state.config.provider[input.providerId];
				provider.name = input.name;
				provider.authType = input.authType;
				provider.options = { ...(provider.options || {}), baseURL: input.baseUrl };
				bump(input.providerId);
				output = { provider: providerRequired(input.providerId) };
			} else if (method === 'UpsertModel') {
				const current = providerRequired(input.providerId);
				if (current.revision !== input.expectedRevision) throw new Error('revision conflict');
				const provider = state.config.provider[input.providerId];
				provider.models = provider.models || {};
				provider.models[input.modelId] = {
					...(provider.models[input.modelId] || {}),
					name: input.name,
					limit: { context: Number(input.contextLimit), output: Number(input.outputLimit) },
				};
				bump(input.providerId);
				output = { provider: providerRequired(input.providerId) };
			} else if (method === 'DeleteModel') {
				const current = providerRequired(input.providerId);
				if (current.revision !== input.expectedRevision) throw new Error('revision conflict');
				if (current.models.length <= 1) throw new Error('cannot delete last model');
				delete state.config.provider[input.providerId].models[input.modelId];
				bump(input.providerId);
				output = { provider: providerRequired(input.providerId) };
			} else if (method === 'SetProviderCredential') {
				const current = providerRequired(input.providerId);
				if (current.revision !== input.expectedRevision) throw new Error('revision conflict');
				state.credentials.set(input.providerId, input.key);
				bump(input.providerId);
				output = { provider: providerRequired(input.providerId) };
			} else if (method === 'ClearProviderCredential') {
				const current = providerRequired(input.providerId);
				if (current.revision !== input.expectedRevision) throw new Error('revision conflict');
				state.credentials.delete(input.providerId);
				bump(input.providerId);
				output = { provider: providerRequired(input.providerId) };
			} else if (method === 'SetProviderEnabled') {
				const current = providerRequired(input.providerId);
				if (current.revision !== input.expectedRevision) throw new Error('revision conflict');
				state.config.provider[input.providerId].disabled = !input.enabled;
				bump(input.providerId);
				output = { provider: providerRequired(input.providerId) };
			} else if (method === 'TestProviderModel') {
				const test = JSON.parse(input.requestJson);
				const response = await fetch(test.provider.options.baseURL.replace(/\/+$/, '') + '/chat/completions', {
					method: 'POST',
					headers: { 'content-type': 'application/json', authorization: `Bearer ${test.auth.key}` },
					body: JSON.stringify({ model: test.model.id, messages: [{ role: 'user', content: 'ping' }] }),
				});
				const body = await response.json();
				output = { responseJson: JSON.stringify({ ok: response.ok, status: response.status, body }) };
			} else if (method === 'DeleteProvider') {
				const current = providerRequired(input.providerId);
				if (current.revision !== input.expectedRevision) throw new Error('revision conflict');
				delete state.config.provider[input.providerId];
				state.credentials.delete(input.providerId);
				state.revisions.delete(input.providerId);
				output = {};
			} else {
				throw new Error(`unsupported fake method ${method}`);
			}
			return { ok: true, payload: encodeRpcResponse(method, output) };
		} catch (error) {
			return { ok: false, error: { message: String(error.message || error) } };
		}
	}

	const window = {
		electronAPI: {
			aisTransport: { unary, unaryCancel: async () => {} },
			owner: { getState: async () => ({ state: state.ownerState }) },
			persistStore: {
				getItem: async (key) => key === HOME_KEY ? state.homeRaw : null,
				setItem: async (key, value) => { if (key === HOME_KEY) state.homeRaw = String(value); },
			},
			providerCredential: {
				read: async (id) => ({ success: true, key: state.credentials.get(id) || '' }),
			},
		},
		location: { reload: () => {} },
	};
	const session = {
		cdp: {
			evaluateLong: async (script) => {
				const run = new Function('window', `return ${script}`);
				return run(window);
			},
		},
		close: () => { state.closed = true; },
	};
	return {
		state, session, unary,
		call: (method, request) => unary({
			service: 'ais.v1.ProviderConfigService', method,
			payload: encodeRpcRequest(method, request),
		}),
		home: () => state.homeRaw ? JSON.parse(state.homeRaw) : null,
	};
}

function baseConfig() {
	return {
		theme: 'dark',
		provider: {
			'custom-user': {
				name: 'User provider',
				options: { baseURL: 'https://user.invalid/v1', apiKey: 'other-provider-secret' },
				models: { 'user-model': { name: 'User model', limit: { context: 1234, output: 123 } } },
				unknownProviderField: { keep: true },
			},
		},
		mcp: { local: { enabled: true } },
		unknownTopLevel: { keep: [1, 2, 3] },
	};
}

function baseHome() {
	return JSON.stringify({
		state: {
			homeSelectedModel: { providerID: 'custom-user', modelID: 'user-model' },
			selectedAgent: 'agent-user',
			unknownState: { keep: true },
		},
		version: 3,
		unknownDocumentField: 'keep',
	});
}

function makeHarness(t, options = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-teleagent-test-'));
	defer(() => fs.rmSync(dir, { recursive: true, force: true }));
	const client = {
		id: 'teleagent',
		teleagentBackupFile: path.join(dir, 'teleagent-backup.json'),
		teleagentStateFile: path.join(dir, 'teleagent-state.json'),
	};
	const native = createNative({ config: options.config || baseConfig(), homeRaw: options.homeRaw || baseHome(), credentials: options.credentials });
	return { dir, client, native, logs: [], log: (line) => undefined };
}

function cfg(overrides = {}) {
	return {
		apiBase: 'http://127.0.0.1:18123/v1',
		apiKey: 'ccb-test-key-not-a-real-credential',
		models: ['model-a', 'model-b'],
		defaultModel: 'model-b',
		...overrides,
	};
}

function readState(client) {
	return JSON.parse(fs.readFileSync(client.teleagentStateFile, 'utf8'));
}

function readBackup(client) {
	const envelope = JSON.parse(fs.readFileSync(client.teleagentBackupFile, 'utf8'));
	return JSON.parse(fakeSafeStorage.decryptString(Buffer.from(envelope.data, 'base64')));
}

beforeEach(() => setTeleAgentSafeStorage(fakeSafeStorage));
afterEach(async () => {
	setTeleAgentSafeStorage(null);
	setTeleAgentSessionFactory(null);
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('TeleAgent 原生 AIS 协议与安装识别', () => {
	it('按真实字段编码供应商与模型限制，页面桥接脚本可执行', () => {
		const payload = encodeRpcRequest('CreateProvider', {
			providerId: PROVIDER_ID, name: 'CCB', baseUrl: 'http://127.0.0.1/v1', authType: 2,
			apiKey: 'protocol-test-only', models: [createModelPayload('model-a')],
		});
		const decoded = decodeRpcMessage('CreateProvider', false, payload);
		expect(decoded.providerId).toBe('custom-ccb');
		expect(decoded.authType).toBe(2);
		expect(decoded.models[0]).toMatchObject({ modelId: 'model-a', contextLimit: CONTEXT_LIMIT, outputLimit: OUTPUT_LIMIT });
		const script = buildRpcScript('ListProviders', encodeRpcRequest('ListProviders', {}));
		expect(() => new Function('window', `return ${script}`)).not.toThrow();
	});

	it('AIS 调用前要求账号已激活，待登录时明确停止', async (t) => {
		const h = makeHarness(t);
		await expect(waitForOwner(h.native.session, 20)).resolves.toBeUndefined();
		h.native.state.ownerState = 'OWNER_PENDING_AUTH';
		await expect(waitForOwner(h.native.session, 20)).rejects.toThrow('请先登录 TeleAgent');
		expect(h.native.state.calls).toHaveLength(0);
	});

	it('启动时的待认证状态会等待恢复，而不是立即停止', async (t) => {
		const h = makeHarness(t);
		h.native.state.ownerState = 'OWNER_PENDING_AUTH';
		setTimeout(() => { h.native.state.ownerState = 'OWNER_ACTIVE'; }, 30);
		await expect(waitForOwner(h.native.session, 500)).resolves.toBeUndefined();
		expect(h.native.state.calls).toHaveLength(0);
	});

	it('页面目标替换后通过重连回调恢复账号读取', async (t) => {
		const h = makeHarness(t);
		const evaluate = h.native.session.cdp.evaluateLong;
		let first = true;
		let reattached = 0;
		h.native.session.cdp.evaluateLong = async (script) => {
			if (first && script.includes('api.owner.getState')) {
				first = false;
				throw new Error('page target was replaced');
			}
			return evaluate(script);
		};
		await expect(waitForOwner(h.native.session, 500, async () => { reattached++; })).resolves.toBeUndefined();
		expect(reattached).toBe(1);
	});

	it('只认可带桌面 resources/app.asar 的 TeleAgent.exe，排除 runtime 同名程序', (t) => {
		const client = getClient('teleagent');
		expect(client).toMatchObject({ writer: 'teleagent', exeNames: ['TeleAgent.exe'], exeRequiredSibling: path.join('resources', 'app.asar') });
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-teleagent-detect-'));
		defer(() => fs.rmSync(dir, { recursive: true, force: true }));
		const desktop = path.join(dir, 'desktop');
		const runtime = path.join(dir, 'runtime', 'bin');
		fs.mkdirSync(path.join(desktop, 'resources'), { recursive: true });
		fs.mkdirSync(runtime, { recursive: true });
		fs.writeFileSync(path.join(desktop, 'TeleAgent.exe'), 'test');
		fs.writeFileSync(path.join(desktop, 'resources', 'app.asar'), 'test');
		fs.writeFileSync(path.join(runtime, 'TeleAgent.exe'), 'test');
		expect(validateCustomPath(client, desktop).exe).toBe(path.join(desktop, 'TeleAgent.exe'));
		expect(validateCustomPath(client, runtime).exe).toBeNull();
	});
});

describe('TeleAgent 一键配置与精确恢复', () => {
	it('创建 CCB 供应商、文本模型和默认模型，备份不包含其他供应商或明文密钥', async (t) => {
		const h = makeHarness(t);
		const originalOther = clone(h.native.state.config.provider['custom-user']);
		const result = await applyTeleAgentSession(h.native.session, cfg(), h.log, h.client);
		expect(result).toMatchObject({ ok: true, models: 2, defaultModel: 'model-b' });
		const provider = h.native.state.config.provider[PROVIDER_ID];
		expect(provider.name).toBe('CCB');
		expect(provider.options.baseURL).toBe(cfg().apiBase);
		expect(Object.keys(provider.models)).toEqual(['model-a', 'model-b']);
		expect(provider.models['model-b']).toMatchObject({
			limit: { context: CONTEXT_LIMIT, output: OUTPUT_LIMIT },
		});
		expect(provider.models['model-b']).not.toHaveProperty('attachment');
		expect(provider.models['model-b']).not.toHaveProperty('modalities');
		expect(provider.models['model-b'].capabilities.input).toMatchObject({ text: true, image: false, audio: false });
		expect(h.native.state.config.provider['custom-user']).toEqual(originalOther);
		expect(h.native.state.config.mcp).toEqual({ local: { enabled: true } });
		expect(h.native.home()).toMatchObject({
			state: {
				homeSelectedModel: { providerID: PROVIDER_ID, modelID: 'model-b' },
				selectedAgent: 'agent-user', unknownState: { keep: true },
			},
			version: 3, unknownDocumentField: 'keep',
		});
		const encrypted = fs.readFileSync(h.client.teleagentBackupFile, 'utf8');
		expect(encrypted).not.toContain(cfg().apiKey);
		expect(encrypted).not.toContain('other-provider-secret');
		const backup = readBackup(h.client);
		expect(backup).toMatchObject({ providerExisted: false, providerConfig: null, credential: null });
		expect(JSON.stringify(backup)).not.toContain('other-provider-secret');
		expect(readState(h.client)).toMatchObject({ active: true, modelIds: ['model-a', 'model-b'] });
	});

	it('重复配置只移除上轮 CCB 模型，保留用户后加模型及未知字段，首次备份不覆盖', async (t) => {
		const h = makeHarness(t);
		await applyTeleAgentSession(h.native.session, cfg(), h.log, h.client);
		const firstBackup = fs.readFileSync(h.client.teleagentBackupFile, 'utf8');
		let provider = h.native.state.config.provider[PROVIDER_ID];
		provider.options.keepUserOption = { enabled: true };
		let revision = readState(h.client).revision;
		const added = await h.native.call('UpsertModel', {
			providerId: PROVIDER_ID, modelId: 'user-added', name: 'User added',
			contextLimit: 4096, outputLimit: 512, expectedRevision: revision,
		});
		expect(added.ok).toBe(true);
		h.native.state.config.provider[PROVIDER_ID].models['user-added'].userField = 'keep';
		await applyTeleAgentSession(h.native.session, cfg({ models: ['model-b', 'model-c'], defaultModel: 'model-c' }), h.log, h.client);
		provider = h.native.state.config.provider[PROVIDER_ID];
		expect(Object.keys(provider.models).sort()).toEqual(['model-b', 'model-c', 'user-added']);
		expect(provider.models['user-added']).toMatchObject({ userField: 'keep', limit: { context: 4096, output: 512 } });
		expect(provider.options.keepUserOption).toEqual({ enabled: true });
		expect(fs.readFileSync(h.client.teleagentBackupFile, 'utf8')).toBe(firstBackup);
		expect(h.native.home().state.homeSelectedModel).toEqual({ providerID: PROVIDER_ID, modelID: 'model-c' });
		expect(h.native.home().state.selectedAgent).toBe('agent-user');
	});

	it('写入中途失败会恢复原供应商、凭据和首页选择，并脱敏错误', async (t) => {
		const config = baseConfig();
		config.provider[PROVIDER_ID] = {
			name: 'CCB', authType: 2,
			options: { baseURL: 'https://old.invalid/v1', userOption: 1 },
			models: { 'old-model': { name: 'Old', limit: { context: 1000, output: 100 }, userField: true } },
		};
		const h = makeHarness(t, { config, credentials: { [PROVIDER_ID]: 'old-secret-not-real' } });
		h.native.state.revisions.set(PROVIDER_ID, '7');
		const originalConfig = clone(h.native.state.config);
		const originalHome = h.native.state.homeRaw;
		h.native.state.failMethod = 'UpsertModel';
		h.native.state.failMessage = `failed while using ${cfg().apiKey}`;
		let failure;
		try { await applyTeleAgentSession(h.native.session, cfg(), h.log, h.client); }
		catch (error) { failure = error; }
		expect(failure).toBeTruthy();
		expect(failure.message).toContain('本轮改动已恢复');
		expect(failure.message).toContain('[已隐藏]');
		expect(failure.message).not.toContain(cfg().apiKey);
		expect(h.native.state.config).toEqual(originalConfig);
		expect(h.native.state.homeRaw).toBe(originalHome);
		expect(h.native.state.credentials.get(PROVIDER_ID)).toBe('old-secret-not-real');
		expect(readState(h.client).active).toBe(false);
	});

	it('回滚首次创建的供应商并恢复首页原选择，可再次配置且备份仍保留', async (t) => {
		const h = makeHarness(t);
		const originalConfig = clone(h.native.state.config);
		const originalHome = h.native.state.homeRaw;
		await applyTeleAgentSession(h.native.session, cfg(), h.log, h.client);
		await rollbackTeleAgentSession(h.native.session, h.log, h.client);
		expect(h.native.state.config).toEqual(originalConfig);
		expect(h.native.state.homeRaw).toBe(originalHome);
		expect(h.native.state.credentials.has(PROVIDER_ID)).toBe(false);
		expect(fs.existsSync(h.client.teleagentBackupFile)).toBe(true);
		expect(readState(h.client)).toMatchObject({ active: false, modelIds: [], revision: '' });
		await applyTeleAgentSession(h.native.session, cfg({ models: ['model-c'], defaultModel: 'model-c' }), h.log, h.client);
		expect(Object.keys(h.native.state.config.provider[PROVIDER_ID].models)).toEqual(['model-c']);
	});

	it('回滚首次接管的已有 CCB 供应商时恢复原始模型与凭据', async (t) => {
		const config = baseConfig();
		config.provider[PROVIDER_ID] = {
			name: 'CCB', authType: 2, options: { baseURL: 'https://old.invalid/v1', custom: 'keep' },
			models: { 'old-model': { name: 'Old', limit: { context: 1000, output: 100 }, unknown: true } },
		};
		const h = makeHarness(t, { config, credentials: { [PROVIDER_ID]: 'old-secret-not-real' } });
		const originalConfig = clone(config);
		await applyTeleAgentSession(h.native.session, cfg(), h.log, h.client);
		await rollbackTeleAgentSession(h.native.session, h.log, h.client);
		expect(h.native.state.config).toEqual(originalConfig);
		expect(h.native.state.credentials.get(PROVIDER_ID)).toBe('old-secret-not-real');
	});

	it('后续 revision 变化会阻止回滚；重新配置后也不删除用户后加模型', async (t) => {
		const h = makeHarness(t);
		await applyTeleAgentSession(h.native.session, cfg(), h.log, h.client);
		const revision = readState(h.client).revision;
		await h.native.call('UpsertModel', {
			providerId: PROVIDER_ID, modelId: 'user-added', name: 'User added',
			contextLimit: 4096, outputLimit: 512, expectedRevision: revision,
		});
		await expect(rollbackTeleAgentSession(h.native.session, h.log, h.client)).rejects.toThrow('已被修改');
		expect(h.native.state.config.provider[PROVIDER_ID].models['user-added']).toBeTruthy();
		await applyTeleAgentSession(h.native.session, cfg(), h.log, h.client);
		await expect(rollbackTeleAgentSession(h.native.session, h.log, h.client)).rejects.toThrow('用户后加的模型');
		expect(h.native.state.config.provider[PROVIDER_ID].models['user-added']).toBeTruthy();
	});

	it('同 ID 的非 CCB 供应商发生冲突时不备份、不写配置', async (t) => {
		const config = baseConfig();
		config.provider[PROVIDER_ID] = { name: 'Not CCB', models: { mine: {} } };
		const h = makeHarness(t, { config });
		const before = clone(h.native.state.config);
		await expect(applyTeleAgentSession(h.native.session, cfg(), h.log, h.client)).rejects.toThrow('不属于 CCB');
		expect(h.native.state.config).toEqual(before);
		expect(fs.existsSync(h.client.teleagentBackupFile)).toBe(false);
	});

	it('Windows 安全存储不可用时在任何写 RPC 前停止', async (t) => {
		const h = makeHarness(t);
		setTeleAgentSafeStorage(null);
		const before = clone(h.native.state.config);
		await expect(applyTeleAgentSession(h.native.session, cfg(), h.log, h.client)).rejects.toThrow('安全存储不可用');
		expect(h.native.state.config).toEqual(before);
		expect(h.native.state.calls.some((call) => ['CreateProvider', 'UpdateProvider', 'UpsertModel', 'PatchGlobalConfigJson'].includes(call.method))).toBe(false);
	});

	it('writer 使用注入会话、返回保持运行并关闭调试管道', async (t) => {
		const h = makeHarness(t);
		setTeleAgentSessionFactory(async () => h.native.session);
		const result = await writeTeleAgent(cfg(), h.log, h.client, {});
		expect(result.keepRunning).toBe(true);
		expect(h.native.state.closed).toBe(true);
	});

	it('接入批量 applyConfig / rollbackConfig 分发，不经过通用文件写入或进程守卫', async (t) => {
		const h = makeHarness(t);
		const registered = getClient('teleagent');
		const original = {
			teleagentBackupFile: registered.teleagentBackupFile,
			teleagentStateFile: registered.teleagentStateFile,
		};
		Object.assign(registered, {
			teleagentBackupFile: h.client.teleagentBackupFile,
			teleagentStateFile: h.client.teleagentStateFile,
		});
		defer(() => Object.assign(registered, original));
		setTeleAgentSessionFactory(async () => h.native.session);
		const applied = await writers.applyConfig('teleagent', cfg(), {});
		expect(applied).toMatchObject({ ok: true, keepRunning: true, models: 2, defaultModel: 'model-b' });
		expect(h.native.state.config.provider[PROVIDER_ID].name).toBe('CCB');
		const rolledBack = await writers.rollbackConfig('teleagent', {});
		expect(rolledBack).toMatchObject({ ok: true, keepRunning: true });
		expect(h.native.state.config.provider[PROVIDER_ID]).toBeUndefined();
	});
});

describe('TeleAgent 本地 mock 对话闭环', () => {
	it('使用 AIS 写入的地址、凭据和首页默认模型完成本地 OpenAI 对话，不访问真实服务', async (t) => {
		let received = null;
		const server = http.createServer(async (req, res) => {
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			received = { url: req.url, authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({
				id: 'chatcmpl-local', object: 'chat.completion', created: 0, model: received.body.model,
				choices: [{ index: 0, message: { role: 'assistant', content: 'local mock ok' }, finish_reason: 'stop' }],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			}));
		});
		await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
		defer(() => new Promise((resolve) => server.close(resolve)));
		const address = server.address();
		const h = makeHarness(t);
		const localCfg = cfg({ apiBase: `http://127.0.0.1:${address.port}/v1`, models: ['local-model'], defaultModel: 'local-model' });
		await applyTeleAgentSession(h.native.session, localCfg, h.log, h.client);
		const selected = h.native.home().state.homeSelectedModel;
		const key = h.native.state.credentials.get(selected.providerID);
		const result = await teleagent.callRpc(h.native.session, 'TestProviderModel', {
			requestJson: JSON.stringify({
				providerID: selected.providerID,
				behavior: 'openaiCompatibleCustom',
				provider: {
					name: 'CCB', npm: '@ai-sdk/openai-compatible',
					options: { baseURL: localCfg.apiBase },
				},
				auth: { type: 'api', key },
				model: {
					id: selected.modelID, name: selected.modelID,
					limit: { context: CONTEXT_LIMIT, output: OUTPUT_LIMIT },
					capabilities: teleagent.textCapabilities().capabilities,
				},
			}),
		});
		const testResult = JSON.parse(result.responseJson);
		expect(testResult).toMatchObject({ ok: true, status: 200, body: { choices: [{ message: { content: 'local mock ok' } }] } });
		expect(received).toMatchObject({
			url: '/v1/chat/completions', authorization: `Bearer ${localCfg.apiKey}`,
			body: { model: 'local-model', messages: [{ role: 'user', content: 'ping' }] },
		});
	});
});
