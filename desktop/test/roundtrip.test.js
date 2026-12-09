import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';

/* 用 Node 原生 require 载入被测模块：保证测试与 writers.js 内部引用的是同一个
 * clients 模块实例，这样 patchClient 改动 CLIENTS 才能被 applyConfig 看到。 */
const require = createRequire(import.meta.url);
const writers = require('../electron/lib/writers');
const { CLIENTS } = require('../electron/lib/clients');
const { parse: parseJsonc } = require('jsonc-parser');

/* 清单里的原始配置目录：patchClient 会在用例内改写 CLIENTS，
 * 需要断言「产品真实目录」的用例必须读这份模块加载时留下的快照。 */
const ORIGINAL_CONFIG_DIRS = Object.fromEntries(CLIENTS.map((c) => [c.id, c.configDirs]));

const { applyConfig, rollbackConfig, qoderWorkRow, qoderEncrypt, qoderDecrypt, saveGuiChoice, accountUidsUnder, codexCatalogJson, codexCatalogWithout, codexCatalogIsOursOnly, setKimiSafeStorage, setAutoClaw2SafeStorage } = writers;

const CFG = {
	apiKey: 'sk-test-roundtrip-key',
	apiBase: 'https://code.btluo.com/v1',
	anthropicBase: 'https://code.btluo.com',
	models: ['model-a', 'model-b', 'model-c'],
	defaultModel: 'model-a',
};

/* 写入器测试一律在临时目录里做：把客户端的 homeDir / appDirs / configDirs 指到临时目录，
 * 绝不触碰用户真实的客户端配置。临时目录在 afterEach 中删除。 */
const TMP = path.join(os.homedir(), '.ccb-test-tmp');
const TMP_APP = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), '.ccb-test-tmp');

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

function patchClient(id, patch) {
	const c = CLIENTS.find((x) => x.id === id);
	const before = { ...c };
	/* 默认把进程名换成不可能存在的值：测试不应依赖本机进程状态，
	 * 否则本机恰好开着该客户端时，「运行中拒绝写入」的守卫会正确地拦住测试 */
	Object.assign(c, { exeNames: ['ccb-test-no-such-client.exe'] }, patch);
	return () => Object.assign(c, before);
}

function cleanTmp() {
	fs.rmSync(TMP, { recursive: true, force: true });
	fs.rmSync(TMP_APP, { recursive: true, force: true });
}

/* 安全护栏：这些是用户真实客户端的配置文件，测试期间必须保持不变。
 * 一旦客户端补丁失效导致写入落到真实路径，afterEach 会立刻失败并暴露问题。 */
const REAL_FILES = [
	...KIMI_REAL_FILES,
	...AUTOCLAW2_REAL_FILES,
	path.join(os.homedir(), '.zcode', 'v2', 'config.json'),
	path.join(os.homedir(), '.zcode', 'cli', 'config.json'),
	path.join(os.homedir(), '.qoderworkcn', '.models', 'default'),
	path.join(os.homedir(), '.qwenworkcn', '.models', 'default'),
	path.join(os.homedir(), '.openclaw-autoclaw', 'openclaw.json'),
	path.join(os.homedir(), '.openclaw-autoclaw', 'openclaw.runtime.json'),
	path.join(os.homedir(), '.easyclaw', 'easyclaw.json'),
	path.join(os.homedir(), '.easyclaw', 'easyclaw.json.ccb.bak'),
	path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'AutoClaw', 'settings.json'),
	path.join(os.homedir(), '.qoder-cn', 'settings.json'),
	path.join(os.homedir(), '.codebuddy', 'settings.json'),
	path.join(os.homedir(), '.codebuddy', 'models.json'),
	path.join(os.homedir(), '.workbuddy', 'models.json'),
	path.join(os.homedir(), '.workbuddy', 'settings.json'),
	path.join(os.homedir(), '.workbuddy', 'ccb-workbuddy-gui.json'),
	path.join(os.homedir(), '.workbuddy-ai', 'models.json'),
	path.join(os.homedir(), '.workbuddy-ai', 'settings.json'),
	path.join(os.homedir(), '.workbuddy-ai', 'ccb-workbuddy-gui.json'),
	path.join(os.homedir(), '.cline', 'data', 'settings', 'providers.json'),
	path.join(os.homedir(), '.config', 'opencode', 'opencode.json'),
	path.join(os.homedir(), '.config', 'opencode', 'opencode.jsonc'),
	path.join(os.homedir(), '.codex', 'config.toml'),
	path.join(os.homedir(), '.codex', 'models.json'),
	path.join(os.homedir(), '.ccb', 'codex-apply.json'),
	path.join(os.homedir(), '.ccb', 'claude-code-policy-backup.json'),
	path.join(os.homedir(), '.ccb', 'marvis-models-backup.json'),
	path.join(os.homedir(), '.ccb', 'teleagent-backup.json'),
	path.join(os.homedir(), '.ccb', 'teleagent-state.json'),
	path.join(os.homedir(), '.ccb', 'ima-backup.json'),
	path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'AionClaw', 'aionclaw.sqlite'),
	path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'AionClaw', 'aionclaw.sqlite.ccb.bak'),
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

function kimiSecret(value) {
	return {
		encryption: 'safeStorage.v1',
		data: fakeKimiStorage.encryptString(value).toString('base64'),
	};
}

function seedKimiRoundtrip(options = {}) {
	const userData = path.join(TMP_APP, 'kimiapp');
	const shareDir = path.join(TMP, 'kimi-share');
	const daimon = path.join(shareDir, 'daimon');
	const userId = 'kimi-fixture-user';
	const subject = options.mismatch ? 'another-kimi-user' : userId;
	const jwt = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({ sub: subject })).toString('base64url')}.fixture`;
	const tokenFile = path.join(userData, 'bridge-store', 'token-store.json');
	const storageFile = path.join(userData, 'daimon-storage.json');
	const storeFile = path.join(daimon, 'byok-providers.json');
	const configFile = path.join(daimon, 'config.json');
	fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
	fs.mkdirSync(daimon, { recursive: true });
	fs.writeFileSync(storageFile, JSON.stringify({ version: 1, shareDir }, null, 2));
	fs.writeFileSync(tokenFile, JSON.stringify(kimiEnvelope({
		origin: 'https://www.kimi.com',
		tokens: { access_token: jwt, msh_user_id: userId },
	}), null, 2));
	const userProvider = {
		id: 'byok-user', sourceId: 'user-source', displayName: '用户供应商', protocol: 'openai',
		baseUrl: 'https://user.invalid/v1', credentialRef: 'byok-key-user', credentialVersion: '1', publicHeaders: {},
	};
	const userModel = {
		alias: 'byok-user/keep-me', sourceId: 'user-source', providerId: 'byok-user', model: 'keep-me',
		displayName: '用户模型', maxContextSize: 64000, capabilities: ['tool_use'], provenance: 'manual',
	};
	const store = {
		v: 3,
		accounts: {
			[require('node:crypto').createHash('sha256').update(userId).digest('hex')]: {
				revision: 'account-1',
				sources: [{
					id: 'user-source', kind: 'custom', displayName: '用户来源', revision: 'source-1',
					discoveryMode: 'manual-models', desired: { providers: [userProvider], models: [userModel] }, routeBindings: {},
				}],
				active: { rev: 'active-1', providers: [userProvider], models: [userModel] },
				blockedAliases: {},
			},
		},
		ownedResources: {
			providerIds: ['byok-kth-kimi', 'byok-kth-resp', 'byok-user'],
			modelAliases: ['byok-user/keep-me'],
			credentialRefs: ['byok-key-user'],
		},
		secrets: { 'byok-key-user': kimiSecret('user-secret') },
	};
	const config = {
		agents: { defaults: { model: { provider: 'official', model: 'official' } } },
		credentials: { official: { apiKey: 'official-secret' }, 'byok-key-user': { apiKey: 'user-secret' } },
		model: {
			current: 'official', thinkingLevel: 'high',
			providers: {
				official: { type: 'kimi', baseUrl: 'https://official.invalid', credential: 'official' },
				'byok-user': { type: 'openai', baseUrl: 'https://user.invalid/v1', credential: 'byok-key-user', customHeaders: {} },
			},
			models: {
				official: { provider: 'official', model: 'official', maxContextSize: 1000, capabilities: [] },
				'byok-user/keep-me': { provider: 'byok-user', model: 'keep-me', maxContextSize: 64000, capabilities: ['tool_use'] },
			},
		},
		ui: { preserve: true },
	};
	fs.writeFileSync(storeFile, JSON.stringify(store, null, 2));
	fs.writeFileSync(configFile, JSON.stringify(config, null, 2));
	return {
		storageFile, tokenFile, storeFile, configFile,
		storageText: fs.readFileSync(storageFile, 'utf8'),
		tokenText: fs.readFileSync(tokenFile, 'utf8'),
		storeText: fs.readFileSync(storeFile, 'utf8'),
		configText: fs.readFileSync(configFile, 'utf8'),
	};
}

function seedAutoClaw2Roundtrip() {
	const userData = path.join(TMP_APP, 'autoclaw2app');
	const accountKey = 'ab'.repeat(32);
	const runtime = path.join(userData, 'accounts', accountKey, 'runtime');
	const dbFile = path.join(runtime, 'runtime.sqlite');
	const credentialsFile = path.join(runtime, 'credentials.enc');
	const ownerId = 'owner-autoclaw2-fixture';
	fs.mkdirSync(path.join(userData, 'device'), { recursive: true });
	fs.mkdirSync(runtime, { recursive: true });
	fs.writeFileSync(path.join(userData, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: 'fixture' } }));
	fs.writeFileSync(path.join(userData, 'device', 'active-product-account.json'), JSON.stringify({ schemaVersion: 1, accountKey }));
	const db = new DatabaseSync(dbFile);
	db.exec(`
		CREATE TABLE identity_personal_principals (principal_id TEXT PRIMARY KEY, created_at TEXT NOT NULL);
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
	const now = new Date().toISOString();
	db.prepare('INSERT INTO identity_personal_principals (principal_id, created_at) VALUES (?, ?)').run(ownerId, now);
	const insert = db.prepare(`INSERT INTO model_connections (
		owner_id, connection_id, provider, model, connection_revision, credential_version,
		base_url, protocol, route_revision, test_status, active, kind, supports_images,
		context_window, max_tokens, supports_reasoning, reasoning_levels_json, created_at, updated_at
	) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'succeeded', ?, ?, 0, ?, ?, 0, NULL, ?, ?)`);
	insert.run(ownerId, 'managed-fixture', 'zwork-managed', 'zai_auto', 'managed-revision', 'managed-credential',
		null, null, 'managed-route', 1, 'managed', 128000, 32768, now, now);
	insert.run(ownerId, 'user-byok-fixture', 'custom', 'keep-me', 'user-revision', 'user-credential',
		'https://user.invalid/v1', 'openai-completions', 'custom-compatible:user-route', 0, 'byok',
		64000, 8192, now, now);
	db.close();
	const userCredentialKey = JSON.stringify([ownerId, 'user-byok-fixture', 'user-credential']);
	fs.writeFileSync(credentialsFile, fakeKimiStorage.encryptString(JSON.stringify({ [userCredentialKey]: 'user-secret' })));
	return { userData, dbFile, credentialsFile, ownerId };
}

function readAutoClaw2(fixture) {
	const db = new DatabaseSync(fixture.dbFile);
	try {
		return {
			rows: db.prepare('SELECT * FROM model_connections ORDER BY connection_id').all(),
			commands: db.prepare('SELECT * FROM model_connection_commands ORDER BY command_id').all(),
			cleanup: db.prepare('SELECT * FROM model_connection_credential_cleanup ORDER BY connection_id').all(),
		};
	} finally {
		db.close();
	}
}

function readAutoClaw2Credentials(fixture) {
	return JSON.parse(fakeKimiStorage.decryptString(fs.readFileSync(fixture.credentialsFile)));
}

describe('WorkBuddy 配置写入/回滚往返', () => {
	const modelsFile = path.join(TMP, 'wb', 'models.json');
	const settingsFile = path.join(TMP, 'wb', 'settings.json');
	let restore;
	let guard;

	beforeEach(() => {
		cleanTmp();
		guard = realSnapshot();
		restore = patchClient('wb-cn', { configDirs: [path.join(TMP, 'wb')] });
	});
	afterEach(() => {
		restore();
		expect(realSnapshot()).toBe(guard);
		cleanTmp();
	});

	it('apply（全新安装场景）：models.json 必须是顶层数组', async () => {
		const r = await applyConfig('wb-cn', CFG);
		expect(r.ok).toBe(true);

		const data = JSON.parse(fs.readFileSync(modelsFile, 'utf8'));
		/* WorkBuddy 客户端自己用顶层数组重写 models.json；写成 {models,…} 对象会被它替换成 []，
		 * CCB 模型全丢（实测）。这里锁死格式，避免回归。 */
		expect(Array.isArray(data)).toBe(true);
		expect(data).toHaveLength(3);
		expect(data.every((m) => m.vendor === 'CCB' && m.apiKey === CFG.apiKey)).toBe(true);
		/* 撞名客户端内置目录的模型（如 glm-5.3）会被归并成「不可关思考」，用户一关深度思考
		 * 就 REFUSAL「Current model does not support disabling thinking」。条目必须显式声明。 */
		expect(data.every((m) => m.reasoning?.canDisableThinking === true)).toBe(true);

		/* 默认模型已写入 settings.json */
		expect(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).model).toBe(CFG.defaultModel);
	});

	it('glm 系条目覆盖 thinkingFormat=deepseek，其余模型不覆盖', async () => {
		const r = await applyConfig('wb-cn', { ...CFG, models: ['glm-5.3', 'kimi-k3', 'model-a'] });
		expect(r.ok).toBe(true);

		const data = JSON.parse(fs.readFileSync(modelsFile, 'utf8'));
		/* 撞名 glm 目录会继承 thinkingFormat:"zai"：开思考的请求体会附加
		 * thinking.clear_thinking 字段，GLM 上游报 400「未知请求字段」。条目自带
		 * compat 覆盖成 deepseek 后开思考只发 thinking:{type:"enabled"}（实测 200，
		 * reasoning_effort 档位可共存）；关思考沿用目录 off=null 的「不发字段」路径
		 * （glm-5.3 上游强制开思考，发 {type:"disabled"} 会 400）。 */
		expect(data.find((m) => m.id === 'glm-5.3').compat).toEqual({ thinkingFormat: 'deepseek' });
		/* 非撞名 / 撞名其他厂商目录的模型保持目录原生思考格式，避免破坏其上游
		 * 接受的字段（如 qwen 系的 enable_thinking）。 */
		expect(data.find((m) => m.id === 'kimi-k3').compat).toBeUndefined();
		expect(data.find((m) => m.id === 'model-a').compat).toBeUndefined();
	});

	it('rollback（无备份 → 删除新建文件）', async () => {
		await applyConfig('wb-cn', CFG);
		expect((await rollbackConfig('wb-cn')).ok).toBe(true);
		expect(fs.existsSync(modelsFile)).toBe(false);
		expect(fs.existsSync(settingsFile)).toBe(false);
	});

	it('二次 apply + rollback 往返', async () => {
		await applyConfig('wb-cn', CFG);
		await applyConfig('wb-cn', CFG);
		expect(JSON.parse(fs.readFileSync(modelsFile, 'utf8'))).toHaveLength(3);
		await rollbackConfig('wb-cn');
		expect(fs.existsSync(modelsFile)).toBe(false);
	});

	it('保留用户已有的 models.json / settings.json', async () => {
		const dir = path.join(TMP, 'wb');
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(
			modelsFile,
			JSON.stringify([{ id: 'user-own', vendor: 'User', apiKey: 'sk-user' }])
		);
		fs.writeFileSync(settingsFile, JSON.stringify({ model: 'user-own', env: { K: 'v' } }));

		await applyConfig('wb-cn', CFG);
		const data = JSON.parse(fs.readFileSync(modelsFile, 'utf8'));
		expect(data.map((m) => m.id)).toEqual(['user-own', 'model-a', 'model-b', 'model-c']);
		const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
		expect(settings.model).toBe(CFG.defaultModel);
		expect(settings.env).toEqual({ K: 'v' });

		await rollbackConfig('wb-cn');
		expect(JSON.parse(fs.readFileSync(modelsFile, 'utf8')).map((m) => m.id)).toEqual(['user-own']);
		expect(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).model).toBe('user-own');
	});

	it('未知客户端 / 缺参校验', async () => {
		expect((await applyConfig('nonexist', CFG)).ok).toBe(false);
		expect((await applyConfig('wb-cn', { ...CFG, apiKey: '' })).ok).toBe(false);
		expect((await applyConfig('wb-cn', { ...CFG, models: [] })).ok).toBe(false);
	});

	it('找不到程序位置时不启动客户端，只提示手动选路径', async () => {
		const r = await applyConfig('wb-cn', CFG);
		expect(r.ok).toBe(true);
		expect(r.log.join('\n')).toContain('未找到程序位置');
		/* 界面默认模型没设上，但这不是配置失败（模型列表已经写好了） */
		expect(r.warning).toBeUndefined();
	});

	it('回滚：界面默认模型快照在无法还原时保留，供用户重试', async () => {
		const dir = path.join(TMP, 'wb');
		fs.mkdirSync(dir, { recursive: true });
		const snapshot = path.join(dir, 'ccb-workbuddy-gui.json');
		fs.writeFileSync(snapshot, JSON.stringify({ entries: [{ key: 'cb-newtask:model:uid1', value: null }] }));

		const r = await rollbackConfig('wb-cn');
		expect(r.ok).toBe(true);
		expect(r.log.join('\n')).toContain('未找到程序位置');
		expect(fs.existsSync(snapshot)).toBe(true);
	});
});

describe('WorkBuddy 界面默认模型快照（多账号）', () => {
	const dir = path.join(TMP, 'wb-gui');
	const snapshot = path.join(dir, 'ccb-workbuddy-gui.json');
	const noop = () => {};
	const read = () => JSON.parse(fs.readFileSync(snapshot, 'utf8')).entries;
	let guard;

	beforeEach(() => {
		cleanTmp();
		guard = realSnapshot();
		fs.mkdirSync(dir, { recursive: true });
	});
	afterEach(() => {
		expect(realSnapshot()).toBe(guard);
		cleanTmp();
	});

	it('首次保存写入全部键；再次保存只补新键，已记过的原始值不被覆盖', () => {
		/* 第一次：只碰了 uid-a，原本用户选的是 platform-x */
		saveGuiChoice([dir], 'ccb-workbuddy-gui.json', [{ key: 'cb-newtask:model:uid-a', value: '{"id":"platform-x"}' }], noop);
		expect(read()).toEqual([{ key: 'cb-newtask:model:uid-a', value: '{"id":"platform-x"}' }]);

		/* 第二次：换了账号（uid-b，键原本不存在），不能把 uid-a 的原始值换成 CCB 模型 */
		saveGuiChoice([dir], 'ccb-workbuddy-gui.json', [
			{ key: 'cb-newtask:model:uid-a', value: '{"id":"custom-local:glm-5.3","isThinking":false}' },
			{ key: 'cb-newtask:model:uid-b', value: null },
		], noop);
		expect(read()).toEqual([
			{ key: 'cb-newtask:model:uid-a', value: '{"id":"platform-x"}' },
			{ key: 'cb-newtask:model:uid-b', value: null },
		]);
	});

	it('没有新键要补时不重写文件', () => {
		saveGuiChoice([dir], 'ccb-workbuddy-gui.json', [{ key: 'cb-newtask:model:uid-a', value: null }], noop);
		const before = fs.statSync(snapshot).mtimeMs;
		const logs = [];
		saveGuiChoice([dir], 'ccb-workbuddy-gui.json', [{ key: 'cb-newtask:model:uid-a', value: '{"id":"whatever"}' }], (m) => logs.push(m));
		expect(fs.statSync(snapshot).mtimeMs).toBe(before);
		expect(logs).toEqual([]);
	});

	it('快照文件损坏时按无快照重建', () => {
		fs.writeFileSync(snapshot, 'not-json{');
		saveGuiChoice([dir], 'ccb-workbuddy-gui.json', [{ key: 'cb-newtask:model:uid-a', value: null }], noop);
		expect(read()).toEqual([{ key: 'cb-newtask:model:uid-a', value: null }]);
	});
});

describe('WorkBuddy 账号数据目录枚举', () => {
	const dir = path.join(TMP, 'wb-accounts');
	let guard;

	beforeEach(() => {
		cleanTmp();
		guard = realSnapshot();
		fs.mkdirSync(path.join(dir, 'dce9720f-8520-4eb0-b9d4-16b2f8e66f2d'), { recursive: true });
		fs.mkdirSync(path.join(dir, '53C2982B-42EF-425A-8A3B-EA967EF61EF4'), { recursive: true });
		fs.mkdirSync(path.join(dir, 'cache'), { recursive: true });
		fs.mkdirSync(path.join(dir, 'not-a-uuid'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'models.json'), '[]');
	});
	afterEach(() => {
		expect(realSnapshot()).toBe(guard);
		cleanTmp();
	});

	it('只把 UUID 命名的目录当账号（大小写都认），文件与普通目录不掺进来', () => {
		expect(accountUidsUnder(dir).sort()).toEqual([
			'53C2982B-42EF-425A-8A3B-EA967EF61EF4',
			'dce9720f-8520-4eb0-b9d4-16b2f8e66f2d',
		].sort());
	});

	it('目录不存在时返回空数组而不是抛错', () => {
		expect(accountUidsUnder(path.join(TMP, 'no-such-dir'))).toEqual([]);
	});
});

describe('WorkBuddy AI（国际版）配置写入/回滚往返', () => {
	const modelsFile = path.join(TMP, 'wbai', 'models.json');
	const settingsFile = path.join(TMP, 'wbai', 'settings.json');
	let restore;
	let guard;

	beforeEach(() => {
		cleanTmp();
		guard = realSnapshot();
		restore = patchClient('wb-intl', { configDirs: [path.join(TMP, 'wbai')] });
	});
	afterEach(() => {
		restore();
		expect(realSnapshot()).toBe(guard);
		cleanTmp();
	});

	it('国际版与国内版写入目录互不串台', () => {
		expect(ORIGINAL_CONFIG_DIRS['wb-intl']).toEqual([path.join(os.homedir(), '.workbuddy-ai')]);
		expect(ORIGINAL_CONFIG_DIRS['wb-cn']).toEqual([path.join(os.homedir(), '.workbuddy')]);
		expect(ORIGINAL_CONFIG_DIRS['wb-intl']).not.toEqual(ORIGINAL_CONFIG_DIRS['wb-cn']);
	});

	it('apply：models.json 为顶层数组，settings.json 写入默认模型', async () => {
		expect((await applyConfig('wb-intl', CFG)).ok).toBe(true);

		const data = JSON.parse(fs.readFileSync(modelsFile, 'utf8'));
		expect(Array.isArray(data)).toBe(true);
		expect(data.map((m) => m.id)).toEqual(CFG.models);
		expect(data.every((m) => m.vendor === 'CCB' && m.apiKey === CFG.apiKey)).toBe(true);
		expect(data[0].url).toBe('https://code.btluo.com/v1/chat/completions');
		expect(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).model).toBe(CFG.defaultModel);
	});

	it('保留用户已有配置，回滚可还原', async () => {
		const dir = path.join(TMP, 'wbai');
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(modelsFile, JSON.stringify([{ id: 'user-own', vendor: 'User', apiKey: 'sk-user' }]));
		fs.writeFileSync(settingsFile, JSON.stringify({ model: 'user-own', claw: { channels: {} } }));

		await applyConfig('wb-intl', CFG);
		expect(JSON.parse(fs.readFileSync(modelsFile, 'utf8')).map((m) => m.id)).toEqual(['user-own', ...CFG.models]);
		expect(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).claw).toEqual({ channels: {} });

		await rollbackConfig('wb-intl');
		expect(JSON.parse(fs.readFileSync(modelsFile, 'utf8')).map((m) => m.id)).toEqual(['user-own']);
		expect(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).model).toBe('user-own');
	});

	it('rollback（无备份 → 删除新建文件）', async () => {
		await applyConfig('wb-intl', CFG);
		expect((await rollbackConfig('wb-intl')).ok).toBe(true);
		expect(fs.existsSync(modelsFile)).toBe(false);
		expect(fs.existsSync(settingsFile)).toBe(false);
	});
});

describe('OpenCode 桌面版 JSON/JSONC 写入与回滚', () => {
	const registration = { ...CLIENTS.find((c) => c.id === 'opencode') };
	const root = path.join(TMP, 'opencode');
	const jsonFile = path.join(root, 'opencode.json');
	const jsoncFile = path.join(root, 'opencode.jsonc');
	let restoreClient;
	let savedConfigDir;
	let guard;

	beforeEach(() => {
		cleanTmp();
		guard = realSnapshot();
		restoreClient = patchClient('opencode', { homeDir: '.ccb-test-tmp/opencode' });
		savedConfigDir = process.env.OPENCODE_CONFIG_DIR;
		delete process.env.OPENCODE_CONFIG_DIR;
	});
	afterEach(() => {
		try {
			expect(realSnapshot()).toBe(guard);
		} finally {
			restoreClient();
			if (savedConfigDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
			else process.env.OPENCODE_CONFIG_DIR = savedConfigDir;
			cleanTmp();
		}
	});

	function write(file, text) {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
	}
	function read(file) {
		return parseJsonc(fs.readFileSync(file, 'utf8'));
	}

	it('注册信息要求真实桌面程序，共享配置目录不能单独证明已安装', () => {
		expect(registration).toMatchObject({
			writer: 'opencode',
			exeNames: ['OpenCode.exe'],
			homeDir: '.config/opencode',
			homeDirShared: true,
			requireExe: true,
		});
	});

	it('真实旧版 provider.codeb 原地更新，JSONC 最后层覆盖默认模型且双文件可逆', async () => {
		const originalJson = `{
  // global comment
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "codeb": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Codeb Relay",
      "options": {
        "apiKey": "old-key",
        "baseURL": "https://old.example/v1", // endpoint comment
        "headers": { "X-Keep": "yes" },
      },
      "models": {
        "stale": { "name": "Stale" },
        "model-a": { "name": "Custom A" }, // model comment
      },
      "unknown": { "keep": true }
    },
    "other": { "npm": "other-package", "options": { "apiKey": "keep-other-key" } }
  },
  "model": "other/json",
  "otherSetting": { "keep": true }
}
`;
		const originalJsonc = `{
  // last layer wins
  "$schema": "https://opencode.ai/config.json",
  "model": "other/jsonc",
  "unrelated": true,
}
`;
		write(jsonFile, originalJson);
		write(jsoncFile, originalJsonc);
		const result = await applyConfig('opencode', { ...CFG, defaultModel: 'model-b' });
		expect(result.ok).toBe(true);
		expect(fs.readFileSync(jsonFile + '.bak', 'utf8')).toBe(originalJson);
		expect(fs.readFileSync(jsoncFile + '.bak', 'utf8')).toBe(originalJsonc);

		const data = read(jsonFile);
		const provider = data.provider.codeb;
		expect(data.providers).toBeUndefined();
		expect(provider.name).toBe('Codeb Relay');
		expect(provider.npm).toBe('@ai-sdk/openai-compatible');
		expect(provider.options).toMatchObject({ baseURL: CFG.apiBase, apiKey: CFG.apiKey });
		expect(provider.options.headers).toEqual({ 'X-Keep': 'yes' });
		expect(provider.unknown).toEqual({ keep: true });
		expect(Object.keys(provider.models).sort()).toEqual([...CFG.models].sort());
		expect(provider.models['model-a'].name).toBe('Custom A');
		expect(data.provider.other.options.apiKey).toBe('keep-other-key');
		expect(data.model).toBe('other/json');
		expect(data.otherSetting).toEqual({ keep: true });
		expect(read(jsoncFile).model).toBe('codeb/model-b');
		expect(read(jsoncFile).unrelated).toBe(true);
		const jsonText = fs.readFileSync(jsonFile, 'utf8');
		expect(jsonText).toContain('// global comment');
		expect(jsonText).toContain('// endpoint comment');
		expect(jsonText).toContain('// model comment');
		expect(fs.readFileSync(jsoncFile, 'utf8')).toContain('// last layer wins');

		expect((await rollbackConfig('opencode')).ok).toBe(true);
		expect(fs.readFileSync(jsonFile, 'utf8')).toBe(originalJson);
		expect(fs.readFileSync(jsoncFile, 'utf8')).toBe(originalJsonc);
	});

	it('全新安装写新版 providers.codeb，回滚删除新建文件', async () => {
		expect((await applyConfig('opencode', CFG)).ok).toBe(true);
		expect(fs.existsSync(jsoncFile)).toBe(false);
		const data = read(jsonFile);
		expect(data.model).toBe('codeb/model-a');
		expect(data.providers.codeb).toMatchObject({
			name: 'CCB',
			package: '@opencode/ai/providers/openai-compatible',
			settings: { baseURL: CFG.apiBase, apiKey: CFG.apiKey },
		});
		expect(Object.keys(data.providers.codeb.models)).toEqual(CFG.models);
		expect((await rollbackConfig('opencode')).ok).toBe(true);
		expect(fs.existsSync(jsonFile)).toBe(false);
	});

	it('新版 JSONC 保留注释、尾逗号、未知字段和其他供应商', async () => {
		const original = `{
  // retain this comment
  "providers": {
    "codeb": {
      "package": "old-package",
      "settings": { "baseURL": "https://old.example/v1", "apiKey": "old", "timeout": 123 },
      "models": { "stale": { "name": "Stale" }, "model-a": { "name": "Keep A" } },
      "custom": true,
    },
    "other": { "package": "other-package" },
  },
  "model": "codeb/stale",
  "unrelated": { "keep": true },
}
`;
		write(jsoncFile, original);
		expect((await applyConfig('opencode', CFG)).ok).toBe(true);
		const data = read(jsoncFile);
		expect(data.providers.codeb.package).toBe('@opencode/ai/providers/openai-compatible');
		expect(data.providers.codeb.settings.timeout).toBe(123);
		expect(data.providers.codeb.custom).toBe(true);
		expect(data.providers.codeb.models['model-a'].name).toBe('Keep A');
		expect(data.providers.codeb.models.stale).toBeUndefined();
		expect(data.providers.other).toEqual({ package: 'other-package' });
		expect(data.model).toBe('codeb/model-a');
		expect(data.unrelated).toEqual({ keep: true });
		expect(fs.readFileSync(jsoncFile, 'utf8')).toContain('// retain this comment');
		expect((await rollbackConfig('opencode')).ok).toBe(true);
		expect(fs.readFileSync(jsoncFile, 'utf8')).toBe(original);
	});

	it('同一文件或跨文件存在重复 codeb 时拒绝写入且不创建备份', async () => {
		const cases = [
			['{"provider":{"codeb":{}}}', '{"providers":{"codeb":{}}}'],
			['{"provider":{"codeb":{}},"providers":{"codeb":{}}}', null],
		];
		for (const [json, jsonc] of cases) {
			fs.rmSync(root, { recursive: true, force: true });
			write(jsonFile, json);
			if (jsonc !== null) write(jsoncFile, jsonc);
			const result = await applyConfig('opencode', CFG);
			expect(result.ok).toBe(false);
			expect(result.error).toContain('多个');
			expect(fs.readFileSync(jsonFile, 'utf8')).toBe(json);
			if (jsonc !== null) expect(fs.readFileSync(jsoncFile, 'utf8')).toBe(jsonc);
			expect(fs.existsSync(jsonFile + '.bak')).toBe(false);
			expect(fs.existsSync(jsoncFile + '.bak')).toBe(false);
		}
	});

	it('malformed JSON、非对象根节点和错误供应商形状均不落盘', async () => {
		for (const source of ['{', '[]', '{"provider":[]}']) {
			fs.rmSync(root, { recursive: true, force: true });
			write(jsonFile, source);
			const result = await applyConfig('opencode', CFG);
			expect(result.ok).toBe(false);
			expect(fs.readFileSync(jsonFile, 'utf8')).toBe(source);
			expect(fs.existsSync(jsonFile + '.bak')).toBe(false);
			expect(fs.existsSync(jsoncFile)).toBe(false);
		}
	});

	it('OPENCODE_CONFIG_DIR 隔离生效，非法默认模型回退到清单首项', async () => {
		const override = path.join(TMP, 'opencode-override');
		process.env.OPENCODE_CONFIG_DIR = override;
		expect((await applyConfig('opencode', { ...CFG, defaultModel: 'not-listed' })).ok).toBe(true);
		const overrideFile = path.join(override, 'opencode.json');
		expect(read(overrideFile).model).toBe('codeb/model-a');
		expect(fs.existsSync(jsonFile)).toBe(false);
		expect((await rollbackConfig('opencode')).ok).toBe(true);
		expect(fs.existsSync(overrideFile)).toBe(false);
	});

	it('备份丢失时只清理 CCB，保留其他供应商、设置和注释', async () => {
		write(jsonFile, `{
  // user setting
  "providers": {
    "codeb": { "package": "old", "settings": {}, "models": {} },
    "other": { "package": "other-package", "settings": { "apiKey": "keep-other-key" } }
  },
  "model": "other/model",
  "unrelated": { "keep": true }
}
`);
		expect((await applyConfig('opencode', CFG)).ok).toBe(true);
		fs.rmSync(jsonFile + '.bak');
		expect((await rollbackConfig('opencode')).ok).toBe(true);
		const data = read(jsonFile);
		expect(data.providers.codeb).toBeUndefined();
		expect(data.providers.other.settings.apiKey).toBe('keep-other-key');
		expect(data.model).toBeUndefined();
		expect(data.unrelated).toEqual({ keep: true });
		expect(fs.readFileSync(jsonFile, 'utf8')).toContain('// user setting');
	});
});

describe('Claude Code 桌面版策略写入与精确回滚', () => {
	const registration = { ...CLIENTS.find((c) => c.id === 'claude-code') };
	const userKey = 'HKCU\\CCB-TEST\\Policies\\Claude';
	const machineKey = 'HKLM\\CCB-TEST\\Policies\\Claude';
	const backupFile = path.join(TMP, 'claude-code-policy-backup.json');
	let restoreClient;
	let guard;
	let registry;
	let roots;
	let writes;
	let proxySessions;
	let proxyStops;

	function seed(root, values) {
		roots.set(root, new Map(Object.entries(values).map(([name, value]) => [name, { ...value }])));
	}
	function read(root) {
		return roots.has(root) ? Object.fromEntries([...roots.get(root)].map(([name, value]) => [name, { ...value }])) : null;
	}

	beforeEach(() => {
		cleanTmp();
		guard = realSnapshot();
		restoreClient = patchClient('claude-code', { policyKey: userKey, managedPolicyKey: machineKey, policyBackupFile: backupFile });
		roots = new Map();
		writes = [];
		proxySessions = [];
		proxyStops = 0;
		registry = {
			read,
			write(root, name, value) {
				writes.push({ root, name, value: { ...value } });
				if (!roots.has(root)) roots.set(root, new Map());
				roots.get(root).set(name, { ...value });
			},
			delete(root, name) {
				if (roots.has(root)) roots.get(root).delete(name);
			},
			remove(root) { roots.delete(root); },
		};
		writers.setClaudeCodeRegistry(registry);
		writers.setClaudeCodeSafeStorage(fakeKimiStorage);
		writers.setClaudeCodeProxy({
			async begin(config) {
				const session = {
					config,
					baseUrl: 'http://127.0.0.1:9184',
					committed: false,
					rolledBack: false,
					commit() { this.committed = true; },
					rollback() { this.rolledBack = true; },
				};
				proxySessions.push(session);
				return session;
			},
			async stop() { proxyStops += 1; },
		});
	});
	afterEach(() => {
		try {
			expect(realSnapshot()).toBe(guard);
		} finally {
			writers.setClaudeCodeRegistry(null);
			writers.setClaudeCodeSafeStorage(null);
			writers.setClaudeCodeProxy(null);
			restoreClient();
			cleanTmp();
		}
	});

	it('注册只认带 Electron 资源的桌面程序，共享 .claude 与同名 CLI 不算安装证据', () => {
		expect(registration).toMatchObject({
			writer: 'claudecode', provider: 'anthropic', requireExe: true,
			homeDir: '.claude', homeDirShared: true,
			exeNames: ['claude.exe'], exeRequiredSibling: path.join('resources', 'app.asar'),
			appx: {
				name: 'Claude', familyName: 'Claude_pzs8sxrjxfjjc', exe: 'claude.exe', readManifest: true,
				requiredSibling: path.join('resources', 'app.asar'),
			},
		});
		const dir = path.join(TMP, 'claude-app');
		const exe = path.join(dir, 'claude.exe');
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(exe, 'cli fixture');
		const clients = require('../electron/lib/clients');
		expect(clients.resolveCustomExe(registration, exe)).toBe(null);
		expect(clients.validateCustomPath(registration, exe).matched).toBe('none');
		const { findLaunchExe } = require('../electron/lib/launcher');
		expect(findLaunchExe(registration, { details: { customPath: exe, pathMatched: 'none' } })).toBe(null);
		fs.mkdirSync(path.join(dir, 'resources'), { recursive: true });
		fs.writeFileSync(path.join(dir, 'resources', 'app.asar'), 'desktop fixture');
		expect(clients.resolveCustomExe(registration, exe)).toBe(exe);
		expect(clients.validateCustomPath(registration, exe).matched).toBe('strong');
		expect(findLaunchExe(registration, { details: { customPath: exe, customResolvedExe: exe } })).toBe(exe);
	});

	it('全新策略开启网关发现并固定默认模型，回滚删除新建空策略项并停止代理', async () => {
		const result = await applyConfig('claude-code', { ...CFG, defaultModel: 'model-b' });
		expect(result.ok).toBe(true);
		expect(read(userKey)).toMatchObject({
			inferenceProvider: { type: 'REG_SZ', data: 'gateway' },
			inferenceCredentialKind: { type: 'REG_SZ', data: 'static' },
			inferenceGatewayBaseUrl: { type: 'REG_SZ', data: 'http://127.0.0.1:9184' },
			inferenceGatewayApiKey: { type: 'REG_SZ', data: CFG.apiKey },
			inferenceGatewayAuthScheme: { type: 'REG_SZ', data: 'bearer' },
			modelDiscoveryEnabled: { type: 'REG_DWORD', data: '1' },
			alwaysStartWithDefaultModel: { type: 'REG_DWORD', data: '1' },
		});
		expect(read(userKey).inferenceModels).toBeUndefined();
		expect(proxySessions[0].config).toEqual({
			upstream: CFG.anthropicBase,
			models: ['model-b', 'model-a', 'model-c'],
			defaultModel: 'model-b',
		});
		expect(proxySessions[0].committed).toBe(true);
		const backup = JSON.parse(fs.readFileSync(backupFile, 'utf8'));
		expect(backup.keyExisted).toBe(false);
		expect(Object.values(backup.values).every((value) => value === null)).toBe(true);
		expect((await rollbackConfig('claude-code')).ok).toBe(true);
		expect(read(userKey)).toBe(null);
		expect(proxyStops).toBe(1);
	});

	it('旧版六项备份可直接续写和回滚，新增策略也被清理', async () => {
		const legacyValues = Object.fromEntries([
			'inferenceProvider', 'inferenceCredentialKind', 'inferenceGatewayBaseUrl',
			'inferenceGatewayApiKey', 'inferenceGatewayAuthScheme', 'inferenceModels',
		].map((name) => [name, null]));
		fs.mkdirSync(path.dirname(backupFile), { recursive: true });
		fs.writeFileSync(backupFile, JSON.stringify({
			version: 2, policyKey: userKey, keyExisted: false, values: legacyValues,
		}, null, 2) + '\n');
		seed(userKey, {
			inferenceProvider: { type: 'REG_SZ', data: 'gateway' },
			inferenceModels: { type: 'REG_SZ', data: '["old-model"]' },
		});
		const legacyBackup = fs.readFileSync(backupFile, 'utf8');
		expect((await applyConfig('claude-code', CFG)).ok).toBe(true);
		expect(read(userKey).alwaysStartWithDefaultModel).toEqual({ type: 'REG_DWORD', data: '1' });
		expect(read(userKey).modelDiscoveryEnabled).toEqual({ type: 'REG_DWORD', data: '1' });
		expect(read(userKey).inferenceModels).toBeUndefined();
		expect(fs.readFileSync(backupFile, 'utf8')).toBe(legacyBackup);
		expect((await rollbackConfig('claude-code')).ok).toBe(true);
		expect(read(userKey)).toBe(null);
	});

	it('保留原值类型与无关策略，重复写入不覆盖首次备份，回滚逐值复原', async () => {
		const original = {
			inferenceGatewayBaseUrl: { type: 'REG_EXPAND_SZ', data: '%OLD_CLAUDE_ROOT%' },
			inferenceGatewayApiKey: { type: 'REG_SZ', data: 'sk-original-claude-key' },
			inferenceModels: { type: 'REG_SZ', data: '["old-model"]' },
			modelDiscoveryEnabled: { type: 'REG_DWORD', data: '0x1' },
			alwaysStartWithDefaultModel: { type: 'REG_DWORD', data: '0x0' },
			userManagedSetting: { type: 'REG_DWORD', data: '0x1' },
		};
		seed(userKey, original);
		expect((await applyConfig('claude-code', CFG)).ok).toBe(true);
		expect(read(userKey).userManagedSetting).toEqual(original.userManagedSetting);
		const firstBackup = fs.readFileSync(backupFile, 'utf8');
		expect(firstBackup).not.toContain('sk-original-claude-key');
		expect(JSON.parse(firstBackup).values.inferenceGatewayApiKey.encryption).toBe('safeStorage.v1');
		expect((await applyConfig('claude-code', { ...CFG, apiKey: 'sk-second-key', defaultModel: 'model-c' })).ok).toBe(true);
		expect(fs.readFileSync(backupFile, 'utf8')).toBe(firstBackup);
		expect(proxySessions[1].config.defaultModel).toBe('model-c');
		expect(proxySessions[1].config.models[0]).toBe('model-c');
		expect((await rollbackConfig('claude-code')).ok).toBe(true);
		expect(read(userKey)).toEqual(original);
	});

	it('机器级管理策略存在时拒绝写入，且不创建备份或改动用户策略', async () => {
		seed(machineKey, { inferenceProvider: { type: 'REG_SZ', data: 'managed' } });
		const original = { userSetting: { type: 'REG_SZ', data: 'keep' } };
		seed(userKey, original);
		const result = await applyConfig('claude-code', CFG);
		expect(result.ok).toBe(false);
		expect(result.error).toContain('HKLM');
		expect(read(userKey)).toEqual(original);
		expect(fs.existsSync(backupFile)).toBe(false);
		expect(writes).toEqual([]);
	});

	it('中途写入失败立即恢复全部原值与类型', async () => {
		const original = {
			inferenceProvider: { type: 'REG_SZ', data: 'original' },
			inferenceGatewayBaseUrl: { type: 'REG_EXPAND_SZ', data: '%ORIGINAL%' },
			unrelated: { type: 'REG_SZ', data: 'keep' },
		};
		seed(userKey, original);
		let failed = false;
		const baseWrite = registry.write;
		registry.write = (root, name, value) => {
			if (name === 'inferenceGatewayAuthScheme' && !failed) {
				failed = true;
				throw new Error('fixture write failed');
			}
			baseWrite(root, name, value);
		};
		const result = await applyConfig('claude-code', CFG);
		expect(result.ok).toBe(false);
		expect(result.error).toContain('已恢复原策略');
		expect(read(userKey)).toEqual(original);
		expect(proxySessions[0].rolledBack).toBe(true);
	});

	it('新增布尔策略写入失败时恢复原 DWORD 并清理本轮值', async () => {
		const original = {
			inferenceProvider: { type: 'REG_SZ', data: 'original' },
			modelDiscoveryEnabled: { type: 'REG_DWORD', data: '0x1' },
			alwaysStartWithDefaultModel: { type: 'REG_DWORD', data: '0x0' },
			unrelated: { type: 'REG_SZ', data: 'keep' },
		};
		seed(userKey, original);
		const baseWrite = registry.write;
		let failed = false;
		registry.write = (root, name, value) => {
			if (name === 'alwaysStartWithDefaultModel' && !failed) {
				failed = true;
				throw new Error('DWORD fixture write failed');
			}
			baseWrite(root, name, value);
		};
		const result = await applyConfig('claude-code', CFG);
		expect(result.ok).toBe(false);
		expect(result.error).toContain('已恢复原策略');
		expect(read(userKey)).toEqual(original);
		expect(proxySessions[0].rolledBack).toBe(true);
	});

	it('重复配置中途失败只恢复本轮之前的状态，首次备份仍保持原样', async () => {
		seed(userKey, { inferenceProvider: { type: 'REG_SZ', data: 'original' } });
		expect((await applyConfig('claude-code', CFG)).ok).toBe(true);
		const beforeSecondApply = read(userKey);
		const firstBackup = fs.readFileSync(backupFile, 'utf8');
		const baseWrite = registry.write;
		let failed = false;
		registry.write = (root, name, value) => {
			if (name === 'inferenceGatewayApiKey' && !failed) {
				failed = true;
				throw new Error('second apply failed');
			}
			baseWrite(root, name, value);
		};
		expect((await applyConfig('claude-code', { ...CFG, apiKey: 'sk-new-key' })).ok).toBe(false);
		expect(read(userKey)).toEqual(beforeSecondApply);
		expect(proxySessions[1].rolledBack).toBe(true);
		expect(fs.readFileSync(backupFile, 'utf8')).toBe(firstBackup);
	});

	it('损坏备份在任何注册表写入前被拒绝', async () => {
		const original = { userSetting: { type: 'REG_SZ', data: 'keep' } };
		seed(userKey, original);
		fs.mkdirSync(path.dirname(backupFile), { recursive: true });
		fs.writeFileSync(backupFile, '{broken');
		const result = await applyConfig('claude-code', CFG);
		expect(result.ok).toBe(false);
		expect(read(userKey)).toEqual(original);
		expect(writes).toEqual([]);
	});

	it('默认模型不在清单时回退首项并去重，上游不重复 /v1，策略使用本地目录', async () => {
		const cfg = {
			...CFG, anthropicBase: 'https://code.example.test/v1///',
			models: ['model-a', 'model-a', 'model-b'], defaultModel: 'not-listed',
		};
		expect((await applyConfig('claude-code', cfg)).ok).toBe(true);
		expect(proxySessions[0].config).toEqual({
			upstream: 'https://code.example.test',
			models: ['model-a', 'model-b'],
			defaultModel: 'model-a',
		});
		expect(read(userKey).inferenceGatewayBaseUrl.data).toBe('http://127.0.0.1:9184');
		expect(read(userKey).inferenceModels).toBeUndefined();
	});

	it('本地代理启动失败时不写入任何策略，并恢复本轮之前的状态', async () => {
		const original = { inferenceProvider: { type: 'REG_SZ', data: 'original' } };
		seed(userKey, original);
		writers.setClaudeCodeProxy({
			async begin() { throw new Error('fixture proxy unavailable'); },
			async stop() {},
		});
		const result = await applyConfig('claude-code', CFG);
		expect(result.ok).toBe(false);
		expect(result.error).toContain('fixture proxy unavailable');
		expect(read(userKey)).toEqual(original);
		expect(writes).toEqual([]);
	});

	it('安全存储不可用时不明文备份旧 API Key，也不修改注册表', async () => {
		const original = { inferenceGatewayApiKey: { type: 'REG_SZ', data: 'sk-must-not-be-plaintext' } };
		seed(userKey, original);
		writers.setClaudeCodeSafeStorage({ isEncryptionAvailable: () => false });
		const result = await applyConfig('claude-code', CFG);
		expect(result.ok).toBe(false);
		expect(result.error).toContain('安全存储');
		expect(read(userKey)).toEqual(original);
		expect(writes).toEqual([]);
		expect(proxySessions).toHaveLength(0);
		expect(fs.existsSync(backupFile)).toBe(false);
	});
});

describe('Qoder 加密缓存格式', () => {
	const IKM = 'test-machine-id-0123456789abcdef';

	it('往返一致', async () => {
		const plain = JSON.stringify([{ key: 'ccb/model-a', provider: 'custom' }], null, 2);
		const enc = await qoderEncrypt(plain, IKM);
		expect(await qoderDecrypt(enc, IKM)).toBe(plain);
	});

	it('密文带 QMC 版本头（base64 解码后前 4 字节）', async () => {
		const enc = await qoderEncrypt('[]', IKM);
		const raw = Buffer.from(enc, 'base64');
		expect(raw.subarray(0, 3).toString('ascii')).toBe('QMC');
		expect(raw[3]).toBe(1);
	});

	it('密钥不匹配或格式不符时返回 null', async () => {
		const enc = await qoderEncrypt('[]', IKM);
		expect(await qoderDecrypt(enc, 'other-machine-id')).toBe(null);
		expect(await qoderDecrypt('not-a-valid-ciphertext', IKM)).toBe(null);
		expect(await qoderDecrypt('', IKM)).toBe(null);
	});
});

describe('QoderWork BYOK 行（纯函数）', () => {
	it('字段与 api_key 编码符合客户端 decodeParameter 约定', () => {
		const row = qoderWorkRow({ apiKey: 'sk-ccb-x', apiBase: 'https://code.btluo.com/v1' }, 'glm-5.3', 1700000000);
		expect(row.key).toBe('ccb/glm-5.3');
		expect(row.url).toBe('https://code.btluo.com/v1/chat/completions');
		expect(row.style).toBe('openai');
		expect(row.format).toBe('openai');
		expect(row.model).toBe('glm-5.3');
		/* provider 留空，客户端 normalizeProvider 会回落到 style */
		expect(row.provider).toBe(null);
		expect(row.max_input_tokens).toBeGreaterThan(0);
		expect(row.created_at).toBe(1700000000);

		const params = JSON.parse(row.encrypted_parameters);
		expect(params.api_key.encoding).toBe('plainBase64');
		expect(Buffer.from(params.api_key.value, 'base64').toString('utf8')).toBe('sk-ccb-x');
	});
});

describe('进程守卫解析（纯函数）', () => {
	const { parseTasklistNames } = require('../electron/lib/proc');

	it('能解析带空格的进程名（曾检测不到 → 运行中仍写入 → 被客户端回写覆盖）', () => {
		const csv =
			'"TRAE SOLO CN.exe","12724","Console","1","181,388 K"\r\n' +
			'"TRAE SOLO CN.exe","1924","Console","1","23,476 K"\r\n';
		expect(parseTasklistNames(csv)).toEqual(['TRAE SOLO CN.exe']);
	});

	it('解析普通进程名并去重', () => {
		const csv = '"Cursor.exe","111","Console","1","10 K"\r\n"Cursor.exe","222","Console","1","20 K"\r\n';
		expect(parseTasklistNames(csv)).toEqual(['Cursor.exe']);
	});

	it('未命中时的本地化提示行不产生结果', () => {
		expect(parseTasklistNames('信息: 没有运行的任务匹配指定标准。\r\n')).toEqual([]);
		expect(parseTasklistNames('INFO: No tasks are running which match the specified criteria.\r\n')).toEqual([]);
		expect(parseTasklistNames('')).toEqual([]);
	});
});

/* 端到端写入/回滚：把客户端的 homeDir / appDirs / configDirs 临时改到测试目录，
 * 全程不触碰用户真实的客户端配置（临时目录在 afterEach 中删除）。 */
describe('新增写入器端到端写入/回滚（临时目录）', () => {
	const CFG2 = {
		apiKey: 'sk-ccb-e2e-key',
		apiBase: 'https://code.btluo.com/v1',
		anthropicBase: 'https://code.btluo.com',
		models: ['glm-5.3', 'kimi-k2'],
		defaultModel: 'glm-5.3',
	};

	let guard;

	beforeEach(() => {
		cleanTmp();
		guard = realSnapshot();
	});
	afterEach(() => {
		expect(realSnapshot()).toBe(guard);
		cleanTmp();
	});

	it('ZCode：写入自定义供应商与当前模型，保留用户供应商，回滚可还原', async () => {
		const restore = patchClient('zcode', { homeDir: '.ccb-test-tmp/zcode' });
		try {
			const v2 = path.join(TMP, 'zcode', 'v2', 'config.json');
			fs.mkdirSync(path.dirname(v2), { recursive: true });
			fs.writeFileSync(
				v2,
				JSON.stringify({ provider: { 'user-own': { name: 'X', kind: 'openai', source: 'custom' } } }, null, 2)
			);

			expect((await applyConfig('zcode', CFG2)).ok).toBe(true);
			const data = JSON.parse(fs.readFileSync(v2, 'utf8'));
			expect(data.provider['user-own']).toBeTruthy();
			expect(data.provider.ccb.kind).toBe('openai-compatible');
			expect(data.provider.ccb.source).toBe('custom');
			expect(data.provider.ccb.options.baseURL).toBe('https://code.btluo.com/v1');
			expect(data.provider.ccb.options.apiKey).toBe(CFG2.apiKey);
			expect(Object.keys(data.provider.ccb.models)).toEqual(['glm-5.3', 'kimi-k2']);

			const cli = JSON.parse(fs.readFileSync(path.join(TMP, 'zcode', 'cli', 'config.json'), 'utf8'));
			expect(cli.model).toBe('ccb/glm-5.3');
			expect(cli.provider.ccb.options.baseURL).toBe('https://code.btluo.com/v1');

			expect((await rollbackConfig('zcode')).ok).toBe(true);
			const after = JSON.parse(fs.readFileSync(v2, 'utf8'));
			expect(after.provider.ccb).toBeUndefined();
			expect(after.provider['user-own']).toBeTruthy();
			expect(fs.existsSync(path.join(TMP, 'zcode', 'cli', 'config.json'))).toBe(false);
		} finally {
			restore();
		}
	});

	it('QoderWork：写加密 customs + agents.db + 默认模型', async () => {
		/* exeNames 置空防止 exe 探测命中真实注册表；桥接另有专测且必须与真实 runtime 隔离 */
		const restore = patchClient('qoderwork-cn', {
			homeDir: '.ccb-test-tmp/qw',
			appDirs: ['.ccb-test-tmp/qwapp'],
			exeNames: [],
		});
		const savedBridge = process.env.CCB_QW_BRIDGE;
		process.env.CCB_QW_BRIDGE = 'off';
		try {
			const root = path.join(TMP, 'qw');
			fs.mkdirSync(path.join(root, '.auth'), { recursive: true });
			fs.writeFileSync(path.join(root, '.auth', 'machine_id'), 'test-machine-id-abcdef');
			fs.mkdirSync(path.join(root, '.models', 'uid-1'), { recursive: true });
			fs.writeFileSync(
				path.join(root, '.models', 'default'),
				JSON.stringify({ key: 'qmodel_38max', uid: 'uid-1', scene: 'assistant', updatedAt: 1 })
			);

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

			expect((await applyConfig('qoderwork-cn', CFG2)).ok).toBe(true);

			const db = new DatabaseSync(dbFile, { readOnly: true });
			const rows = db.prepare('SELECT * FROM byok_custom_models ORDER BY key').all();
			db.close();
			expect(rows.map((r) => r.key)).toEqual(['ccb/glm-5.3', 'ccb/kimi-k2']);
			expect(rows[0].url).toBe('https://code.btluo.com/v1/chat/completions');
			expect(rows[0].style).toBe('openai');
			const params = JSON.parse(rows[0].encrypted_parameters);
			expect(Buffer.from(params.api_key.value, 'base64').toString('utf8')).toBe(CFG2.apiKey);

			/* 加密 customs 可被同一 machine_id 解出；QoderWork 的 provider 必须是 'custom'
			 * （worker 的 Zxn 只对空/custom 透传 url，'ccb' 会丢 url → 桥缺中转地址） */
			const customs = fs.readFileSync(path.join(root, '.models', 'uid-1', 'customs'), 'utf8');
			const plain = await qoderDecrypt(customs, 'test-machine-id-abcdef');
			expect(plain).toBeTruthy();
			const customsArr = JSON.parse(plain);
			expect(customsArr.map((m) => m.key)).toEqual(['ccb/glm-5.3', 'ccb/kimi-k2']);
			expect(customsArr.every((m) => m.provider === 'custom' && typeof m.url === 'string' && m.url.startsWith('https://'))).toBe(true);

			/* 默认模型指向 CCB，scene 保留 */
			const def = JSON.parse(fs.readFileSync(path.join(root, '.models', 'default'), 'utf8'));
			expect(def.key).toBe('ccb/glm-5.3');
			expect(def.scene).toBe('assistant');
			expect(def.uid).toBe('uid-1');

			expect((await rollbackConfig('qoderwork-cn')).ok).toBe(true);
			const db2 = new DatabaseSync(dbFile, { readOnly: true });
			expect(db2.prepare('SELECT COUNT(*) c FROM byok_custom_models').get().c).toBe(0);
			db2.close();
		} finally {
			if (savedBridge === undefined) delete process.env.CCB_QW_BRIDGE;
			else process.env.CCB_QW_BRIDGE = savedBridge;
			restore();
		}
	});

	it('千问办公：写 agents.db + qwork 默认模型，不触碰 QoderWork customs', async () => {
		const restore = patchClient('qwenwork-cn', {
			homeDir: '.ccb-test-tmp/qwen',
			appDirs: ['.ccb-test-tmp/qwenapp'],
			exeNames: [],
		});
		const savedBridge = process.env.CCB_QWENWORK_BRIDGE;
		process.env.CCB_QWENWORK_BRIDGE = 'off';
		try {
			const root = path.join(TMP, 'qwen');
			fs.mkdirSync(path.join(root, '.models'), { recursive: true });
			fs.writeFileSync(
				path.join(root, '.models', 'default'),
				JSON.stringify({ key: 'flash', uid: 'uid-qwen', scene: 'qwork', updatedAt: 1 })
			);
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
			seed.prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, 1)').run('modelLevel', JSON.stringify('flash'));
			seed.prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, 1)').run('theme', JSON.stringify('dark'));
			seed.close();

			expect((await applyConfig('qwenwork-cn', CFG2)).ok).toBe(true);
			const db = new DatabaseSync(dbFile, { readOnly: true });
			const rows = db.prepare('SELECT * FROM byok_custom_models ORDER BY key').all();
			const settings = db.prepare("SELECT key, value FROM app_settings WHERE key IN ('modelLevel', 'theme') ORDER BY key").all();
			db.close();
			expect(settings).toEqual([
				{ key: 'modelLevel', value: '"ccb/glm-5.3"' },
				{ key: 'theme', value: '"dark"' },
			]);
			expect(rows.map((r) => r.key)).toEqual(['ccb/glm-5.3', 'ccb/kimi-k2']);
			expect(rows[0].url).toBe('https://code.btluo.com/v1/chat/completions');
			expect(rows[0].style).toBe('openai');
			expect(Buffer.from(JSON.parse(rows[0].encrypted_parameters).api_key.value, 'base64').toString('utf8')).toBe(CFG2.apiKey);
			const def = JSON.parse(fs.readFileSync(path.join(root, '.models', 'default'), 'utf8'));
			expect(def).toMatchObject({ key: 'ccb/glm-5.3', uid: 'uid-qwen', scene: 'qwork' });
			expect(fs.existsSync(path.join(root, '.models', 'uid-qwen', 'customs'))).toBe(false);

			expect((await rollbackConfig('qwenwork-cn')).ok).toBe(true);
			const db2 = new DatabaseSync(dbFile, { readOnly: true });
			expect(db2.prepare('SELECT COUNT(*) c FROM byok_custom_models').get().c).toBe(0);
			expect(db2.prepare("SELECT value FROM app_settings WHERE key = 'modelLevel'").get().value).toBe('"flash"');
			db2.close();
		} finally {
			if (savedBridge === undefined) delete process.env.CCB_QWENWORK_BRIDGE;
			else process.env.CCB_QWENWORK_BRIDGE = savedBridge;
			restore();
		}
	});

	it('千问办公：桥接预检失败时自动恢复数据库和默认模型', async () => {
		const install = path.join(TMP, 'qwen-install', '2.3.4-test');
		const asarFile = path.join(install, 'resources', 'app.asar');
		const detected = { details: { customResolvedExe: path.join(install, 'QwenWorkCN.exe') } };
		const restore = patchClient('qwenwork-cn', {
			homeDir: '.ccb-test-tmp/qwen',
			appDirs: ['.ccb-test-tmp/qwenapp'],
			exeNames: [],
		});
		try {
			const root = path.join(TMP, 'qwen');
			fs.mkdirSync(path.join(root, '.models'), { recursive: true });
			const defaultFile = path.join(root, '.models', 'default');
			const originalDefault = JSON.stringify({ key: 'flash', uid: 'uid-qwen', scene: 'qwork' });
			fs.writeFileSync(defaultFile, originalDefault);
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
			seed.prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, 1)').run('modelLevel', JSON.stringify('flash'));
			seed.prepare('INSERT INTO byok_custom_models (key, display_name, model) VALUES (?, ?, ?)')
				.run('user/custom', '用户模型', 'user-model');
			seed.close();
			fs.mkdirSync(path.dirname(asarFile), { recursive: true });
			fs.writeFileSync(asarFile, 'unsupported asar');

			const result = await applyConfig('qwenwork-cn', CFG, detected);
			expect(result.ok).toBe(false);
			expect(result.error).toMatch(/千问办公主进程桥接失败/);
			expect(result.error).toMatch(/app\.asar 头部无效/);
			expect(result.error).toMatch(/请将千问办公升级到最新版后重试/);
			expect(result.error).toMatch(/本次配置已回滚/);
			expect(fs.readFileSync(defaultFile, 'utf8')).toBe(originalDefault);
			expect(fs.readFileSync(asarFile, 'utf8')).toBe('unsupported asar');
			const db = new DatabaseSync(dbFile, { readOnly: true });
			expect(db.prepare('SELECT key FROM byok_custom_models').all()).toEqual([{ key: 'user/custom' }]);
			expect(db.prepare("SELECT value FROM app_settings WHERE key = 'modelLevel'").get().value).toBe('"flash"');
			db.close();
		} finally {
			restore();
		}
	});

	it('AutoClaw：同步模型目录与 OpenClaw 配置，保留用户供应商并完整回滚', async () => {
		const restore = patchClient('autoclaw', {
			homeDir: '.ccb-test-tmp/autoclaw',
			appDirs: ['.ccb-test-tmp/autoclawapp'],
		});
		try {
			const root = path.join(TMP, 'autoclaw');
			const settingsFile = path.join(TMP_APP, 'autoclawapp', 'settings.json');
			const configFile = path.join(root, 'openclaw.json');
			const runtimeFile = path.join(root, 'openclaw.runtime.json');
			fs.mkdirSync(root, { recursive: true });
			fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
			const settings = {
				appearance: { theme: 'dark' },
				models: {
					primary: { provider: 'zai', model: 'zai_auto', alias: 'Auto' },
					catalog: [
						{ provider: 'zai', model: 'zai_auto', alias: 'Auto' },
						{ provider: 'user-own', model: 'keep-me', isCustom: true },
					],
				},
			};
			const config = {
				agents: {
					defaults: {
						model: { primary: 'zai/zai_auto' },
						models: { 'zai/zai_auto': {} },
					},
				},
				models: {
					providers: {
						zai: { baseUrl: 'https://official.invalid', apiKey: 'official-key', models: [] },
						'user-own': { baseUrl: 'https://user.invalid/v1', apiKey: 'user-key', models: [{ id: 'keep-me' }] },
					},
				},
				tools: { fs: { workspaceOnly: true } },
			};
			const runtime = { ...config, runtimeMarker: 'preserve-me' };
			const originals = [settings, config, runtime].map((v) => JSON.stringify(v, null, 2));
			fs.writeFileSync(settingsFile, originals[0]);
			fs.writeFileSync(configFile, originals[1]);
			fs.writeFileSync(runtimeFile, originals[2]);

			expect((await applyConfig('autoclaw', CFG2)).ok).toBe(true);
			const writtenSettings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
			expect(writtenSettings.appearance.theme).toBe('dark');
			expect(writtenSettings.models.primary).toMatchObject({
				provider: 'ccb', model: 'glm-5.3', alias: 'CCB · glm-5.3', isCustom: true,
				baseUrl: CFG2.apiBase, apiKey: CFG2.apiKey,
			});
			expect(writtenSettings.models.catalog.find((m) => m.provider === 'user-own')).toBeTruthy();
			const ccbCatalog = writtenSettings.models.catalog.filter((m) => m.provider === 'ccb');
			expect(ccbCatalog.map((m) => m.model)).toEqual(['glm-5.3', 'kimi-k2']);
			expect(ccbCatalog.every((m) => m.isCustom && m.api === 'openai-completions')).toBe(true);

			const writtenConfig = JSON.parse(fs.readFileSync(configFile, 'utf8'));
			expect(writtenConfig.models.providers['user-own']).toBeTruthy();
			expect(writtenConfig.models.providers.ccb).toMatchObject({
				baseUrl: CFG2.apiBase, apiKey: CFG2.apiKey, api: 'openai-completions',
			});
			expect(writtenConfig.models.providers.ccb.models.map((m) => m.id)).toEqual(CFG2.models);
			expect(writtenConfig.agents.defaults.model.primary).toBe('ccb/glm-5.3');
			expect(writtenConfig.agents.defaults.models['ccb/glm-5.3']).toEqual({});
			expect(writtenConfig.tools.fs.workspaceOnly).toBe(true);
			const writtenRuntime = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
			expect(writtenRuntime.runtimeMarker).toBe('preserve-me');
			expect(writtenRuntime.models.providers.ccb.apiKey).toBe(CFG2.apiKey);

			const files = [settingsFile, configFile, runtimeFile];
			const firstApply = files.map((f) => fs.readFileSync(f, 'utf8'));
			expect((await applyConfig('autoclaw', CFG2)).ok).toBe(true);
			expect(files.map((f) => fs.readFileSync(f, 'utf8'))).toEqual(firstApply);
			expect(files.map((f) => fs.readFileSync(f + '.bak', 'utf8'))).toEqual(originals);

			expect((await rollbackConfig('autoclaw')).ok).toBe(true);
			expect(files.map((f) => fs.readFileSync(f, 'utf8'))).toEqual(originals);
		} finally {
			restore();
		}
	});

	it('AutoClaw2：原生 SQLite BYOK 保留用户连接，重复写入幂等并可完整回滚', async () => {
		const restore = patchClient('autoclaw2', { appDirs: ['.ccb-test-tmp/autoclaw2app'] });
		setAutoClaw2SafeStorage(fakeKimiStorage);
		try {
			const fixture = seedAutoClaw2Roundtrip();
			expect(path.resolve(fixture.userData)).not.toBe(path.resolve(AUTOCLAW2_REAL_APP));
			const originalDb = fs.readFileSync(fixture.dbFile);
			const originalCredentials = fs.readFileSync(fixture.credentialsFile);
			expect((await applyConfig('autoclaw2', CFG2)).ok).toBe(true);
			const first = readAutoClaw2(fixture);
			const ccbRows = first.rows.filter((row) => CFG2.models.includes(row.model));
			expect(ccbRows).toHaveLength(CFG2.models.length);
			for (const row of ccbRows) {
				expect(row.provider).toBe('custom');
				expect(row.kind).toBe('byok');
				expect(row.protocol).toBe('openai-completions');
				expect(row.base_url).toBe(CFG2.apiBase);
				expect(row.route_revision).toMatch(/^custom-compatible:[0-9a-f]{64}$/);
				expect(row.test_status).toBe('succeeded');
				expect(row.pending_credential_version).toBeNull();
				expect(row.pending_route_revision).toBeNull();
			}
			const active = first.rows.filter((row) => row.active === 1);
			expect(active).toHaveLength(1);
			expect(active[0].model).toBe(CFG2.defaultModel);
			expect(first.rows.find((row) => row.connection_id === 'managed-fixture')).toBeTruthy();
			expect(first.rows.find((row) => row.connection_id === 'user-byok-fixture').model).toBe('keep-me');
			const credentials = readAutoClaw2Credentials(fixture);
			for (const row of ccbRows) {
				const key = JSON.stringify([fixture.ownerId, row.connection_id, row.credential_version]);
				expect(credentials[key]).toBe(CFG2.apiKey);
			}
			expect(Object.values(credentials)).toContain('user-secret');
			expect(first.commands.filter((row) => row.provider === 'custom')).toHaveLength(CFG2.models.length);
			const firstBackup = fs.readFileSync(fixture.dbFile + '.ccb.bak');
			const firstCredentials = fs.readFileSync(fixture.credentialsFile);

			expect((await applyConfig('autoclaw2', CFG2)).ok).toBe(true);
			const second = readAutoClaw2(fixture);
			expect(second.rows).toEqual(first.rows);
			expect(second.commands).toEqual(first.commands);
			expect(fs.readFileSync(fixture.credentialsFile).equals(firstCredentials)).toBe(true);
			expect(fs.readFileSync(fixture.dbFile + '.ccb.bak').equals(firstBackup)).toBe(true);

			expect((await rollbackConfig('autoclaw2')).ok).toBe(true);
			expect(fs.readFileSync(fixture.dbFile).equals(originalDb)).toBe(true);
			expect(fs.readFileSync(fixture.credentialsFile).equals(originalCredentials)).toBe(true);
		} finally {
			setAutoClaw2SafeStorage(null);
			restore();
		}
	});

	it('AutoClaw2：数据库写入失败时同时恢复本轮凭据和数据库', async () => {
		const restore = patchClient('autoclaw2', { appDirs: ['.ccb-test-tmp/autoclaw2app'] });
		setAutoClaw2SafeStorage(fakeKimiStorage);
		try {
			const fixture = seedAutoClaw2Roundtrip();
			const db = new DatabaseSync(fixture.dbFile);
			db.exec(`CREATE TRIGGER reject_ccb BEFORE INSERT ON model_connections
				WHEN NEW.provider = 'custom' BEGIN SELECT RAISE(ABORT, 'fixture reject'); END;`);
			db.close();
			const originalDb = fs.readFileSync(fixture.dbFile);
			const originalCredentials = fs.readFileSync(fixture.credentialsFile);
			const result = await applyConfig('autoclaw2', CFG2);
			expect(result.ok).toBe(false);
			expect(result.error).toContain('fixture reject');
			expect(fs.readFileSync(fixture.dbFile).equals(originalDb)).toBe(true);
			expect(fs.readFileSync(fixture.credentialsFile).equals(originalCredentials)).toBe(true);
			expect(readAutoClaw2(fixture).rows).toHaveLength(2);
		} finally {
			setAutoClaw2SafeStorage(null);
			restore();
		}
	});

	it('Kimi：原生 BYOK 保留用户来源，重复写入不重复并可完整回滚', async () => {
		const restore = patchClient('kimi', { appDirs: ['.ccb-test-tmp/kimiapp'] });
		setKimiSafeStorage(fakeKimiStorage);
		try {
			const fixture = seedKimiRoundtrip();
			const nativeBackup = fixture.configFile + '.bak';
			fs.writeFileSync(nativeBackup, 'native-kimi-backup');
			const first = await applyConfig('kimi', CFG);
			expect(first.ok, first.error).toBe(true);
			expect(first.warning).toContain('原生配置已写入');
			expect(first.log.join('\n')).not.toContain('请在模型选择器中重新选择');
			let store = JSON.parse(fs.readFileSync(fixture.storeFile, 'utf8'));
			let account = Object.values(store.accounts)[0];
			expect(account.sources).toHaveLength(2);
			expect(account.active.providers.map((p) => p.id)).toEqual(['byok-user']);
			expect(account.pending.applyState).toBe('written');
			const source = account.sources.find((s) => s.id === 'ccb');
			expect(source.kind).toBe('custom');
			expect(source.discoveryMode).toBe('manual-models');
			expect(source.desired.models.map((m) => m.model)).toEqual(CFG.models);
			expect(source.desired.models.every((m) => m.capabilities.includes('tool_use'))).toBe(true);
			const provider = source.desired.providers[0];
			expect(provider.protocol).toBe('openai');
			expect(provider.baseUrl).toBe(CFG.apiBase);
			expect(store.secrets[provider.credentialRef].encryption).toBe('safeStorage.v1');
			expect(JSON.stringify(store)).not.toContain(CFG.apiKey);
			expect(account.pending.providers.some((p) => p.id === 'byok-user')).toBe(true);

			let config = JSON.parse(fs.readFileSync(fixture.configFile, 'utf8'));
			expect(config.ui).toEqual({ preserve: true });
			expect(config.model.providers['byok-user']).toBeTruthy();
			expect(config.model.providers[provider.id]).toMatchObject({
				type: 'openai', baseUrl: CFG.apiBase, credential: provider.credentialRef,
			});
			expect(config.credentials[provider.credentialRef].apiKey).toBe(CFG.apiKey);
			expect(config.model.current).toBe(`${provider.id}/${CFG.defaultModel}`);
			expect(config.byokSnapshotRev).toBe(account.pending.rev);

			expect((await applyConfig('kimi', CFG)).ok).toBe(true);
			store = JSON.parse(fs.readFileSync(fixture.storeFile, 'utf8'));
			account = Object.values(store.accounts)[0];
			expect(account.sources.filter((s) => s.id === 'ccb')).toHaveLength(1);
			expect(account.pending.providers.filter((p) => p.id.startsWith('byok-ccb-'))).toHaveLength(1);
			expect(account.pending.models.filter((m) => m.sourceId === 'ccb')).toHaveLength(CFG.models.length);
			expect(fs.readFileSync(fixture.storeFile + '.ccb.bak', 'utf8')).toBe(fixture.storeText);
			expect(fs.readFileSync(fixture.configFile + '.ccb.bak', 'utf8')).toBe(fixture.configText);
			expect(fs.readFileSync(nativeBackup, 'utf8')).toBe('native-kimi-backup');

			expect((await rollbackConfig('kimi')).ok).toBe(true);
			expect(fs.readFileSync(fixture.storeFile, 'utf8')).toBe(fixture.storeText);
			expect(fs.readFileSync(fixture.configFile, 'utf8')).toBe(fixture.configText);
			expect(fs.readFileSync(fixture.storageFile, 'utf8')).toBe(fixture.storageText);
			expect(fs.readFileSync(fixture.tokenFile, 'utf8')).toBe(fixture.tokenText);
		} finally {
			setKimiSafeStorage(null);
			restore();
		}
	});

	it('Kimi：没有 CCB 备份时只清理 CCB，保留用户 BYOK', async () => {
		const restore = patchClient('kimi', { appDirs: ['.ccb-test-tmp/kimiapp'] });
		setKimiSafeStorage(fakeKimiStorage);
		try {
			const fixture = seedKimiRoundtrip();
			expect((await applyConfig('kimi', CFG)).ok).toBe(true);
			fs.rmSync(fixture.storeFile + '.ccb.bak');
			fs.rmSync(fixture.configFile + '.ccb.bak');
			const result = await rollbackConfig('kimi');
			expect(result.ok, result.error).toBe(true);
			const storeText = fs.readFileSync(fixture.storeFile, 'utf8');
			const configText = fs.readFileSync(fixture.configFile, 'utf8');
			expect(storeText).not.toContain('byok-ccb-');
			expect(configText).not.toContain('byok-ccb-');
			const store = JSON.parse(storeText);
			const config = JSON.parse(configText);
			const account = Object.values(store.accounts)[0];
			expect(account.sources.map((s) => s.id)).toEqual(['user-source']);
			expect(account.active.models.map((m) => m.alias)).toEqual(['byok-user/keep-me']);
			expect(config.model.providers['byok-user']).toBeTruthy();
			expect(config.model.models['byok-user/keep-me']).toBeTruthy();
			expect(config.credentials['byok-key-user'].apiKey).toBe('user-secret');
			expect(config.ui).toEqual({ preserve: true });
		} finally {
			setKimiSafeStorage(null);
			restore();
		}
	});

	it('Kimi：损坏 JSON 或登录身份不一致时拒绝覆盖', async () => {
		const restore = patchClient('kimi', { appDirs: ['.ccb-test-tmp/kimiapp'] });
		setKimiSafeStorage(fakeKimiStorage);
		try {
			let fixture = seedKimiRoundtrip();
			fs.writeFileSync(fixture.storeFile, '{broken');
			let result = await applyConfig('kimi', CFG);
			expect(result.ok).toBe(false);
			expect(result.error).toMatch(/解析失败/);
			expect(fs.readFileSync(fixture.storeFile, 'utf8')).toBe('{broken');
			expect(fs.readFileSync(fixture.configFile, 'utf8')).toBe(fixture.configText);
			expect(fs.existsSync(fixture.storeFile + '.ccb.bak')).toBe(false);

			cleanTmp();
			fixture = seedKimiRoundtrip({ mismatch: true });
			result = await applyConfig('kimi', CFG);
			expect(result.ok).toBe(false);
			expect(result.error).toMatch(/登录身份校验失败/);
			expect(fs.readFileSync(fixture.storeFile, 'utf8')).toBe(fixture.storeText);
			expect(fs.readFileSync(fixture.configFile, 'utf8')).toBe(fixture.configText);
			expect(fs.readFileSync(fixture.tokenFile, 'utf8')).toBe(fixture.tokenText);
		} finally {
			setKimiSafeStorage(null);
			restore();
		}
	});

	it('CodeBuddy CN：写 models.json 并重指向各工作区的选中模型（带 custom-local: 前缀）', async () => {
		const restore = patchClient('codebuddy-cn', {
			homeDir: '.ccb-test-tmp/cbhome',
			configDirs: [path.join(TMP, 'codebuddy')],
			appDirs: ['.ccb-test-tmp/cbapp'],
		});
		try {
			const cbApp = path.join(TMP_APP, 'cbapp');
			/* 选中模型是 workspace 键：存在各工作区自己的 state.vscdb，不在全局库 */
			const wsDb = path.join(cbApp, 'User', 'workspaceStorage', 'ws-1', 'state.vscdb');
			const globalDb = path.join(cbApp, 'User', 'globalStorage', 'state.vscdb');
			for (const f of [wsDb, globalDb]) {
				fs.mkdirSync(path.dirname(f), { recursive: true });
				const seed = new DatabaseSync(f);
				seed.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
				seed.close();
			}
			const seed = new DatabaseSync(wsDb);
			seed.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
				'Tencent-Cloud.coding-copilot',
				JSON.stringify({
					chatSelectedModelMapV2: JSON.stringify({ craft: 'doubao-1.6' }),
					'CodeBuddy-Endpoint-Cache': 'https://copilot.tencent.com',
				})
			);
			seed.close();

			expect((await applyConfig('codebuddy-cn', CFG2)).ok).toBe(true);

			const models = JSON.parse(fs.readFileSync(path.join(TMP, 'codebuddy', 'models.json'), 'utf8'));
			expect(models.models.map((m) => m.id)).toEqual(['glm-5.3', 'kimi-k2']);
			expect(models.models[0].vendor).toBe('CCB');
			/* 同 WorkBuddy：撞名内置目录的模型必须显式声明可关思考，否则关思考即 REFUSAL */
			expect(models.models.every((m) => m.reasoning?.canDisableThinking === true)).toBe(true);

			const read = new DatabaseSync(wsDb, { readOnly: true });
			const raw = read.prepare('SELECT value FROM ItemTable WHERE key = ?').get('Tencent-Cloud.coding-copilot').value;
			read.close();
			const data = JSON.parse(String(raw));
			/* 已有的 craft 重指向 + 补种 ask，值带 custom-local: 前缀，其余字段原样保留 */
			expect(JSON.parse(data.chatSelectedModelMapV2)).toEqual({
				craft: 'custom-local:glm-5.3',
				ask: 'custom-local:glm-5.3',
			});
			expect(data['CodeBuddy-Endpoint-Cache']).toBe('https://copilot.tencent.com');

			/* 全局库不再被触碰（旧版写错位置，写全局无任何效果） */
			const g = new DatabaseSync(globalDb, { readOnly: true });
			expect(g.prepare('SELECT COUNT(*) c FROM ItemTable WHERE key = ?').get('Tencent-Cloud.coding-copilot').c).toBe(0);
			g.close();

			expect((await rollbackConfig('codebuddy-cn')).ok).toBe(true);
			expect(fs.existsSync(path.join(TMP, 'codebuddy', 'models.json'))).toBe(false);
			/* 工作区库从备份还原：craft 回到用户原值，ask 补种项消失 */
			const back = new DatabaseSync(wsDb, { readOnly: true });
			const raw2 = back.prepare('SELECT value FROM ItemTable WHERE key = ?').get('Tencent-Cloud.coding-copilot').value;
			back.close();
			const data2 = JSON.parse(String(raw2));
			expect(JSON.parse(data2.chatSelectedModelMapV2)).toEqual({ craft: 'doubao-1.6' });
		} finally {
			restore();
		}
	});

	it('CodeBuddy CN：从未选过模型时补种 craft/ask 默认模型', async () => {
		const restore = patchClient('codebuddy-cn', {
			homeDir: '.ccb-test-tmp/cbhome2',
			configDirs: [path.join(TMP, 'codebuddy2')],
			appDirs: ['.ccb-test-tmp/cbapp2'],
		});
		try {
			const cbApp = path.join(TMP_APP, 'cbapp2');
			/* ws-1：键存在但没有 chatSelectedModelMapV2（用户从未在模型切换器里选过）；
			 * ws-2：整个键都不存在（该工作区从未打开过聊天面板）——两种都要补种 */
			const ws1 = path.join(cbApp, 'User', 'workspaceStorage', 'ws-1', 'state.vscdb');
			const ws2 = path.join(cbApp, 'User', 'workspaceStorage', 'ws-2', 'state.vscdb');
			for (const f of [ws1, ws2]) {
				fs.mkdirSync(path.dirname(f), { recursive: true });
				const seed = new DatabaseSync(f);
				seed.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
				seed.close();
			}
			const seed = new DatabaseSync(ws1);
			seed.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(
				'Tencent-Cloud.coding-copilot',
				JSON.stringify({ 'CodeBuddy-Endpoint-Cache': 'https://copilot.tencent.com' })
			);
			seed.close();

			const r = await applyConfig('codebuddy-cn', CFG2);
			expect(r.ok).toBe(true);

			/* models.json 照常写入 */
			const models = JSON.parse(fs.readFileSync(path.join(TMP, 'codebuddy2', 'models.json'), 'utf8'));
			expect(models.models.map((m) => m.id)).toEqual(['glm-5.3', 'kimi-k2']);

			for (const [f, hasKey] of [[ws1, true], [ws2, false]]) {
				const read = new DatabaseSync(f, { readOnly: true });
				const raw = read.prepare('SELECT value FROM ItemTable WHERE key = ?').get('Tencent-Cloud.coding-copilot').value;
				read.close();
				const data = JSON.parse(String(raw));
				expect(JSON.parse(data.chatSelectedModelMapV2)).toEqual({
					craft: 'custom-local:glm-5.3',
					ask: 'custom-local:glm-5.3',
				});
				if (hasKey) expect(data['CodeBuddy-Endpoint-Cache']).toBe('https://copilot.tencent.com');
			}

			expect((await rollbackConfig('codebuddy-cn')).ok).toBe(true);
			expect(fs.existsSync(path.join(TMP, 'codebuddy2', 'models.json'))).toBe(false);
			/* 回滚后：ws-1 恢复原样（无选择字段），ws-2 的键整个被还原为不存在 */
			const r1 = new DatabaseSync(ws1, { readOnly: true });
			const raw1 = r1.prepare('SELECT value FROM ItemTable WHERE key = ?').get('Tencent-Cloud.coding-copilot').value;
			r1.close();
			expect(JSON.parse(String(raw1)).chatSelectedModelMapV2).toBeUndefined();
			const r2 = new DatabaseSync(ws2, { readOnly: true });
			expect(r2.prepare('SELECT COUNT(*) c FROM ItemTable WHERE key = ?').get('Tencent-Cloud.coding-copilot').c).toBe(0);
			r2.close();
		} finally {
			restore();
		}
	});
});

describe('Cline 桌面版 providers.json 写入/回滚', () => {
	const root = path.join(TMP, 'cline');
	const file = path.join(root, 'data', 'settings', 'providers.json');
	let restore;
	let guard;
	let savedOverride;

	beforeEach(() => {
		cleanTmp();
		guard = realSnapshot();
		savedOverride = process.env.CLINE_PROVIDER_SETTINGS_PATH;
		delete process.env.CLINE_PROVIDER_SETTINGS_PATH;
		restore = patchClient('cline', { homeDir: '.ccb-test-tmp/cline' });
	});
	afterEach(() => {
		restore();
		if (savedOverride === undefined) delete process.env.CLINE_PROVIDER_SETTINGS_PATH;
		else process.env.CLINE_PROVIDER_SETTINGS_PATH = savedOverride;
		expect(realSnapshot()).toBe(guard);
		cleanTmp();
	});

	it('桌面版必须以 cline-app.exe 为安装依据，不能仅凭共享的 ~/.cline 判定', () => {
		restore();
		const c = CLIENTS.find((x) => x.id === 'cline');
		expect(c).toMatchObject({
			writer: 'cline', exeNames: ['cline-app.exe'], homeDir: '.cline',
			homeDirShared: true, requireExe: true,
		});
	});

	it('合并真实形状的配置：保留 OAuth/其他供应商/未知字段，激活 CCB 并完整回滚', async () => {
		const original = {
			version: 1,
			lastUsedProvider: 'cline',
			modes: { plan: { provider: 'cline', model: 'user-plan' } },
			repairs: { keep: true },
			providers: {
				'openai-compatible': {
					settings: {
						provider: 'openai-compatible', apiKey: 'old-key', model: 'old-model',
						baseUrl: 'https://old.invalid/v1', headers: { 'X-User': 'keep' }, contextWindow: 64000,
					},
					updatedAt: '2026-01-01T00:00:00.000Z', tokenSource: 'manual', customEntryField: 'keep',
				},
				cline: {
					settings: { provider: 'cline', auth: { accessToken: 'user-oauth', refreshToken: 'keep' } },
					tokenSource: 'oauth',
				},
				'user-provider': { settings: { provider: 'user-provider', apiKey: 'user-key' }, tokenSource: 'manual' },
			},
		};
		const originalText = JSON.stringify(original, null, 2);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, originalText);

		const r = await applyConfig('cline', { ...CFG, apiBase: CFG.apiBase + '///' });
		expect(r.ok, r.error).toBe(true);
		const data = JSON.parse(fs.readFileSync(file, 'utf8'));
		expect(data.lastUsedProvider).toBe('openai-compatible');
		expect(data.modes).toEqual(original.modes);
		expect(data.repairs).toEqual(original.repairs);
		expect(data.providers.cline).toEqual(original.providers.cline);
		expect(data.providers['user-provider']).toEqual(original.providers['user-provider']);
		expect(data.providers['openai-compatible'].customEntryField).toBe('keep');
		expect(data.providers['openai-compatible'].tokenSource).toBe('manual');
		expect(data.providers['openai-compatible'].updatedAt).not.toBe(original.providers['openai-compatible'].updatedAt);
		expect(data.providers['openai-compatible'].settings).toMatchObject({
			provider: 'openai-compatible', apiKey: CFG.apiKey, model: CFG.defaultModel,
			baseUrl: CFG.apiBase, headers: { 'X-User': 'keep' }, contextWindow: 64000,
		});
		expect(fs.readFileSync(file + '.bak', 'utf8')).toBe(originalText);

		expect((await rollbackConfig('cline')).ok).toBe(true);
		expect(fs.readFileSync(file, 'utf8')).toBe(originalText);
	});

	it('全新安装可创建配置，回滚删除新建文件而不留空壳', async () => {
		expect((await applyConfig('cline', { ...CFG, defaultModel: 'model-b' })).ok).toBe(true);
		const data = JSON.parse(fs.readFileSync(file, 'utf8'));
		expect(data).toMatchObject({
			version: 1, lastUsedProvider: 'openai-compatible', modes: {},
			providers: {
				'openai-compatible': {
					settings: {
						provider: 'openai-compatible', apiKey: CFG.apiKey, model: 'model-b', baseUrl: CFG.apiBase,
					},
					tokenSource: 'manual',
				},
			},
		});
		expect((await rollbackConfig('cline')).ok).toBe(true);
		expect(fs.existsSync(file)).toBe(false);
	});

	it('损坏 JSON 或异常 providers 结构拒绝覆盖，原文件逐字节不变', async () => {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		for (const broken of ['{broken', '[]', '{"providers":[]}']) {
			fs.writeFileSync(file, broken);
			const r = await applyConfig('cline', CFG);
			expect(r.ok).toBe(false);
			expect(r.error).toMatch(/Cline/);
			expect(fs.readFileSync(file, 'utf8')).toBe(broken);
			expect(fs.existsSync(file + '.bak')).toBe(false);
		}
	});

	it('默认模型不在清单时回退到首个模型，并支持官方配置路径覆盖', async () => {
		const override = path.join(TMP, 'cline-override', 'custom-providers.json');
		process.env.CLINE_PROVIDER_SETTINGS_PATH = override;
		expect((await applyConfig('cline', { ...CFG, defaultModel: 'not-in-models' })).ok).toBe(true);
		expect(fs.existsSync(file)).toBe(false);
		const data = JSON.parse(fs.readFileSync(override, 'utf8'));
		expect(data.providers['openai-compatible'].settings.model).toBe('model-a');
		expect((await rollbackConfig('cline')).ok).toBe(true);
		expect(fs.existsSync(override)).toBe(false);
	});

	it('备份缺失时只清理 CCB，保留其他供应商并把激活项切回 Cline 账号', async () => {
		const original = {
			version: 1, lastUsedProvider: 'cline', modes: {},
			providers: { cline: { settings: { provider: 'cline', auth: 'keep' }, tokenSource: 'oauth' } },
		};
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, JSON.stringify(original));
		await applyConfig('cline', CFG);
		fs.rmSync(file + '.bak');
		expect((await rollbackConfig('cline')).ok).toBe(true);
		expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(original);
	});
});

/* Codex 桌面版：写入 ~/.codex/config.toml（行级合并 + 内联 bearer 密钥）。
 * 全程在临时目录里做，并用 realSnapshot 护栏确认没碰到真实的 ~/.codex。 */
describe('Codex 桌面版写入（config.toml）', () => {
	const CFG3 = {
		apiKey: 'sk-ccb-codex-key',
		apiBase: 'https://code.btluo.com/v1',
		models: ['glm-5.3', 'kimi-k2'],
		defaultModel: 'glm-5.3',
	};
	const ROOT = path.join(TMP, 'codex');
	const FILE = path.join(ROOT, 'config.toml');
	const CATALOG = path.join(ROOT, 'models.json');
	const APPLY = path.join(TMP, 'codex-apply.json');
	/* 用户现场快照：旧中转（激活）+ 另一条遗留 provider——正是新版 Codex 会拒绝加载的形态
	 * （任一处 wire_api="chat" 都致命：2026-10-08 实测应用弹「Codex configuration could not
	 * be loaded」、CLI 0.161.0 直接 exit 1）。写入器必须把两处都迁移成 responses。 */
	const SEED = [
		'model_provider = "codeb"',
		'model = "claude-sonnet-4-20250514"',
		/* 用户自己的顶层键（Codex 桌面端会写 model_reasoning_effort / notify 这类顶层键）。
		 * TOML 里表头之后的键属于该表，所以它们必须留在我们的 provider 表之前，否则会被
		 * 吞进 [model_providers.ccb]（Codex 报「ignoring N unrecognized configuration
		 * settings」，用户设置静默失效——2026-10-08 实机 doctor 取证）。 */
		'model_reasoning_effort = "high"',
		'notify = [ "hook.exe", "turn-ended" ]',
		'',
		'[model_providers.codeb]',
		'name = "Codeb Relay"',
		'base_url = "https://code.btluo.com/v1"',
		'wire_api = "chat"',
		'env_key = "OPENAI_API_KEY"',
		'',
		'[model_providers.legacy]',
		'name = "Legacy"',
		'base_url = "https://legacy.example.com/v1"',
		"wire_api = 'chat'  # 单引号 + 行尾注释",
		'',
		'[tui]',
		'notifications = true',
		'',
	].join('\n');

	let guard;
	const restoreClient = () =>
		patchClient('codex', { homeDir: '.ccb-test-tmp/codex', codexApplyFile: APPLY });

	beforeEach(() => {
		cleanTmp();
		guard = realSnapshot();
	});
	afterEach(() => {
		expect(realSnapshot()).toBe(guard);
		cleanTmp();
	});

	const writeSeed = () => {
		fs.mkdirSync(ROOT, { recursive: true });
		fs.writeFileSync(FILE, SEED);
	};

	it('写入：顶层指向 ccb、密钥内联；遗留 provider 的 wire_api = chat 全部迁移为 responses，其它内容原样保留', async () => {
		const restore = restoreClient();
		try {
			writeSeed();
			const r = await applyConfig('codex', CFG3);
			expect(r.ok).toBe(true);
			expect((r.log || []).join('\n')).toContain('迁移为 "responses"');

			const text = fs.readFileSync(FILE, 'utf8');
			expect(text).toContain('model_provider = "ccb"');
			expect(text).toContain('model = "glm-5.3"');
			/* 模型选择器的数据源：model_catalog_json 必须指向我们写的目录（正斜杠绝对路径） */
			expect(text).toContain(`model_catalog_json = "${CATALOG.replace(/\\/g, '/')}"`);
			expect(text).toContain('[model_providers.ccb]');
			expect(text).toContain('base_url = "https://code.btluo.com/v1"');
			/* 我们写的块（responses）+ 两处遗留 chat 的迁移：全文件不再残留 chat */
			expect((text.match(/^\s*wire_api\s*=\s*"responses"/gm) || []).length).toBe(3);
			expect(text).not.toMatch(/wire_api\s*=\s*['"]chat['"]/i);
			expect(text).toContain('experimental_bearer_token = "sk-ccb-codex-key"');
			/* 顶层键只出现一次：旧的 model_provider/model 是替换掉的，不是追加 */
			expect(text.match(/^model_provider\s*=/gm).length).toBe(1);
			expect(text.match(/^model\s*=/gm).length).toBe(1);
			/* 用户的其它顶层键必须留在我们的 provider 表之前，否则会被并入该表而失效 */
			const iCcb = text.indexOf('[model_providers.ccb]');
			expect(iCcb).toBeGreaterThan(-1);
			expect(text.indexOf('model_reasoning_effort = "high"')).toBeLessThan(iCcb);
			expect(text.indexOf('notify = [ "hook.exe", "turn-ended" ]')).toBeLessThan(iCcb);
			/* 我们的 provider 表里只有我们写的键，没有混进用户顶层键 */
			const ccbBody = text.slice(iCcb, text.indexOf('[model_providers.codeb]'));
			expect(ccbBody).not.toContain('model_reasoning_effort');
			expect(ccbBody).not.toContain('notify');
			/* 除 wire_api 迁移外，用户原有内容一字不动（含段结构、键与行尾注释） */
			expect(text).toContain('[model_providers.codeb]');
			expect(text).toContain('name = "Codeb Relay"');
			expect(text).toContain('env_key = "OPENAI_API_KEY"');
			expect(text).toContain('[model_providers.legacy]');
			expect(text).toContain('wire_api = "responses"  # 单引号 + 行尾注释');
			expect(text).toContain('[tui]');
			expect(text).toContain('notifications = true');

			expect(JSON.parse(fs.readFileSync(APPLY, 'utf8')).model).toBe('glm-5.3');
		} finally {
			restore();
		}
	});

	it('模型目录：必填字段齐全且 CCB 模型都在（缺任一项 Codex 会拒绝加载整份配置）', async () => {
		const restore = restoreClient();
		try {
			writeSeed();
			await applyConfig('codex', CFG3);
			const data = JSON.parse(fs.readFileSync(CATALOG, 'utf8'));
			expect(data.models.map((m) => m.slug)).toEqual(['glm-5.3', 'kimi-k2']);
			for (const m of data.models) {
				/* CLI 0.161.0 实测：support_verbosity / truncation_policy /
				 * experimental_supported_tools / base_instructions 缺一即 missing field 报错 */
				expect(typeof m.support_verbosity).toBe('boolean');
				expect(m.truncation_policy).toBeTruthy();
				expect(Array.isArray(m.experimental_supported_tools)).toBe(true);
				expect(typeof m.base_instructions).toBe('string');
				expect(m.base_instructions.length).toBeGreaterThan(0);
				expect(m.model_messages.instructions_template).toBe(m.base_instructions);
				expect(m.visibility).toBe('list');
				expect(m.supported_in_api).toBe(true);
				expect(m.context_window).toBeGreaterThan(0);
				expect(m.max_context_window).toBeGreaterThan(0);
			}
		} finally {
			restore();
		}
	});

	it('模型目录：保留其它工具（如 DeepSeek 官方脚本）已有的条目，只增补我们的模型', async () => {
		const restore = restoreClient();
		try {
			writeSeed();
			fs.mkdirSync(ROOT, { recursive: true });
			fs.writeFileSync(CATALOG, JSON.stringify({ models: [{ slug: 'deepseek-flash', display_name: 'DeepSeek-Flash' }] }, null, 2));
			await applyConfig('codex', CFG3);
			const slugs = JSON.parse(fs.readFileSync(CATALOG, 'utf8')).models.map((m) => m.slug);
			expect(slugs).toContain('deepseek-flash');
			expect(slugs).toContain('glm-5.3');
			expect(slugs).toContain('kimi-k2');
		} finally {
			restore();
		}
	});

	it('模型目录：二次写入内容稳定，.bak 恒为首次写入前的原始目录', async () => {
		const restore = restoreClient();
		try {
			writeSeed();
			fs.mkdirSync(ROOT, { recursive: true });
			const ORIGINAL = JSON.stringify({ models: [{ slug: 'user-own', display_name: 'Own' }] }, null, 2);
			fs.writeFileSync(CATALOG, ORIGINAL);
			await applyConfig('codex', CFG3);
			const first = fs.readFileSync(CATALOG, 'utf8');
			await applyConfig('codex', CFG3);
			expect(fs.readFileSync(CATALOG, 'utf8')).toBe(first);
			expect(fs.readFileSync(CATALOG + '.bak', 'utf8')).toBe(ORIGINAL);
		} finally {
			restore();
		}
	});

	it('回滚：目录原本不存在时被删除（不留我们新建的目录）', async () => {
		const restore = restoreClient();
		try {
			writeSeed();
			await applyConfig('codex', CFG3);
			expect(fs.existsSync(CATALOG)).toBe(true);
			await rollbackConfig('codex');
			expect(fs.existsSync(CATALOG)).toBe(false);
			expect(fs.readFileSync(FILE, 'utf8')).toBe(SEED);
		} finally {
			restore();
		}
	});

	it('回滚（无备份兜底）：目录里其它工具的条目保留，只摘掉我们的模型', async () => {
		const restore = restoreClient();
		try {
			writeSeed();
			fs.mkdirSync(ROOT, { recursive: true });
			fs.writeFileSync(CATALOG, JSON.stringify({ models: [{ slug: 'deepseek-flash', display_name: 'DeepSeek-Flash' }] }, null, 2));
			await applyConfig('codex', CFG3);
			fs.rmSync(FILE + '.bak');
			fs.rmSync(CATALOG + '.bak');
			await rollbackConfig('codex');
			const slugs = JSON.parse(fs.readFileSync(CATALOG, 'utf8')).models.map((m) => m.slug);
			expect(slugs).toEqual(['deepseek-flash']);
			expect(fs.readFileSync(FILE, 'utf8')).not.toContain('model_catalog_json');
		} finally {
			restore();
		}
	});

	it('目录纯函数：foreign 条目判定、摘除与合并', () => {
		const ids = ['a', 'b'];
		const mixed = JSON.stringify({ models: [{ slug: 'a' }, { slug: 'x' }] });
		expect(codexCatalogIsOursOnly(mixed, ids)).toBe(false);
		expect(codexCatalogIsOursOnly(JSON.stringify({ models: [{ slug: 'a' }] }), ids)).toBe(true);
		expect(codexCatalogIsOursOnly('', ids)).toBe(true);
		expect(codexCatalogWithout(mixed, ids)).toContain('"x"');
		expect(codexCatalogWithout(mixed, ids)).not.toContain('"a"');
		expect(codexCatalogWithout('not json', ids)).toBe(null);
		const merged = JSON.parse(codexCatalogJson({ models: ['a'], defaultModel: 'a' }, mixed));
		expect(merged.models.map((m) => m.slug)).toEqual(['x', 'a']);
	});

	it('模型列表取不到有效 id 时不写 model_catalog_json：空目录会被 Codex 拒绝加载（客户端直接起不来）', async () => {
		const restore = restoreClient();
		try {
			writeSeed();
			/* applyConfig 只校验数组非空，账号服务下发空 id（['']）时仍会走到写入器 */
			const r = await applyConfig('codex', { ...CFG3, models: [''], defaultModel: '' });
			expect(r.ok).toBe(true);
			expect((r.log || []).join('\n')).toContain('跳过 Codex 模型目录');
			expect(fs.readFileSync(FILE, 'utf8')).not.toContain('model_catalog_json');
			expect(fs.existsSync(CATALOG)).toBe(false);
		} finally {
			restore();
		}
	});

	it('幂等：二次写入不重复 provider 段，.bak 恒为首次写入前的原始文件', async () => {
		const restore = restoreClient();
		try {
			writeSeed();
			await applyConfig('codex', CFG3);
			const first = fs.readFileSync(FILE, 'utf8');
			await applyConfig('codex', CFG3);
			const second = fs.readFileSync(FILE, 'utf8');

			expect(second).toBe(first);
			expect(second.match(/\[model_providers\.ccb\]/g).length).toBe(1);
			expect(fs.readFileSync(FILE + '.bak', 'utf8')).toBe(SEED);
		} finally {
			restore();
		}
	});

	it('修复旧版遗留：被吞进 [model_providers.ccb] 的用户顶层键会被救回顶层', async () => {
		const restore = restoreClient();
		/* 旧版写入器产出的形态：用户的顶层键排在 provider 表之后，被 TOML 语义并入该表
		 * （Codex 报「ignoring N unrecognized configuration settings」并忽略它们）。 */
		const LEGACY = [
			'model_provider = "ccb"',
			'model = "glm-5.3"',
			'',
			'[model_providers.ccb]',
			'name = "CCB"',
			'base_url = "https://code.btluo.com/v1"',
			'wire_api = "chat"',
			'experimental_bearer_token = "sk-ccb-old"',
			'',
			'model_reasoning_effort = "low"',
			'notify = [ "hook.exe", "turn-ended" ]',
			'',
			'[desktop]',
			'followUpQueueMode = "steer"',
			'',
		].join('\n');
		const writeLegacy = () => {
			fs.mkdirSync(ROOT, { recursive: true });
			fs.writeFileSync(FILE, LEGACY);
		};
		try {
			writeLegacy();
			await applyConfig('codex', CFG3);
			const text = fs.readFileSync(FILE, 'utf8');
			const iCcb = text.indexOf('[model_providers.ccb]');
			expect(text.indexOf('model_reasoning_effort = "low"')).toBeLessThan(iCcb);
			expect(text.indexOf('notify = [ "hook.exe", "turn-ended" ]')).toBeLessThan(iCcb);
			expect(text).not.toContain('sk-ccb-old');
			expect(text).toContain('[desktop]');

			/* 兜底回滚同样要把救回的键留在顶层，不能随 provider 表一起删掉 */
			fs.rmSync(FILE + '.bak');
			await rollbackConfig('codex');
			const after = fs.readFileSync(FILE, 'utf8');
			expect(after).not.toContain('[model_providers.ccb]');
			expect(after).toContain('model_reasoning_effort = "low"');
			expect(after).toContain('notify = [ "hook.exe", "turn-ended" ]');
		} finally {
			restore();
		}
	});

	it('救回时按键名去重：顶层已有同名键时不再重复写出（否则 TOML duplicate key 让配置整体加载失败）', async () => {
		const restore = restoreClient();
		/* 实测用户现场：notify 既在顶层，又被旧版吞进 [model_providers.ccb]。
		 * 两份都救回顶层会写出重复键，Codex 直接报 invalid configuration（比 ignored 更致命）。 */
		const DUP = [
			'model_provider = "ccb"',
			'model = "codeb-auto"',
			'',
			'notify = [ "hook.exe", "turn-ended" ]',
			'[model_providers.ccb]',
			'name = "CCB"',
			'base_url = "https://code.btluo.com/v1"',
			'wire_api = "responses"',
			'experimental_bearer_token = "sk-ccb-old"',
			'',
			'model_reasoning_effort = "low"',
			'notify = [ "hook.exe", "turn-ended" ]',
			'',
			'[desktop]',
			'followUpQueueMode = "steer"',
			'',
		].join('\n');
		try {
			fs.mkdirSync(ROOT, { recursive: true });
			fs.writeFileSync(FILE, DUP);
			await applyConfig('codex', CFG3);
			const text = fs.readFileSync(FILE, 'utf8');
			/* notify 全文件只出现一次，且在 provider 表之前 */
			expect(text.match(/^\s*notify\s*=/gm).length).toBe(1);
			expect(text.indexOf('notify =')).toBeLessThan(text.indexOf('[model_providers.ccb]'));
			/* 另一处被吞的键仍被救回顶层 */
			expect(text.indexOf('model_reasoning_effort = "low"')).toBeLessThan(
				text.indexOf('[model_providers.ccb]')
			);
			expect(text).not.toContain('sk-ccb-old');
		} finally {
			restore();
		}
	});

	it('回滚：优先还原备份，与原文件逐字节一致', async () => {
		const restore = restoreClient();
		try {
			writeSeed();
			await applyConfig('codex', CFG3);
			const r = await rollbackConfig('codex');
			expect(r.ok).toBe(true);
			expect(fs.readFileSync(FILE, 'utf8')).toBe(SEED);
			expect(fs.existsSync(APPLY)).toBe(false);
		} finally {
			restore();
		}
	});

	it('无备份时的兜底回滚：精准摘掉 CCB 供应商与默认模型，用户内容保留', async () => {
		const restore = restoreClient();
		try {
			writeSeed();
			await applyConfig('codex', CFG3);
			fs.rmSync(FILE + '.bak');
			await rollbackConfig('codex');

			const text = fs.readFileSync(FILE, 'utf8');
			expect(text).not.toContain('[model_providers.ccb]');
			expect(text).not.toContain('model_provider = "ccb"');
			expect(text).not.toContain('sk-ccb-codex-key');
			expect(text).not.toContain('glm-5.3');
			/* 用户自己的顶层键不受影响（既没被吞进我们的表，也没被回滚误删） */
			expect(text).toContain('model_reasoning_effort = "high"');
			expect(text).toContain('notify = [ "hook.exe", "turn-ended" ]');
			expect(text).toContain('[model_providers.codeb]');
			expect(text).toContain('[tui]');
		} finally {
			restore();
		}
	});

	it('原本没有 config.toml 时：写入新建、回滚删除（不留空文件）', async () => {
		const restore = restoreClient();
		try {
			fs.mkdirSync(ROOT, { recursive: true });
			expect((await applyConfig('codex', CFG3)).ok).toBe(true);
			expect(fs.existsSync(FILE)).toBe(true);
			await rollbackConfig('codex');
			expect(fs.existsSync(FILE)).toBe(false);
		} finally {
			restore();
		}
	});

	it('未安装（应用根不存在）时报错而不是凭空造配置', async () => {
		const restore = restoreClient();
		try {
			const r = await applyConfig('codex', CFG3);
			expect(r.ok).toBe(false);
			expect(r.error).toContain('请先安装并启动');
			expect(r.error).toContain(ROOT);
			expect(fs.existsSync(FILE)).toBe(false);
		} finally {
			restore();
		}
	});
});

/* Qoder CN 桌面版：走 qodercli 的配置目录 ~/.qoder-cn（settings.json 的
 * modelConfigs.customModels + .models/<uid>/customs），不写 main.sqlite。
 * 全程在临时目录里做，并用 realSnapshot 护栏确认没碰到真实的 ~/.qoder-cn。 */
describe('Qoder CN 桌面版写入（settings.json + 加密 customs）', () => {
	const QC = {
		apiKey: 'sk-ccb-qcn-key',
		apiBase: 'https://code.btluo.com/v1',
		anthropicBase: 'https://code.btluo.com',
		models: ['glm-5.3', 'kimi-k2'],
		defaultModel: 'glm-5.3',
	};
	const MACHINE_ID = 'test-machine-id-qcn-0123456789';
	const UID = 'uid-cn-0001';

	let restore;
	let guard;
	const root = path.join(TMP, 'qappcn');
	const settingsFile = path.join(root, 'settings.json');
	const defaultFile = path.join(root, '.models', 'default');
	const customsFile = path.join(root, '.models', UID, 'customs');

	/* 模拟真实情况：用户已有一个自建自定义模型 + 其它设置字段 */
	const seedSettings = () => ({
		aicodingPluginSettingsMigrationVersion: 1,
		enabledPlugins: { 'better-harness@qoder-bundler': true },
		modelConfigs: {
			aliases: { fast: 'ccb/glm-5.3' },
			customModels: [{ key: 'user/own', displayName: 'own', provider: 'user', model: 'own', apiKey: 'sk-user' }],
		},
	});
	/* qodercli 自己维护的默认模型缓存：我们不应该动它 */
	const seedDefault = () => ({ key: 'qmodel_38max', uid: UID, scene: 'app', updatedAt: 1 });

	const readCustoms = async () => JSON.parse(await qoderDecrypt(fs.readFileSync(customsFile, 'utf8'), MACHINE_ID));

	/* 桥接关闭：patchClient 会把 exeNames 换成不存在的进程名（见 patchClient 注释），
	 * runtime 探测（exe + SDK 日志兜底）在本机必然落空，ensureQoderWorkBridge 会以
	 * 「未定位到 worker runtime」失败——格式类用例只验证 settings/customs/默认模型
	 * 的写入与回读，桥接由 qoderbridge.test.js（含真实 runtime 冒烟）专测覆盖。 */
	const savedBridge = process.env.CCB_QW_BRIDGE;
	process.env.CCB_QW_BRIDGE = 'off';

	beforeEach(() => {
		cleanTmp();
		guard = realSnapshot();
		restore = patchClient('qoder-app-cn', { homeDir: '.ccb-test-tmp/qappcn' });
		fs.mkdirSync(path.join(root, '.auth'), { recursive: true });
		fs.writeFileSync(path.join(root, '.auth', 'machine_id'), MACHINE_ID);
		fs.mkdirSync(path.join(root, '.models'), { recursive: true });
		fs.writeFileSync(defaultFile, JSON.stringify(seedDefault()));
		fs.writeFileSync(settingsFile, JSON.stringify(seedSettings(), null, 4));
	});
	afterEach(() => {
		restore();
		expect(realSnapshot()).toBe(guard);
		cleanTmp();
	});
	afterAll(() => {
		if (savedBridge === undefined) delete process.env.CCB_QW_BRIDGE;
		else process.env.CCB_QW_BRIDGE = savedBridge;
	});

	it('写入 settings.json 的自定义模型与加密 customs，保留用户原有数据', async () => {
		const r = await applyConfig('qoder-app-cn', QC);
		expect(r.ok).toBe(true);
		/* bridge + reconcile 补丁后，CCB 模型可设为默认，日志如实说明 */
		expect(r.log.join('\n')).toContain('默认模型即为 CCB');

		const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
		/* 其它设置字段原样保留 */
		expect(settings.aicodingPluginSettingsMigrationVersion).toBe(1);
		expect(settings.enabledPlugins).toEqual({ 'better-harness@qoder-bundler': true });
		expect(settings.modelConfigs.aliases).toEqual({ fast: 'ccb/glm-5.3' });
		/* 用户自建模型保留，CCB 条目追加在后 */
		expect(settings.modelConfigs.customModels.map((m) => m.key)).toEqual(['user/own', 'ccb/glm-5.3', 'ccb/kimi-k2']);
		expect(settings.modelConfigs.customModels[1]).toEqual({
			key: 'ccb/glm-5.3',
			displayName: 'glm-5.3',
			provider: 'custom',
			model: 'glm-5.3',
			apiKey: QC.apiKey,
			baseURL: 'https://code.btluo.com/v1',
			format: 'openai',
			isVl: false,
			isReasoning: false,
			maxInputTokens: 128000,
		});

		/* 加密 customs 与写入的 machine_id 一致，可被 qodercli 解出 */
		const customs = await readCustoms();
		expect(customs.map((m) => m.key)).toEqual(['ccb/glm-5.3', 'ccb/kimi-k2']);
		expect(customs[0]).toMatchObject({
			display_name: 'glm-5.3',
			provider: 'custom',
			model: 'glm-5.3',
			url: 'https://code.btluo.com/v1',
			format: 'openai',
			max_input_tokens: 128000,
			parameters: { api_key: QC.apiKey },
		});

		/* .models/default 已被设为 CCB 默认模型（reconcile 补丁启动时优先读此值）；
		 * 原 uid/scene 保留，key 被覆盖为 CCB 模型 */
		const def = JSON.parse(fs.readFileSync(defaultFile, 'utf8'));
		expect(def.key).toBe('ccb/glm-5.3');
		expect(def.uid).toBe(UID);
		expect(def.scene).toBe('app');
	});

	it('幂等：重复写入不产生重复条目', async () => {
		await applyConfig('qoder-app-cn', QC);
		await applyConfig('qoder-app-cn', QC);

		const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
		expect(settings.modelConfigs.customModels.map((m) => m.key)).toEqual(['user/own', 'ccb/glm-5.3', 'ccb/kimi-k2']);
		expect((await readCustoms()).map((m) => m.key)).toEqual(['ccb/glm-5.3', 'ccb/kimi-k2']);
	});

	it('回滚（有备份）完全还原 settings.json，默认模型缓存不受影响', async () => {
		await applyConfig('qoder-app-cn', QC);
		expect((await rollbackConfig('qoder-app-cn')).ok).toBe(true);

		expect(JSON.parse(fs.readFileSync(settingsFile, 'utf8'))).toEqual(seedSettings());
		expect(JSON.parse(fs.readFileSync(defaultFile, 'utf8'))).toEqual(seedDefault());
		/* customs 原本不存在（无备份）→ 只移除 CCB 条目 */
		expect(await readCustoms()).toEqual([]);
	});

	it('无备份回滚时只移除 CCB 写入的内容', async () => {
		await applyConfig('qoder-app-cn', QC);
		fs.rmSync(settingsFile + '.bak');

		await rollbackConfig('qoder-app-cn');

		const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
		expect(settings.modelConfigs.customModels.map((m) => m.key)).toEqual(['user/own']);
		expect(settings.enabledPlugins).toEqual({ 'better-harness@qoder-bundler': true });
		expect(JSON.parse(fs.readFileSync(defaultFile, 'utf8'))).toEqual(seedDefault());
		expect(await readCustoms()).toEqual([]);
	});

	it('未安装过（无 settings.json）时给出明确错误而不是假成功', async () => {
		fs.rmSync(settingsFile);
		const r = await applyConfig('qoder-app-cn', QC);
		expect(r.ok).toBe(false);
		expect(r.error).toContain('Qoder CN');
		expect(r.error).toContain('settings.json');
	});

	it('缺参校验', async () => {
		expect((await applyConfig('qoder-app-cn', { ...QC, apiKey: '' })).ok).toBe(false);
		expect((await applyConfig('qoder-app-cn', { ...QC, models: [] })).ok).toBe(false);
	});
});

/* Qoder CN IDE 的本地 MITM 代理设置：writeQoderCnProxySettings 写 %APPDATA%/QoderCN/User/settings.json
 * 里的 app.configAdvancedProxyMode='manual' + app.configAdvancedProxyURL='http://127.0.0.1:<port>'，
 * isQoderProxyActive 用来在 CCB 重启后判断是否要自动拉起代理（resumeQoderProxy 的门槛）。
 * 测试临时把 APPDATA 指到 TMP_APP，用假 client {appDirs:['qcn']} 完全在沙箱内跑。 */
describe('Qoder CN IDE 代理设置（writeQoderCnProxySettings/isQoderProxyActive）', () => {
	const { writeQoderCnProxySettings, rollbackQoderCnProxySettings, isQoderProxyActive, qoderCnUserSettingsPath } = writers;
	const fakeClient = { id: 'qoder-cn', name: 'Qoder CN IDE (test)', appDirs: ['qcn'] };
	let settingsFile;
	let savedAppData;
	const logs = [];
	const log = (m) => logs.push(String(m));

	beforeEach(() => {
		cleanTmp();
		savedAppData = process.env.APPDATA;
		process.env.APPDATA = TMP_APP;
		fs.mkdirSync(TMP_APP, { recursive: true });
		settingsFile = qoderCnUserSettingsPath(fakeClient);
		logs.length = 0;
	});
	afterEach(() => {
		if (savedAppData === undefined) delete process.env.APPDATA;
		else process.env.APPDATA = savedAppData;
		cleanTmp();
	});

	it('写入 manual + 127.0.0.1:<port>，isQoderProxyActive 识别为真', () => {
		fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
		fs.writeFileSync(settingsFile, JSON.stringify({ theme: 'dark' }, null, '\t') + '\n');

		expect(isQoderProxyActive(fakeClient)).toBe(false);
		expect(writeQoderCnProxySettings(fakeClient, 9183, log)).toBe(true);

		const written = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
		expect(written.theme).toBe('dark'); /* 用户其它设置保留 */
		expect(written.app.configAdvancedProxyMode).toBe('manual');
		expect(written.app.configAdvancedProxyURL).toBe('http://127.0.0.1:9183');
		expect(isQoderProxyActive(fakeClient)).toBe(true);
	});

	it('端口未传时兜底 9183', () => {
		fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
		writeQoderCnProxySettings(fakeClient, undefined, log);
		expect(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).app.configAdvancedProxyURL).toBe('http://127.0.0.1:9183');
	});

	it('settings.json 不存在时 isQoderProxyActive 返回 false（不会误拉起代理）', () => {
		expect(isQoderProxyActive(fakeClient)).toBe(false);
	});

	it('非 manual 模式或外链 URL 都不算挂着我们的代理', () => {
		fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
		fs.writeFileSync(settingsFile, JSON.stringify({ app: { configAdvancedProxyMode: 'system', configAdvancedProxyURL: 'http://127.0.0.1:9183' } }));
		expect(isQoderProxyActive(fakeClient)).toBe(false);

		fs.writeFileSync(settingsFile, JSON.stringify({ app: { configAdvancedProxyMode: 'manual', configAdvancedProxyURL: 'http://proxy.corp:8080' } }));
		expect(isQoderProxyActive(fakeClient)).toBe(false);
	});

	it('回滚：有备份时完整还原；无备份时只摘掉代理字段', () => {
		fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
		const seed = { theme: 'dark', app: { someOther: 1 } };
		fs.writeFileSync(settingsFile, JSON.stringify(seed, null, '\t') + '\n');

		writeQoderCnProxySettings(fakeClient, 9183, log);
		expect(isQoderProxyActive(fakeClient)).toBe(true);

		/* 有 .bak → 完整还原 */
		expect(rollbackQoderCnProxySettings(fakeClient, log)).toBe(1);
		expect(JSON.parse(fs.readFileSync(settingsFile, 'utf8'))).toEqual(seed);
		expect(isQoderProxyActive(fakeClient)).toBe(false);

		/* 无 .bak → 只删代理字段，保留其它 */
		writeQoderCnProxySettings(fakeClient, 9183, log);
		fs.rmSync(settingsFile + '.bak');
		expect(rollbackQoderCnProxySettings(fakeClient, log)).toBe(1);
		const after = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
		expect(after.theme).toBe('dark');
		expect(after.app.someOther).toBe(1);
		expect(after.app.configAdvancedProxyMode).toBeUndefined();
		expect(after.app.configAdvancedProxyURL).toBeUndefined();
		expect(isQoderProxyActive(fakeClient)).toBe(false);
	});
});

/* Plan D 回归：Qoder CN IDE 1.30+ 的 writeQoder 路径不再写本地 MITM 代理设置，
 * 而是主动清理旧版本遗留的 app.configAdvancedProxyMode/URL，并在日志里说明
 * 「1.30+ 暂不支持 CCB 中转自定义模型」。~/.qoder-cn 的写入保留（对内置 qodercli 有效）。
 * 沙箱：homeDir 指到 TMP/qcn，APPDATA 指到 TMP_APP，appDirs=['qcn-ide']，
 * realSnapshot 护栏确认真实 ~/.qoder-cn 不被触碰。 */
describe('Qoder CN IDE 写入（writeQoder）：v2.1 始终写入代理设置（官方代理通道 → 本地 MITM）', () => {
	const QC = {
		apiKey: 'sk-ccb-qcn-ide',
		apiBase: 'https://code.btluo.com/v1',
		anthropicBase: 'https://code.btluo.com',
		models: ['glm-5.3', 'kimi-k2'],
		defaultModel: 'glm-5.3',
	};
	const MACHINE_ID = 'test-machine-qcn-ide-0123456789';
	const UID = 'uid-qcn-ide-0001';

	let restore;
	let guard;
	let savedAppData;
	const root = path.join(TMP, 'qcn');
	const ideSettings = () => path.join(TMP_APP, 'qcn-ide', 'User', 'settings.json');

	const seedStaleProxy = () => {
		fs.mkdirSync(path.dirname(ideSettings()), { recursive: true });
		fs.writeFileSync(
			ideSettings(),
			JSON.stringify(
				{ theme: 'dark', app: { configAdvancedProxyMode: 'manual', configAdvancedProxyURL: 'http://127.0.0.1:9183' } },
				null,
				'\t'
			) + '\n'
		);
	};

	beforeEach(() => {
		cleanTmp();
		guard = realSnapshot();
		savedAppData = process.env.APPDATA;
		process.env.APPDATA = TMP_APP;
		restore = patchClient('qoder-cn', { homeDir: '.ccb-test-tmp/qcn', appDirs: ['qcn-ide'] });
		/* ~/.qoder-cn（临时 root）：machine_id + .models/default，让加密 customs 能落盘 */
		fs.mkdirSync(path.join(root, '.auth'), { recursive: true });
		fs.writeFileSync(path.join(root, '.auth', 'machine_id'), MACHINE_ID);
		fs.mkdirSync(path.join(root, '.models'), { recursive: true });
		fs.writeFileSync(
			path.join(root, '.models', 'default'),
			JSON.stringify({ key: 'qmodel_38max', uid: UID, scene: 'app', updatedAt: 1 })
		);
	});
	afterEach(() => {
		restore();
		if (savedAppData === undefined) delete process.env.APPDATA;
		else process.env.APPDATA = savedAppData;
		expect(realSnapshot()).toBe(guard);
		cleanTmp();
	});

	it('写入 IDE 代理设置（manual → 本地 MITM 代理），保留其它设置', async () => {
		seedStaleProxy();
		const r = await applyConfig('qoder-cn', QC);
		expect(r.ok).toBe(true);

		const text = (r.log || []).join('\n');
		expect(text).toContain('已写入 Qoder 代理设置');

		/* IDE settings.json：代理字段指向本地 MITM 代理，其它设置保留 */
		const s = JSON.parse(fs.readFileSync(ideSettings(), 'utf8'));
		expect(s.theme).toBe('dark');
		expect(s.app.configAdvancedProxyMode).toBe('manual');
		expect(s.app.configAdvancedProxyURL).toBe('http://127.0.0.1:9183');

		/* ~/.qoder-cn 仍写入 CCB 模型（对内置 qodercli 命令行有效） */
		const cnSettings = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
		const keys = cnSettings.modelConfigs.customModels.map((m) => m.key);
		expect(keys).toEqual(['ccb/glm-5.3', 'ccb/kimi-k2']);
	});

	it('废弃的 qoderMitm 参数仅用于指定代理端口，代理设置始终写入', async () => {
		seedStaleProxy();
		const r = await applyConfig('qoder-cn', { ...QC, qoderMitm: { enabled: true, port: 9183 } });
		expect(r.ok).toBe(true);
		const s = JSON.parse(fs.readFileSync(ideSettings(), 'utf8'));
		expect(s.app.configAdvancedProxyMode).toBe('manual');
		expect(s.app.configAdvancedProxyURL).toBe('http://127.0.0.1:9183');
	});

	it('没有旧代理设置时也会写入代理字段，正常完成写入', async () => {
		fs.mkdirSync(path.dirname(ideSettings()), { recursive: true });
		fs.writeFileSync(ideSettings(), JSON.stringify({ theme: 'light' }, null, '\t') + '\n');
		const r = await applyConfig('qoder-cn', QC);
		expect(r.ok).toBe(true);
		const s = JSON.parse(fs.readFileSync(ideSettings(), 'utf8'));
		expect(s.theme).toBe('light');
		expect(s.app).toEqual({
			configAdvancedProxyMode: 'manual',
			configAdvancedProxyURL: 'http://127.0.0.1:9183',
		});
	});
});
