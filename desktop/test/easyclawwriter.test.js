import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const require = createRequire(import.meta.url);
const {
	writeEasyClaw,
	rollbackEasyClaw,
	normalizedBaseUrl,
	resolveConfigFile,
} = require('../electron/lib/easyclawwriter');

const KEY = 'sk-ccb-easyclaw-test-key';
const CFG = {
	apiKey: KEY,
	apiBase: 'https://code.btluo.com/v1/chat/completions',
	models: ['model-a', 'model-b'],
	defaultModel: 'model-b',
};

function originalConfig() {
	return {
		meta: { fixture: true, unknown: 'keep' },
		models: {
			mode: 'replace',
			providers: {
				easyclaw: {
					baseUrl: 'https://aibot-srv.easyclaw.com',
					apiKey: 'original-secret',
					models: [{ id: 'original-model', api: 'openai-completions' }],
				},
				other: { baseUrl: 'https://other.invalid/v1', apiKey: 'other-secret', models: [{ id: 'other-model' }] },
			},
		},
		agents: {
			defaults: {
				model: { primary: 'easyclaw/original-model', fallbacks: ['other/other-model'], selectionMode: 'catalog-default' },
				models: { 'easyclaw/original-model': { alias: '原始模型', customUi: true } },
				workspace: 'C:/fixture/workspace',
			},
		},
		gateway: { port: 18789, unknown: { keep: true } },
	};
}

let dir;
let file;
let client;
let logs;
const log = (line) => logs.push(line);

function seed(value = originalConfig()) {
	fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

function read() {
	return JSON.parse(fs.readFileSync(file, 'utf8'));
}

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-easyclaw-'));
	file = path.join(dir, 'easyclaw.json');
	client = { easyclawConfigFile: file };
	logs = [];
});

afterEach(() => {
	vi.restoreAllMocks();
	fs.rmSync(dir, { recursive: true, force: true });
});

describe('EasyClaw 配置写入', () => {
	it('规范化 API 根地址', () => {
		expect(normalizedBaseUrl(' https://code.btluo.com/v1/chat/completions/ ')).toBe('https://code.btluo.com/v1');
		expect(normalizedBaseUrl('https://code.btluo.com/v1/responses')).toBe('https://code.btluo.com/v1');
		expect(normalizedBaseUrl('https://code.btluo.com/v1///')).toBe('https://code.btluo.com/v1');
	});

	it('按官方结构写入，保留原供应商、Agent、界面设置和未知字段', async () => {
		const before = originalConfig();
		seed(before);
		const result = await writeEasyClaw({ ...CFG, models: ['model-a', 'model-a', ' ', 'model-b'] }, log, client);
		expect(result).toMatchObject({ ok: true, defaultModel: 'model-b', configFile: file });
		const saved = read();
		expect(saved.models.mode).toBe('replace');
		expect(saved.models.providers.easyclaw).toEqual(before.models.providers.easyclaw);
		expect(saved.models.providers.other).toEqual(before.models.providers.other);
		expect(saved.models.providers.ccb).toMatchObject({ baseUrl: 'https://code.btluo.com/v1', apiKey: KEY });
		expect(saved.models.providers.ccb.models.map((model) => model.id)).toEqual(['model-a', 'model-b']);
		expect(saved.models.providers.ccb.models[0]).toEqual({
			id: 'model-a', name: 'model-a', api: 'openai-completions', reasoning: false,
			input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 200000, maxTokens: 50000,
			compat: { supportsDeveloperRole: false, supportsStore: false },
		});
		expect(saved.agents.defaults.model).toEqual({
			primary: 'ccb/model-b', fallbacks: ['other/other-model'], selectionMode: 'explicit',
		});
		expect(saved.agents.defaults.models['easyclaw/original-model']).toEqual(before.agents.defaults.models['easyclaw/original-model']);
		expect(saved.agents.defaults.models['ccb/model-a']).toEqual({ alias: 'model-a' });
		expect(saved.agents.defaults.workspace).toBe(before.agents.defaults.workspace);
		expect(saved.gateway).toEqual(before.gateway);
		expect(saved.meta).toEqual(before.meta);
		expect(fs.readFileSync(`${file}.ccb.bak`, 'utf8')).toBe(JSON.stringify(before, null, 2));
		expect(logs.join('\n')).not.toContain(KEY);
	});

	it('重复写入更新精选模型且不覆盖首次备份，保留 CCB 条目的自定义显示字段', async () => {
		seed();
		await writeEasyClaw(CFG, log, client);
		const backup = fs.readFileSync(`${file}.ccb.bak`, 'utf8');
		const customized = read();
		customized.models.providers.ccb.models[1].customField = 'keep-model-field';
		customized.agents.defaults.models['ccb/model-b'].alias = '我的默认模型';
		customized.userLater = { keep: true };
		fs.writeFileSync(file, JSON.stringify(customized));

		const result = await writeEasyClaw({
			...CFG, apiKey: 'sk-ccb-easyclaw-second-key', models: ['model-b'], defaultModel: 'not-selected',
		}, log, client);
		expect(result.defaultModel).toBe('model-b');
		const saved = read();
		expect(saved.models.providers.ccb.models).toHaveLength(1);
		expect(saved.models.providers.ccb.models[0].customField).toBe('keep-model-field');
		expect(saved.agents.defaults.models['ccb/model-b'].alias).toBe('我的默认模型');
		expect(saved.agents.defaults.models['ccb/model-a']).toBeUndefined();
		expect(saved.userLater).toEqual({ keep: true });
		expect(fs.readFileSync(`${file}.ccb.bak`, 'utf8')).toBe(backup);
		expect(logs.join('\n')).not.toContain('sk-ccb-easyclaw-second-key');
	});

	it('默认模型不在清单时退回首项', async () => {
		seed({ models: { providers: {} } });
		await writeEasyClaw({ ...CFG, defaultModel: 'missing' }, log, client);
		expect(read().agents.defaults.model.primary).toBe('ccb/model-a');
	});

	it('非 CCB 管理的同名供应商不会被猜测覆盖', async () => {
		const before = originalConfig();
		before.models.providers.ccb = { baseUrl: 'https://user.invalid/v1', apiKey: 'user-owned', models: [] };
		seed(before);
		const raw = fs.readFileSync(file, 'utf8');
		await expect(writeEasyClaw(CFG, log, client)).rejects.toThrow('非 CCB 管理');
		expect(fs.readFileSync(file, 'utf8')).toBe(raw);
		expect(fs.existsSync(`${file}.ccb.bak`)).toBe(false);
	});

	it('损坏 JSON 与未初始化配置均拒绝写入', async () => {
		seed('{broken');
		await expect(writeEasyClaw(CFG, log, client)).rejects.toThrow('有效 JSON');
		expect(fs.readFileSync(file, 'utf8')).toBe('{broken');
		fs.rmSync(file);
		await expect(writeEasyClaw(CFG, log, client)).rejects.toThrow('完成一次初始化');
		expect(fs.existsSync(file)).toBe(false);
	});

	it('原子写入失败时保持本轮之前的内容', async () => {
		seed();
		const raw = fs.readFileSync(file);
		const rename = fs.renameSync.bind(fs);
		vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
			if (target === file && String(source).includes('.ccb-tmp-')) throw new Error('simulated rename failure');
			return rename(source, target);
		});
		await expect(writeEasyClaw(CFG, log, client)).rejects.toThrow('simulated rename failure');
		expect(fs.readFileSync(file).equals(raw)).toBe(true);
	});

	it('写后校验失败时恢复本轮之前的内容', async () => {
		seed();
		const raw = fs.readFileSync(file);
		const readFile = fs.readFileSync.bind(fs);
		let injected = false;
		vi.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) => {
			const value = readFile(target, ...args);
			if (target === file && args[0] === 'utf8' && !injected && String(value).includes('"ccb": {')) {
				injected = true;
				const tampered = JSON.parse(value);
				tampered.agents.defaults.model.primary = 'easyclaw/original-model';
				return JSON.stringify(tampered);
			}
			return value;
		});
		await expect(writeEasyClaw(CFG, log, client)).rejects.toThrow('写入后模型注册校验失败');
		expect(injected).toBe(true);
		expect(fs.readFileSync(file).equals(raw)).toBe(true);
	});

	it('可从检测到的旧版安装目录定位配置', () => {
		const exe = path.join(dir, 'EasyClaw', 'easyclaw.exe');
		const legacy = path.join(dir, 'EasyClaw', 'resources', 'cfmind', 'data', 'config', 'easyclaw.json');
		fs.mkdirSync(path.dirname(legacy), { recursive: true });
		fs.writeFileSync(legacy, '{}');
		const isolated = { homeDir: path.relative(os.homedir(), path.join(dir, 'missing-home')) };
		expect(resolveConfigFile(isolated, { details: { exePath: exe } })).toBe(legacy);
	});
});

describe('EasyClaw 精确回滚', () => {
	it('只移除 CCB 内容并恢复原默认模型，保留写入后的其他用户修改', async () => {
		const before = originalConfig();
		seed(before);
		await writeEasyClaw(CFG, log, client);
		const changed = read();
		changed.userAfter = { keep: true };
		changed.models.providers.other.addedAfter = 42;
		changed.agents.defaults.models['other/new-model'] = { alias: '后来添加' };
		changed.agents.defaults.model.fallbacks = ['other/new-model'];
		fs.writeFileSync(file, JSON.stringify(changed));

		const result = await rollbackEasyClaw(log, client);
		expect(result.ok).toBe(true);
		const saved = read();
		expect(saved.models.providers.ccb).toBeUndefined();
		expect(saved.models.providers.easyclaw).toEqual(before.models.providers.easyclaw);
		expect(saved.models.providers.other).toMatchObject({ addedAfter: 42 });
		expect(saved.agents.defaults.models['ccb/model-a']).toBeUndefined();
		expect(saved.agents.defaults.models['ccb/model-b']).toBeUndefined();
		expect(saved.agents.defaults.models['other/new-model']).toEqual({ alias: '后来添加' });
		expect(saved.agents.defaults.model.primary).toBe(before.agents.defaults.model.primary);
		expect(saved.agents.defaults.model.selectionMode).toBe(before.agents.defaults.model.selectionMode);
		expect(saved.agents.defaults.model.fallbacks).toEqual(['other/new-model']);
		expect(saved.userAfter).toEqual({ keep: true });
		expect(logs.join('\n')).not.toContain(KEY);
	});

	it('用户后来选择其他供应商时，回滚不覆盖新选择', async () => {
		seed();
		await writeEasyClaw(CFG, log, client);
		const changed = read();
		changed.agents.defaults.model.primary = 'other/new-model';
		fs.writeFileSync(file, JSON.stringify(changed));
		await rollbackEasyClaw(log, client);
		expect(read().agents.defaults.model.primary).toBe('other/new-model');
	});

	it('回滚后仍保留首次备份，可重复执行且不影响其他配置', async () => {
		seed();
		await writeEasyClaw(CFG, log, client);
		await rollbackEasyClaw(log, client);
		const once = read();
		await rollbackEasyClaw(log, client);
		expect(read()).toEqual(once);
		expect(fs.existsSync(`${file}.ccb.bak`)).toBe(true);
	});

	it('非 CCB 的同名供应商不会被回滚删除', async () => {
		const foreign = originalConfig();
		foreign.models.providers.ccb = { baseUrl: 'https://user.invalid/v1', apiKey: 'user-owned', models: [] };
		seed(foreign);
		fs.copyFileSync(file, `${file}.ccb.bak`);
		const raw = fs.readFileSync(file, 'utf8');
		await rollbackEasyClaw(log, client);
		expect(fs.readFileSync(file, 'utf8')).toBe(raw);
	});
});
