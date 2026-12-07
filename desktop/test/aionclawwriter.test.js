import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { describe, it, expect, afterEach } from 'vitest';

const require = createRequire(import.meta.url);
const writers = require('../electron/lib/writers');
const aionclaw = require('../electron/lib/aionclawwriter');
const { CLIENTS } = require('../electron/lib/clients');

const client = CLIENTS.find((item) => item.id === 'aionclaw');
const originalClient = { ...client };
const temporaryDirs = [];

const cfg = {
	apiKey: 'sk-ccb-aionclaw-test',
	apiBase: 'https://code.btluo.com/v1/',
	models: ['glm-5.3', 'claude-opus-5'],
	defaultModel: 'claude-opus-5',
};

function fixture(overrides = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-aionclaw-'));
	temporaryDirs.push(dir);
	const file = path.join(dir, 'aionclaw.sqlite');
	const db = new DatabaseSync(file);
	db.exec(`CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
		CREATE TABLE agents (id TEXT PRIMARY KEY, model TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL);
		CREATE TABLE cowork_sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, model_override TEXT NOT NULL DEFAULT '');`);
	const config = {
		api: { key: 'legacy-key', baseUrl: 'https://legacy.example/v1', retained: true },
		model: {
			availableModels: [{ id: 'server-model', name: '服务器模型', retained: true }],
			defaultModel: 'user-model', defaultModelProvider: 'custom_0', retainedModelField: { keep: true },
		},
		providers: {
			custom_0: { enabled: true, displayName: '用户供应商', apiKey: 'user-secret', baseUrl: 'https://user.example/v1', models: [{ id: 'user-model', name: '用户模型' }], retained: { keep: true } },
			openai: { enabled: false, apiKey: '', baseUrl: 'https://api.openai.com/v1', models: [] },
		},
		theme: 'dark',
		unknownTopLevel: { keep: true },
		...overrides,
	};
	db.prepare("INSERT INTO kv VALUES ('app_config', ?, 1)").run(JSON.stringify(config));
	db.prepare("INSERT INTO kv VALUES ('other_key', 'keep-me', 1)").run();
	db.prepare("INSERT INTO agents VALUES ('main', '', 1)").run();
	db.prepare("INSERT INTO agents VALUES ('other', 'openai/user-agent-model', 1)").run();
	db.prepare("INSERT INTO agents VALUES ('inherited', '', 1)").run();
	db.prepare("INSERT INTO cowork_sessions VALUES ('before', '原会话', 'custom_0/user-model')").run();
	db.close();
	return { dir, file, config };
}

function read(file) {
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		const configRow = db.prepare("SELECT value FROM kv WHERE key = 'app_config'").get();
		return {
			config: JSON.parse(configRow.value),
			rawConfig: configRow.value,
			otherKey: db.prepare("SELECT value FROM kv WHERE key = 'other_key'").get().value,
			agents: Object.fromEntries(db.prepare('SELECT * FROM agents ORDER BY id').all().map((row) => [row.id, row])),
			sessions: db.prepare('SELECT * FROM cowork_sessions ORDER BY id').all(),
		};
	} finally {
		db.close();
	}
}

function useDatabase(file) {
	client.aionclawDbFile = file;
	client.exeNames = ['ccb-test-no-such-aionclaw.exe'];
}

afterEach(() => {
	for (const key of Object.keys(client)) {
		if (!Object.hasOwn(originalClient, key)) delete client[key];
	}
	Object.assign(client, originalClient);
	while (temporaryDirs.length) fs.rmSync(temporaryDirs.pop(), { recursive: true, force: true });
});

describe('AionClaw 配置写入', () => {
	it('注册真实桌面程序、官方图标和托盘进程守卫', () => {
		expect(client).toMatchObject({
			name: 'AionClaw', vendor: '杭州趣猿', writer: 'aionclaw', provider: 'openai',
			appDirs: ['AionClaw'], exeNames: ['AionClaw.exe'], requireExe: true, trayApp: true,
			exeRequiredSibling: path.join('resources', 'app.asar'),
		});
		expect(fs.statSync(path.join(__dirname, '../renderer/icons/aionclaw.png')).size).toBeGreaterThan(100);
	});

	it('生成官方 OpenAI Chat Completions 供应商结构并规范化地址', () => {
		expect(aionclaw.normalizedBaseUrl('https://code.btluo.com/v1/chat/completions/')).toBe('https://code.btluo.com/v1');
		const provider = aionclaw.buildProvider({ retained: { keep: true } }, cfg);
		expect(provider).toMatchObject({
			enabled: true, displayName: 'CCB', apiKey: cfg.apiKey, baseUrl: 'https://code.btluo.com/v1',
			apiFormat: 'openai', openaiApiMode: 'chat-completions', authType: 'apikey', ccbManaged: true,
			retained: { keep: true },
		});
		expect(provider.models.map((model) => model.id)).toEqual(cfg.models);
	});

	it('保留用户供应商、模型缓存、未知字段、所有 Agent 和会话，仅设置全局默认模型', async () => {
		const { file, config } = fixture();
		useDatabase(file);
		const before = read(file);
		const result = await writers.applyConfig('aionclaw', cfg, {});
		expect(result).toMatchObject({ ok: true, defaultModel: 'claude-opus-5', providerKey: 'custom_1' });
		const state = read(file);
		expect(state.config.providers.custom_0).toEqual(config.providers.custom_0);
		expect(state.config.providers.openai).toEqual(config.providers.openai);
		expect(state.config.api).toEqual(config.api);
		expect(state.config.unknownTopLevel).toEqual({ keep: true });
		expect(state.config.model).toMatchObject({
			availableModels: config.model.availableModels, retainedModelField: { keep: true },
			defaultModel: 'claude-opus-5', defaultModelProvider: 'custom_1',
		});
		expect(state.config.providers.custom_1.models.map((model) => model.id)).toEqual(cfg.models);
		expect(state.agents).toEqual(before.agents);
		expect(state.sessions).toEqual(before.sessions);
		expect(state.otherKey).toBe('keep-me');
		expect(fs.existsSync(file + '.ccb.bak')).toBe(true);
		expect(result.log.join('\n')).not.toContain(cfg.apiKey);
	});

	it('重复写入保留 CCB 条目和模型未知字段，首次备份不被覆盖', async () => {
		const existing = {
			enabled: false, displayName: 'CCB', apiKey: 'sk-ccb-old', baseUrl: 'https://old.code.btluo.com/v1',
			ccbManaged: true,
			models: [{ id: 'glm-5.3', name: '旧名', retainedModel: { keep: true }, supportsImage: true }],
			retainedProvider: { keep: true },
		};
		const { file } = fixture({
			providers: {
				custom_0: { enabled: true, displayName: '用户供应商', apiKey: 'user-secret', baseUrl: 'https://user.example/v1', models: [] },
				custom_4: existing,
			},
		});
		useDatabase(file);
		expect((await writers.applyConfig('aionclaw', cfg, {})).ok).toBe(true);
		const backup = fs.readFileSync(file + '.ccb.bak');
		const updated = await writers.applyConfig('aionclaw', { ...cfg, models: ['glm-5.3', 'new-model'], defaultModel: 'new-model' }, {});
		expect(updated).toMatchObject({ ok: true, providerKey: 'custom_4' });
		const state = read(file);
		expect(state.config.providers.custom_4.retainedProvider).toEqual({ keep: true });
		expect(state.config.providers.custom_4.models[0]).toMatchObject({ id: 'glm-5.3', retainedModel: { keep: true }, supportsImage: true });
		expect(fs.readFileSync(file + '.ccb.bak')).toEqual(backup);
	});

	it('配置更新失败时事务自动恢复', async () => {
		const { file, config } = fixture();
		const before = read(file);
		const db = new DatabaseSync(file);
		db.exec("CREATE TRIGGER reject_ccb_config BEFORE UPDATE ON kv WHEN NEW.key = 'app_config' BEGIN SELECT RAISE(ABORT, 'injected config failure'); END;");
		db.close();
		useDatabase(file);
		const result = await writers.applyConfig('aionclaw', cfg, {});
		expect(result.ok).toBe(false);
		expect(result.error).toContain('injected config failure');
		expect(read(file).rawConfig).toBe(JSON.stringify(config));
		expect(read(file).agents).toEqual(before.agents);
	});

	it('写后校验发现异常时恢复原始配置', async () => {
		const { file, config } = fixture();
		const db = new DatabaseSync(file);
		db.exec(`CREATE TRIGGER corrupt_ccb_default AFTER UPDATE ON kv
			WHEN NEW.key = 'app_config' AND json_extract(NEW.value, '$.model.defaultModel') != 'corrupted'
			BEGIN UPDATE kv SET value = json_set(NEW.value, '$.model.defaultModel', 'corrupted') WHERE key = 'app_config'; END;`);
		db.close();
		useDatabase(file);
		const result = await writers.applyConfig('aionclaw', cfg, {});
		expect(result.ok).toBe(false);
		expect(result.error).toContain('写入后校验失败');
		expect(read(file).rawConfig).toBe(JSON.stringify(config));
	});

	it('10 个自定义供应商位置占满时拒绝写入', async () => {
		const providers = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`custom_${index}`, {
			enabled: true, displayName: `用户 ${index}`, apiKey: 'user-key', baseUrl: 'https://user.example/v1', models: [],
		}]));
		const { file } = fixture({ providers });
		useDatabase(file);
		const before = read(file).rawConfig;
		const result = await writers.applyConfig('aionclaw', cfg, {});
		expect(result.ok).toBe(false);
		expect(result.error).toContain('10 个自定义供应商');
		expect(read(file).rawConfig).toBe(before);
	});

	it('检测到重复 CCB 供应商时拒绝猜测写入目标', async () => {
		const { file } = fixture({
			providers: {
				custom_2: { enabled: true, displayName: 'CCB', apiKey: 'sk-ccb-one', baseUrl: 'https://one.example/v1', models: [] },
				custom_3: { enabled: true, displayName: 'CCB', apiKey: 'sk-ccb-two', baseUrl: 'https://two.example/v1', models: [] },
			},
		});
		useDatabase(file);
		const before = read(file).rawConfig;
		const result = await writers.applyConfig('aionclaw', cfg, {});
		expect(result.ok).toBe(false);
		expect(result.error).toContain('多个 CCB 供应商');
		expect(read(file).rawConfig).toBe(before);
	});

	it('回滚不覆盖后续设置和会话，并还原官方启动时回填的原有 Agent', async () => {
		const { file, config } = fixture();
		useDatabase(file);
		expect((await writers.applyConfig('aionclaw', cfg, {})).ok).toBe(true);
		const db = new DatabaseSync(file);
		const current = JSON.parse(db.prepare("SELECT value FROM kv WHERE key = 'app_config'").get().value);
		current.theme = 'light';
		current.providers.custom_8 = { enabled: true, displayName: '后来新增', apiKey: 'later-key', baseUrl: 'https://later.example/v1', models: [] };
		db.prepare("UPDATE kv SET value = ?, updated_at = 3 WHERE key = 'app_config'").run(JSON.stringify(current));
		db.prepare("UPDATE agents SET model = 'custom_1/claude-opus-5', updated_at = 3 WHERE TRIM(model) = ''").run();
		db.prepare("INSERT INTO cowork_sessions VALUES ('after', '配置后新增会话', '')").run();
		db.close();
		const result = await writers.rollbackConfig('aionclaw', {});
		expect(result.ok).toBe(true);
		const state = read(file);
		expect(state.config.providers.custom_1).toBeUndefined();
		expect(state.config.providers.custom_0).toEqual(config.providers.custom_0);
		expect(state.config.providers.custom_8.displayName).toBe('后来新增');
		expect(state.config.theme).toBe('light');
		expect(state.config.model.defaultModel).toBe('user-model');
		expect(state.config.model.defaultModelProvider).toBe('custom_0');
		expect(state.agents.main.model).toBe('');
		expect(state.agents.inherited.model).toBe('');
		expect(state.agents.other.model).toBe('openai/user-agent-model');
		expect(state.sessions.map((session) => session.id)).toEqual(['after', 'before']);
	});

	it('用户后来改选其他供应商时，回滚不强行覆盖新选择', async () => {
		const { file } = fixture();
		useDatabase(file);
		await writers.applyConfig('aionclaw', cfg, {});
		const db = new DatabaseSync(file);
		const current = JSON.parse(db.prepare("SELECT value FROM kv WHERE key = 'app_config'").get().value);
		current.model.defaultModel = 'user-model';
		current.model.defaultModelProvider = 'custom_0';
		db.prepare("UPDATE kv SET value = ? WHERE key = 'app_config'").run(JSON.stringify(current));
		db.prepare("UPDATE agents SET model = 'custom_0/user-model' WHERE id = 'main'").run();
		db.prepare("UPDATE agents SET model = 'custom_1/glm-5.3' WHERE id = 'inherited'").run();
		db.close();
		expect((await writers.rollbackConfig('aionclaw', {})).ok).toBe(true);
		const state = read(file);
		expect(state.config.providers.custom_1).toBeUndefined();
		expect(state.config.model.defaultModelProvider).toBe('custom_0');
		expect(state.agents.main.model).toBe('custom_0/user-model');
		expect(state.agents.inherited.model).toBe('');
		expect(state.agents.other.model).toBe('openai/user-agent-model');
	});
});
