import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const require = createRequire(import.meta.url);
const {
	writeKiroCrew,
	rollbackKiroCrew,
	resolveConfigFile,
	setGatewayStopper,
	BACKEND,
	CONFIG_FILE,
} = require('../electron/lib/kirocrewwriter');

const KEY = 'sk-ccb-kirocrew-test-key';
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
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-kirocrew-'));
	file = path.join(dir, CONFIG_FILE);
	client = { kirocrewConfigFile: file };
	logs = [];
	stopped = 0;
	setGatewayStopper(() => { stopped += 1; return false; });
});

afterEach(() => {
	vi.restoreAllMocks();
	setGatewayStopper(null);
	fs.rmSync(dir, { recursive: true, force: true });
});

describe('KiroCrew 网关配置路径', () => {
	it('默认写在 ~/.kiro/crew/config.json', () => {
		const home = path.join(dir, 'home');
		expect(resolveConfigFile(null, null, home))
			.toBe(path.join(home, '.kiro', 'crew', CONFIG_FILE));
	});

	it('客户端条目里的 homeDir 优先于默认目录', () => {
		const home = path.join(dir, 'home');
		expect(resolveConfigFile({ homeDir: path.join('.kiro', 'crew-custom') }, null, home))
			.toBe(path.join(home, '.kiro', 'crew-custom', CONFIG_FILE));
	});

	it('检测结果里的 homeDir 优先于客户端条目', () => {
		const home = path.join(dir, 'home');
		const custom = path.join(dir, 'crew-home');
		expect(resolveConfigFile({ homeDir: '.kiro/crew' }, { details: { homeDir: custom } }, home))
			.toBe(path.join(custom, CONFIG_FILE));
	});

	it('显式指定的配置文件最优先', () => {
		expect(resolveConfigFile({ kirocrewConfigFile: file }, { details: { homeDir: dir } }, dir)).toBe(file);
	});
});

describe('KiroCrew codex 通道写入', () => {
	it('只改 agent.acp_backend / agent.model，保留其它设置与字面量，日志里不出现密钥', async () => {
		seed([
			'{',
			'  "version": 2.0,',
			'  "window": "6h",',
			'  "agent": {',
			'    "acp_backend": "kas",',
			'    "model": "auto",',
			'    "timeout": 2.0,',
			'    "env": { "A": "b" }',
			'  },',
			'  "ui": { "themeAccent": "#8e48ff" }',
			'}',
		].join('\n'));

		const result = await writeKiroCrew(CFG, log, client);
		expect(result).toMatchObject({ ok: true, configFile: file });
		expect(result.warning).toContain('codex-acp');

		const text = fs.readFileSync(file, 'utf8');
		/* jsonc 定点编辑：2.0 这类字面量不能被整份重新序列化改写成 2 */
		expect(text).toContain('"version": 2.0');
		expect(text).toContain('"timeout": 2.0');
		expect(text).toContain('"window": "6h"');

		expect(read()).toEqual({
			version: 2,
			window: '6h',
			agent: { acp_backend: 'codex', model: 'grok-4.7', timeout: 2, env: { A: 'b' } },
			ui: { themeAccent: '#8e48ff' },
		});
		expect(stopped).toBe(1);
		expect(logs.join('\n')).not.toContain(KEY);
	});

	it('写入的 backend 固定为 codex', async () => {
		seed({ agent: { acp_backend: 'kas', model: 'auto' } });
		await writeKiroCrew(CFG, log, client);
		expect(read().agent.acp_backend).toBe(BACKEND);
	});

	it('默认模型不在所选模型里时取第一个', async () => {
		seed({ agent: { acp_backend: 'kas', model: 'auto' } });
		await writeKiroCrew({ ...CFG, defaultModel: 'not-selected' }, log, client);
		expect(read().agent.model).toBe('glm-5.4');
	});

	it('保留原有的缩进与换行风格', async () => {
		fs.writeFileSync(file, '{\r\n\t"agent": {\r\n\t\t"acp_backend": "kas",\r\n\t\t"model": "auto"\r\n\t}\r\n}\r\n');
		await writeKiroCrew(CFG, log, client);
		const text = fs.readFileSync(file, 'utf8');
		expect(text).toContain('\r\n');
		expect(text).toContain('\t\t"acp_backend": "codex"');
		expect(read().agent).toEqual({ acp_backend: 'codex', model: 'grok-4.7' });
	});

	it('文件不存在时拒绝写入，并提示先启动一次 KiroCrew', async () => {
		await expect(writeKiroCrew(CFG, log, client)).rejects.toThrow('请先启动一次 KiroCrew');
		expect(fs.existsSync(file)).toBe(false);
	});

	it('损坏 JSON 时拒绝写入，且不动现有文件', async () => {
		seed('{broken');
		await expect(writeKiroCrew(CFG, log, client)).rejects.toThrow('有效的 JSON');
		expect(fs.readFileSync(file, 'utf8')).toBe('{broken');
		expect(fs.existsSync(`${file}.bak`)).toBe(false);
	});

	it('缺少 agent 段时拒绝写入，且不动现有文件', async () => {
		seed({ ui: { themeAccent: '#8e48ff' } });
		await expect(writeKiroCrew(CFG, log, client)).rejects.toThrow('agent');
		expect(read()).toEqual({ ui: { themeAccent: '#8e48ff' } });
		expect(fs.existsSync(`${file}.bak`)).toBe(false);
	});

	it('缺少模型 / 密钥时拒绝写入', async () => {
		await expect(writeKiroCrew({ ...CFG, models: [] }, log, client)).rejects.toThrow('至少选择一个模型');
		await expect(writeKiroCrew({ ...CFG, apiKey: '' }, log, client)).rejects.toThrow('API Key');
		expect(fs.existsSync(file)).toBe(false);
	});

	it('首次写入前备份，二次写入不覆盖备份', async () => {
		seed({ agent: { acp_backend: 'kas', model: 'auto' } });
		await writeKiroCrew(CFG, log, client);
		const backup = fs.readFileSync(`${file}.bak`, 'utf8');
		await writeKiroCrew({ ...CFG, apiKey: 'sk-ccb-second-key', defaultModel: 'glm-5.4' }, log, client);
		expect(read().agent.model).toBe('glm-5.4');
		expect(fs.readFileSync(`${file}.bak`, 'utf8')).toBe(backup);
	});

	it('原子写入失败时保持本轮之前的内容', async () => {
		seed({ agent: { acp_backend: 'kas', model: 'auto' } });
		const raw = fs.readFileSync(file);
		const rename = fs.renameSync.bind(fs);
		vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
			if (target === file && String(source).includes('.ccb-tmp-')) throw new Error('simulated rename failure');
			return rename(source, target);
		});
		await expect(writeKiroCrew(CFG, log, client)).rejects.toThrow('simulated rename failure');
		expect(fs.readFileSync(file).equals(raw)).toBe(true);
	});

	it('写后校验失败时恢复本轮之前的内容', async () => {
		seed({ agent: { acp_backend: 'kas', model: 'auto' } });
		const raw = fs.readFileSync(file);
		const readFile = fs.readFileSync.bind(fs);
		let injected = false;
		vi.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) => {
			const value = readFile(target, ...args);
			if (target === file && args[0] === 'utf8' && !injected && String(value).includes('"codex"')) {
				injected = true;
				const tampered = JSON.parse(value);
				tampered.agent.acp_backend = 'kas';
				return JSON.stringify(tampered);
			}
			return value;
		});
		await expect(writeKiroCrew(CFG, log, client)).rejects.toThrow('校验失败');
		expect(injected).toBe(true);
		expect(fs.readFileSync(file).equals(raw)).toBe(true);
	});

	it('写后校验发现原有设置被改坏时同样恢复', async () => {
		seed({ agent: { acp_backend: 'kas', model: 'auto', env: { A: 'b' } }, ui: { themeAccent: '#8e48ff' } });
		const raw = fs.readFileSync(file);
		const readFile = fs.readFileSync.bind(fs);
		let injected = false;
		vi.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) => {
			const value = readFile(target, ...args);
			if (target === file && args[0] === 'utf8' && !injected && String(value).includes('"codex"')) {
				injected = true;
				const tampered = JSON.parse(value);
				tampered.ui.themeAccent = '#000000';
				return JSON.stringify(tampered);
			}
			return value;
		});
		await expect(writeKiroCrew(CFG, log, client)).rejects.toThrow('原有设置校验失败');
		expect(injected).toBe(true);
		expect(fs.readFileSync(file).equals(raw)).toBe(true);
	});
});

describe('KiroCrew codex 通道回滚', () => {
	it('有备份时整份恢复写入前的内容', async () => {
		const before = { agent: { acp_backend: 'kas', model: 'auto', timeout: 2 }, ui: { themeAccent: '#8e48ff' } };
		seed(before);
		await writeKiroCrew(CFG, log, client);
		const result = await rollbackKiroCrew(log, client);
		expect(result.ok).toBe(true);
		expect(read()).toEqual(before);
		expect(fs.existsSync(`${file}.bak`)).toBe(true);
	});

	it('没有备份（被用户删掉了）时把两项改回出厂默认', async () => {
		seed({ agent: { acp_backend: 'kas', model: 'auto', timeout: 2 } });
		await writeKiroCrew(CFG, log, client);
		fs.rmSync(`${file}.bak`, { force: true });
		await rollbackKiroCrew(log, client);
		expect(read()).toEqual({ agent: { acp_backend: 'kas', model: 'auto', timeout: 2 } });
	});

	it('从未写入过时什么都不做', async () => {
		const result = await rollbackKiroCrew(log, client);
		expect(result.ok).toBe(true);
		expect(fs.existsSync(file)).toBe(false);
	});
});
