'use strict';

/**
 * 即梦（Dreamina）桌面端本地模型写入器
 *
 * 客户端形态：Electron 外壳 + 本机 Go agent（resources/agent/bundle/bin/dreamina-pc-agent.exe）。
 * agent 的配置（bundle/config/config.json）声明了一个**官方可编辑**的本地模型清单：
 *   model_list_providers.local_models = { provider: "local_file", path: "${DM_AGENT_HOME}/models.local.json",
 *                                        optional: true, editable: true }
 * 外壳启动 agent 时把 DM_AGENT_HOME 指向运行目录（默认 ~/.dreamina_agent；只有带
 * --user-data-dir 启动时才是 <userData>/agent-home），所以本地模型文件就是
 * <运行目录>/models.local.json。文件格式：{ "models": { "<模型 id>": { kind, config, ... } } }。
 *
 * 实测（离线 stub，2026-12-14）哪种条目会真正发出可用的请求：
 *   - kind:"openai" 且**不写 transport** → POST <base_url>/chat/completions、
 *     Authorization: Bearer <api_key>、body { model, messages, max_tokens, stream, tools,
 *     stream_options }，每轮带完整历史、不用 previous_response_id —— 与 CCB 中转站直接兼容。
 *   - transport:"modelhub" → POST <base_url>?ak=<key> + api-key 头，Responses 形态且
 *     store:true / 上一轮带 previous_response_id（有状态），CCB 网关无法对接。
 *   - transport:"openai" 或 kind:"openai_responses" + store:false → 配置能通过校验并出现在
 *     模型列表里，但**永远发不出请求**（整轮不执行）。
 * 因此这里固定写 kind:"openai" 且不带 transport。
 *
 * 条目的键（模型 id）可以与 config.model_name 不同：请求体里的 model 取 model_name。
 * CCB 条目统一用 `ccb-` 前缀的键，既便于在即梦的模型选择器里辨认，也用于识别/清理上一轮写入。
 *
 * 只写 CCB 为即梦精选的模型：agent 的对话走本地清单里的 LLM 代理（kind:"openai"），所以文本模型
 * 和音视频理解模型都能用。图像 / 视频 / 音频**生成**是 agent 的 canvas_image_generate /
 * canvas_video_generate / canvas_audio_generate 工具，一律请求即梦官方 Octo API
 * （/octo_api/v1/pc_agent），本地清单管不到，所以视频 / 图像 / 语音生成模型不写入
 * （2026-12-14 核对网关目录：wan3.0-video、kling-3.0-turbo 等视频模型只在 code.btluo.com 存在，
 * 图像与语音模型网关未提供）。目录变化时改 JIMENG_MODEL_IDS 一处即可（渲染层有一份同名常量，
 * 只给即梦展示这些模型，由测试保证两边一致）。
 *
 * 限制（写入后必须提示用户）：即梦的默认模型写死在安装目录的 roles/main.json
 * （"model": "proxy:default"，外壳每次启动都会把它改回绝对路径），没有可用的默认值通道；
 * 模型选择是**按对话**持久化的（change_selected_model），所以每个新对话都要在模型选择器里
 * 手动选一次 CCB 模型。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CCB_KEY_PREFIX = 'ccb-';
const AGENT_PROCESS = 'dreamina-pc-agent.exe';
const CONTEXT_WINDOW = 128000;
const COMPACT_TRIGGER_TOKENS = 96000;
const MAX_TOKENS = 8192;
/* 即梦可写的模型：agent 对话用的文本模型，优先留原生音视频 / 视觉理解的几款。
 * 视频 / 图像 / 语音生成走即梦官方 API，本地清单写不进去，所以不在这里。 */
const JIMENG_MODEL_IDS = [
	'gpt-6.3-astra',
	'glm-5.4',
	'glm-5.3-flash',
	'deepseek-v4.1-flash',
	'MiniMax-M4',
	'gpt-6.2-sol',
	'claude-fable-5-2',
	'grok-4.7',
	'qwen4-max',
	'qwen3.8-omni-flash',
	'kimi-k3.1-pro',
	'hy4',
	'gemini-4-argon',
	'gemini-3.8-flash',
];
/* 教程与后续步骤里首推的模型：即梦围绕音视频素材工作，优先推荐原生音视频理解的那个 */
const JIMENG_PREFERRED_MODEL_ID = 'gpt-6.3-astra';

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

function entryKey(modelId) {
	return CCB_KEY_PREFIX + modelId;
}

function isCcbKey(key) {
	return typeof key === 'string' && key.startsWith(CCB_KEY_PREFIX);
}

/** 本地模型文件路径：默认 ~/.dreamina_agent；仅当客户端以 --user-data-dir 启动过（存在
 *  <userData>/agent-home）才用那个目录，避免在默认路径之外多写一份用不上的文件。 */
function resolveModelsFile(client, detected, home = os.homedir()) {
	if (client && client.jimengModelsFile) return client.jimengModelsFile;
	const details = (detected && detected.details) || {};
	let userData = details.userData;
	if (!userData && client && Array.isArray(client.appDirs) && client.appDirs[0]) {
		const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
		userData = path.join(appData, client.appDirs[0]);
	}
	if (userData) {
		const customHome = path.join(userData, 'agent-home');
		if (fs.existsSync(customHome)) return path.join(customHome, 'models.local.json');
	}
	return path.join(home, '.dreamina_agent', 'models.local.json');
}

function parseDocument(text, file) {
	let data;
	try {
		data = JSON.parse(text);
	} catch {
		throw new Error(`${path.basename(file)} 不是有效 JSON，未修改任何数据`);
	}
	if (!isObject(data)) throw new Error(`${path.basename(file)} 格式不受支持，未修改任何数据`);
	if (data.models !== undefined && !isObject(data.models)) {
		throw new Error(`${path.basename(file)} 的 models 必须是对象，未修改任何数据`);
	}
	return data;
}

function readDocument(file) {
	if (!fs.existsSync(file)) return { models: {} };
	return parseDocument(fs.readFileSync(file, 'utf8'), file);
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

function buildEntry(modelId, cfg) {
	return {
		kind: 'openai',
		context_window: CONTEXT_WINDOW,
		compact_trigger_tokens: COMPACT_TRIGGER_TOKENS,
		config: {
			model_name: modelId,
			endpoint_id: modelId,
			max_tokens: MAX_TOKENS,
			base_url: normalizedBaseUrl(cfg.apiBase),
			api_key: cfg.apiKey,
		},
	};
}

function buildDocument(original, cfg, models) {
	const next = { ...original, models: { ...(original.models || {}) } };
	for (const key of Object.keys(next.models)) {
		if (isCcbKey(key) && !models.includes(key.slice(CCB_KEY_PREFIX.length))) delete next.models[key];
	}
	for (const id of models) next.models[entryKey(id)] = buildEntry(id, cfg);
	return next;
}

function verifyDocument(file, cfg, models, preserved) {
	const saved = readDocument(file);
	const base = normalizedBaseUrl(cfg.apiBase);
	for (const id of models) {
		const entry = saved.models[entryKey(id)];
		if (!entry || entry.kind !== 'openai' || entry.config?.transport !== undefined
			|| entry.config.model_name !== id || entry.config.endpoint_id !== id
			|| entry.config.base_url !== base || entry.config.api_key !== cfg.apiKey) {
			throw new Error('即梦本地模型写入后校验失败，本轮改动已恢复');
		}
	}
	for (const [key, value] of Object.entries(preserved)) {
		if (JSON.stringify(saved.models[key]) !== JSON.stringify(value)) {
			throw new Error('即梦本地模型写入后原有条目校验失败，本轮改动已恢复');
		}
	}
}

/** 外壳已退出但 agent 还活着时，它不会重读模型文件，新写入的模型不会出现；
 *  一键配置本来就要重启客户端，这里直接结束残留进程。 */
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
	log(`检测到残留的 ${AGENT_PROCESS}，已结束它以便重新读取模型列表`);
	return true;
}

let agentStopper = killLingeringAgent;
function setAgentStopper(fn) {
	agentStopper = fn || killLingeringAgent;
}

async function writeJimeng(cfg, log, client, detected) {
	const selected = normalizedModels(cfg);
	if (!selected.length) throw new Error('请至少选择一个模型');
	const models = selected.filter((id) => JIMENG_MODEL_IDS.includes(id));
	if (!models.length) {
		throw new Error(`即梦只写入 CCB 为它精选的模型（${JIMENG_MODEL_IDS.join('、')}），所选模型里没有，未修改任何配置`);
	}
	if (!cfg.apiKey) throw new Error('缺少 API Key');
	if (!normalizedBaseUrl(cfg.apiBase)) throw new Error('缺少服务地址');

	const file = resolveModelsFile(client, detected);
	const originalBytes = fs.existsSync(file) ? fs.readFileSync(file) : null;
	const original = originalBytes ? parseDocument(originalBytes.toString('utf8'), file) : { models: {} };
	const preserved = Object.fromEntries(
		Object.entries(original.models || {}).filter(([key]) => !isCcbKey(key))
	);
	const next = buildDocument(original, cfg, models);

	agentStopper(log);
	backupOnce(file, log);
	try {
		atomicWrite(file, `${JSON.stringify(next, null, 2)}\n`);
		verifyDocument(file, cfg, models, preserved);
	} catch (error) {
		try {
			if (originalBytes) atomicWrite(file, originalBytes);
			else fs.rmSync(file, { force: true });
		} catch (restoreError) {
			throw new Error(`${error.message}；恢复本轮写入前配置失败：${restoreError.message}`);
		}
		throw error;
	}

	log(`已写入 ${file}（共 ${Object.keys(next.models).length} 个模型，其中 CCB ${models.length} 个）`);
	return {
		ok: true,
		modelsFile: file,
		warning: '即梦的默认模型固定为官方模型，CCB 模型需在每个对话的模型选择器里手动选一次（带 ccb- 前缀）。',
	};
}

async function rollbackJimeng(log, client, detected) {
	const file = resolveModelsFile(client, detected);
	const backup = `${file}.bak`;
	if (fs.existsSync(backup)) {
		fs.copyFileSync(backup, file);
		log(`已恢复 ${path.basename(file)}`);
		return { ok: true };
	}
	if (!fs.existsSync(file)) {
		log('没有找到需要回滚的即梦配置。');
		return { ok: true };
	}
	/* 没有备份 = 这个文件是 CCB 首次写入时创建的：只摘掉 CCB 条目，
	 * 文件里只剩用户自己的条目就保留，什么都不剩就删掉文件。 */
	const originalBytes = fs.readFileSync(file);
	const data = parseDocument(originalBytes.toString('utf8'), file);
	const kept = Object.fromEntries(Object.entries(data.models || {}).filter(([key]) => !isCcbKey(key)));
	const hasOtherKeys = Object.keys(data).some((key) => key !== 'models');
	if (!Object.keys(kept).length && !hasOtherKeys) {
		fs.rmSync(file, { force: true });
		log(`已删除 ${path.basename(file)}`);
		return { ok: true };
	}
	const next = { ...data, models: kept };
	if (!Object.keys(kept).length) delete next.models;
	atomicWrite(file, `${JSON.stringify(next, null, 2)}\n`);
	log('已移除即梦本地模型文件中的 CCB 条目，其余配置保持不变。');
	return { ok: true };
}

module.exports = {
	writeJimeng,
	rollbackJimeng,
	resolveModelsFile,
	normalizedBaseUrl,
	entryKey,
	setAgentStopper,
	CCB_KEY_PREFIX,
	JIMENG_MODEL_IDS,
	JIMENG_PREFERRED_MODEL_ID,
};
