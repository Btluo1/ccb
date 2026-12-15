import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const require = createRequire(import.meta.url);
const {
	writePerplexity,
	rollbackPerplexity,
	resolveSettingsFile,
	normalizedBaseUrl,
	setAgentStopper,
	PREF_KEYS,
} = require('../electron/lib/perplexitywriter');

const KEY = 'sk-ccb-perplexity-test-key';
const CFG = {
	apiKey: KEY,
	apiBase: 'https://code.btluo.com/v1',
	models: ['glm-5.4', 'grok-4.7'],
	defaultModel: 'grok-4.7',
};

let dir;
let file;
let client;
let logs;
let stopped;
const log = (line) => logs.push(line);

function seed(value) {
	fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

function read() {
	return JSON.parse(fs.readFileSync(file, 'utf8'));
}

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-pplx-'));
	file = path.join(dir, 'runtime-app-settings.json');
	client = { perplexitySettingsFile: file };
	logs = [];
	stopped = 0;
	setAgentStopper(() => { stopped += 1; return false; });
});

afterEach(() => {
	vi.restoreAllMocks();
	setAgentStopper(null);
	fs.rmSync(dir, { recursive: true, force: true });
});

describe('Perplexity 推理设置路径', () => {
	it('默认写在 ~/.perplexity/profiles/default/runtime-app-settings.json', () => {
		const home = path.join(dir, 'home');
		expect(resolveSettingsFile(null, null, home))
			.toBe(path.join(home, '.perplexity', 'profiles', 'default', 'runtime-app-settings.json'));
	});

	it('用已初始化的 profile 目录（多个 profile 时优先带推理设置的那个）', () => {
		const home = path.join(dir, 'home');
		const profiles = path.join(home, '.perplexity', 'profiles');
		fs.mkdirSync(path.join(profiles, 'work'), { recursive: true });
		fs.writeFileSync(path.join(profiles, 'work', 'user-cache.json'), '{}');
		expect(resolveSettingsFile(null, null, home))
			.toBe(path.join(profiles, 'work', 'runtime-app-settings.json'));

		fs.mkdirSync(path.join(profiles, 'default'), { recursive: true });
		fs.writeFileSync(path.join(profiles, 'default', 'auth-accounts.json'), '{}');
		fs.writeFileSync(path.join(profiles, 'default', 'runtime-app-settings.json'), JSON.stringify({ inference_model: 'glm-5.4' }));
		expect(resolveSettingsFile(null, null, home))
			.toBe(path.join(profiles, 'default', 'runtime-app-settings.json'));
	});

	it('profile 里已有旧文件名的推理设置时沿用它，不另起一份', () => {
		const home = path.join(dir, 'home');
		const profile = path.join(home, '.perplexity', 'profiles', 'default');
		fs.mkdirSync(profile, { recursive: true });
		fs.writeFileSync(path.join(profile, 'user-cache.json'), '{}');
		fs.writeFileSync(path.join(profile, 'user-settings.json'), JSON.stringify({ inference_base_url: 'https://old.invalid/v1' }));
		expect(resolveSettingsFile(null, null, home)).toBe(path.join(profile, 'user-settings.json'));
	});

	it('检测结果里的 homeDir 优先于默认路径', () => {
		const home = path.join(dir, 'home');
		const custom = path.join(dir, 'appdata');
		expect(resolveSettingsFile(null, { details: { homeDir: custom } }, home))
			.toBe(path.join(custom, 'profiles', 'default', 'runtime-app-settings.json'));
	});

	it('规范化 API 根地址', () => {
		expect(normalizedBaseUrl(' https://code.btluo.com/v1/chat/completions/ ')).toBe('https://code.btluo.com/v1');
		expect(normalizedBaseUrl('https://code.btluo.com/v1/responses')).toBe('https://code.btluo.com/v1');
	});
});

describe('Perplexity 推理端点写入', () => {
	it('写入四项推理设置，保留其它设置，日志里不出现密钥', async () => {
		seed({ notifications_enabled: true, semantic_search_sources: ['a', 'b'] });
		const result = await writePerplexity(CFG, log, client);
		expect(result).toMatchObject({ ok: true, settingsFile: file });
		expect(result.warning).toContain('Local mode');
		expect(read()).toEqual({
			notifications_enabled: true,
			semantic_search_sources: ['a', 'b'],
			inference_base_url: 'https://code.btluo.com/v1',
			inference_model: 'grok-4.7',
			inference_api_key: KEY,
			inference_vision_enabled: false,
		});
		expect(stopped).toBe(1);
		expect(logs.join('\n')).not.toContain(KEY);
	});

	it('默认模型不在所选模型里时取第一个，并把地址规范到 /v1', async () => {
		await writePerplexity({ ...CFG, apiBase: 'https://code.btluo.com/v1/chat/completions', defaultModel: 'not-selected' }, log, client);
		expect(read().inference_model).toBe('glm-5.4');
		expect(read().inference_base_url).toBe('https://code.btluo.com/v1');
	});

	it('Vision 固定关闭（目录里没有模型是否支持图片输入的信息）', async () => {
		seed({ inference_vision_enabled: true });
		await writePerplexity(CFG, log, client);
		expect(read().inference_vision_enabled).toBe(false);
	});

	it('文件不存在时直接创建（含目录），不产生备份', async () => {
		const nested = { perplexitySettingsFile: path.join(dir, 'profiles', 'default', 'runtime-app-settings.json') };
		await writePerplexity(CFG, log, nested);
		expect(JSON.parse(fs.readFileSync(nested.perplexitySettingsFile, 'utf8')).inference_model).toBe('grok-4.7');
		expect(fs.existsSync(`${nested.perplexitySettingsFile}.bak`)).toBe(false);
	});

	it('首次写入前备份，二次写入不覆盖备份', async () => {
		seed({ notifications_enabled: true });
		await writePerplexity(CFG, log, client);
		const backup = fs.readFileSync(`${file}.bak`, 'utf8');
		await writePerplexity({ ...CFG, apiKey: 'sk-ccb-second-key', defaultModel: 'glm-5.4' }, log, client);
		expect(read().inference_api_key).toBe('sk-ccb-second-key');
		expect(read().inference_model).toBe('glm-5.4');
		expect(fs.readFileSync(`${file}.bak`, 'utf8')).toBe(backup);
	});

	it('损坏 JSON 时拒绝写入，且不动现有文件', async () => {
		seed('{broken');
		await expect(writePerplexity(CFG, log, client)).rejects.toThrow('有效 JSON');
		expect(fs.readFileSync(file, 'utf8')).toBe('{broken');
		expect(fs.existsSync(`${file}.bak`)).toBe(false);
	});

	it('缺少模型 / 密钥 / 地址时拒绝写入', async () => {
		await expect(writePerplexity({ ...CFG, models: [] }, log, client)).rejects.toThrow('至少选择一个模型');
		await expect(writePerplexity({ ...CFG, apiKey: '' }, log, client)).rejects.toThrow('API Key');
		await expect(writePerplexity({ ...CFG, apiBase: '' }, log, client)).rejects.toThrow('服务地址');
		expect(fs.existsSync(file)).toBe(false);
	});

	it('原子写入失败时保持本轮之前的内容', async () => {
		seed({ notifications_enabled: true });
		const raw = fs.readFileSync(file);
		const rename = fs.renameSync.bind(fs);
		vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
			if (target === file && String(source).includes('.ccb-tmp-')) throw new Error('simulated rename failure');
			return rename(source, target);
		});
		await expect(writePerplexity(CFG, log, client)).rejects.toThrow('simulated rename failure');
		expect(fs.readFileSync(file).equals(raw)).toBe(true);
	});

	it('写后校验失败时恢复本轮之前的内容', async () => {
		seed({ notifications_enabled: true });
		const raw = fs.readFileSync(file);
		const readFile = fs.readFileSync.bind(fs);
		let injected = false;
		vi.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) => {
			const value = readFile(target, ...args);
			if (target === file && args[0] === 'utf8' && !injected && String(value).includes('inference_model')) {
				injected = true;
				const tampered = JSON.parse(value);
				tampered.inference_base_url = 'https://tampered.invalid/v1';
				return JSON.stringify(tampered);
			}
			return value;
		});
		await expect(writePerplexity(CFG, log, client)).rejects.toThrow('校验失败');
		expect(injected).toBe(true);
		expect(fs.readFileSync(file).equals(raw)).toBe(true);
	});
});

describe('Perplexity 推理端点回滚', () => {
	it('有备份时整份恢复写入前的内容', async () => {
		const before = { notifications_enabled: true };
		seed(before);
		await writePerplexity(CFG, log, client);
		const result = await rollbackPerplexity(log, client);
		expect(result.ok).toBe(true);
		expect(read()).toEqual(before);
		expect(fs.existsSync(`${file}.bak`)).toBe(true);
	});

	it('没有备份（文件由 CCB 创建）时只摘掉推理四项，保留用户其它设置', async () => {
		seed({ notifications_enabled: true });
		await writePerplexity(CFG, log, client);
		fs.rmSync(`${file}.bak`, { force: true });
		await rollbackPerplexity(log, client);
		expect(read()).toEqual({ notifications_enabled: true });
	});

	it('没有备份且只剩推理四项时删除文件', async () => {
		await writePerplexity(CFG, log, client);
		await rollbackPerplexity(log, client);
		expect(fs.existsSync(file)).toBe(false);
	});

	it('文件里没有推理设置时什么都不做', async () => {
		seed({ notifications_enabled: true });
		const raw = fs.readFileSync(file);
		const result = await rollbackPerplexity(log, client);
		expect(result.ok).toBe(true);
		expect(fs.readFileSync(file).equals(raw)).toBe(true);
	});

	it('从未写入过时什么都不做', async () => {
		const result = await rollbackPerplexity(log, client);
		expect(result.ok).toBe(true);
		expect(fs.existsSync(file)).toBe(false);
	});

	it('写入器只碰这四个键', () => {
		expect(PREF_KEYS).toEqual(['inference_base_url', 'inference_model', 'inference_api_key', 'inference_vision_enabled']);
	});
});
