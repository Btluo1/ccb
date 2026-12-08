import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

const require = createRequire(import.meta.url);
const writers = require('../electron/lib/writers');
const { CLIENTS, detectClients } = require('../electron/lib/clients');

const CFG = {
	apiKey: 'sk-ccb-isolated-fixture',
	apiBase: 'https://code.btluo.com/v1',
	models: ['model-a', 'model-b'],
	defaultModel: 'model-a',
};
const UID = 'qoder-intl-fixture-uid';
const MACHINE_ID = 'qoder-intl-fixture-machine';

let root;
let settingsFile;
let defaultFile;
let customsFile;
let restoreClient;

function settingsFixture() {
	return {
		unknownSetting: { preserve: true },
		modelConfigs: {
			aliases: { fast: 'user/own' },
			customModels: [{ key: 'user/own', model: 'own', apiKey: 'user-owned-fixture', unknown: { keep: true } }],
		},
		providers: {
			other: { providerId: 'other', apiKey: 'other-owned-fixture', models: [{ model: 'other-model', future: true }] },
		},
	};
}

function defaultFixture() {
	return { key: 'qmodel_original', uid: UID, scene: 'app', updatedAt: 1, futureField: { keep: true } };
}

async function seedCustoms(entries = [{ key: 'user/own', model: 'own', parameters: { api_key: 'user-owned-fixture' }, future: true }]) {
	fs.writeFileSync(customsFile, await writers.qoderEncrypt(JSON.stringify(entries, null, 2), MACHINE_ID));
}

function rawFiles() {
	return new Map([settingsFile, defaultFile, customsFile].map((file) => [
		file,
		fs.existsSync(file) ? fs.readFileSync(file) : null,
	]));
}

function expectRawFiles(snapshot) {
	for (const [file, content] of snapshot) {
		if (content === null) expect(fs.existsSync(file), file).toBe(false);
		else expect(fs.readFileSync(file), file).toEqual(content);
	}
}

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-qoder-intl-'));
	settingsFile = path.join(root, 'settings.json');
	defaultFile = path.join(root, '.models', 'default');
	customsFile = path.join(root, '.models', UID, 'customs');
	fs.mkdirSync(path.join(root, '.auth'), { recursive: true });
	fs.mkdirSync(path.dirname(customsFile), { recursive: true });
	fs.writeFileSync(path.join(root, '.auth', 'machine_id'), MACHINE_ID);
	const client = CLIENTS.find((entry) => entry.id === 'qoder-intl');
	const before = { ...client };
	Object.assign(client, {
		homeDir: path.relative(os.homedir(), root),
		exeNames: ['ccb-test-no-such-qoder.exe'],
	});
	restoreClient = () => Object.assign(client, before);
});

afterEach(() => {
	restoreClient();
	fs.rmSync(root, { recursive: true, force: true });
});

describe('Qoder 国际版 0.6.2 原生 BYOK 写入', () => {
	it('保留未知字段与其它凭据，重复写入幂等，回滚恢复原始字节', async () => {
		const originalSettings = JSON.stringify(settingsFixture(), null, 2);
		const originalDefault = JSON.stringify(defaultFixture(), null, 2);
		fs.writeFileSync(settingsFile, originalSettings);
		fs.writeFileSync(defaultFile, originalDefault);
		await seedCustoms();
		const original = rawFiles();

		const first = await writers.applyConfig('qoder-intl', CFG);
		expect(first.ok, first.error).toBe(true);
		const saved = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
		expect(saved.unknownSetting).toEqual({ preserve: true });
		expect(saved.providers.other).toEqual(settingsFixture().providers.other);
		expect(saved.modelConfigs.aliases).toEqual({ fast: 'user/own' });
		expect(saved.modelConfigs.customModels[0]).toEqual(settingsFixture().modelConfigs.customModels[0]);
		expect(saved.providers.ccb).toEqual({
			providerId: 'ccb',
			baseUrl: CFG.apiBase,
			apiKey: CFG.apiKey,
			type: 'openai-compatible',
			protocol: 'openai',
			authType: 'bearer',
			displayName: 'CCB',
			model: 'model-a',
			models: CFG.models.map((model) => ({
				model,
				displayName: model,
				contextWindow: 128000,
				maxOutputTokens: 8192,
				capabilities: {
					vision: false,
					thinking: { modes: [], supportsEffort: false, supportedEffortLevels: [] },
				},
			})),
		});
		const selected = JSON.parse(fs.readFileSync(defaultFile, 'utf8'));
		expect(selected).toMatchObject({ key: 'ccb/model-a', uid: UID, scene: 'app', futureField: { keep: true } });
		const customs = JSON.parse(await writers.qoderDecrypt(fs.readFileSync(customsFile, 'utf8'), MACHINE_ID));
		expect(customs[0]).toMatchObject({ key: 'user/own', future: true });
		expect(customs.filter((entry) => entry.key.startsWith('ccb/')).map((entry) => entry.key)).toEqual(['ccb/model-a', 'ccb/model-b']);

		const firstBackups = [settingsFile, defaultFile, customsFile].map((file) => fs.readFileSync(file + '.bak'));
		expect((await writers.applyConfig('qoder-intl', CFG)).ok).toBe(true);
		const repeated = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
		expect(repeated.modelConfigs.customModels.filter((entry) => entry.key.startsWith('ccb/'))).toHaveLength(2);
		[settingsFile, defaultFile, customsFile].forEach((file, index) => {
			expect(fs.readFileSync(file + '.bak')).toEqual(firstBackups[index]);
		});

		expect((await writers.rollbackConfig('qoder-intl')).ok).toBe(true);
		expectRawFiles(original);
		expect(originalSettings).toContain('other-owned-fixture');
		expect(originalDefault).toContain('qmodel_original');
	});

	it('首次写入前不存在的三个文件在回滚后恢复为不存在', async () => {
		expect((await writers.applyConfig('qoder-intl', CFG)).ok).toBe(true);
		expect(fs.existsSync(settingsFile)).toBe(true);
		expect(fs.existsSync(defaultFile)).toBe(true);
		expect(fs.existsSync(customsFile)).toBe(true);
		expect((await writers.rollbackConfig('qoder-intl')).ok).toBe(true);
		expect(fs.existsSync(settingsFile)).toBe(false);
		expect(fs.existsSync(defaultFile)).toBe(false);
		expect(fs.existsSync(customsFile)).toBe(false);
	});

	it('损坏 settings 中止且不重建，不在错误中泄露配置内容', async () => {
		fs.writeFileSync(settingsFile, '{ invalid-json-near-isolated-secret-fixture');
		fs.writeFileSync(defaultFile, JSON.stringify(defaultFixture()));
		await seedCustoms();
		const original = rawFiles();
		const result = await writers.applyConfig('qoder-intl', CFG);
		expect(result.ok).toBe(false);
		expect(result.error).toContain('解析失败');
		expect(`${result.error}\n${result.log.join('\n')}`).not.toContain('isolated-secret-fixture');
		expectRawFiles(original);
	});

	it('无法识别的加密缓存格式中止，三个文件均保持原样', async () => {
		fs.writeFileSync(settingsFile, JSON.stringify(settingsFixture()));
		fs.writeFileSync(defaultFile, JSON.stringify(defaultFixture()));
		fs.writeFileSync(customsFile, 'qoder-future-encrypted-format-fixture');
		const original = rawFiles();
		const result = await writers.applyConfig('qoder-intl', CFG);
		expect(result.ok).toBe(false);
		expect(result.error).toContain('加密格式无法识别');
		expect(result.error).toContain('已恢复原文件');
		expectRawFiles(original);
	});

	it('默认模型写入阶段失败会恢复已写入的 settings 和 customs', async () => {
		fs.writeFileSync(settingsFile, JSON.stringify(settingsFixture()));
		fs.writeFileSync(defaultFile, '{ broken-default-fixture');
		await seedCustoms();
		const original = rawFiles();
		const result = await writers.applyConfig('qoder-intl', CFG);
		expect(result.ok).toBe(false);
		expect(result.error).toContain('本次改动已恢复原文件');
		expectRawFiles(original);
	});

	it.each(['Qoder.exe', path.join('resources', 'launcher', 'Qoder Launcher.exe')])('新版安装目录从 %s 解析官方启动器，并保留真实程序路径', (selected) => {
		const client = CLIENTS.find((entry) => entry.id === 'qoder-intl');
		const registration = { ...client, cli: null, homeDir: null, appDirs: null };
		const install = path.join(root, 'installed');
		const appExe = path.join(install, 'Qoder.exe');
		const launcher = path.join(install, 'resources', 'launcher', 'Qoder Launcher.exe');
		fs.mkdirSync(path.dirname(appExe), { recursive: true });
		fs.mkdirSync(path.dirname(launcher), { recursive: true });
		fs.writeFileSync(appExe, 'isolated app fixture');
		fs.writeFileSync(launcher, 'isolated launcher fixture');
		CLIENTS.splice(0, CLIENTS.length, registration);
		try {
			const [detected] = detectClients({ 'qoder-intl': path.join(install, selected) });
			expect(detected.details.exePath).toBe(launcher);
			expect(detected.details.versionedExePath).toBe(appExe);
			expect(detected.evidence).toContain(`官方启动器：${launcher}`);
		} finally {
			CLIENTS.splice(0, CLIENTS.length, client);
		}
	});

	it('缺少新版官方启动器时不伪造启动路径', () => {
		const client = CLIENTS.find((entry) => entry.id === 'qoder-intl');
		const registration = { ...client, cli: null, homeDir: null, appDirs: null };
		const appExe = path.join(root, 'legacy', 'Qoder.exe');
		fs.mkdirSync(path.dirname(appExe), { recursive: true });
		fs.writeFileSync(appExe, 'isolated app fixture');
		CLIENTS.splice(0, CLIENTS.length, registration);
		try {
			const [detected] = detectClients({ 'qoder-intl': appExe });
			expect(detected.details.exePath).toBe(appExe);
			expect(detected.details.versionedExePath).toBeUndefined();
		} finally {
			CLIENTS.splice(0, CLIENTS.length, client);
		}
	});

	it('CN 共用的旧 provider 构造不被国际版新结构改变', () => {
		writers.writeQoderSettingsModels(root, CFG, () => {});
		const saved = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
		expect(saved.providers.ccb).toEqual({
			displayName: 'CCB',
			baseUrl: CFG.apiBase,
			apiKey: CFG.apiKey,
			models: CFG.models.map((model) => ({ model, displayName: model, contextWindow: 128000 })),
		});
		expect(saved.providers.ccb.providerId).toBeUndefined();
		expect(saved.providers.ccb.type).toBeUndefined();
	});
});
