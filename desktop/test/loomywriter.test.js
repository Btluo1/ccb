import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const require = createRequire(import.meta.url);
const {
	writeLoomy,
	rollbackLoomy,
	resolveRoot,
	normalizedBaseUrl,
	readSecret,
	setLoomyCrypto,
	PROVIDER_ID,
} = require('../electron/lib/loomywriter');

const KEY = 'sk-ccb-loomy-test-key';
const CFG = {
	apiKey: KEY,
	apiBase: 'https://code.btluo.com/v1/chat/completions',
	models: ['glm-5.3', 'kimi-k2'],
	defaultModel: 'kimi-k2',
};

let dir;
let root;
let client;
let logs;
let savedAppData;
const log = (line) => logs.push(line);

const configFile = () => path.join(root, 'config.json');
const secretFile = () => path.join(root, 'secrets', `${PROVIDER_ID}.enc`);
const read = () => JSON.parse(fs.readFileSync(configFile(), 'utf8'));

/* 真实写入路径要读 Local State 里的 DPAPI 密钥；用例里换成可逆的假密文，
 * 真实 DPAPI 往返由本文件末尾的 win32 用例覆盖 */
function fakeCodec() {
	return {
		encryptString: (value) => Buffer.from(`fake:${String(value)}`, 'utf8'),
		decryptString: (data) => {
			const text = Buffer.from(data).toString('utf8');
			if (!text.startsWith('fake:')) throw new Error('不是测试密文');
			return text.slice(5);
		},
	};
}

function seedRoot() {
	fs.mkdirSync(root, { recursive: true });
	fs.writeFileSync(path.join(root, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: 'fixture' } }));
}

function seedConfig(value) {
	fs.writeFileSync(configFile(), typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`);
}

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-loomy-'));
	root = path.join(dir, '.loomy');
	client = { loomyRoot: root };
	logs = [];
	savedAppData = process.env.APPDATA;
	/* 默认把 %APPDATA% 指到空目录：迁移护栏要看的旧版目录不存在 */
	process.env.APPDATA = path.join(dir, 'roaming');
	setLoomyCrypto(fakeCodec);
});

afterEach(() => {
	vi.restoreAllMocks();
	setLoomyCrypto(null);
	if (savedAppData === undefined) delete process.env.APPDATA;
	else process.env.APPDATA = savedAppData;
	fs.rmSync(dir, { recursive: true, force: true });
});

describe('Loomy 数据根目录与地址规范化', () => {
	it('优先用 client.loomyRoot，其次 detected.details.homeDir，默认 ~/.loomy', () => {
		const home = path.join(dir, 'home');
		expect(resolveRoot({ loomyRoot: root }, null, home)).toBe(root);
		expect(resolveRoot({}, { details: { homeDir: path.join(home, '.loomy') } }, home))
			.toBe(path.join(home, '.loomy'));
		expect(resolveRoot({ homeDir: '.loomy' }, null, home)).toBe(path.join(home, '.loomy'));
	});

	it('API 根地址去掉尾部斜杠与 /chat/completions、/responses', () => {
		expect(normalizedBaseUrl(' https://code.btluo.com/v1/chat/completions/ ')).toBe('https://code.btluo.com/v1');
		expect(normalizedBaseUrl('https://code.btluo.com/v1/responses')).toBe('https://code.btluo.com/v1');
		expect(normalizedBaseUrl('https://code.btluo.com/v1/')).toBe('https://code.btluo.com/v1');
	});
});

describe('Loomy 写入', () => {
	it('全新安装：写 schemaVersion 1 种子，供应商与两个选择字段齐全，凭据可解回', async () => {
		seedRoot();
		const result = await writeLoomy({ ...CFG, models: ['glm-5.3', 'glm-5.3', ' ', 'kimi-k2'] }, log, client);
		expect(result).toMatchObject({ ok: true, configFile: configFile(), secretFile: secretFile() });
		const saved = read();
		expect(saved.schemaVersion).toBe(1);
		expect(saved.harnessProfiles).toEqual({
			opencode: { kind: 'opencode' },
			'opencode-v2': { kind: 'opencode-v2' },
			sparkharness: { kind: 'sparkharness' },
		});
		const selection = { providerId: PROVIDER_ID, modelId: 'kimi-k2' };
		expect(saved.defaults.modelSelection).toEqual(selection);
		expect(saved.defaults.lastChatModelSelection).toEqual(selection);
		expect(saved.modelProviders).toHaveLength(1);
		expect(saved.modelProviders[0]).toEqual({
			id: PROVIDER_ID,
			name: 'CCB',
			baseUrl: 'https://code.btluo.com/v1',
			protocol: 'openai-chat',
			credentialRef: PROVIDER_ID,
			models: [
				{ id: 'glm-5.3', name: 'CCB glm-5.3', inputTypes: ['text'], contextWindow: 128000, outputTokenLimit: 8192, enabled: true },
				{ id: 'kimi-k2', name: 'CCB kimi-k2', inputTypes: ['text'], contextWindow: 128000, outputTokenLimit: 8192, enabled: true },
			],
		});
		expect(readSecret(root)).toBe(KEY);
		/* 首次写入没有可备份的原文件 */
		expect(fs.existsSync(`${configFile()}.bak`)).toBe(false);
		expect(fs.existsSync(`${secretFile()}.bak`)).toBe(false);
		expect(logs.join('\n')).not.toContain(KEY);
	});

	it('已有配置：只加 / 替换 CCB 服务商，保留其它供应商与字段，revision +1，改动前内容留作 last-good', async () => {
		seedRoot();
		const original = {
			schemaVersion: 40,
			revision: 7,
			appearance: { themeId: 'new green', colorMode: 'dark' },
			defaults: {
				harnessProfileId: 'sparkharness',
				modelSelection: { providerId: 'official', modelId: 'auto' },
				lastChatModelSelection: null,
				webSearchProvider: 'builtin',
			},
			harnessProfiles: { sparkharness: { kind: 'sparkharness' } },
			modelProviders: [{
				id: 'provider-custom-user',
				name: 'User',
				baseUrl: 'https://user.invalid/v1',
				protocol: 'openai-chat',
				credentialRef: 'provider-custom-user',
				models: [],
			}],
			unknownFutureKey: { keep: true },
		};
		const raw = `${JSON.stringify(original, null, 2)}\n`;
		seedConfig(raw);
		await writeLoomy(CFG, log, client);
		const saved = read();
		expect(saved.revision).toBe(8);
		expect(saved.schemaVersion).toBe(40);
		expect(saved.unknownFutureKey).toEqual({ keep: true });
		expect(saved.appearance).toEqual(original.appearance);
		expect(saved.defaults.webSearchProvider).toBe('builtin');
		expect(saved.modelProviders.map((p) => p.id)).toEqual(['provider-custom-user', PROVIDER_ID]);
		expect(fs.readFileSync(path.join(root, 'config.last-good.json'), 'utf8')).toBe(raw);
		expect(fs.readFileSync(`${configFile()}.bak`, 'utf8')).toBe(raw);

		/* 二次写入：替换而不是追加，备份不被覆盖 */
		await writeLoomy({ ...CFG, apiKey: 'sk-ccb-second-key', models: ['kimi-k2'], defaultModel: 'kimi-k2' }, log, client);
		const again = read();
		expect(again.revision).toBe(9);
		expect(again.modelProviders.map((p) => p.id)).toEqual(['provider-custom-user', PROVIDER_ID]);
		expect(again.modelProviders[1].models.map((m) => m.id)).toEqual(['kimi-k2']);
		expect(readSecret(root)).toBe('sk-ccb-second-key');
		expect(fs.readFileSync(`${configFile()}.bak`, 'utf8')).toBe(raw);
	});

	it('损坏 JSON / 缺 defaults / modelProviders 不是数组时拒绝写入且不动原文件', async () => {
		seedRoot();
		seedConfig('{broken');
		await expect(writeLoomy(CFG, log, client)).rejects.toThrow('有效 JSON');
		expect(fs.readFileSync(configFile(), 'utf8')).toBe('{broken');

		seedConfig({ schemaVersion: 40, revision: 1 });
		await expect(writeLoomy(CFG, log, client)).rejects.toThrow('defaults');
		seedConfig({ schemaVersion: 40, revision: 1, defaults: {}, modelProviders: {} });
		await expect(writeLoomy(CFG, log, client)).rejects.toThrow('modelProviders');
		expect(fs.existsSync(`${configFile()}.bak`)).toBe(false);
		expect(fs.existsSync(secretFile())).toBe(false);
	});

	it('缺少模型 / 密钥 / 地址 / 数据目录 / Local State 时拒绝写入', async () => {
		await expect(writeLoomy(CFG, log, client)).rejects.toThrow('数据目录');
		seedRoot();
		await expect(writeLoomy({ ...CFG, models: [] }, log, client)).rejects.toThrow('至少选择一个模型');
		await expect(writeLoomy({ ...CFG, apiKey: '' }, log, client)).rejects.toThrow('API Key');
		await expect(writeLoomy({ ...CFG, apiBase: '' }, log, client)).rejects.toThrow('服务地址');
		await expect(writeLoomy({ ...CFG, apiKey: `sk-${'x'.repeat(16384)}` }, log, client)).rejects.toThrow('格式无效');
		await expect(writeLoomy({ ...CFG, apiKey: 'sk-line\nbreak' }, log, client)).rejects.toThrow('格式无效');
		expect(fs.existsSync(configFile())).toBe(false);

		fs.rmSync(path.join(root, 'Local State'));
		await expect(writeLoomy(CFG, log, client)).rejects.toThrow('Local State');
	});

	it('旧版数据目录尚未迁移时拒绝写入（抢先写 config.json 会让旧数据永远不再迁移）', async () => {
		seedRoot();
		const legacy = path.join(process.env.APPDATA, 'LoomyDesktopV2');
		fs.mkdirSync(legacy, { recursive: true });
		fs.writeFileSync(path.join(legacy, 'config.json'), '{}');
		await expect(writeLoomy(CFG, log, client)).rejects.toThrow('尚未迁移');
		expect(fs.existsSync(configFile())).toBe(false);

		/* 迁移进行中 / 已完成 / 根目录已有任一迁移条目 → 放行 */
		fs.writeFileSync(path.join(root, '.migration-in-progress'), '');
		await expect(writeLoomy(CFG, log, client)).rejects.toThrow('迁移尚未完成');
		fs.rmSync(path.join(root, '.migration-in-progress'));
		fs.writeFileSync(path.join(root, '.migration-complete.json'), '{}');
		await expect(writeLoomy(CFG, log, client)).resolves.toMatchObject({ ok: true });
	});

	it('写后校验失败时恢复本轮之前的配置与凭据', async () => {
		seedRoot();
		seedConfig({ schemaVersion: 40, revision: 3, defaults: {}, modelProviders: [] });
		const raw = fs.readFileSync(configFile());
		const readFileSync = fs.readFileSync.bind(fs);
		let injected = false;
		vi.spyOn(fs, 'readFileSync').mockImplementation((target, ...args) => {
			const value = readFileSync(target, ...args);
			if (target === configFile() && args[0] === 'utf8' && !injected && String(value).includes(PROVIDER_ID)) {
				injected = true;
				const tampered = JSON.parse(value);
				tampered.defaults.lastChatModelSelection = null;
				return JSON.stringify(tampered);
			}
			return value;
		});
		await expect(writeLoomy(CFG, log, client)).rejects.toThrow('校验失败');
		expect(injected).toBe(true);
		expect(fs.readFileSync(configFile()).equals(raw)).toBe(true);
		expect(fs.existsSync(secretFile())).toBe(false);
		expect(fs.existsSync(path.join(root, 'config.last-good.json'))).toBe(false);
	});
});

describe('Loomy 回滚', () => {
	it('有备份时整份恢复写入前的配置与凭据', async () => {
		seedRoot();
		const before = { schemaVersion: 40, revision: 2, defaults: {}, modelProviders: [] };
		seedConfig(before);
		await writeLoomy(CFG, log, client);
		const result = await rollbackLoomy(log, client);
		expect(result.ok).toBe(true);
		expect(read()).toEqual(before);
		expect(fs.existsSync(secretFile())).toBe(false);
	});

	it('没有备份（配置与凭据都由 CCB 创建）时删除种子与凭据文件', async () => {
		seedRoot();
		await writeLoomy(CFG, log, client);
		await rollbackLoomy(log, client);
		expect(fs.existsSync(configFile())).toBe(false);
		expect(fs.existsSync(secretFile())).toBe(false);
	});

	it('没有备份但用户后来加了别的供应商：只摘掉 CCB，选择字段回落官方默认', async () => {
		seedRoot();
		await writeLoomy(CFG, log, client);
		const changed = read();
		changed.schemaVersion = 40;
		changed.modelProviders.push({
			id: 'provider-custom-user', name: 'User', baseUrl: 'https://user.invalid/v1',
			protocol: 'openai-chat', credentialRef: 'provider-custom-user', models: [],
		});
		seedConfig(changed);
		await rollbackLoomy(log, client);
		const saved = read();
		expect(saved.modelProviders.map((p) => p.id)).toEqual(['provider-custom-user']);
		expect(saved.defaults.modelSelection).toEqual({ providerId: 'official', modelId: 'auto' });
		expect(saved.defaults.lastChatModelSelection).toBe(null);
		expect(fs.existsSync(secretFile())).toBe(false);
	});

	it('从未写入过时什么都不做', async () => {
		seedRoot();
		const result = await rollbackLoomy(log, client);
		expect(result.ok).toBe(true);
		expect(logs.join('\n')).toContain('没有找到需要回滚');
	});
});

/* 真实凭据通道：Local State → os_crypt.encrypted_key（DPAPI CurrentUser）→ v10 AES-256-GCM。
 * 用真实 Electron safeStorage 解开本写入器产出的密文已离线验证过，这里覆盖同一算法的
 * 密钥读取与密文布局，避免以后改动把凭据写成 Loomy 解不开的样子。 */
const DPAPI_PROTECT = [
	'Add-Type -AssemblyName System.Security',
	'$b = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())',
	'$p = [Security.Cryptography.ProtectedData]::Protect($b, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
	'$prefix = [Text.Encoding]::ASCII.GetBytes("DPAPI")',
	'$all = New-Object byte[] ($prefix.Length + $p.Length)',
	'[Array]::Copy($prefix, 0, $all, 0, $prefix.Length)',
	'[Array]::Copy($p, 0, $all, $prefix.Length, $p.Length)',
	'[Console]::Out.Write([Convert]::ToBase64String($all))',
].join('; ');

describe.runIf(process.platform === 'win32')('Loomy 凭据密文（真实 DPAPI + os_crypt 密钥）', () => {
	it('用 Loomy 自己的密钥产出 v10 密文，布局与明文都可独立验证', async () => {
		setLoomyCrypto(null);
		const key = crypto.randomBytes(32);
		const protectedKey = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', DPAPI_PROTECT], {
			input: key.toString('base64'), encoding: 'utf8', timeout: 20000, windowsHide: true,
		});
		expect(protectedKey.status, protectedKey.stderr || '').toBe(0);
		fs.mkdirSync(root, { recursive: true });
		fs.writeFileSync(path.join(root, 'Local State'), JSON.stringify({
			os_crypt: { encrypted_key: protectedKey.stdout.trim() },
		}));

		await writeLoomy(CFG, log, client);
		const blob = fs.readFileSync(secretFile());
		expect(blob.subarray(0, 3).toString('ascii')).toBe('v10');
		expect(blob.length).toBe(3 + 12 + Buffer.byteLength(KEY) + 16);
		expect(readSecret(root)).toBe(KEY);

		const decipher = crypto.createDecipheriv('aes-256-gcm', key, blob.subarray(3, 15));
		decipher.setAuthTag(blob.subarray(blob.length - 16));
		expect(Buffer.concat([
			decipher.update(blob.subarray(15, blob.length - 16)),
			decipher.final(),
		]).toString('utf8')).toBe(KEY);

		/* 被篡改的密文必须解不开，而不是静默返回错值 */
		const tampered = Buffer.from(blob);
		tampered[tampered.length - 17] ^= 0xff;
		fs.writeFileSync(secretFile(), tampered);
		expect(() => readSecret(root)).toThrow();
	});

	it('Local State 里没有 os_crypt.encrypted_key 时拒绝写入', async () => {
		setLoomyCrypto(null);
		fs.mkdirSync(root, { recursive: true });
		fs.writeFileSync(path.join(root, 'Local State'), JSON.stringify({ os_crypt: {} }));
		await expect(writeLoomy(CFG, log, client)).rejects.toThrow('os_crypt.encrypted_key');
		expect(fs.existsSync(configFile())).toBe(false);
	});
});
