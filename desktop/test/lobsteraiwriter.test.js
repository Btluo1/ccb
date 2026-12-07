import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { describe, it, expect, afterEach } from 'vitest';

const require = createRequire(import.meta.url);
const writers = require('../electron/lib/writers');
const lobster = require('../electron/lib/lobsteraiwriter');
const { CLIENTS } = require('../electron/lib/clients');

const client = CLIENTS.find((item) => item.id === 'lobsterai');
const originalClient = { ...client };
const temporaryDirs = [];

const cfg = {
	apiKey: 'sk-ccb-lobster-test',
	apiBase: 'https://code.btluo.com/v1/',
	models: ['glm-5.3', 'claude-opus-5'],
	defaultModel: 'claude-opus-5',
};

function fixture(overrides = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-lobsterai-'));
	temporaryDirs.push(dir);
	const file = path.join(dir, 'lobsterai.sqlite');
	const db = new DatabaseSync(file);
	db.exec(`CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
		CREATE TABLE agents (
			id TEXT PRIMARY KEY, model TEXT NOT NULL DEFAULT '', model_selection_mode TEXT NOT NULL DEFAULT 'explicit',
			thinking_level TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL
		);
		CREATE TABLE cowork_sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL);`);
	const config = {
		model: {
			availableModels: [{ id: 'user-model', name: '用户模型', retained: true }],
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
	const preferences = {
		'chat_model_presets:personal:test': {
			main: { presetId: 'balanced', thinkingLevel: 'high' },
			other: { presetId: 'ultimate', thinkingLevel: 'low' },
		},
		'chat_model_presets:enterprise:test': {
			main: { presetId: 'ultimate', thinkingLevel: 'low' },
			other: { presetId: 'balanced' },
		},
		'chat_model_presets:empty:test': { other: { presetId: 'balanced' } },
	};
	for (const [key, value] of Object.entries(preferences)) {
		db.prepare('INSERT INTO kv VALUES (?, ?, 1)').run(key, JSON.stringify(value));
	}
	db.prepare("INSERT INTO agents VALUES ('main', 'custom_0/user-model', 'explicit', 'high', 1)").run();
	db.prepare("INSERT INTO agents VALUES ('other', 'openai/user-agent-model', 'explicit', 'low', 1)").run();
	db.prepare("INSERT INTO cowork_sessions VALUES ('before', '原会话')").run();
	db.close();
	return { dir, file, config, preferences };
}

function read(file) {
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		const configRow = db.prepare("SELECT value FROM kv WHERE key = 'app_config'").get();
		return {
			config: JSON.parse(configRow.value),
			rawConfig: configRow.value,
			otherKey: db.prepare("SELECT value FROM kv WHERE key = 'other_key'").get().value,
			main: db.prepare("SELECT * FROM agents WHERE id = 'main'").get(),
			otherAgent: db.prepare("SELECT * FROM agents WHERE id = 'other'").get(),
			preferences: Object.fromEntries(db.prepare("SELECT key, value FROM kv WHERE key LIKE 'chat_model_presets:%' ORDER BY key").all()
				.map((row) => [row.key, JSON.parse(row.value)])),
			sessions: db.prepare('SELECT * FROM cowork_sessions ORDER BY id').all(),
		};
	} finally {
		db.close();
	}
}

function useDatabase(file) {
	client.lobsteraiDbFile = file;
	client.exeNames = ['ccb-test-no-such-lobsterai.exe'];
}

afterEach(() => {
	Object.assign(client, originalClient);
	while (temporaryDirs.length) fs.rmSync(temporaryDirs.pop(), { recursive: true, force: true });
});

describe('LobsterAI 配置写入', () => {
	it('注册真实桌面程序、官方图标和关闭进程守卫', () => {
		expect(client).toMatchObject({
			name: 'LobsterAI', vendor: '网易有道', writer: 'lobsterai', provider: 'openai',
			exeNames: ['LobsterAI.exe'], requireExe: true, trayApp: true,
			exeRequiredSibling: path.join('resources', 'app.asar'),
		});
		expect(fs.statSync(path.join(__dirname, '../renderer/icons/lobsterai.png')).size).toBeGreaterThan(100);
	});

	it('生成官方 OpenAI Chat Completions 供应商结构并规范化地址', () => {
		expect(lobster.normalizedBaseUrl('https://code.btluo.com/v1/chat/completions/')).toBe('https://code.btluo.com/v1');
		const provider = lobster.buildProvider({ retained: { keep: true } }, cfg);
		expect(provider).toMatchObject({
			enabled: true, displayName: 'CCB', apiKey: cfg.apiKey, baseUrl: 'https://code.btluo.com/v1',
			apiFormat: 'openai', openaiApiMode: 'chat-completions', authType: 'apikey', ccbManaged: true,
			retained: { keep: true },
		});
		expect(provider.models.map((model) => model.id)).toEqual(cfg.models);
	});

	it('writer 保留用户供应商、未知字段、会话和其他 Agent，并设置全局及主 Agent 默认模型', async () => {
		const { file, config, preferences } = fixture();
		useDatabase(file);
		const logs = [];
		const result = await writers.applyConfig('lobsterai', cfg, {});
		expect(result).toMatchObject({ ok: true, defaultModel: 'claude-opus-5', providerKey: 'custom_1' });
		const state = read(file);
		expect(state.config.providers.custom_0).toEqual(config.providers.custom_0);
		expect(state.config.providers.openai).toEqual(config.providers.openai);
		expect(state.config.unknownTopLevel).toEqual({ keep: true });
		expect(state.config.model).toMatchObject({
			availableModels: config.model.availableModels, retainedModelField: { keep: true },
			defaultModel: 'claude-opus-5', defaultModelProvider: 'custom_1',
		});
		expect(state.config.providers.custom_1.models.map((model) => model.id)).toEqual(cfg.models);
		expect(state.main).toMatchObject({ model: 'custom_1/claude-opus-5', model_selection_mode: 'explicit', thinking_level: '' });
		expect(state.otherAgent).toMatchObject({ model: 'openai/user-agent-model', thinking_level: 'low' });
		expect(state.otherKey).toBe('keep-me');
		expect(state.preferences['chat_model_presets:personal:test'].main).toBeUndefined();
		expect(state.preferences['chat_model_presets:enterprise:test'].main).toBeUndefined();
		expect(state.preferences['chat_model_presets:personal:test'].other).toEqual(preferences['chat_model_presets:personal:test'].other);
		expect(state.preferences['chat_model_presets:enterprise:test'].other).toEqual(preferences['chat_model_presets:enterprise:test'].other);
		expect(state.preferences['chat_model_presets:empty:test']).toEqual(preferences['chat_model_presets:empty:test']);
		expect(state.sessions).toEqual([{ id: 'before', title: '原会话' }]);
		expect(fs.existsSync(file + '.ccb.bak')).toBe(true);
		for (const line of result.log) logs.push(line);
		expect(logs.join('\n')).not.toContain(cfg.apiKey);
	});

	it('重复写入保留 CCB 条目和模型未知字段，首次备份不被覆盖', async () => {
		const existing = {
			enabled: false, displayName: 'CCB', apiKey: 'sk-ccb-old', baseUrl: 'https://old.code.btluo.com/v1',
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
		expect((await writers.applyConfig('lobsterai', cfg, {})).ok).toBe(true);
		const backup = fs.readFileSync(file + '.ccb.bak');
		const updated = await writers.applyConfig('lobsterai', { ...cfg, models: ['glm-5.3', 'new-model'], defaultModel: 'new-model' }, {});
		expect(updated).toMatchObject({ ok: true, providerKey: 'custom_4' });
		const state = read(file);
		expect(state.config.providers.custom_4.retainedProvider).toEqual({ keep: true });
		expect(state.config.providers.custom_4.models[0]).toMatchObject({ id: 'glm-5.3', retainedModel: { keep: true }, supportsImage: true });
		expect(fs.readFileSync(file + '.ccb.bak')).toEqual(backup);
	});

	it('主 Agent 更新失败时整个事务自动恢复', async () => {
		const { file, config } = fixture();
		const before = read(file);
		const db = new DatabaseSync(file);
		db.exec("CREATE TRIGGER reject_ccb_main BEFORE UPDATE ON agents WHEN NEW.id = 'main' BEGIN SELECT RAISE(ABORT, 'injected agent failure'); END;");
		db.close();
		useDatabase(file);
		const result = await writers.applyConfig('lobsterai', cfg, {});
		expect(result.ok).toBe(false);
		expect(result.error).toContain('injected agent failure');
		const after = read(file);
		expect(after.rawConfig).toBe(JSON.stringify(config));
		expect(after.main).toEqual(before.main);
		expect(after.otherKey).toBe('keep-me');
	});

	it('主 Agent 预设清理失败时配置和 Agent 一并自动恢复', async () => {
		const { file } = fixture();
		const before = read(file);
		const db = new DatabaseSync(file);
		db.exec("CREATE TRIGGER reject_ccb_presets BEFORE UPDATE ON kv WHEN NEW.key LIKE 'chat_model_presets:%' BEGIN SELECT RAISE(ABORT, 'injected preset failure'); END;");
		db.close();
		useDatabase(file);
		const result = await writers.applyConfig('lobsterai', cfg, {});
		expect(result.ok).toBe(false);
		expect(result.error).toContain('injected preset failure');
		const after = read(file);
		expect(after.rawConfig).toBe(before.rawConfig);
		expect(after.main).toEqual(before.main);
		expect(after.preferences).toEqual(before.preferences);
	});

	it('自定义供应商位置占满时拒绝写入', async () => {
		const providers = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`custom_${index}`, {
			enabled: true, displayName: `用户 ${index}`, apiKey: 'user-key', baseUrl: 'https://user.example/v1', models: [],
		}]));
		const { file } = fixture({ providers });
		useDatabase(file);
		const before = read(file).rawConfig;
		const result = await writers.applyConfig('lobsterai', cfg, {});
		expect(result.ok).toBe(false);
		expect(result.error).toContain('30 个自定义供应商');
		expect(read(file).rawConfig).toBe(before);
	});

	it('回滚只恢复 CCB 目标和原主 Agent，不覆盖之后新增的供应商、设置和会话', async () => {
		const { file, config, preferences } = fixture();
		useDatabase(file);
		expect((await writers.applyConfig('lobsterai', cfg, {})).ok).toBe(true);
		const db = new DatabaseSync(file);
		const current = JSON.parse(db.prepare("SELECT value FROM kv WHERE key = 'app_config'").get().value);
		current.theme = 'light';
		current.providers.custom_8 = { enabled: true, displayName: '后来新增', apiKey: 'later-key', baseUrl: 'https://later.example/v1', models: [] };
		db.prepare("UPDATE kv SET value = ?, updated_at = 3 WHERE key = 'app_config'").run(JSON.stringify(current));
		db.prepare("INSERT INTO cowork_sessions VALUES ('after', '配置后新增会话')").run();
		db.close();
		const result = await writers.rollbackConfig('lobsterai', {});
		expect(result.ok).toBe(true);
		const state = read(file);
		expect(state.config.providers.custom_1).toBeUndefined();
		expect(state.config.providers.custom_0).toEqual(config.providers.custom_0);
		expect(state.config.providers.custom_8.displayName).toBe('后来新增');
		expect(state.config.theme).toBe('light');
		expect(state.config.model.defaultModel).toBe('user-model');
		expect(state.config.model.defaultModelProvider).toBe('custom_0');
		expect(state.main).toMatchObject({ model: 'custom_0/user-model', model_selection_mode: 'explicit', thinking_level: 'high' });
		expect(state.preferences).toEqual(preferences);
		expect(state.sessions.map((session) => session.id)).toEqual(['after', 'before']);
	});

	it('用户后来改选其他模型时，回滚不强行覆盖新选择', async () => {
		const { file } = fixture();
		useDatabase(file);
		await writers.applyConfig('lobsterai', cfg, {});
		const db = new DatabaseSync(file);
		const current = JSON.parse(db.prepare("SELECT value FROM kv WHERE key = 'app_config'").get().value);
		current.model.defaultModel = 'user-model';
		current.model.defaultModelProvider = 'custom_0';
		db.prepare("UPDATE kv SET value = ? WHERE key = 'app_config'").run(JSON.stringify(current));
		db.prepare("UPDATE agents SET model = 'custom_0/user-model' WHERE id = 'main'").run();
		db.close();
		expect((await writers.rollbackConfig('lobsterai', {})).ok).toBe(true);
		const state = read(file);
		expect(state.config.providers.custom_1).toBeUndefined();
		expect(state.config.model.defaultModelProvider).toBe('custom_0');
		expect(state.main.model).toBe('custom_0/user-model');
		expect(state.preferences['chat_model_presets:personal:test'].main).toBeUndefined();
		expect(state.preferences['chat_model_presets:enterprise:test'].main).toBeUndefined();
	});
});
