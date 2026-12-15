import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { parse: parseJsonc } = require('jsonc-parser');
const {
	writeDevin,
	rollbackDevin,
	resolveRegistryFile,
	setAgentResolver,
	AGENT_ID,
	AGENT_NAME,
	AGENT_PACKAGE,
	REGISTRY_FILE,
} = require('../electron/lib/devinwriter');

const KEY = 'sk-ccb-devin-test-key';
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
let appData;
const log = (line) => logs.push(line);

function seed(value) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
}

function read() {
	return parseJsonc(fs.readFileSync(file, 'utf8'));
}

function binaryKey() {
	if (process.platform !== 'win32') return null;
	if (process.arch === 'x64') return 'windows-x86_64';
	if (process.arch === 'arm64') return 'windows-aarch64';
	return null;
}

/** 伪造一个 Devin 安装目录：<dir>/Devin/Devin.exe + resources/app/product.json */
function fakeInstall(product) {
	const root = path.join(dir, 'Devin');
	fs.mkdirSync(path.join(root, 'resources', 'app'), { recursive: true });
	const exe = path.join(root, 'Devin.exe');
	fs.writeFileSync(exe, '');
	if (product) fs.writeFileSync(path.join(root, 'resources', 'app', 'product.json'), JSON.stringify(product));
	return exe;
}

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-devin-'));
	file = path.join(dir, 'User', REGISTRY_FILE);
	client = { devinRegistryFile: file };
	logs = [];
	appData = process.env.APPDATA;
	process.env.APPDATA = path.join(dir, 'AppData', 'Roaming');
	setAgentResolver(() => ({ kind: 'npx' }));
});

afterEach(() => {
	vi.restoreAllMocks();
	setAgentResolver(null);
	if (appData === undefined) delete process.env.APPDATA;
	else process.env.APPDATA = appData;
	fs.rmSync(dir, { recursive: true, force: true });
});

describe('Devin 本地 ACP 注册表路径', () => {
	it('显式指定的注册表文件最优先', () => {
		expect(resolveRegistryFile({ devinRegistryFile: file }, null)).toBe(file);
	});

	it('product.json 没有 edition 时落在 %APPDATA%\\Code\\User（与客户端一致）', () => {
		const exe = fakeInstall({ nameShort: 'Devin', nameLong: 'Devin', applicationName: 'devin-desktop' });
		expect(resolveRegistryFile(null, { details: { exePath: exe } }))
			.toBe(path.join(process.env.APPDATA, 'Code', 'User', REGISTRY_FILE));
	});

	it('product.json 带 edition 时落在 %APPDATA%\\<nameLong>\\User', () => {
		const exe = fakeInstall({ nameShort: 'Devin', nameLong: 'Devin', edition: 'cell' });
		expect(resolveRegistryFile(null, { details: { apps: [{ exe }] } }))
			.toBe(path.join(process.env.APPDATA, 'Devin', 'User', REGISTRY_FILE));
	});

	it('找不到安装目录时拒绝写入并给出提示', () => {
		expect(() => resolveRegistryFile(null, { details: {} })).toThrow('未找到 Devin 的安装目录');
	});
});

describe('Devin 本地 ACP agent 写入', () => {
	it('注册表不存在时新建，条目不含 cognition.ai/bundled，日志里不出现密钥', async () => {
		const result = await writeDevin(CFG, log, client);
		expect(result).toMatchObject({ ok: true, registryFile: file });
		expect(result.warning).toContain('codex-acp');

		const data = read();
		expect(data.version).toBe('1.0.0');
		expect(data.agents).toHaveLength(1);
		const agent = data.agents[0];
		expect(agent).toMatchObject({ id: AGENT_ID, name: AGENT_NAME, version: '1.0.0' });
		expect(agent['cognition.ai/bundled']).toBeUndefined();
		expect(agent.distribution).toEqual({ npx: { package: AGENT_PACKAGE } });
		expect(logs.join('\n')).not.toContain(KEY);
	});

	it('本机已装 codex-acp 时写绝对路径的 binary distribution（archive 留空）', async () => {
		const command = path.join(dir, 'npm', 'codex-acp.cmd');
		setAgentResolver(() => ({ kind: 'binary', command }));
		await writeDevin(CFG, log, client);
		const distribution = read().agents[0].distribution;
		const key = binaryKey();
		expect(distribution.npx).toEqual({ package: AGENT_PACKAGE });
		if (key) {
			expect(distribution.binary).toEqual({ [key]: { archive: '', cmd: command, args: [] } });
			expect(logs.join('\n')).toContain(command);
		} else {
			expect(distribution.binary).toBeUndefined();
		}
	});

	it('保留用户自己加的注释与其它 agent', async () => {
		seed([
			'{',
			'  // 我自己加的注释',
			'  "version": "1.0.0",',
			'  "agents": [',
			'    { "id": "my-agent", "name": "My Agent", "version": "0.1.0", "distribution": { "npx": { "package": "my-acp" } } }',
			'  ]',
			'}',
		].join('\n'));

		await writeDevin(CFG, log, client);

		const text = fs.readFileSync(file, 'utf8');
		expect(text).toContain('// 我自己加的注释');
		const data = read();
		expect(data.agents.map((a) => a.id)).toEqual(['my-agent', AGENT_ID]);
		expect(data.agents[0]).toEqual({
			id: 'my-agent', name: 'My Agent', version: '0.1.0', distribution: { npx: { package: 'my-acp' } },
		});
	});

	it('已有同名条目时原地覆盖，不新增第二条', async () => {
		seed({
			version: '1.0.0',
			agents: [
				{ id: 'my-agent', name: 'My Agent', version: '0.1.0', distribution: { npx: { package: 'my-acp' } } },
				{ id: AGENT_ID, name: AGENT_NAME, version: '0.0.1', distribution: { npx: { package: 'stale' } } },
			],
		});
		await writeDevin(CFG, log, client);
		const data = read();
		expect(data.agents).toHaveLength(2);
		expect(data.agents[1].distribution).toEqual({ npx: { package: AGENT_PACKAGE } });
	});

	it('缺少 version 或 agents 时顺手补齐', async () => {
		seed('{\n  // 空注册表\n}\n');
		await writeDevin(CFG, log, client);
		const data = read();
		expect(data.version).toBe('1.0.0');
		expect(data.agents.map((a) => a.id)).toEqual([AGENT_ID]);
	});

	it('损坏的 JSONC 时拒绝写入，且不动现有文件', async () => {
		seed('{broken');
		await expect(writeDevin(CFG, log, client)).rejects.toThrow('不是有效的 JSON 对象');
		expect(fs.readFileSync(file, 'utf8')).toBe('{broken');
		expect(fs.existsSync(`${file}.bak`)).toBe(false);
	});

	it('缺少模型 / 密钥时拒绝写入', async () => {
		await expect(writeDevin({ ...CFG, models: [] }, log, client)).rejects.toThrow('至少选择一个模型');
		await expect(writeDevin({ ...CFG, apiKey: '' }, log, client)).rejects.toThrow('API Key');
		expect(fs.existsSync(file)).toBe(false);
	});

	it('首次写入前备份，二次写入不覆盖备份', async () => {
		seed({ version: '1.0.0', agents: [] });
		await writeDevin(CFG, log, client);
		const backup = fs.readFileSync(`${file}.bak`, 'utf8');
		await writeDevin({ ...CFG, apiKey: 'sk-ccb-second-key' }, log, client);
		expect(fs.readFileSync(`${file}.bak`, 'utf8')).toBe(backup);
		expect(read().agents).toHaveLength(1);
	});

	it('原子写入失败时保持本轮之前的内容', async () => {
		seed({ version: '1.0.0', agents: [] });
		const raw = fs.readFileSync(file);
		const rename = fs.renameSync.bind(fs);
		vi.spyOn(fs, 'renameSync').mockImplementation((source, target) => {
			if (target === file && String(source).includes('.ccb-tmp-')) throw new Error('simulated rename failure');
			return rename(source, target);
		});
		await expect(writeDevin(CFG, log, client)).rejects.toThrow('simulated rename failure');
		expect(fs.readFileSync(file).equals(raw)).toBe(true);
	});

	it('写后校验失败时恢复本轮之前的内容', async () => {
		seed({ version: '1.0.0', agents: [] });
		const raw = fs.readFileSync(file);
		const readFile = fs.readFileSync.bind(fs);
		let injected = false;
		vi.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) => {
			const value = readFile(target, ...args);
			if (target === file && args[0] === 'utf8' && !injected && String(value).includes(AGENT_NAME)) {
				injected = true;
				const tampered = JSON.parse(value);
				tampered.agents[0].id = 'someone-else';
				return JSON.stringify(tampered);
			}
			return value;
		});
		await expect(writeDevin(CFG, log, client)).rejects.toThrow('校验失败');
		expect(injected).toBe(true);
		expect(fs.readFileSync(file).equals(raw)).toBe(true);
	});

	it('写后校验发现其它 agent 被改坏时同样恢复', async () => {
		seed({
			version: '1.0.0',
			agents: [{ id: 'my-agent', name: 'My Agent', version: '0.1.0', distribution: { npx: { package: 'my-acp' } } }],
		});
		const raw = fs.readFileSync(file);
		const readFile = fs.readFileSync.bind(fs);
		let injected = false;
		vi.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) => {
			const value = readFile(target, ...args);
			if (target === file && args[0] === 'utf8' && !injected && String(value).includes(AGENT_NAME)) {
				injected = true;
				const tampered = JSON.parse(value);
				tampered.agents[0].name = 'Hijacked';
				return JSON.stringify(tampered);
			}
			return value;
		});
		await expect(writeDevin(CFG, log, client)).rejects.toThrow('其它 agent 校验失败');
		expect(injected).toBe(true);
		expect(fs.readFileSync(file).equals(raw)).toBe(true);
	});
});

describe('Devin 本地 ACP 注册表回滚', () => {
	it('有备份时整份恢复写入前的内容', async () => {
		const before = {
			version: '1.0.0',
			agents: [{ id: 'my-agent', name: 'My Agent', version: '0.1.0', distribution: { npx: { package: 'my-acp' } } }],
		};
		seed(before);
		await writeDevin(CFG, log, client);
		const result = await rollbackDevin(log, client);
		expect(result.ok).toBe(true);
		expect(read()).toEqual(before);
		expect(fs.existsSync(`${file}.bak`)).toBe(true);
	});

	it('没有备份时只摘掉 CCB 写的那一条', async () => {
		seed({
			version: '1.0.0',
			agents: [{ id: 'my-agent', name: 'My Agent', version: '0.1.0', distribution: { npx: { package: 'my-acp' } } }],
		});
		await writeDevin(CFG, log, client);
		fs.rmSync(`${file}.bak`, { force: true });
		await rollbackDevin(log, client);
		expect(read().agents.map((a) => a.id)).toEqual(['my-agent']);
		expect(fs.existsSync(file)).toBe(true);
	});

	it('没有备份且只剩 CCB 一条时删除注册表文件', async () => {
		await writeDevin(CFG, log, client);
		expect(fs.existsSync(`${file}.bak`)).toBe(false);
		await rollbackDevin(log, client);
		expect(fs.existsSync(file)).toBe(false);
	});

	it('注册表里没有 CCB 条目时什么都不做', async () => {
		seed({ version: '1.0.0', agents: [] });
		const raw = fs.readFileSync(file);
		const result = await rollbackDevin(log, client);
		expect(result.ok).toBe(true);
		expect(fs.readFileSync(file).equals(raw)).toBe(true);
	});

	it('从未写入过时什么都不做', async () => {
		const result = await rollbackDevin(log, client);
		expect(result.ok).toBe(true);
		expect(fs.existsSync(file)).toBe(false);
	});
});
