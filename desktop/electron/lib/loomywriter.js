'use strict';

/**
 * Loomy（讯飞）桌面端本地模型写入器
 *
 * 客户端形态：Electron 外壳，userData 被覆盖为 ~/.loomy（生产版；dev / pre 变体是
 * ~/.loomy/dev*、~/.loomy/pre，本写入器只处理生产版）。自定义模型完全走本地文件：
 *
 *   ~/.loomy/config.json                      —— modelProviders 里的自定义服务商 +
 *                                                defaults.modelSelection / lastChatModelSelection
 *   ~/.loomy/secrets/<credentialRef>.enc      —— Electron safeStorage 加密的 API Key
 *
 * 关键实测结论（Loomy 2.0.2，逐 bundle 取证 + 离线验证）：
 *   - 新对话的模型取 defaults.lastChatModelSelection（newChatModelSelection），**不是**
 *     defaults.modelSelection；两个都写才与客户端自己 rememberModelSelection 的行为一致。
 *     已有对话保留各自的选择（模型选择按对话存在 SQLite 里）。
 *   - 请求由本机模型代理发出：POST <baseUrl>/chat/completions + Authorization: Bearer <key>
 *     （协议 openai-chat）；baseUrl 要写到 /v1 为止，不要带 /chat/completions。
 *   - 没有凭据文件就跑不起来：非本机地址必须 vault.has(credentialRef) 为真，
 *     否则模型直接不可用（只有 localhost / 127.0.0.1 / [::1] 免凭据）。
 *   - 凭据文件是**本应用 userData 专属**的密文：Electron 在 Windows 上的 safeStorage 是
 *     v10 = "v10" + 12 字节 IV + AES-256-GCM 密文 + 16 字节 tag，密钥是
 *     <userData>/Local State → os_crypt.encrypted_key（base64，5 字节 "DPAPI" 前缀 +
 *     DPAPI CurrentUser 保护的 32 字节密钥）。CCB 自己的 safeStorage 用的是 CCB 的密钥，
 *     写出来 Loomy 解不开，因此这里用 Loomy 自己的 os_crypt 密钥加密
 *     （已用真实 Electron safeStorage.decryptString 验证可解开）。
 *   - 全新安装（从未改过设置）没有 config.json：写入 schemaVersion 1 的最小种子，
 *     由 Loomy 自己的迁移链补全到当前版本（实测 1 → 40，warning 为空）。
 *
 * 写入前客户端必须完全退出（托盘常驻，内存里的配置会在下次落盘时覆盖本轮写入）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const PROVIDER_ID = 'provider-custom-ccb';
const PROVIDER_NAME = 'CCB';
const PROTOCOL = 'openai-chat';
const CONTEXT_WINDOW = 128000;
const OUTPUT_TOKEN_LIMIT = 8192;
const SECRET_DIR = 'secrets';
const OS_CRYPT_VERSION = 'v10';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const OFFICIAL_SELECTION = { providerId: 'official', modelId: 'auto' };
/* Loomy 启动时会把旧数据目录（%APPDATA%\LoomyDesktopV2）里的这些条目整体搬进 ~/.loomy；
 * 根目录里只要出现其中任意一个，迁移就整体跳过。CCB 抢先写 config.json 会让用户的旧数据
 * 永远不再迁移，所以这种现场必须先让 Loomy 自己迁完。 */
const MIGRATION_ENTRIES = ['config.json', 'config.last-good.json', 'data', 'secrets', 'harnesses', 'workspaces', 'backups'];

const DPAPI_SCRIPT = [
	'Add-Type -AssemblyName System.Security',
	'$b = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())',
	'if ($b.Length -le 5 -or [Text.Encoding]::ASCII.GetString($b, 0, 5) -ne "DPAPI") { throw "unexpected key prefix" }',
	'$body = New-Object byte[] ($b.Length - 5)',
	'[Array]::Copy($b, 5, $body, 0, $body.Length)',
	'$key = [Security.Cryptography.ProtectedData]::Unprotect($body, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
	'[Console]::Out.Write([Convert]::ToBase64String($key))',
].join('; ');

function isObject(value) {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizedModels(cfg) {
	return [...new Set((cfg.models || []).map((id) => String(id || '').trim()).filter(Boolean))];
}

function normalizedBaseUrl(value) {
	return String(value || '').trim()
		.replace(/\/+$/, '')
		.replace(/\/(?:chat\/completions|responses)$/i, '')
		.replace(/\/+$/, '');
}

function pickDefaultModel(cfg, models) {
	return cfg.defaultModel && models.includes(cfg.defaultModel) ? cfg.defaultModel : models[0];
}

/** 数据根目录：客户端条目上的 homeDir（~/.loomy）；测试用 client.loomyRoot 覆盖 */
function resolveRoot(client, detected, home = os.homedir()) {
	if (client && client.loomyRoot) return client.loomyRoot;
	const details = (detected && detected.details) || {};
	if (details.homeDir) return details.homeDir;
	return path.join(home, (client && client.homeDir) || '.loomy');
}

function readBytes(file) {
	return fs.existsSync(file) ? fs.readFileSync(file) : null;
}

function parseConfig(text, file) {
	let data;
	try {
		data = JSON.parse(text);
	} catch {
		throw new Error(`${path.basename(file)} 不是有效 JSON，未修改任何数据`);
	}
	if (!isObject(data)) throw new Error(`${path.basename(file)} 格式不受支持，未修改任何数据`);
	return data;
}

function temporaryFile(file) {
	return `${file}.ccb-tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function atomicWrite(file, content, mode) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temporary = temporaryFile(file);
	try {
		fs.writeFileSync(temporary, content, mode === undefined ? { flag: 'wx' } : { flag: 'wx', mode });
		fs.renameSync(temporary, file);
	} catch (error) {
		try { fs.rmSync(temporary, { force: true }); } catch {}
		throw error;
	}
}

function backupOnce(file, log) {
	const backup = `${file}.bak`;
	if (!fs.existsSync(file) || fs.existsSync(backup)) return;
	fs.copyFileSync(file, backup);
	log(`已备份 ${path.basename(file)} → ${path.basename(backup)}`);
}

function restoreBytes(file, original, mode) {
	if (original) atomicWrite(file, original, mode);
	else fs.rmSync(file, { force: true });
}

/* ---------- 凭据加密（Loomy 自己的 os_crypt 密钥） ---------- */

function readOsCryptKey(root) {
	let state;
	try {
		state = JSON.parse(fs.readFileSync(path.join(root, 'Local State'), 'utf8'));
	} catch {
		throw new Error('Loomy 的 Local State 无法解析，无法加密 API Key');
	}
	const encoded = state && state.os_crypt && state.os_crypt.encrypted_key;
	if (!encoded) throw new Error('Loomy 的 Local State 里没有 os_crypt.encrypted_key，请先启动一次 Loomy');
	const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', DPAPI_SCRIPT], {
		input: encoded, encoding: 'utf8', timeout: 20000, windowsHide: true,
	});
	if (result.status !== 0 || !result.stdout || !result.stdout.trim()) {
		throw new Error(`读取 Loomy 安全存储密钥失败：${(result.stderr || '').trim() || 'PowerShell 未返回结果'}`);
	}
	const key = Buffer.from(result.stdout.trim(), 'base64');
	if (key.length !== 32) throw new Error('Loomy 安全存储密钥长度异常，无法加密 API Key');
	return key;
}

function createOsCryptCodec(root) {
	const key = readOsCryptKey(root);
	return {
		encryptString(plaintext) {
			const iv = crypto.randomBytes(IV_BYTES);
			const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
			const body = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
			return Buffer.concat([Buffer.from(OS_CRYPT_VERSION, 'ascii'), iv, body, cipher.getAuthTag()]);
		},
		decryptString(blob) {
			const data = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
			const head = 3 + IV_BYTES + TAG_BYTES;
			if (data.length < head || data.subarray(0, 3).toString('ascii') !== OS_CRYPT_VERSION) {
				throw new Error('不是 Loomy 安全存储的 v10 密文');
			}
			const decipher = crypto.createDecipheriv('aes-256-gcm', key, data.subarray(3, 3 + IV_BYTES));
			decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
			return Buffer.concat([
				decipher.update(data.subarray(3 + IV_BYTES, data.length - TAG_BYTES)),
				decipher.final(),
			]).toString('utf8');
		},
	};
}

let cryptoFactory = null;
/** 测试注入：fn(root) → { encryptString, decryptString } */
function setLoomyCrypto(factory) {
	cryptoFactory = factory || null;
}

function codecFor(root) {
	return (cryptoFactory || createOsCryptCodec)(root);
}

/** 按 Loomy 的方式读回凭据明文（无文件返回 null） */
function readSecret(root, ref = PROVIDER_ID) {
	const file = path.join(root, SECRET_DIR, `${ref}.enc`);
	const bytes = readBytes(file);
	if (!bytes) return null;
	return codecFor(root).decryptString(bytes);
}

/* ---------- 配置形态 ---------- */

function buildProvider(models, baseUrl) {
	return {
		id: PROVIDER_ID,
		name: PROVIDER_NAME,
		baseUrl,
		protocol: PROTOCOL,
		credentialRef: PROVIDER_ID,
		models: models.map((id) => ({
			id,
			name: `${PROVIDER_NAME} ${id}`,
			inputTypes: ['text'],
			contextWindow: CONTEXT_WINDOW,
			outputTokenLimit: OUTPUT_TOKEN_LIMIT,
			enabled: true,
		})),
	};
}

/** 已有 config.json：只加 / 替换 CCB 服务商与两个选择字段，其余原样保留 */
function buildConfig(original, models, baseUrl, selection) {
	if (original.modelProviders !== undefined && !Array.isArray(original.modelProviders)) {
		throw new Error('Loomy 配置的 modelProviders 不是数组，未修改任何数据');
	}
	if (!isObject(original.defaults)) throw new Error('Loomy 配置缺少 defaults 字段，未修改任何数据');
	const others = (original.modelProviders || []).filter((p) => p && p.id !== PROVIDER_ID);
	return {
		...original,
		revision: Number.isSafeInteger(original.revision) ? original.revision + 1 : 0,
		modelProviders: [...others, buildProvider(models, baseUrl)],
		defaults: { ...original.defaults, modelSelection: selection, lastChatModelSelection: selection },
	};
}

/** 全新安装：写 schemaVersion 1 的最小种子，交给 Loomy 自己的迁移链补全默认值 */
function seedConfig(models, baseUrl, selection) {
	return {
		schemaVersion: 1,
		revision: 0,
		appearance: { themeId: 'new green', colorMode: 'system' },
		defaults: { harnessProfileId: 'sparkharness', modelSelection: selection, lastChatModelSelection: selection },
		harnessProfiles: {
			opencode: { kind: 'opencode' },
			'opencode-v2': { kind: 'opencode-v2' },
			sparkharness: { kind: 'sparkharness' },
		},
		modelProviders: [buildProvider(models, baseUrl)],
	};
}

function guardMigration(root) {
	if (fs.existsSync(path.join(root, '.migration-in-progress'))) {
		throw new Error('Loomy 数据目录迁移尚未完成（存在 .migration-in-progress），请先启动一次 Loomy 完成迁移后再试');
	}
	if (fs.existsSync(path.join(root, '.migration-complete.json'))) return;
	if (MIGRATION_ENTRIES.some((name) => fs.existsSync(path.join(root, name)))) return;
	const legacy = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'LoomyDesktopV2');
	if (!MIGRATION_ENTRIES.some((name) => fs.existsSync(path.join(legacy, name)))) return;
	throw new Error('检测到 Loomy 旧版数据目录（%APPDATA%\\LoomyDesktopV2）尚未迁移：请先启动一次 Loomy 完成迁移，再执行一键配置（否则 CCB 写入的 config.json 会让旧数据永远不再迁移）');
}

async function writeLoomy(cfg, log, client, detected) {
	const models = normalizedModels(cfg);
	if (!models.length) throw new Error('请至少选择一个模型');
	const apiKey = String(cfg.apiKey || '').trim();
	if (!apiKey) throw new Error('缺少 API Key');
	/* 与 Loomy 自己的 vault.save 约束一致：过长或带换行 / NUL 的 Key 它会拒绝保存 */
	if (apiKey.length > 16384 || /[\r\n\0]/.test(apiKey)) throw new Error('API Key 格式无效');
	const baseUrl = normalizedBaseUrl(cfg.apiBase);
	if (!baseUrl) throw new Error('缺少服务地址');

	const root = resolveRoot(client, detected);
	if (!fs.existsSync(root)) throw new Error('未找到 Loomy 数据目录（~/.loomy），请先启动一次 Loomy 后再执行一键配置');
	if (!fs.existsSync(path.join(root, 'Local State'))) {
		throw new Error('Loomy 数据目录不完整（缺少 Local State），请先启动一次 Loomy 后再试');
	}
	guardMigration(root);

	const configFile = path.join(root, 'config.json');
	const lastGoodFile = path.join(root, 'config.last-good.json');
	const secretFile = path.join(root, SECRET_DIR, `${PROVIDER_ID}.enc`);
	const originalConfig = readBytes(configFile);
	const originalLastGood = readBytes(lastGoodFile);
	const originalSecret = readBytes(secretFile);

	const selection = { providerId: PROVIDER_ID, modelId: pickDefaultModel(cfg, models) };
	const next = originalConfig
		? buildConfig(parseConfig(originalConfig.toString('utf8'), configFile), models, baseUrl, selection)
		: seedConfig(models, baseUrl, selection);
	/* 先把密文算出来：密钥读不到就在动任何文件之前失败 */
	const blob = codecFor(root).encryptString(apiKey);

	backupOnce(configFile, log);
	backupOnce(secretFile, log);
	try {
		/* 与 Loomy 自己的 update 一致：把改动前的配置留作 last-good，配置被拒时它会回退到这份 */
		if (originalConfig) atomicWrite(lastGoodFile, originalConfig);
		atomicWrite(configFile, `${JSON.stringify(next, null, 2)}\n`);
		atomicWrite(secretFile, blob, 0o600);
		const saved = parseConfig(fs.readFileSync(configFile, 'utf8'), configFile);
		if (JSON.stringify(saved) !== JSON.stringify(next)) {
			throw new Error('Loomy 配置写入后校验失败');
		}
		if (readSecret(root) !== apiKey) throw new Error('Loomy API Key 写入后校验失败');
	} catch (error) {
		try {
			restoreBytes(configFile, originalConfig);
			restoreBytes(lastGoodFile, originalLastGood);
			restoreBytes(secretFile, originalSecret, 0o600);
		} catch (restoreError) {
			throw new Error(`${error.message}；恢复本轮写入前配置失败：${restoreError.message}`);
		}
		throw new Error(`${error.message}，本轮改动已恢复`);
	}

	log(`已写入 ${configFile}（CCB 服务商 ${models.length} 个模型，默认 ${selection.modelId}）`);
	log(`已写入 ${secretFile}（用 Loomy 自己的安全存储密钥加密）`);
	return { ok: true, configFile, secretFile };
}

async function rollbackLoomy(log, client, detected) {
	const root = resolveRoot(client, detected);
	const configFile = path.join(root, 'config.json');
	const secretFile = path.join(root, SECRET_DIR, `${PROVIDER_ID}.enc`);
	const configBackup = `${configFile}.bak`;
	const secretBackup = `${secretFile}.bak`;
	let touched = false;

	if (fs.existsSync(configBackup)) {
		fs.copyFileSync(configBackup, configFile);
		log(`已恢复 ${path.basename(configFile)}`);
		touched = true;
	} else if (fs.existsSync(configFile)) {
		/* 没有备份 = 这个文件是 CCB 首次写入时创建的（或备份被删）：只摘掉 CCB 服务商，
		 * 选择字段回落到官方默认（指向已删除的服务商会让整份配置校验失败）。 */
		const data = parseConfig(fs.readFileSync(configFile, 'utf8'), configFile);
		const others = (Array.isArray(data.modelProviders) ? data.modelProviders : [])
			.filter((p) => p && p.id !== PROVIDER_ID);
		const defaults = isObject(data.defaults) ? { ...data.defaults } : null;
		if (defaults && defaults.modelSelection && defaults.modelSelection.providerId === PROVIDER_ID) {
			defaults.modelSelection = { ...OFFICIAL_SELECTION };
		}
		if (defaults && defaults.lastChatModelSelection && defaults.lastChatModelSelection.providerId === PROVIDER_ID) {
			defaults.lastChatModelSelection = null;
		}
		if (!others.length && data.schemaVersion === 1) {
			fs.rmSync(configFile, { force: true });
			log(`已删除 ${path.basename(configFile)}`);
		} else {
			atomicWrite(configFile, `${JSON.stringify({
				...data,
				modelProviders: others,
				...(defaults ? { defaults } : {}),
			}, null, 2)}\n`);
			log('已移除 Loomy 配置中的 CCB 服务商，其余配置保持不变。');
		}
		touched = true;
	}

	if (fs.existsSync(secretBackup)) {
		fs.copyFileSync(secretBackup, secretFile);
		log(`已恢复 ${path.basename(secretFile)}`);
		touched = true;
	} else if (fs.existsSync(secretFile)) {
		fs.rmSync(secretFile, { force: true });
		log(`已删除 ${path.basename(secretFile)}`);
		touched = true;
	}

	if (!touched) log('没有找到需要回滚的 Loomy 配置。');
	return { ok: true };
}

module.exports = {
	writeLoomy,
	rollbackLoomy,
	resolveRoot,
	normalizedBaseUrl,
	readSecret,
	setLoomyCrypto,
	PROVIDER_ID,
};
