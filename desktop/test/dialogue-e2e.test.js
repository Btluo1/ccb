import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

/* 对话链路端到端测试（「一键配置」的最终验收）：
 *
 * 一键配置写入的不是「文件长这样」而是「客户端拿着这份文件能完成一次对话」。
 * /v1/* 由中转站 codeb（另一项目）负责，本仓库无法起真实链路，因此这里起一个
 * OpenAI 兼容的本地 mock 中转站，按下述闭环逐写入器验收：
 *
 *   applyConfig（写入临时目录）
 *     → 按「客户端自己读配置的方式」读回服务端点 + API Key + 默认模型
 *     → GET  /v1/models          （客户端启动拉模型列表）
 *     → POST /v1/chat/completions（真实发起一次对话；Codex 桌面版按新版 core 走 Responses API → /v1/responses）
 *     → 断言鉴权、模型、回复全部正确
 *
 * 覆盖全部 23 个文件型/策略型写入器（traeui / marvis / teleagent / ima 系除外：它们必须驱动真实客户端
 * 及其官方界面或本机服务，且要求客户端账号已登录，无法离线自动化——可离线部分分别由专测覆盖）。
 * qoder 写入器（Qoder IDE 国际版/中国版）此前没有任何端到端覆盖，在此一并补齐。
 */

const require = createRequire(import.meta.url);
const writers = require('../electron/lib/writers');
const { applyConfig, setKimiSafeStorage, setAutoClaw2SafeStorage } = writers;
const { CLIENTS } = require('../electron/lib/clients');
const { setAgentStopper, JIMENG_PREFERRED_MODEL_ID } = require('../electron/lib/jimengwriter');
const { setLoomyCrypto, readSecret: readLoomySecret, PROVIDER_ID: LOOMY_PROVIDER_ID } = require('../electron/lib/loomywriter');
const { setAgentStopper: setPerplexityAgentStopper } = require('../electron/lib/perplexitywriter');
const { setGatewayStopper: setKiroCrewGatewayStopper } = require('../electron/lib/kirocrewwriter');
const { setAgentResolver: setDevinAgentResolver, AGENT_ID: DEVIN_AGENT_ID, AGENT_NAME: DEVIN_AGENT_NAME } = require('../electron/lib/devinwriter');
const { parse: parseJsonc } = require('jsonc-parser');
const yaml = require('js-yaml');
const vscdb = require('../electron/lib/vscdb');
const claudeproxy = require('../electron/lib/claudeproxy');

/* 临时目录与 roundtrip.test.js 隔离：vitest 并行跑多个测试文件时，
 * 共用目录会被彼此的 cleanTmp 误删（曾导致 ENOENT 假失败） */
const TMP = path.join(os.homedir(), '.ccb-test-tmp-e2e');
const TMP_APP = path.join(
	process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'),
	'.ccb-test-tmp-e2e'
);

const KIMI_REAL_APP = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'kimi-desktop');
const KIMI_REAL_STORAGE = path.join(KIMI_REAL_APP, 'daimon-storage.json');
const KIMI_REAL_FILES = [KIMI_REAL_STORAGE, path.join(KIMI_REAL_APP, 'bridge-store', 'token-store.json')];
try {
	const shareDir = JSON.parse(fs.readFileSync(KIMI_REAL_STORAGE, 'utf8')).shareDir;
	if (typeof shareDir === 'string' && path.isAbsolute(shareDir)) {
		KIMI_REAL_FILES.push(path.join(shareDir, 'daimon', 'byok-providers.json'));
		KIMI_REAL_FILES.push(path.join(shareDir, 'daimon', 'config.json'));
	}
} catch {}

const AUTOCLAW2_REAL_APP = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'AutoClaw-official');
const AUTOCLAW2_REAL_FILES = [];
try {
	const pointer = JSON.parse(fs.readFileSync(path.join(AUTOCLAW2_REAL_APP, 'device', 'active-product-account.json'), 'utf8'));
	if (/^[0-9a-f]{64}$/.test(pointer.accountKey || '')) {
		const runtime = path.join(AUTOCLAW2_REAL_APP, 'accounts', pointer.accountKey, 'runtime');
		AUTOCLAW2_REAL_FILES.push(path.join(runtime, 'runtime.sqlite'), path.join(runtime, 'credentials.enc'));
	}
} catch {}

const CURSOR_BLOB_KEY =
	'src.vs.platform.reactivestorage.browser.reactiveStorageServiceImpl.persistentStorage.applicationUser';

/* ---------- 本地 mock 中转站（OpenAI 兼容） ---------- */

const REPLY = '你好，这是 CCB 对话链路测试回复。';
let server;
let port;
let relayRequests = [];
/* mock 中转站的模型目录：每个用例按自己的 cfg 设定（即梦只写精选清单里的模型，目录随之变化） */
let relayModels = ['glm-5.3', 'kimi-k2'];

function startRelay() {
	return new Promise((resolve) => {
		server = http.createServer((req, res) => {
			const chunks = [];
			req.on('data', (c) => chunks.push(c));
			req.on('end', () => {
				const body = Buffer.concat(chunks).toString('utf8');
				relayRequests.push({
					method: req.method,
					path: req.url,
					auth: req.headers.authorization || '',
					anthropicVersion: req.headers['anthropic-version'] || '',
					body: body ? JSON.parse(body) : null,
				});
				const send = (status, payload) => {
					res.writeHead(status, { 'content-type': 'application/json' });
					res.end(JSON.stringify(payload));
				};
				if (req.method === 'GET' && req.url === '/v1/models') {
					send(200, { data: relayModels.map((id) => ({ id })) });
				} else if (req.method === 'POST' && req.url === '/v1/chat/completions') {
					send(200, {
						id: 'chatcmpl-ccb-e2e',
						object: 'chat.completion',
						choices: [
							{ index: 0, message: { role: 'assistant', content: REPLY }, finish_reason: 'stop' },
						],
						usage: { prompt_tokens: 12, completion_tokens: 9, total_tokens: 21 },
					});
				} else if (req.method === 'POST' && req.url === '/v1/messages') {
					send(200, {
						id: 'msg-ccb-anthropic-e2e', type: 'message', role: 'assistant',
						content: [{ type: 'text', text: REPLY }], stop_reason: 'end_turn',
						usage: { input_tokens: 12, output_tokens: 9 },
					});
				} else if (req.method === 'POST' && req.url === '/v1/responses') {
					/* Codex 桌面版按新版 core 走 Responses API（wire_api = "responses"）：最小可用形状 */
					send(200, {
						id: 'resp-ccb-e2e',
						object: 'response',
						status: 'completed',
						output: [
							{
								id: 'msg-ccb-e2e',
								type: 'message',
								role: 'assistant',
								status: 'completed',
								content: [{ type: 'output_text', text: REPLY, annotations: [] }],
							},
						],
						usage: { input_tokens: 12, output_tokens: 9, total_tokens: 21 },
					});
				} else {
					send(404, { error: { message: 'Not Found' } });
				}
			});
		});
		server.listen(0, '127.0.0.1', () => {
			port = server.address().port;
			resolve();
		});
	});
}

beforeAll(startRelay);
afterAll(() => new Promise((r) => server.close(r)));

/* ---------- 测试基础设施（与 roundtrip.test.js 同模式） ---------- */

function cleanTmp() {
	fs.rmSync(TMP, { recursive: true, force: true });
	fs.rmSync(TMP_APP, { recursive: true, force: true });
}

function patchClient(id, patch) {
	const c = CLIENTS.find((x) => x.id === id);
	const before = { ...c };
	Object.assign(c, { exeNames: ['ccb-test-no-such-client.exe'] }, patch);
	return () => Object.assign(c, before);
}

/* 安全护栏：用户真实客户端配置在测试期间必须保持不变 */
const REAL_FILES = [
	...KIMI_REAL_FILES,
	...AUTOCLAW2_REAL_FILES,
	path.join(os.homedir(), '.zcode', 'v2', 'config.json'),
	path.join(os.homedir(), '.zcode', 'cli', 'config.json'),
	path.join(os.homedir(), '.qoder', 'settings.json'),
	path.join(os.homedir(), '.qoder-cn', 'settings.json'),
	path.join(os.homedir(), '.qoderworkcn', '.models', 'default'),
	path.join(os.homedir(), '.qwenworkcn', '.models', 'default'),
	path.join(os.homedir(), '.openclaw-autoclaw', 'openclaw.json'),
	path.join(os.homedir(), '.openclaw-autoclaw', 'openclaw.runtime.json'),
	path.join(os.homedir(), '.easyclaw', 'easyclaw.json'),
	path.join(os.homedir(), '.easyclaw', 'easyclaw.json.ccb.bak'),
	path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'AutoClaw', 'settings.json'),
	path.join(os.homedir(), '.codebuddy', 'models.json'),
	path.join(os.homedir(), '.codebuddy', 'settings.json'),
	path.join(os.homedir(), '.workbuddy', 'models.json'),
	path.join(os.homedir(), '.workbuddy-ai', 'models.json'),
	path.join(os.homedir(), '.cline', 'data', 'settings', 'providers.json'),
	path.join(os.homedir(), '.config', 'opencode', 'opencode.json'),
	path.join(os.homedir(), '.config', 'opencode', 'opencode.jsonc'),
	path.join(os.homedir(), '.codex', 'config.toml'),
	path.join(os.homedir(), '.ccb', 'codex-apply.json'),
	path.join(os.homedir(), '.ccb', 'claude-code-policy-backup.json'),
	path.join(os.homedir(), '.ccb', 'teleagent-backup.json'),
	path.join(os.homedir(), '.ccb', 'teleagent-state.json'),
	path.join(os.homedir(), '.ccb', 'ima-backup.json'),
	path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'LobsterAI', 'lobsterai.sqlite'),
	path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'LobsterAI', 'lobsterai.sqlite.ccb.bak'),
	path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'AionClaw', 'aionclaw.sqlite'),
	path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'AionClaw', 'aionclaw.sqlite.ccb.bak'),
	/* 即梦：写入器默认落在真实运行目录，用例里必须走 jimengModelsFile 覆盖 */
	path.join(os.homedir(), '.dreamina_agent', 'models.local.json'),
	path.join(os.homedir(), '.dreamina_agent', 'models.local.json.bak'),
	path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'dreamina-desktop', 'agent-home', 'models.local.json'),
	path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'dreamina-desktop', 'agent-home', 'models.local.json.bak'),
	/* Loomy：写入器默认落在 ~/.loomy，用例里必须走 homeDir 覆盖 */
	path.join(os.homedir(), '.loomy', 'config.json'),
	path.join(os.homedir(), '.loomy', 'config.json.bak'),
	path.join(os.homedir(), '.loomy', 'config.last-good.json'),
	path.join(os.homedir(), '.loomy', 'secrets', 'provider-custom-ccb.enc'),
	path.join(os.homedir(), '.loomy', 'secrets', 'provider-custom-ccb.enc.bak'),
	/* Perplexity：写入器默认落在 ~/.perplexity/profiles/<profile>/，用例里必须走 perplexitySettingsFile 覆盖 */
	path.join(os.homedir(), '.perplexity', 'profiles', 'default', 'runtime-app-settings.json'),
	path.join(os.homedir(), '.perplexity', 'profiles', 'default', 'runtime-app-settings.json.bak'),
	/* KiroCrew：写入器默认落在 ~/.kiro/crew/config.json，用例里必须走 kirocrewConfigFile 覆盖 */
	path.join(os.homedir(), '.kiro', 'crew', 'config.json'),
	path.join(os.homedir(), '.kiro', 'crew', 'config.json.bak'),
	path.join(os.homedir(), '.ccb', 'kirocrew-codex-apply.json'),
	/* Devin：本地 ACP 注册表落在 %APPDATA%\Code\User\acp\（当前构建 product.json 无 edition），
	 * 用例里必须走 devinRegistryFile 覆盖；Codex 侧走 codexHomeDir / codexApplyFile 覆盖 */
	path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Code', 'User', 'acp', 'registry.json'),
	path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Code', 'User', 'acp', 'registry.json.bak'),
	path.join(os.homedir(), '.ccb', 'devin-codex-apply.json'),
];

function realSnapshot() {
	return REAL_FILES.map((f) => {
		try {
			const s = fs.statSync(f);
			return `${f}:${s.size}:${s.mtimeMs}`;
		} catch {
			return `${f}:absent`;
		}
	}).join('|');
}

function cfg() {
	return {
		apiKey: 'sk-ccb-dialogue-e2e-key',
		apiBase: `http://127.0.0.1:${port}/v1`,
		anthropicBase: `http://127.0.0.1:${port}`,
		models: ['glm-5.3', 'kimi-k2'],
		defaultModel: 'glm-5.3',
	};
}

const CLAUDE_TEST_POLICY = 'HKCU\\CCB-E2E\\Policies\\Claude';
let claudePolicyValues = null;
let claudeProxyConfig = null;
let claudeProxyBase = null;

function installClaudeProxyFixture() {
	claudeProxyConfig = null;
	claudeProxyBase = null;
	writers.setClaudeCodeProxy({
		async begin(config) {
			const started = await claudeproxy.start({ port: 0, dataDir: TMP, config });
			if (!started.ok) throw new Error(started.error);
			claudeProxyConfig = config;
			claudeProxyBase = `http://127.0.0.1:${started.port}`;
			return {
				baseUrl: claudeProxyBase,
				commit() {},
				rollback() { claudeproxy.stop(); },
			};
		},
		async stop() { claudeproxy.stop(); },
	});
}

function installClaudeRegistryFixture() {
	claudePolicyValues = null;
	writers.setClaudeCodeRegistry({
		read(root) {
			if (root !== CLAUDE_TEST_POLICY || !claudePolicyValues) return null;
			return Object.fromEntries(Object.entries(claudePolicyValues).map(([name, value]) => [name, { ...value }]));
		},
		write(root, name, value) {
			expect(root).toBe(CLAUDE_TEST_POLICY);
			if (!claudePolicyValues) claudePolicyValues = {};
			claudePolicyValues[name] = { ...value };
		},
		delete(root, name) {
			expect(root).toBe(CLAUDE_TEST_POLICY);
			if (claudePolicyValues) delete claudePolicyValues[name];
		},
		remove(root) {
			expect(root).toBe(CLAUDE_TEST_POLICY);
			claudePolicyValues = null;
		},
	});
}

const fakeKimiStorage = {
	isEncryptionAvailable: () => true,
	encryptString: (value) => Buffer.from(`fake:${Buffer.from(String(value), 'utf8').toString('base64')}`),
	decryptString: (data) => {
		const text = Buffer.from(data).toString('utf8');
		if (!text.startsWith('fake:')) throw new Error('invalid fake ciphertext');
		return Buffer.from(text.slice(5), 'base64').toString('utf8');
	},
};

function kimiEnvelope(value) {
	return {
		encryption: 'safeStorage.v1',
		data: fakeKimiStorage.encryptString(JSON.stringify(value)).toString('base64'),
	};
}

/* Loomy 的凭据用客户端自己 userData 的 os_crypt 密钥加密（真实 DPAPI 往返由
 * loomywriter.test.js 的 win32 用例覆盖），端到端里换成可逆假密文 */
const fakeLoomyCodec = () => ({
	encryptString: (value) => Buffer.from(`fake-loomy:${String(value)}`, 'utf8'),
	decryptString: (data) => {
		const text = Buffer.from(data).toString('utf8');
		if (!text.startsWith('fake-loomy:')) throw new Error('invalid fake Loomy ciphertext');
		return text.slice('fake-loomy:'.length);
	},
});

/* 按客户端读取配置的方式读回凭据：endpoint（完整对话端点）+ apiKey + 默认模型 */
const READERS = {
	/* WorkBuddy：models.json 顶层数组，url 已是完整 /chat/completions 端点 */
	'wb-cn': () => {
		const arr = JSON.parse(fs.readFileSync(path.join(TMP, 'wb', 'models.json'), 'utf8'));
		return { endpoint: arr[0].url, apiKey: arr[0].apiKey, model: JSON.parse(
			fs.readFileSync(path.join(TMP, 'wb', 'settings.json'), 'utf8')
		).model };
	},
	/* CodeBuddy：models.json 对象形态 */
	'codebuddy-cn': () => {
		const data = JSON.parse(fs.readFileSync(path.join(TMP, 'codebuddy', 'models.json'), 'utf8'));
		const arr = Array.isArray(data) ? data : data.models;
		return { endpoint: arr[0].url, apiKey: arr[0].apiKey, model: JSON.parse(
			fs.readFileSync(path.join(TMP, 'codebuddy', 'settings.json'), 'utf8')
		).model };
	},
	/* Cline：providers.json 的 openai-compatible，baseUrl 已是 /v1 根地址 */
	cline: () => {
		const data = JSON.parse(fs.readFileSync(path.join(TMP, 'cline', 'data', 'settings', 'providers.json'), 'utf8'));
		expect(data.lastUsedProvider).toBe('openai-compatible');
		const settings = data.providers['openai-compatible'].settings;
		return { endpoint: settings.baseUrl + '/chat/completions', apiKey: settings.apiKey, model: settings.model };
	},
	/* LobsterAI：app_config.providers 的自定义供应商 + 主 Agent 模型引用 */
	lobsterai: () => {
		const db = new DatabaseSync(path.join(TMP_APP, 'lobsteraiapp', 'lobsterai.sqlite'), { readOnly: true });
		const config = JSON.parse(db.prepare("SELECT value FROM kv WHERE key = 'app_config'").get().value);
		const main = db.prepare("SELECT model FROM agents WHERE id = 'main'").get();
		db.close();
		const providerKey = config.model.defaultModelProvider;
		const provider = config.providers[providerKey];
		expect(provider).toMatchObject({ apiFormat: 'openai', openaiApiMode: 'chat-completions', enabled: true });
		expect(main.model).toBe(`${providerKey}/${config.model.defaultModel}`);
		return {
			endpoint: provider.baseUrl + '/chat/completions',
			apiKey: provider.apiKey,
			model: config.model.defaultModel,
		};
	},
	/* AionClaw：app_config.providers 的自定义供应商 + 全局默认模型；Agent 保持原值 */
	aionclaw: () => {
		const db = new DatabaseSync(path.join(TMP_APP, 'aionclawapp', 'aionclaw.sqlite'), { readOnly: true });
		const config = JSON.parse(db.prepare("SELECT value FROM kv WHERE key = 'app_config'").get().value);
		const main = db.prepare("SELECT model FROM agents WHERE id = 'main'").get();
		db.close();
		const providerKey = config.model.defaultModelProvider;
		const provider = config.providers[providerKey];
		expect(provider).toMatchObject({ apiFormat: 'openai', openaiApiMode: 'chat-completions', enabled: true });
		expect(main.model).toBe('custom_0/old');
		return {
			endpoint: provider.baseUrl + '/chat/completions',
			apiKey: provider.apiKey,
			model: config.model.defaultModel,
		};
	},
	/* OpenCode：json 后加载 jsonc；新版 settings 与旧版 options 均可提供凭据 */
	opencode: () => {
		let selected;
		let model;
		for (const name of ['opencode.json', 'opencode.jsonc']) {
			const file = path.join(TMP, 'opencode', name);
			if (!fs.existsSync(file)) continue;
			const data = parseJsonc(fs.readFileSync(file, 'utf8'));
			if (data.provider && data.provider.codeb) selected = data.provider.codeb;
			if (data.providers && data.providers.codeb) selected = data.providers.codeb;
			if (typeof data.model === 'string') model = data.model;
		}
		expect(model).toMatch(/^codeb\//);
		const settings = selected.settings || selected.options;
		return {
			endpoint: settings.baseURL + '/chat/completions',
			apiKey: settings.apiKey,
			model: model.replace(/^codeb\//, ''),
		};
	},
	/* Claude Desktop：注册表指向本地发现目录；默认项来自目录配置而非已删除的静态清单 */
	'claude-code': () => {
		expect(claudePolicyValues).toBeTruthy();
		expect(claudePolicyValues.inferenceProvider).toEqual({ type: 'REG_SZ', data: 'gateway' });
		expect(claudePolicyValues.inferenceCredentialKind).toEqual({ type: 'REG_SZ', data: 'static' });
		expect(claudePolicyValues.inferenceGatewayAuthScheme).toEqual({ type: 'REG_SZ', data: 'bearer' });
		expect(claudePolicyValues.inferenceModels).toBeUndefined();
		expect(claudePolicyValues.modelDiscoveryEnabled).toEqual({ type: 'REG_DWORD', data: '1' });
		expect(claudePolicyValues.inferenceGatewayBaseUrl.data).toBe(claudeProxyBase);
		return {
			endpoint: claudeProxyBase + '/v1/messages',
			apiKey: claudePolicyValues.inferenceGatewayApiKey.data,
			model: claudeProxyConfig.defaultModel,
		};
	},
	/* ZCode：v2/config.json 的 provider.ccb */
	zcode: () => {
		const p = JSON.parse(fs.readFileSync(path.join(TMP, 'zcode', 'v2', 'config.json'), 'utf8'))
			.provider.ccb.options;
		const cli = JSON.parse(fs.readFileSync(path.join(TMP, 'zcode', 'cli', 'config.json'), 'utf8'));
		return { endpoint: p.baseURL + '/chat/completions', apiKey: p.apiKey, model: cli.model.replace(/^ccb\//, '') };
	},
	/* Qoder IDE：settings.json 的 modelConfigs.customModels（此前无端到端覆盖） */
	'qoder-intl': () => {
		const m = JSON.parse(fs.readFileSync(path.join(TMP, 'qoder', 'settings.json'), 'utf8'))
			.modelConfigs.customModels.find((x) => x.key === 'ccb/glm-5.3');
		return { endpoint: m.baseURL + '/chat/completions', apiKey: m.apiKey, model: 'glm-5.3' };
	},
	/* Qoder CN 桌面版：与 Qoder IDE 共用写入函数，但入口独立，单独验证 */
	'qoder-app-cn': () => {
		const m = JSON.parse(fs.readFileSync(path.join(TMP, 'qappcn', 'settings.json'), 'utf8'))
			.modelConfigs.customModels.find((x) => x.key === 'ccb/glm-5.3');
		return { endpoint: m.baseURL + '/chat/completions', apiKey: m.apiKey, model: 'glm-5.3' };
	},
	/* QoderWork：agents.db 的 byok 行，url 已是完整端点，api_key 为 plainBase64 */
	'qoderwork-cn': () => {
		const db = new DatabaseSync(path.join(TMP_APP, 'qwapp', 'data', 'agents.db'), { readOnly: true });
		const row = db.prepare("SELECT url, encrypted_parameters FROM byok_custom_models WHERE key = 'ccb/glm-5.3'").get();
		db.close();
		return {
			endpoint: row.url,
			apiKey: Buffer.from(JSON.parse(row.encrypted_parameters).api_key.value, 'base64').toString('utf8'),
			model: 'glm-5.3',
		};
	},
	'qwenwork-cn': () => {
		const db = new DatabaseSync(path.join(TMP_APP, 'qwenapp', 'data', 'agents.db'), { readOnly: true });
		const row = db.prepare("SELECT url, encrypted_parameters FROM byok_custom_models WHERE key = 'ccb/glm-5.3'").get();
		db.close();
		return {
			endpoint: row.url,
			apiKey: Buffer.from(JSON.parse(row.encrypted_parameters).api_key.value, 'base64').toString('utf8'),
			model: 'glm-5.3',
		};
	},
	autoclaw: () => {
		const config = JSON.parse(fs.readFileSync(path.join(TMP, 'autoclaw', 'openclaw.json'), 'utf8'));
		const provider = config.models.providers.ccb;
		return {
			endpoint: provider.baseUrl + '/chat/completions',
			apiKey: provider.apiKey,
			model: config.agents.defaults.model.primary.replace(/^ccb\//, ''),
		};
	},
	easyclaw: () => {
		const config = JSON.parse(fs.readFileSync(path.join(TMP, 'easyclaw', 'easyclaw.json'), 'utf8'));
		const provider = config.models.providers.ccb;
		expect(config.models.providers.easyclaw.models[0].id).toBe('original-model');
		expect(provider.models.every((model) => model.api === 'openai-completions')).toBe(true);
		expect(config.agents.defaults.models['ccb/glm-5.3'].alias).toBe('glm-5.3');
		return {
			endpoint: provider.baseUrl + '/chat/completions',
			apiKey: provider.apiKey,
			model: config.agents.defaults.model.primary.replace(/^ccb\//, ''),
		};
	},
	autoclaw2: () => {
		const runtime = path.join(TMP_APP, 'autoclaw2app', 'accounts', 'cd'.repeat(32), 'runtime');
		const db = new DatabaseSync(path.join(runtime, 'runtime.sqlite'));
		const row = db.prepare("SELECT * FROM model_connections WHERE active = 1").get();
		db.close();
		const credentials = JSON.parse(fakeKimiStorage.decryptString(fs.readFileSync(path.join(runtime, 'credentials.enc'))));
		return {
			endpoint: row.base_url + '/chat/completions',
			apiKey: credentials[JSON.stringify([row.owner_id, row.connection_id, row.credential_version])],
			model: row.model,
		};
	},
	kimi: () => {
		const config = JSON.parse(fs.readFileSync(path.join(TMP, 'kimi-share', 'daimon', 'config.json'), 'utf8'));
		const selected = config.model.models[config.model.current];
		const provider = config.model.providers[selected.provider];
		return {
			endpoint: provider.baseUrl + '/chat/completions',
			apiKey: config.credentials[provider.credential].apiKey,
			model: selected.model,
		};
	},
	/* Cursor：state.vscdb 的 blob（openAIBaseUrl 须带 /v1）+ 明文 Key 位 */
	cursor: () => {
		const file = vscdb.stateDbPath(path.join(TMP_APP, 'cursorapp'));
		const blob = vscdb.readJson(file, CURSOR_BLOB_KEY);
		return {
			endpoint: blob.openAIBaseUrl + '/chat/completions',
			apiKey: vscdb.readItem(file, 'cursorAuth/openAIKey'),
			model: 'glm-5.3',
		};
	},
	/* Codex 桌面版：~/.codex/config.toml（顶层 model_provider/model + [model_providers.ccb]）。
	 * 按新版 codex core 的读法取值：wire_api = "responses" → base_url + /responses、
	 * experimental_bearer_token 作 Authorization（chat 已被移除，写 chat 的配置加载即失败）。 */
	codex: () => {
		const text = fs.readFileSync(path.join(TMP, 'codex', 'config.toml'), 'utf8');
		const pick = (key) => {
			const m = new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, 'm').exec(text);
			return m && m[1];
		};
		expect(text).toMatch(/^\s*model_provider\s*=\s*"ccb"\s*$/m);
		expect(text).toMatch(/^\s*wire_api\s*=\s*"responses"\s*$/m);
		return {
			endpoint: pick('base_url') + '/responses',
			apiKey: pick('experimental_bearer_token'),
			model: pick('model'),
		};
	},
	/* 即梦：本地 agent 的可编辑模型清单，键为 ccb-<模型名>，请求体里的 model 取 config.model_name。
	 * 条目不能带 transport（带了就走 modelhub 或整轮发不出请求，见 jimengwriter.js）；
	 * 用例只写首推模型，所以这里读的是它的条目。 */
	jimeng: () => {
		const data = JSON.parse(fs.readFileSync(path.join(TMP, 'jimeng', 'models.local.json'), 'utf8'));
		const entry = data.models[`ccb-${JIMENG_PREFERRED_MODEL_ID}`];
		expect(entry.kind).toBe('openai');
		expect(entry.config.transport).toBeUndefined();
		return {
			endpoint: entry.config.base_url + '/chat/completions',
			apiKey: entry.config.api_key,
			model: entry.config.model_name,
		};
	},
	/* Loomy：~/.loomy/config.json 的自定义服务商 + 两个选择字段（新对话取 lastChatModelSelection），
	 * 密钥在 ~/.loomy/secrets/<credentialRef>.enc（客户端自己 userData 的 os_crypt 密文）。 */
	loomy: () => {
		const root = path.join(TMP, 'loomy');
		const config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
		const provider = config.modelProviders.find((p) => p.id === LOOMY_PROVIDER_ID);
		expect(provider).toMatchObject({ name: 'CCB', protocol: 'openai-chat', credentialRef: LOOMY_PROVIDER_ID });
		expect(config.modelProviders.some((p) => p.id === 'provider-custom-user')).toBe(true);
		const selection = { providerId: LOOMY_PROVIDER_ID, modelId: 'glm-5.3' };
		expect(config.defaults.modelSelection).toEqual(selection);
		expect(config.defaults.lastChatModelSelection).toEqual(selection);
		return {
			endpoint: provider.baseUrl + '/chat/completions',
			apiKey: readLoomySecret(root),
			model: config.defaults.lastChatModelSelection.modelId,
		};
	},
	/* Perplexity：appserver 的 runtime-app-settings.json（扁平对象，四个 inference_* 键），
	 * 客户端按 Base URL + Bearer key 发标准 chat/completions。 */
	perplexity: () => {
		const data = JSON.parse(fs.readFileSync(path.join(TMP, 'perplexity', 'runtime-app-settings.json'), 'utf8'));
		expect(data.notifications_enabled).toBe(true);
		expect(data.inference_vision_enabled).toBe(false);
		return {
			endpoint: data.inference_base_url + '/chat/completions',
			apiKey: data.inference_api_key,
			model: data.inference_model,
		};
	},
	/* KiroCrew：网关配置 ~/.kiro/crew/config.json 只负责选 harness 与模型 id（agent.acp_backend =
	 * "codex"、agent.model），供应商与密钥完全由 codex-acp 适配器读的 ~/.codex/config.toml 决定，
	 * 所以凭据从 Codex 那份配置里读，对话协议与 Codex 桌面版一致（Responses API）。 */
	kirocrew: () => {
		const crew = JSON.parse(fs.readFileSync(path.join(TMP, 'kirocrew', 'config.json'), 'utf8'));
		expect(crew.agent.acp_backend).toBe('codex');
		expect(crew.agent.model).toBe('glm-5.3');
		expect(crew.agent.timeout).toBe(2);
		expect(crew.ui.themeAccent).toBe('#8e48ff');

		const text = fs.readFileSync(path.join(TMP, 'codex', 'config.toml'), 'utf8');
		const pick = (key) => {
			const m = new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, 'm').exec(text);
			return m && m[1];
		};
		expect(text).toMatch(/^\s*model_provider\s*=\s*"ccb"\s*$/m);
		expect(text).toMatch(/^\s*wire_api\s*=\s*"responses"\s*$/m);
		return {
			endpoint: pick('base_url') + '/responses',
			apiKey: pick('experimental_bearer_token'),
			model: pick('model'),
		};
	},
	/* Devin：本地 ACP 注册表只负责「拉起哪个 agent」（id 必须是免服务端开关的 devin-cli，
	 * 条目不能带 cognition.ai/bundled，否则会被强制换成内置 devin.exe 并要求登录 Devin 账号），
	 * 供应商 / 密钥 / 模型目录完全由 codex-acp 适配器读的 ~/.codex/config.toml 决定。 */
	devin: () => {
		const registry = parseJsonc(fs.readFileSync(path.join(TMP, 'devin', 'registry.json'), 'utf8'));
		const mine = registry.agents.filter((a) => a.id === DEVIN_AGENT_ID);
		expect(mine).toHaveLength(1);
		expect(mine[0].name).toBe(DEVIN_AGENT_NAME);
		expect(mine[0]['cognition.ai/bundled']).toBeUndefined();
		expect(mine[0].distribution.npx.package).toBe('@agentclientprotocol/codex-acp');
		expect(registry.agents.some((a) => a.id === 'my-agent')).toBe(true);

		const text = fs.readFileSync(path.join(TMP, 'codex', 'config.toml'), 'utf8');
		const pick = (key) => {
			const m = new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, 'm').exec(text);
			return m && m[1];
		};
		expect(text).toMatch(/^\s*model_provider\s*=\s*"ccb"\s*$/m);
		expect(text).toMatch(/^\s*wire_api\s*=\s*"responses"\s*$/m);
		return {
			endpoint: pick('base_url') + '/responses',
			apiKey: pick('experimental_bearer_token'),
			model: pick('model'),
		};
	},
	/* DeepSeek Harness：路由与默认模型在 profile patch 的 CCB 配置块里，密钥在 .credentials.yaml 的 refs。
	 * 客户端按条目的 apiKeyEnv 取 refs[名字]，请求走 OpenAI SDK（baseURL + /chat/completions）。 */
	dsh: () => {
		const patches = yaml.load(fs.readFileSync(path.join(TMP, 'dsh', 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8'));
		const row = patches.flatMap((patch) => patch.insert || []).find((entry) => entry.id === 'llm-pi-ai-ccb');
		expect(row.name).toBe('@deepseek-ai/dsh-llm-pi-ai/provider');
		expect(row.config.compat).toEqual({ supportsStore: false, maxTokensField: 'max_tokens' });
		const defaults = patches.filter((patch) => patch.id === 'agent-default-model').pop();
		expect(defaults.config.provider).toBe(row.config.provider);
		const credentials = yaml.load(fs.readFileSync(path.join(TMP, 'dsh', '.credentials.yaml'), 'utf8'));
		expect(credentials.version).toBe(1);
		return {
			endpoint: row.config.baseURL + '/chat/completions',
			apiKey: credentials.refs[row.config.apiKeyEnv],
			model: defaults.config.model,
		};
	},
};

/* 各客户端的对话协议：默认走 OpenAI chat/completions；Codex 桌面版例外——新版 core 只支持
 * Responses API（config.toml 里 wire_api = "responses"），请求体与回复形状都不同。 */
const DIALOGUE = {
	'claude-code': {
		path: '/v1/messages',
		headers: { 'anthropic-version': '2023-06-01' },
		body: (model) => ({
			model, max_tokens: 128,
			messages: [{ role: 'user', content: '你好，请回复确认。' }], stream: false,
		}),
		reply: (payload) => payload.content[0].text,
		userText: (body) => body.messages[0].content,
	},
	codex: {
		path: '/v1/responses',
		/* 最小可用请求体（真实 core 会附 instructions/tools/stream 等完整字段） */
		body: (model) => ({
			model,
			input: [{ type: 'message', role: 'user', content: '你好，请回复确认。' }],
			stream: false,
		}),
		reply: (payload) => payload.output[0].content[0].text,
		userText: (body) => body.input[0].content,
	},
};
/* KiroCrew 走 codex harness：适配器后面就是 codex app-server，协议与 Codex 桌面版完全一致 */
DIALOGUE.kirocrew = DIALOGUE.codex;
/* Devin 同理：本地 ACP agent 拉起的就是 codex-acp 适配器 */
DIALOGUE.devin = DIALOGUE.codex;
/* DeepSeek Harness：pi-ai 的 openai-completions 形状，输出上限按写入器设的 compat 走 max_tokens */
DIALOGUE.dsh = {
	path: '/v1/chat/completions',
	body: (model) => ({
		model, max_tokens: 8192,
		messages: [{ role: 'user', content: '你好，请回复确认。' }], stream: false,
	}),
	reply: (payload) => payload.choices[0].message.content,
	userText: (body) => body.messages[0].content,
};
const DEFAULT_DIALOGUE = {
	path: '/v1/chat/completions',
	body: (model) => ({
		model,
		messages: [{ role: 'user', content: '你好，请回复确认。' }],
		stream: false,
	}),
	reply: (payload) => payload.choices[0].message.content,
	userText: (body) => body.messages[0].content,
};

/* 各客户端写入前的环境铺垫（模拟「已安装并启动过一次」的现场） */
function seedClient(id) {
	if (id === 'dsh') {
		/* 全新 profile：patch 文件是客户端自带的模板（注释 + 空列表），凭据文件尚未生成 */
		fs.mkdirSync(path.join(TMP, 'dsh', 'profiles', 'desktop'), { recursive: true });
		fs.writeFileSync(path.join(TMP, 'dsh', 'profiles', 'desktop', 'cordis.patch.yml'), [
			'# Your patch layer for this dsh profile, applied after every bundle layer:',
			'# a top-level YAML array of loader patch entries (id-targeted config',
			'# overrides, disables, and insert lists; `!!js` expressions allowed).',
			'[]',
			'',
		].join('\n'));
	}
	if (id === 'zcode') {
		fs.mkdirSync(path.join(TMP, 'zcode', 'v2'), { recursive: true });
		fs.writeFileSync(path.join(TMP, 'zcode', 'v2', 'config.json'), JSON.stringify({
			provider: { 'user-own': { name: 'X', kind: 'openai', source: 'custom' } },
		}));
	}
	if (id === 'qoder-intl') {
		/* writeQoder 要求根目录已存在；补 machine_id 与 .models 让加密 customs 全链路执行 */
		fs.mkdirSync(path.join(TMP, 'qoder', '.auth'), { recursive: true });
		fs.writeFileSync(path.join(TMP, 'qoder', '.auth', 'machine_id'), 'dialogue-e2e-machine-id');
		fs.mkdirSync(path.join(TMP, 'qoder', '.models', 'uid-e2e'), { recursive: true });
		fs.writeFileSync(path.join(TMP, 'qoder', '.models', 'default'),
			JSON.stringify({ key: 'qmodel_x', uid: 'uid-e2e', scene: 'app' }));
	}
	if (id === 'qoder-app-cn') {
		fs.mkdirSync(path.join(TMP, 'qappcn', '.auth'), { recursive: true });
		fs.writeFileSync(path.join(TMP, 'qappcn', '.auth', 'machine_id'), 'dialogue-e2e-machine-id-cn');
		fs.mkdirSync(path.join(TMP, 'qappcn', '.models', 'uid-cn'), { recursive: true });
		fs.writeFileSync(path.join(TMP, 'qappcn', 'settings.json'), JSON.stringify({ theme: 'dark' }));
	}
	if (id === 'qoderwork-cn') {
		fs.mkdirSync(path.join(TMP, 'qw', '.auth'), { recursive: true });
		fs.writeFileSync(path.join(TMP, 'qw', '.auth', 'machine_id'), 'dialogue-e2e-machine-id-qw');
		fs.mkdirSync(path.join(TMP, 'qw', '.models', 'uid-qw'), { recursive: true });
		fs.writeFileSync(path.join(TMP, 'qw', '.models', 'default'),
			JSON.stringify({ key: 'qmodel_y', uid: 'uid-qw', scene: 'assistant' }));
		const dbFile = path.join(TMP_APP, 'qwapp', 'data', 'agents.db');
		fs.mkdirSync(path.dirname(dbFile), { recursive: true });
		const seed = new DatabaseSync(dbFile);
		seed.exec(`CREATE TABLE byok_custom_models (
			key text PRIMARY KEY NOT NULL, legacy_key text, source text DEFAULT 'byok' NOT NULL,
			display_name text NOT NULL, provider text, type text, url text, style text,
			model text NOT NULL, format text, is_vl integer, is_reasoning integer,
			max_input_tokens integer, max_output_tokens integer,
			encrypted_parameters text DEFAULT '{}', extra_params text DEFAULT '',
			migrated_from text, created_at integer, updated_at integer)`);
		seed.close();
	}
	if (id === 'qwenwork-cn') {
		fs.mkdirSync(path.join(TMP, 'qwen', '.models'), { recursive: true });
		fs.writeFileSync(path.join(TMP, 'qwen', '.models', 'default'),
			JSON.stringify({ key: 'flash', uid: 'uid-qwen', scene: 'qwork' }));
		const dbFile = path.join(TMP_APP, 'qwenapp', 'data', 'agents.db');
		fs.mkdirSync(path.dirname(dbFile), { recursive: true });
		const seed = new DatabaseSync(dbFile);
		seed.exec(`CREATE TABLE byok_custom_models (
			key text PRIMARY KEY NOT NULL, legacy_key text, source text DEFAULT 'byok' NOT NULL,
			display_name text NOT NULL, provider text, type text, url text, style text,
			model text NOT NULL, format text, is_vl integer, is_reasoning integer,
			max_input_tokens integer, max_output_tokens integer,
			encrypted_parameters text DEFAULT '{}', extra_params text DEFAULT '',
			migrated_from text, created_at integer, updated_at integer)`);
		seed.exec('CREATE TABLE app_settings (key text PRIMARY KEY NOT NULL, value text NOT NULL, updated_at integer)');
		seed.close();
	}
	if (id === 'autoclaw') {
		fs.mkdirSync(path.join(TMP, 'autoclaw'), { recursive: true });
		fs.mkdirSync(path.join(TMP_APP, 'autoclawapp'), { recursive: true });
		fs.writeFileSync(path.join(TMP_APP, 'autoclawapp', 'settings.json'), JSON.stringify({
			models: { primary: { provider: 'zai', model: 'zai_auto' }, catalog: [] },
		}));
		fs.writeFileSync(path.join(TMP, 'autoclaw', 'openclaw.json'), JSON.stringify({
			agents: { defaults: { model: { primary: 'zai/zai_auto' } } },
			models: { providers: {} },
		}));
	}
	if (id === 'easyclaw') {
		fs.mkdirSync(path.join(TMP, 'easyclaw'), { recursive: true });
		fs.writeFileSync(path.join(TMP, 'easyclaw', 'easyclaw.json'), JSON.stringify({
			models: {
				mode: 'replace',
				providers: {
					easyclaw: { baseUrl: 'https://aibot-srv.easyclaw.com', models: [{ id: 'original-model', api: 'openai-completions' }] },
				},
			},
			agents: { defaults: {
				model: { primary: 'easyclaw/original-model', fallbacks: [] },
				models: { 'easyclaw/original-model': { alias: 'original-model' } },
			} },
			gateway: { port: 18789 },
		}));
	}
	if (id === 'autoclaw2') {
		const userData = path.join(TMP_APP, 'autoclaw2app');
		const runtime = path.join(userData, 'accounts', 'cd'.repeat(32), 'runtime');
		fs.mkdirSync(path.join(userData, 'device'), { recursive: true });
		fs.mkdirSync(runtime, { recursive: true });
		fs.writeFileSync(path.join(userData, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: 'fixture' } }));
		fs.writeFileSync(path.join(userData, 'device', 'active-product-account.json'),
			JSON.stringify({ schemaVersion: 1, accountKey: 'cd'.repeat(32) }));
		const db = new DatabaseSync(path.join(runtime, 'runtime.sqlite'));
		db.exec(`
			CREATE TABLE identity_personal_principals (principal_id TEXT PRIMARY KEY, created_at TEXT NOT NULL);
			INSERT INTO identity_personal_principals VALUES ('owner-autoclaw2-e2e', '2026-01-01T00:00:00.000Z');
			CREATE TABLE model_connections (
				owner_id TEXT NOT NULL, connection_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL,
				connection_revision TEXT, credential_version TEXT NOT NULL, test_status TEXT NOT NULL,
				active INTEGER NOT NULL, base_url TEXT, protocol TEXT, route_revision TEXT,
				pending_provider TEXT, pending_model TEXT, pending_connection_revision TEXT,
				pending_credential_version TEXT, pending_base_url TEXT, pending_protocol TEXT,
				pending_route_revision TEXT, kind TEXT NOT NULL DEFAULT 'byok', test_attempt_id TEXT,
				test_intent TEXT, supports_images INTEGER NOT NULL DEFAULT 0, pending_supports_images INTEGER,
				context_window INTEGER, max_tokens INTEGER, supports_reasoning INTEGER,
				reasoning_levels_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
				diagnostic_code TEXT, PRIMARY KEY(owner_id, connection_id)
			);
			CREATE UNIQUE INDEX uniq_work_active_model_connection_per_owner
				ON model_connections(owner_id) WHERE active = 1;
			CREATE TABLE model_connection_commands (
				command_id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, connection_id TEXT NOT NULL,
				provider TEXT NOT NULL, model TEXT NOT NULL, connection_revision TEXT,
				credential_version TEXT NOT NULL, base_url TEXT, protocol TEXT, route_revision TEXT,
				ack_json TEXT NOT NULL, created_at TEXT NOT NULL
			);
			CREATE TABLE model_connection_credential_cleanup (
				owner_id TEXT NOT NULL, connection_id TEXT NOT NULL, credential_version TEXT NOT NULL,
				force_delete INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
				PRIMARY KEY(owner_id, connection_id, credential_version)
			);
		`);
		db.close();
	}
	if (id === 'lobsterai') {
		const dir = path.join(TMP_APP, 'lobsteraiapp');
		fs.mkdirSync(dir, { recursive: true });
		const db = new DatabaseSync(path.join(dir, 'lobsterai.sqlite'));
		db.exec(`CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
			CREATE TABLE agents (id TEXT PRIMARY KEY, model TEXT NOT NULL, model_selection_mode TEXT NOT NULL, thinking_level TEXT NOT NULL, updated_at INTEGER NOT NULL);
			INSERT INTO kv VALUES ('app_config', '{"model":{"defaultModel":"old","defaultModelProvider":"custom_0"},"providers":{"custom_0":{"enabled":true,"apiKey":"old","baseUrl":"https://old.invalid/v1","models":[{"id":"old","name":"old"}]}}}', 1);
			INSERT INTO agents VALUES ('main', 'custom_0/old', 'explicit', '', 1);`);
		db.close();
	}
	if (id === 'aionclaw') {
		const dir = path.join(TMP_APP, 'aionclawapp');
		fs.mkdirSync(dir, { recursive: true });
		const db = new DatabaseSync(path.join(dir, 'aionclaw.sqlite'));
		db.exec(`CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
			CREATE TABLE agents (id TEXT PRIMARY KEY, model TEXT NOT NULL, updated_at INTEGER NOT NULL);
			INSERT INTO kv VALUES ('app_config', '{"model":{"defaultModel":"old","defaultModelProvider":"custom_0"},"providers":{"custom_0":{"enabled":true,"apiKey":"old","baseUrl":"https://old.invalid/v1","models":[{"id":"old","name":"old"}]}}}', 1);
			INSERT INTO agents VALUES ('main', 'custom_0/old', 1);`);
		db.close();
	}
	if (id === 'kimi') {
		const userData = path.join(TMP_APP, 'kimiapp');
		const shareDir = path.join(TMP, 'kimi-share');
		const daimon = path.join(shareDir, 'daimon');
		fs.mkdirSync(path.join(userData, 'bridge-store'), { recursive: true });
		fs.mkdirSync(daimon, { recursive: true });
		fs.writeFileSync(path.join(userData, 'daimon-storage.json'), JSON.stringify({ version: 1, shareDir }));
		const jwt = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sub: 'kimi-e2e-user' })).toString('base64url')}.fixture`;
		fs.writeFileSync(path.join(userData, 'bridge-store', 'token-store.json'), JSON.stringify(kimiEnvelope({
			origin: 'https://www.kimi.com',
			tokens: { access_token: jwt, msh_user_id: 'kimi-e2e-user' },
		})));
		fs.writeFileSync(path.join(daimon, 'byok-providers.json'), JSON.stringify({
			v: 3, accounts: {},
			ownedResources: { providerIds: ['byok-kth-kimi', 'byok-kth-resp'], modelAliases: [], credentialRefs: [] },
			secrets: {},
		}));
		fs.writeFileSync(path.join(daimon, 'config.json'), JSON.stringify({
			credentials: { official: { apiKey: 'official-secret' } },
			model: {
				current: 'official',
				providers: { official: { type: 'kimi', baseUrl: 'https://official.invalid', credential: 'official' } },
				models: { official: { provider: 'official', model: 'official', maxContextSize: 1000, capabilities: [] } },
			},
		}));
	}
	if (id === 'cursor') {
		const file = vscdb.stateDbPath(path.join(TMP_APP, 'cursorapp'));
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const seed = new DatabaseSync(file);
		seed.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
		seed.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
			CURSOR_BLOB_KEY,
			JSON.stringify({ openAIBaseUrl: null, useOpenAIKey: false, otherSetting: 42 })
		);
		seed.close();
	}
	if (id === 'codex') {
		/* writeCodex 要求应用根已存在；顺带放一份用户既有配置，验证行级合并不动它 */
		fs.mkdirSync(path.join(TMP, 'codex'), { recursive: true });
		fs.writeFileSync(
			path.join(TMP, 'codex', 'config.toml'),
			'[model_providers.other]\nname = "Other"\nbase_url = "https://example.com/v1"\n'
		);
	}
	if (id === 'loomy') {
		/* 写入器要求数据根与 Local State 已存在（客户端启动过一次）；放一份用户既有配置，
		 * 验证合并写入不丢别人的供应商 */
		const root = path.join(TMP, 'loomy');
		fs.mkdirSync(root, { recursive: true });
		fs.writeFileSync(path.join(root, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: 'fixture' } }));
		fs.writeFileSync(path.join(root, 'config.json'), `${JSON.stringify({
			schemaVersion: 40,
			revision: 7,
			appearance: { themeId: 'new green', colorMode: 'system' },
			defaults: {
				harnessProfileId: 'sparkharness',
				modelSelection: { providerId: 'official', modelId: 'auto' },
				lastChatModelSelection: null,
			},
			harnessProfiles: { 'opencode-v2': { kind: 'opencode-v2' }, sparkharness: { kind: 'sparkharness' } },
			modelProviders: [{
				id: 'provider-custom-user',
				name: 'User',
				baseUrl: 'https://user.invalid/v1',
				protocol: 'openai-chat',
				credentialRef: 'provider-custom-user',
				models: [],
			}],
		}, null, 2)}\n`);
	}
	if (id === 'perplexity') {
		/* 放一份用户既有设置，验证合并写入不丢别人的键 */
		const dir = path.join(TMP, 'perplexity');
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'runtime-app-settings.json'),
			JSON.stringify({ notifications_enabled: true }, null, 2));
	}
	if (id === 'kirocrew') {
		/* 网关配置必须已存在（KiroCrew 首次启动才生成）且带 agent 段；放一份用户既有配置，
		 * 验证定点编辑不丢别人的键。Codex 侧不需要铺垫——写入器会自己建目录。 */
		const dir = path.join(TMP, 'kirocrew');
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
			agent: { acp_backend: 'kas', model: 'auto', timeout: 2 },
			ui: { themeAccent: '#8e48ff' },
		}, null, 2));
	}
	if (id === 'devin') {
		/* 注册表可以不存在（写入器会新建）；这里放一份带注释与用户自有 agent 的既有注册表，
		 * 验证定点编辑不丢别人的条目。Codex 侧不需要铺垫——写入器会自己建目录。 */
		const dir = path.join(TMP, 'devin');
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'registry.json'), [
			'{',
			'  // 用户自己加的注释',
			'  "version": "1.0.0",',
			'  "agents": [',
			'    { "id": "my-agent", "name": "My Agent", "version": "0.1.0", "distribution": { "npx": { "package": "my-acp" } } }',
			'  ]',
			'}',
		].join('\n'));
	}
}

/* patchClient 的目录改写（各客户端 → 临时目录） */
const PATCHES = {
	'wb-cn': { configDirs: [path.join(TMP, 'wb')] },
	'codebuddy-cn': { configDirs: [path.join(TMP, 'codebuddy')], appDirs: ['.ccb-test-tmp-e2e/cbapp'] },
	cline: { homeDir: '.ccb-test-tmp-e2e/cline' },
	opencode: { homeDir: '.ccb-test-tmp-e2e/opencode' },
	'claude-code': {
		policyKey: CLAUDE_TEST_POLICY,
		managedPolicyKey: 'HKLM\\CCB-E2E\\Policies\\Claude',
		policyBackupFile: path.join(TMP, 'claude-code-policy-backup.json'),
	},
	zcode: { homeDir: '.ccb-test-tmp-e2e/zcode' },
	'qoder-intl': { homeDir: '.ccb-test-tmp-e2e/qoder' },
	'qoder-app-cn': { homeDir: '.ccb-test-tmp-e2e/qappcn' },
	'qoderwork-cn': { homeDir: '.ccb-test-tmp-e2e/qw', appDirs: ['.ccb-test-tmp-e2e/qwapp'], exeNames: [] },
	'qwenwork-cn': { homeDir: '.ccb-test-tmp-e2e/qwen', appDirs: ['.ccb-test-tmp-e2e/qwenapp'], exeNames: [] },
	autoclaw: { homeDir: '.ccb-test-tmp-e2e/autoclaw', appDirs: ['.ccb-test-tmp-e2e/autoclawapp'] },
	easyclaw: { easyclawConfigFile: path.join(TMP, 'easyclaw', 'easyclaw.json') },
	autoclaw2: { appDirs: ['.ccb-test-tmp-e2e/autoclaw2app'] },
	lobsterai: { lobsteraiDbFile: path.join(TMP_APP, 'lobsteraiapp', 'lobsterai.sqlite') },
	aionclaw: { aionclawDbFile: path.join(TMP_APP, 'aionclawapp', 'aionclaw.sqlite') },
	kimi: { appDirs: ['.ccb-test-tmp-e2e/kimiapp'] },
	cursor: { appDirs: ['.ccb-test-tmp-e2e/cursorapp'] },
	codex: { homeDir: '.ccb-test-tmp-e2e/codex', codexApplyFile: path.join(TMP, 'codex-apply.json') },
	jimeng: { jimengModelsFile: path.join(TMP, 'jimeng', 'models.local.json') },
	loomy: { homeDir: '.ccb-test-tmp-e2e/loomy' },
	perplexity: { perplexitySettingsFile: path.join(TMP, 'perplexity', 'runtime-app-settings.json') },
	/* KiroCrew：网关配置走 kirocrewConfigFile；Codex 侧用 codexHomeDir / codexApplyFile 改到临时目录，
	 * 绝不能落到真实的 ~/.codex 与 ~/.ccb */
	kirocrew: {
		kirocrewConfigFile: path.join(TMP, 'kirocrew', 'config.json'),
		codexHomeDir: '.ccb-test-tmp-e2e/codex',
		codexApplyFile: path.join(TMP, 'codex-apply.json'),
	},
	/* Devin：注册表走 devinRegistryFile；Codex 侧同样用 codexHomeDir / codexApplyFile 改到临时目录，
	 * 绝不能落到真实的 %APPDATA%\Code\User\acp、~/.codex 与 ~/.ccb */
	devin: {
		devinRegistryFile: path.join(TMP, 'devin', 'registry.json'),
		codexHomeDir: '.ccb-test-tmp-e2e/codex',
		codexApplyFile: path.join(TMP, 'codex-apply.json'),
	},
	/* DeepSeek Harness：harness 数据根整体改到临时目录，绝不能落到真实的 ~/.dsh */
	dsh: { dshHome: path.join(TMP, 'dsh') },
};

/* ---------- 逐客户端的对话闭环 ---------- */

describe('一键配置 → 对话 完整链路（本地 mock 中转站）', () => {
	let guard;
	let savedOpenCodeConfigDir;

	beforeEach(() => {
		cleanTmp();
		relayRequests = [];
		guard = realSnapshot();
		installClaudeRegistryFixture();
		installClaudeProxyFixture();
		savedOpenCodeConfigDir = process.env.OPENCODE_CONFIG_DIR;
		delete process.env.OPENCODE_CONFIG_DIR;
	});
	afterEach(() => {
		writers.setClaudeCodeRegistry(null);
		writers.setClaudeCodeProxy(null);
		claudeproxy.stop();
		expect(realSnapshot()).toBe(guard);
		if (savedOpenCodeConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
		else process.env.OPENCODE_CONFIG_DIR = savedOpenCodeConfigDir;
		cleanTmp();
	});

	/* 每个写入器独立走完整闭环 */
		for (const id of Object.keys(READERS)) {
			it(`${id}：写入配置后，按客户端方式读回凭据可完成一次真实对话`, async () => {
				const restore = patchClient(id, PATCHES[id]);
				/* QoderWork / Qoder CN 桌面版桥接与真实 runtime 强相关（patchClient 换掉 exeNames
				 * 后探测必然落空），格式闭环里显式跳过（另有 qoderbridge 专测） */
				const bridgeOff = id === 'qoderwork-cn' || id === 'qoder-app-cn' || id === 'qwenwork-cn';
				const savedBridge = bridgeOff ? process.env.CCB_QW_BRIDGE : undefined;
				const savedQwenBridge = bridgeOff ? process.env.CCB_QWENWORK_BRIDGE : undefined;
				if (bridgeOff) {
					process.env.CCB_QW_BRIDGE = 'off';
					process.env.CCB_QWENWORK_BRIDGE = 'off';
				}
				if (id === 'kimi') setKimiSafeStorage(fakeKimiStorage);
				if (id === 'autoclaw2') setAutoClaw2SafeStorage(fakeKimiStorage);
				/* 即梦：默认会 taskkill 残留的 dreamina-pc-agent.exe，用例里必须停用 */
				if (id === 'jimeng') setAgentStopper(() => false);
				if (id === 'perplexity') setPerplexityAgentStopper(() => false);
				/* KiroCrew：默认会结束残留的 KiroCrew 网关进程，用例里必须停用 */
				if (id === 'kirocrew') setKiroCrewGatewayStopper(() => false);
				/* Devin：默认会去探测本机有没有装 codex-acp（where / npm 目录），用例里固定走 npx */
				if (id === 'devin') setDevinAgentResolver(() => ({ kind: 'npx' }));
				if (id === 'loomy') setLoomyCrypto(fakeLoomyCodec);
				try {
				seedClient(id);
				/* 即梦只写精选清单里的模型：写入器会丢掉 cfg 里的其它模型，用例的 cfg 也跟着换 */
				const c = id === 'jimeng'
					? { ...cfg(), models: [JIMENG_PREFERRED_MODEL_ID], defaultModel: JIMENG_PREFERRED_MODEL_ID }
					: cfg();
				relayModels = c.models;
				const d = DIALOGUE[id] || DEFAULT_DIALOGUE;

				/* 1. 一键配置写入 */
				const r = await applyConfig(id, c);
				expect(r.ok, (r.error || '') + '\n' + (r.log || []).join('\n')).toBe(true);

				/* 2. 按客户端读取配置的方式读回 */
				const { endpoint, apiKey, model: configuredModel } = READERS[id]();
				let model = configuredModel;
				expect(endpoint).toBe(id === 'claude-code'
					? `${claudeProxyBase}${d.path}`
					: `http://127.0.0.1:${port}${d.path}`);
				expect(apiKey).toBe(c.apiKey);
				expect(model).toBe(c.defaultModel);

				/* 3. 客户端启动时拉模型列表；Claude 走本地精选发现目录，其他客户端直连 mock 中转站 */
				if (id === 'claude-code') {
					const modelsRes = await fetch(`${claudeProxyBase}/v1/models?limit=1000`, {
						headers: { authorization: `Bearer ${apiKey}` },
					});
					expect(modelsRes.status).toBe(200);
					const catalog = await modelsRes.json();
					expect(catalog.data.map((m) => m.display_name)).toEqual(c.models);
					expect(new Set(catalog.data.map((m) => m.id)).size).toBe(c.models.length);
					expect(catalog.data.every((m) => /^ccb\/claude-\d{3}$/.test(m.id))).toBe(true);
					expect(catalog.data.filter((m) => m.is_family_default).map((m) => m.display_name)).toEqual([c.defaultModel]);
					expect(catalog.data.every((m) => m.anthropic_family_tier === 'sonnet')).toBe(true);
					model = catalog.data.find((m) => m.is_family_default).id;
					expect(relayRequests).toEqual([]);
				} else {
				relayRequests = [];
				const modelsRes = await fetch(`http://127.0.0.1:${port}/v1/models`, {
					headers: { authorization: `Bearer ${apiKey}` },
				});
				expect(modelsRes.status).toBe(200);
				expect((await modelsRes.json()).data.map((m) => m.id)).toEqual(c.models);
				expect(relayRequests[0].auth).toBe(`Bearer ${c.apiKey}`);
				}

				/* 4. 发起一次真实对话 */
				relayRequests = [];
				const chatRes = await fetch(endpoint, {
					method: 'POST',
					headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}`, ...(d.headers || {}) },
					body: JSON.stringify(d.body(model)),
				});
				expect(chatRes.status).toBe(200);
				const chat = await chatRes.json();
				expect(d.reply(chat)).toBe(REPLY);

				/* 5. 中转站侧收到正确的鉴权、模型与消息 */
				expect(relayRequests).toHaveLength(1);
				expect(relayRequests[0].path).toBe(d.path);
				if (d.headers) expect(relayRequests[0].anthropicVersion).toBe(d.headers['anthropic-version']);
				expect(relayRequests[0].auth).toBe(`Bearer ${c.apiKey}`);
				expect(relayRequests[0].body.model).toBe(c.defaultModel);
				expect(d.userText(relayRequests[0].body)).toBe('你好，请回复确认。');
			} finally {
				if (id === 'kimi') setKimiSafeStorage(null);
				if (id === 'autoclaw2') setAutoClaw2SafeStorage(null);
				if (id === 'jimeng') setAgentStopper(null);
				if (id === 'perplexity') setPerplexityAgentStopper(null);
				if (id === 'kirocrew') setKiroCrewGatewayStopper(null);
				if (id === 'devin') setDevinAgentResolver(null);
				if (id === 'loomy') setLoomyCrypto(null);
				if (bridgeOff) {
					if (savedBridge === undefined) delete process.env.CCB_QW_BRIDGE;
					else process.env.CCB_QW_BRIDGE = savedBridge;
					if (savedQwenBridge === undefined) delete process.env.CCB_QWENWORK_BRIDGE;
					else process.env.CCB_QWENWORK_BRIDGE = savedQwenBridge;
				}
				restore();
			}
		});
	}

	it('写入器接线：除 traeui / marvis / teleagent / ima（驱动真实客户端及官方界面或本机服务）外，全部写入器都有对话闭环用例', () => {
		/* 写入器 → 对话闭环用例所用的代表客户端 */
		const representatives = {
			workbuddy: 'wb-cn',
			codebuddy: 'codebuddy-cn',
			cline: 'cline',
			opencode: 'opencode',
			claudecode: 'claude-code',
			zcode: 'zcode',
			qoder: 'qoder-intl',
			qoderappcn: 'qoder-app-cn',
			qoderwork: 'qoderwork-cn',
			qwenwork: 'qwenwork-cn',
			autoclaw: 'autoclaw',
			easyclaw: 'easyclaw',
			autoclaw2: 'autoclaw2',
			lobsterai: 'lobsterai',
			aionclaw: 'aionclaw',
			kimi: 'kimi',
			cursor: 'cursor',
			codex: 'codex',
			jimeng: 'jimeng',
			loomy: 'loomy',
			perplexity: 'perplexity',
			kirocrew: 'kirocrew',
			devin: 'devin',
			dsh: 'dsh',
		};
		const writersInUse = new Set(CLIENTS.map((c) => c.writer));
		/* 清单里出现的每个写入器都必须有代表用例（防止新增写入器时漏掉对话验收） */
		for (const w of writersInUse) {
			if (w === 'traeui' || w === 'marvis' || w === 'teleagent' || w === 'ima') continue;
			expect(representatives, `写入器 ${w} 缺少对话闭环用例`).toHaveProperty(w);
			expect(READERS[representatives[w]], `写入器 ${w} 的代表客户端 ${representatives[w]} 没有 READERS 条目`).toBeTruthy();
		}
		/* 反向：代表用例对应的写入器真实存在于清单 */
		for (const [w, id] of Object.entries(representatives)) {
			expect(CLIENTS.some((c) => c.id === id && c.writer === w), `客户端 ${id} 的写入器应为 ${w}`).toBe(true);
		}
	});

	it('共用 homeDir 的客户端必须标 homeDirShared（否则同产品线的另一客户端会造成误判已安装）', () => {
		/* 事故（2026-10-20 用户报障）：Qoder CN 桌面版与 Qoder CN IDE 共用 ~/.qoder-cn，
		 * 只装 IDE 的用户在卡片上看到桌面版「已安装」，点一键配置后必然在
		 * worker runtime 桥接处失败（运行时装在 IDE 没有的安装目录里）。 */
		const byHome = new Map();
		for (const c of CLIENTS) {
			if (!c.homeDir) continue;
			const prev = byHome.get(c.homeDir);
			if (prev) {
				expect(c.homeDirShared || prev.homeDirShared,
					`${prev.id} 与 ${c.id} 共用 homeDir ${c.homeDir}，至少一方需标 homeDirShared`).toBe(true);
			} else {
				byHome.set(c.homeDir, c);
			}
		}
		expect(CLIENTS.find((c) => c.id === 'qoder-app-cn').homeDirShared).toBe(true);
	});
});
