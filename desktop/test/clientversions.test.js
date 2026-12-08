import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, it, expect, afterEach } from 'vitest';

const require = createRequire(import.meta.url);
const versions = require('../electron/lib/clientversions');
const dirs = [];

function tempDir() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-client-versions-'));
	dirs.push(dir);
	return dir;
}

function exeWithUpdate(config = 'provider: generic\nurl: https://updates.example.test/releases\n') {
	const dir = tempDir();
	const exe = path.join(dir, 'Client.exe');
	fs.writeFileSync(exe, 'fixture');
	fs.mkdirSync(path.join(dir, 'resources'));
	fs.writeFileSync(path.join(dir, 'resources', 'app-update.yml'), config);
	return exe;
}

function client(exe, extra = {}) {
	return {
		id: 'fixture', installed: true,
		details: { exePath: exe },
		...extra,
	};
}

const readVersions = (entries) => () => new Map(entries);
const response = (text) => ({ ok: true, status: 200, text: async () => text });

function writeAsarPackage(exe, version) {
	const payload = Buffer.from(JSON.stringify({ version }), 'utf8');
	const json = Buffer.from(JSON.stringify({ files: { 'package.json': { size: payload.length, offset: '0' } } }), 'utf8');
	const prefix = Buffer.alloc(8);
	prefix.writeUInt32LE(4, 0);
	prefix.writeUInt32LE(8 + json.length, 4);
	const header = Buffer.alloc(8 + json.length);
	header.writeUInt32LE(4 + json.length, 0);
	header.writeUInt32LE(json.length, 4);
	json.copy(header, 8);
	fs.mkdirSync(path.join(path.dirname(exe), 'resources'), { recursive: true });
	fs.writeFileSync(path.join(path.dirname(exe), 'resources', 'app.asar'), Buffer.concat([prefix, header, payload]));
}

afterEach(() => {
	while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

describe('客户端版本比较与更新源', () => {
	it('支持一到四段版本号和数字预发布段', () => {
		expect(versions.compareVersions('1.2.3.4', '1.2.3')).toBe(1);
		expect(versions.compareVersions('2.3.4-26113002', '2.3.4-26113001')).toBe(1);
		expect(versions.compareVersions('1.0.0', '1.0.0.0')).toBe(0);
		expect(versions.compareVersions('1.0.0-beta.2', '1.0.0-beta.10')).toBe(-1);
		expect(versions.compareVersions('invalid', '1.0.0')).toBe(null);
	});

	it('产品版本优先，但保留 Marvis 文件版本的非零构建号', () => {
		expect(versions.exeDisplayVersion('3.5.104', '2.3.88407')).toBe('3.5.104');
		expect(versions.exeDisplayVersion('1.60.3700.0', '1.60.3700.78')).toBe('1.60.3700.78');
		expect(versions.exeDisplayVersion('', '1.2.3')).toBe('1.2.3');
	});

	it('解析 generic 和 GitHub 更新配置并生成 latest.yml 地址', () => {
		const generic = versions.parseUpdateConfig('provider: generic\nurl: https://updates.example.test/releases/\nchannel: beta\n');
		expect(versions.updateMetadataUrl(generic)).toBe('https://updates.example.test/releases/beta.yml');
		const github = versions.parseUpdateConfig('owner: netease-youdao\nrepo: LobsterAI\nprovider: github\n');
		expect(versions.updateMetadataUrl(github)).toBe('https://github.com/netease-youdao/LobsterAI/releases/latest/download/latest.yml');
		expect(versions.parseLatestVersion('version: 2.4.5\nfiles: []\n')).toBe('2.4.5');
	});

	it('本机地址和非 HTTPS 更新源不作为官方最新版依据', () => {
		expect(() => versions.updateMetadataUrl({ provider: 'generic', url: 'http://localhost:8081', channel: 'latest' }))
			.toThrow(/本机/);
		expect(() => versions.updateMetadataUrl({ provider: 'generic', url: 'http://updates.example.test', channel: 'latest' }))
			.toThrow(/HTTPS/);
	});
});

describe('本机客户端版本', () => {
	it('千问办公以 updater.cfg 当前版本为准，不使用旧版 exe', () => {
		const root = tempDir();
		const oldExe = path.join(root, '2.1.0-26111906', 'QwenWorkCN.exe');
		const currentExe = path.join(root, '2.3.4-26113001', 'QwenWorkCN.exe');
		fs.mkdirSync(path.dirname(oldExe), { recursive: true });
		fs.mkdirSync(path.dirname(currentExe), { recursive: true });
		fs.writeFileSync(oldExe, 'old');
		fs.writeFileSync(currentExe, 'current');
		fs.writeFileSync(path.join(root, 'updater.cfg'), JSON.stringify({ currentVersion: '2.3.4-26113001' }));
		const qwen = client(oldExe, { details: { versionedExePath: oldExe, exePath: path.join(root, 'Launcher.exe') } });
		const [result] = versions.withCurrentVersions([qwen], readVersions([
			[oldExe, '2.1.0.0'], [currentExe, '2.3.4.0'],
		]));
		expect(result.versionInfo).toMatchObject({ current: '2.3.4-26113001', source: 'updater.cfg', status: 'unchecked' });
	});

	it('Qoder 国际版从 app.asar 读取真实包版本，不使用旧 exe 元数据', () => {
		const dir = tempDir();
		const exe = path.join(dir, 'Qoder.exe');
		fs.writeFileSync(exe, 'fixture');
		writeAsarPackage(exe, '0.6.2');
		const qoder = client(exe, { id: 'qoder-intl' });
		const [result] = versions.withCurrentVersions([qoder], readVersions([[exe, '0.1.3']]));
		expect(result.versionInfo).toMatchObject({ current: '0.6.2', source: 'app.asar', status: 'unchecked' });
	});

	it('MSIX 应用包版本优先于包内 Chromium 程序版本', async () => {
		const exe = exeWithUpdate();
		const appx = client(exe, { details: { exePath: exe, appx: { version: '26.1123.13983.0' } } });
		const [result] = await versions.checkClientVersions([appx], {
			readVersions: readVersions([[exe, '158.0.8127.89']]),
			fetchImpl: async () => { throw new Error('不应查询程序内更新源'); },
		});
		expect(result.versionInfo).toMatchObject({ current: '26.1123.13983.0', source: 'appx', status: 'unknown' });
	});
});

describe('在线最新版检查', () => {
	it('最新版高于本机时标记需要升级', async () => {
		const exe = exeWithUpdate();
		let requested = '';
		const [result] = await versions.checkClientVersions([client(exe)], {
			readVersions: readVersions([[exe, '1.0.0']]),
			fetchImpl: async (url) => { requested = url; return response('version: 1.1.0\n'); },
		});
		expect(requested).toBe('https://updates.example.test/releases/latest.yml');
		expect(result.versionInfo).toMatchObject({
			current: '1.0.0', latest: '1.1.0', latestSource: 'updates.example.test', status: 'update-available',
		});
	});

	it('四段本机版本与三段最新版仅尾部零不同时判定已是最新版', async () => {
		const exe = exeWithUpdate();
		const [result] = await versions.checkClientVersions([client(exe)], {
			readVersions: readVersions([[exe, '2.4.5.0']]),
			fetchImpl: async () => response('version: 2.4.5\n'),
		});
		expect(result.versionInfo.status).toBe('latest');
	});

	it('本机高于更新源时单独标记，不建议降级', async () => {
		const exe = exeWithUpdate();
		const [result] = await versions.checkClientVersions([client(exe)], {
			readVersions: readVersions([[exe, '3.2.31.42']]),
			fetchImpl: async () => response('version: 3.2.30\n'),
		});
		expect(result.versionInfo).toMatchObject({ status: 'ahead', latest: '3.2.30' });
		expect(result.versionInfo.message).toContain('高于更新源');
	});

	it('custom 更新源明确无法确认且不发起网络请求', async () => {
		const exe = exeWithUpdate("provider: custom\nurl: ''\n");
		let called = false;
		const [result] = await versions.checkClientVersions([client(exe)], {
			readVersions: readVersions([[exe, '3.5.104']]),
			fetchImpl: async () => { called = true; return response('version: 9.0.0'); },
		});
		expect(called).toBe(false);
		expect(result.versionInfo).toMatchObject({ current: '3.5.104', status: 'unknown' });
		expect(result.versionInfo.message).toContain('custom');
	});

	it('网络失败保留本机版本并标记检查失败', async () => {
		const exe = exeWithUpdate();
		const [result] = await versions.checkClientVersions([client(exe)], {
			readVersions: readVersions([[exe, '2026.12.3.0']]),
			fetchImpl: async () => { throw new Error('network unavailable'); },
		});
		expect(result.versionInfo).toMatchObject({ current: '2026.12.3.0', status: 'error' });
		expect(result.versionInfo.message).toContain('network unavailable');
	});

	it('取得最新版本但本机版本未知时不做版本比较', async () => {
		const exe = exeWithUpdate();
		const [result] = await versions.checkClientVersions([client(exe)], {
			readVersions: readVersions([]),
			fetchImpl: async () => response('version: 1.2.3\n'),
		});
		expect(result.versionInfo).toMatchObject({ current: '', latest: '1.2.3', status: 'unknown' });
		expect(result.versionInfo.message).toContain('无法比较');
	});
});
