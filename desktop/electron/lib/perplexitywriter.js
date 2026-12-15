'use strict';

/**
 * Perplexity 桌面端「自定义推理端点」写入器
 *
 * 客户端形态：MSIX 应用包 PerplexityAI.PerplexityApp（Electron 外壳 + 本机 Rust
 * appserver.exe）。设置 → Advanced → Custom inference endpoint 是官方 BYOK 通道：
 *   Base URL（OpenAI 兼容 /v1 端点）/ API key（Bearer）/ Model / Vision
 * 渲染层通过 prefs_get / prefs_set RPC 读写这四项，键名固定为
 *   inference_base_url / inference_model / inference_api_key / inference_vision_enabled
 * 由 appserver 落在本机 app 数据目录的 runtime-app-settings.json（storez 的 JSON
 * 存储，同目录的 sandbox-backend.json / device-authorizations.json 都是「扁平对象 +
 * 字段名」的同一种格式）。
 *
 * app 数据目录：~/.perplexity/profiles/<profile>/（appserver 未带 --app-data-dir 启动时
 * 的默认值；本机实测 profile 名为 default）。Electron 的 userData 被 MSIX 重定向到
 * LocalCache\Roaming\Perplexity，与这里无关。
 *
 * 另一条通道是 Local mode 的 ~/.pplx/config.toml（随包 local-template/default-config.toml
 * 里有模板）：[[models]] 条目只写 api_base_env / api_key_env，密钥必须放在启动客户端的
 * 环境变量里，CCB 不走这条——把平台密钥写进用户级环境变量会暴露给本机所有进程。
 *
 * 未验证项（写完必须在界面上说清）：自定义端点只在 Local mode 下生效，而 Local mode 的
 * 可见性由客户端按订阅（Pro / Max）与本机 GPU 显存自行判定；CCB 只负责把端点写好。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const APP_DATA_DIR = '.perplexity';
const PROFILES_DIR = 'profiles';
const DEFAULT_PROFILE = 'default';
const SETTINGS_FILE = 'runtime-app-settings.json';
/* 迁移前的同用途文件名：已存在且带推理键时沿用它，避免另起一份用不上的文件 */
const LEGACY_SETTINGS_FILES = ['user-settings.json'];
/* profile 目录里用来确认「这是已初始化的 profile」的标志文件 */
const PROFILE_MARKERS = ['user-cache.json', 'auth-accounts.json', 'device-authorizations.json', 'sandbox-backend.json'];
const AGENT_PROCESS = 'appserver.exe';

const PREF_BASE_URL = 'inference_base_url';
const PREF_MODEL = 'inference_model';
const PREF_API_KEY = 'inference_api_key';
const PREF_VISION = 'inference_vision_enabled';
const PREF_KEYS = [PREF_BASE_URL, PREF_MODEL, PREF_API_KEY, PREF_VISION];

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

function parseDocument(text, file) {
	let data;
	try {
		data = JSON.parse(text);
	} catch {
		throw new Error(`${path.basename(file)} 不是有效 JSON，未修改任何数据`);
	}
	if (!isObject(data)) throw new Error(`${path.basename(file)} 格式不受支持，未修改任何数据`);
	return data;
}

function hasInferencePrefs(file) {
	try {
		if (!fs.existsSync(file)) return false;
		const data = JSON.parse(fs.readFileSync(file, 'utf8'));
		return isObject(data) && PREF_KEYS.some((key) => key in data);
	} catch {
		return false;
	}
}

function pickProfile(profilesDir) {
	let entries = [];
	try {
		entries = fs.readdirSync(profilesDir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort();
	} catch {
		return DEFAULT_PROFILE;
	}
	const marked = entries.filter((name) => PROFILE_MARKERS
		.some((marker) => fs.existsSync(path.join(profilesDir, name, marker))));
	if (marked.length === 1) return marked[0];
	if (marked.length > 1) {
		return marked.find((name) => hasInferencePrefs(path.join(profilesDir, name, SETTINGS_FILE))) || marked[0];
	}
	if (entries.includes(DEFAULT_PROFILE)) return DEFAULT_PROFILE;
	return entries[0] || DEFAULT_PROFILE;
}

/** 设置文件路径：<app 数据目录>/profiles/<profile>/runtime-app-settings.json */
function resolveSettingsFile(client, detected, home = os.homedir()) {
	if (client && client.perplexitySettingsFile) return client.perplexitySettingsFile;
	const details = (detected && detected.details) || {};
	const root = details.homeDir || path.join(home, APP_DATA_DIR);
	const profilesDir = path.join(root, PROFILES_DIR);
	const dir = path.join(profilesDir, pickProfile(profilesDir));
	for (const name of [SETTINGS_FILE, ...LEGACY_SETTINGS_FILES]) {
		const file = path.join(dir, name);
		if (hasInferencePrefs(file)) return file;
	}
	return path.join(dir, SETTINGS_FILE);
}

function temporaryFile(file) {
	return `${file}.ccb-tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function atomicWrite(file, content) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temporary = temporaryFile(file);
	try {
		fs.writeFileSync(temporary, content, { encoding: 'utf8', flag: 'wx' });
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

/** 外壳被关掉后 appserver.exe 仍会存活（detached），它退出时会把内存里的旧设置写回去，
 *  覆盖本轮写入；一键配置本来就要重启客户端，这里直接结束残留进程。 */
function killLingeringAgent(log) {
	if (process.platform !== 'win32') return false;
	let running = false;
	try {
		const listed = spawnSync('tasklist', ['/FI', `IMAGENAME eq ${AGENT_PROCESS}`, '/FO', 'CSV', '/NH'], {
			encoding: 'utf8', timeout: 8000, windowsHide: true,
		});
		running = listed.status === 0 && !!listed.stdout
			&& listed.stdout.toLowerCase().includes(`"${AGENT_PROCESS.toLowerCase()}"`);
	} catch {
		return false;
	}
	if (!running) return false;
	try {
		spawnSync('taskkill', ['/F', '/T', '/IM', AGENT_PROCESS], { encoding: 'utf8', timeout: 10000, windowsHide: true });
	} catch {}
	log(`检测到残留的 ${AGENT_PROCESS}，已结束它以便重新读取推理设置`);
	return true;
}

let agentStopper = killLingeringAgent;
function setAgentStopper(fn) {
	agentStopper = fn || killLingeringAgent;
}

function verifyDocument(file, expected, preserved) {
	const saved = parseDocument(fs.readFileSync(file, 'utf8'), file);
	for (const [key, value] of Object.entries(expected)) {
		if (saved[key] !== value) {
			throw new Error('Perplexity 推理设置写入后校验失败，本轮改动已恢复');
		}
	}
	for (const [key, value] of Object.entries(preserved)) {
		if (JSON.stringify(saved[key]) !== JSON.stringify(value)) {
			throw new Error('Perplexity 推理设置写入后原有设置校验失败，本轮改动已恢复');
		}
	}
}

async function writePerplexity(cfg, log, client, detected) {
	const models = normalizedModels(cfg);
	if (!models.length) throw new Error('请至少选择一个模型');
	if (!cfg.apiKey) throw new Error('缺少 API Key');
	const base = normalizedBaseUrl(cfg.apiBase);
	if (!base) throw new Error('缺少服务地址');
	const model = models.includes(cfg.defaultModel) ? cfg.defaultModel : models[0];

	const file = resolveSettingsFile(client, detected);
	const originalBytes = fs.existsSync(file) ? fs.readFileSync(file) : null;
	const original = originalBytes ? parseDocument(originalBytes.toString('utf8'), file) : {};
	const preserved = { ...original };
	for (const key of PREF_KEYS) delete preserved[key];

	const expected = {
		[PREF_BASE_URL]: base,
		[PREF_MODEL]: model,
		[PREF_API_KEY]: cfg.apiKey,
		/* 目录里没有「模型是否支持图片输入」的信息，默认按非视觉模型写，避免端点拒绝图片；
		 * 用户可在 Perplexity 设置里自行打开 Vision */
		[PREF_VISION]: false,
	};
	const next = { ...original, ...expected };

	agentStopper(log);
	backupOnce(file, log);
	try {
		atomicWrite(file, `${JSON.stringify(next, null, 2)}\n`);
		verifyDocument(file, expected, preserved);
	} catch (error) {
		try {
			if (originalBytes) atomicWrite(file, originalBytes);
			else fs.rmSync(file, { force: true });
		} catch (restoreError) {
			throw new Error(`${error.message}；恢复本轮写入前配置失败：${restoreError.message}`);
		}
		throw error;
	}

	log(`已写入 ${file}（端点 ${base}，模型 ${model}）`);
	return {
		ok: true,
		settingsFile: file,
		warning: '自定义推理端点只在 Perplexity 的 Local mode 下生效，是否可用由客户端按订阅与本机 GPU 自行判定',
	};
}

async function rollbackPerplexity(log, client, detected) {
	const file = resolveSettingsFile(client, detected);
	const backup = `${file}.bak`;
	if (fs.existsSync(backup)) {
		fs.copyFileSync(backup, file);
		log(`已恢复 ${path.basename(file)}`);
		return { ok: true };
	}
	if (!fs.existsSync(file)) {
		log('没有找到需要回滚的 Perplexity 配置。');
		return { ok: true };
	}
	/* 没有备份 = 这个文件是 CCB 首次写入时创建的：只摘掉推理端点四项，其余设置保留 */
	const originalBytes = fs.readFileSync(file);
	const data = parseDocument(originalBytes.toString('utf8'), file);
	const next = { ...data };
	let touched = false;
	for (const key of PREF_KEYS) {
		if (key in next) {
			delete next[key];
			touched = true;
		}
	}
	if (!touched) {
		log('没有找到需要回滚的 Perplexity 配置。');
		return { ok: true };
	}
	if (!Object.keys(next).length) {
		fs.rmSync(file, { force: true });
		log(`已删除 ${path.basename(file)}`);
		return { ok: true };
	}
	atomicWrite(file, `${JSON.stringify(next, null, 2)}\n`);
	log('已移除 Perplexity 的自定义推理端点设置，其余设置保持不变。');
	return { ok: true };
}

module.exports = {
	writePerplexity,
	rollbackPerplexity,
	resolveSettingsFile,
	normalizedBaseUrl,
	setAgentStopper,
	PREF_KEYS,
};
