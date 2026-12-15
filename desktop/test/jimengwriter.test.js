import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const {
	writeJimeng,
	rollbackJimeng,
	resolveModelsFile,
	normalizedBaseUrl,
	setAgentStopper,
	JIMENG_MODEL_IDS,
	JIMENG_PREFERRED_MODEL_ID,
} = require('../electron/lib/jimengwriter');

const KEY = 'sk-ccb-jimeng-test-key';
const AV = JIMENG_PREFERRED_MODEL_ID;
const TEXT = 'grok-4.7'; /* 清单里的文本模型 */
const CFG = {
	apiKey: KEY,
	apiBase: 'https://code.btluo.com/v1/chat/completions',
	models: [AV],
	defaultModel: AV,
};

let dir;
let file;
let client;
let logs;
const log = (line) => logs.push(line);

function seed(value) {
	fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

function read() {
	return JSON.parse(fs.readFileSync(file, 'utf8'));
}

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-jimeng-'));
	file = path.join(dir, 'models.local.json');
	client = { jimengModelsFile: file };
	logs = [];
	setAgentStopper(() => false);
});

afterEach(() => {
	vi.restoreAllMocks();
	setAgentStopper(null);
	fs.rmSync(dir, { recursive: true, force: true });
});

describe('即梦本地模型清单路径', () => {
	it('默认写在 ~/.dreamina_agent/models.local.json', () => {
		const home = path.join(dir, 'home');
		const userData = path.join(dir, 'roaming', 'dreamina-desktop');
		expect(resolveModelsFile({ appDirs: ['dreamina-desktop'] }, { details: { userData } }, home))
			.toBe(path.join(home, '.dreamina_agent', 'models.local.json'));
	});

	it('客户端以 --user-data-dir 启动过时改用 <userData>/agent-home', () => {
		const home = path.join(dir, 'home');
		const userData = path.join(dir, 'roaming', 'dreamina-desktop');
		fs.mkdirSync(path.join(userData, 'agent-home'), { recursive: true });
		expect(resolveModelsFile({ appDirs: ['dreamina-desktop'] }, { details: { userData } }, home))
			.toBe(path.join(userData, 'agent-home', 'models.local.json'));
	});

	it('规范化 API 根地址', () => {
		expect(normalizedBaseUrl(' https://code.btluo.com/v1/chat/completions/ ')).toBe('https://code.btluo.com/v1');
		expect(normalizedBaseUrl('https://code.btluo.com/v1/responses')).toBe('https://code.btluo.com/v1');
	});
});

describe('即梦本地模型写入', () => {
	it('只写入精选清单里的条目（kind:openai 且不带 transport），清单外的模型被丢弃，用户自有模型保留', async () => {
		seed({ models: { 'user-own': { kind: 'openai', config: { model_name: 'mine', base_url: 'https://mine.invalid/v1' } } }, extra: { keep: true } });
		const result = await writeJimeng({ ...CFG, models: ['glm-5.3', AV, AV, ' ', TEXT, 'kimi-k6'] }, log, client);
		expect(result).toMatchObject({ ok: true, modelsFile: file });
		expect(result.warning).toContain('模型选择器');
		const saved = read();
		expect(saved.extra).toEqual({ keep: true });
		expect(saved.models['user-own']).toEqual({ kind: 'openai', config: { model_name: 'mine', base_url: 'https://mine.invalid/v1' } });
		expect(saved.models[`ccb-${AV}`]).toEqual({
			kind: 'openai',
			context_window: 128000,
			compact_trigger_tokens: 96000,
			config: {
				model_name: AV,
				endpoint_id: AV,
				max_tokens: 8192,
				base_url: 'https://code.btluo.com/v1',
				api_key: KEY,
			},
		});
		expect(saved.models[`ccb-${TEXT}`].config).toEqual({
			model_name: TEXT,
			endpoint_id: TEXT,
			max_tokens: 8192,
			base_url: 'https://code.btluo.com/v1',
			api_key: KEY,
		});
		/* transport 会让 agent 走 modelhub（有状态 Responses + ?ak= 鉴权）或完全发不出请求 */
		expect(saved.models[`ccb-${AV}`].config.transport).toBeUndefined();
		expect(saved.models[`ccb-${TEXT}`].config.transport).toBeUndefined();
		expect(Object.keys(saved.models)).toEqual(['user-own', `ccb-${AV}`, `ccb-${TEXT}`]);
		expect(logs.join('\n')).not.toContain(KEY);
	});

	it('整份精选清单都能写入', async () => {
		const result = await writeJimeng({ ...CFG, models: JIMENG_MODEL_IDS }, log, client);
		expect(result.ok).toBe(true);
		const saved = read();
		expect(Object.keys(saved.models)).toEqual(JIMENG_MODEL_IDS.map((id) => `ccb-${id}`));
		for (const id of JIMENG_MODEL_IDS) {
			expect(saved.models[`ccb-${id}`].config.model_name).toBe(id);
			expect(saved.models[`ccb-${id}`].config.api_key).toBe(KEY);
		}
	});

	it('所选模型里没有精选模型时拒绝写入，且不动现有文件', async () => {
		seed({ models: { 'user-own': { kind: 'openai' } } });
		const raw = fs.readFileSync(file);
		await expect(writeJimeng({ ...CFG, models: ['glm-5.3', 'kimi-k6'] }, log, client)).rejects.toThrow('精选');
		expect(fs.readFileSync(file).equals(raw)).toBe(true);
		expect(fs.existsSync(`${file}.bak`)).toBe(false);
	});

	it('首次写入前备份，二次写入不覆盖备份，并清掉上一轮写入但已不在清单里的条目', async () => {
		seed({ models: { 'user-own': { kind: 'openai' }, 'ccb-glm-5.3': { kind: 'openai', config: { model_name: 'glm-5.3' } } } });
		await writeJimeng(CFG, log, client);
		const backup = fs.readFileSync(`${file}.bak`, 'utf8');
		expect(Object.keys(read().models)).toEqual(['user-own', `ccb-${AV}`]);
		await writeJimeng({ ...CFG, apiKey: 'sk-ccb-second-key' }, log, client);
		const saved = read();
		expect(Object.keys(saved.models)).toEqual(['user-own', `ccb-${AV}`]);
		expect(saved.models[`ccb-${AV}`].config.api_key).toBe('sk-ccb-second-key');
		expect(fs.readFileSync(`${file}.bak`, 'utf8')).toBe(backup);
	});

	it('文件不存在时直接创建（含目录）', async () => {
		const nested = { jimengModelsFile: path.join(dir, 'runtime', 'models.local.json') };
		await writeJimeng(CFG, log, nested);
		const saved = JSON.parse(fs.readFileSync(nested.jimengModelsFile, 'utf8'));
		expect(Object.keys(saved.models)).toEqual([`ccb-${AV}`]);
		expect(fs.existsSync(`${nested.jimengModelsFile}.bak`)).toBe(false);
	});

	it('损坏 JSON 或 models 不是对象时拒绝写入', async () => {
		seed('{broken');
		await expect(writeJimeng(CFG, log, client)).rejects.toThrow('有效 JSON');
		expect(fs.readFileSync(file, 'utf8')).toBe('{broken');
		seed({ models: ['not-an-object'] });
		await expect(writeJimeng(CFG, log, client)).rejects.toThrow('models 必须是对象');
		expect(fs.existsSync(`${file}.bak`)).toBe(false);
	});

	it('缺少模型 / 密钥 / 地址时拒绝写入', async () => {
		await expect(writeJimeng({ ...CFG, models: [] }, log, client)).rejects.toThrow('至少选择一个模型');
		await expect(writeJimeng({ ...CFG, apiKey: '' }, log, client)).rejects.toThrow('API Key');
		await expect(writeJimeng({ ...CFG, apiBase: '' }, log, client)).rejects.toThrow('服务地址');
		expect(fs.existsSync(file)).toBe(false);
	});

	it('原子写入失败时保持本轮之前的内容', async () => {
		seed({ models: {} });
		const raw = fs.readFileSync(file);
		const rename = fs.renameSync.bind(fs);
		vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
			if (target === file && String(source).includes('.ccb-tmp-')) throw new Error('simulated rename failure');
			return rename(source, target);
		});
		await expect(writeJimeng(CFG, log, client)).rejects.toThrow('simulated rename failure');
		expect(fs.readFileSync(file).equals(raw)).toBe(true);
	});

	it('写后校验失败时恢复本轮之前的内容', async () => {
		seed({ models: {} });
		const raw = fs.readFileSync(file);
		const readFile = fs.readFileSync.bind(fs);
		let injected = false;
		vi.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) => {
			const value = readFile(target, ...args);
			if (target === file && args[0] === 'utf8' && !injected && String(value).includes(`ccb-${AV}`)) {
				injected = true;
				const tampered = JSON.parse(value);
				tampered.models[`ccb-${AV}`].config.transport = 'modelhub';
				return JSON.stringify(tampered);
			}
			return value;
		});
		await expect(writeJimeng(CFG, log, client)).rejects.toThrow('校验失败');
		expect(injected).toBe(true);
		expect(fs.readFileSync(file).equals(raw)).toBe(true);
	});
});

describe('即梦本地模型回滚', () => {
	it('有备份时整份恢复写入前的内容', async () => {
		const before = { models: { 'user-own': { kind: 'openai' } } };
		seed(before);
		await writeJimeng(CFG, log, client);
		const result = await rollbackJimeng(log, client);
		expect(result.ok).toBe(true);
		expect(read()).toEqual(before);
		expect(fs.existsSync(`${file}.bak`)).toBe(true);
	});

	it('没有备份（文件由 CCB 创建）时只摘掉 CCB 条目，保留用户后来加的模型', async () => {
		await writeJimeng(CFG, log, client);
		const changed = read();
		changed.models['user-later'] = { kind: 'openai' };
		seed(changed);
		await rollbackJimeng(log, client);
		expect(read()).toEqual({ models: { 'user-later': { kind: 'openai' } } });
	});

	it('没有备份且只剩 CCB 条目时删除文件', async () => {
		await writeJimeng(CFG, log, client);
		await rollbackJimeng(log, client);
		expect(fs.existsSync(file)).toBe(false);
	});

	it('从未写入过时什么都不做', async () => {
		const result = await rollbackJimeng(log, client);
		expect(result.ok).toBe(true);
		expect(fs.existsSync(file)).toBe(false);
	});
});

describe('即梦模型清单', () => {
	it('渲染层与写入器用同一份清单（渲染层只给即梦展示这些模型）', () => {
		const appJs = fs.readFileSync(path.join(here, '..', 'renderer', 'app.js'), 'utf8');
		const match = appJs.match(/const JIMENG_MODEL_IDS = new Set\(\[([\s\S]*?)\]\)/);
		expect(match).toBeTruthy();
		const rendererIds = [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
		expect(rendererIds).toEqual(JIMENG_MODEL_IDS);
	});

	it('渲染层与写入器用同一个首推模型，且首推模型在清单里', () => {
		const appJs = fs.readFileSync(path.join(here, '..', 'renderer', 'app.js'), 'utf8');
		const match = appJs.match(/const JIMENG_PREFERRED_MODEL_ID = '([^']+)'/);
		expect(match).toBeTruthy();
		expect(match[1]).toBe(JIMENG_PREFERRED_MODEL_ID);
		expect(JIMENG_MODEL_IDS).toContain(JIMENG_PREFERRED_MODEL_ID);
	});

	it('清单里没有被同系列更新型号挤掉的条目（写了也拿不到）', () => {
		const appJs = fs.readFileSync(path.join(here, '..', 'renderer', 'app.js'), 'utf8');
		const match = appJs
			.replace(/\r\n/g, '\n')
			.match(/\/\* === CCB 模型选择规则开始[\s\S]*?\*\/\n([\s\S]*?)\/\* === CCB 模型选择规则结束 === \*\//);
		expect(match).toBeTruthy();
		const rule = new Function(`${match[1]}; return { selectLatestModels };`)();
		const kept = rule.selectLatestModels(JIMENG_MODEL_IDS.map((id) => ({ id }))).map((m) => m.id);
		expect(JIMENG_MODEL_IDS.filter((id) => !kept.includes(id))).toEqual([]);
	});
});
