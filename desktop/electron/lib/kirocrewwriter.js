'use strict';

/**
 * KiroCrew 桌面端写入器
 *
 * 客户端形态：Electron 外壳（C:\Program Files\KiroCrew\KiroCrew.exe）+ 本机 Python 网关
 * （resources/backend-dist/kirocrew-backend，配置 ~/.kiro/crew/config.json，网关自己会回写
 * 这份文件）。关窗口只是收进托盘（closeAction = background），网关进程可能继续存活。
 *
 * KiroCrew **没有**自定义模型 / 自定义端点通道：自带的 KAS 引擎走 Kiro 官方服务、必须登录
 * Kiro 账号，协议也不是 OpenAI 兼容；它自己的 provider 密钥只能存进 ~/.kiro/crew/.vault
 * （AES-256-GCM），明文写进 config.json 会被配置校验直接拒绝。
 *
 * 唯一可用的官方通道是它内置的 **codex harness**：把 agent.acp_backend 设为 "codex" 后，
 * 网关拉起 codex-acp 适配器 + codex CLI，模型供应商完全由 Codex 自己的 ~/.codex/config.toml
 * 决定——KiroCrew 只按会话下发模型 id（session/set_config_option），从不覆盖 model_provider。
 * 所以这里只改两件事：
 *   agent.acp_backend = "codex"
 *   agent.model       = 默认模型 id（与写入 Codex 配置的默认模型一致）
 * 供应商、密钥、模型目录由 writeCodex 写进 ~/.codex/config.toml（见 writers.js applyKiroCrew），
 * 密钥不进 KiroCrew 的配置与加密库。
 *
 * 前置条件（客户端不自带，必须用户自己装）：`npm i -g @agentclientprotocol/codex-acp`
 * （自带 @openai/codex 依赖）。没有它时 KiroCrew 新建会话会报 codex-acp not found。
 *
 * 写入用 jsonc 定点编辑而不是整份重新序列化：网关生成的配置里有 2.0 / 6h 这类字面量，
 * 整份 JSON.stringify 会把 2.0 变成 2，改动面也远超我们需要的两项。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { parse: parseJsoncDocument, modify: modifyJsonc, applyEdits } = require('jsonc-parser');

const CONFIG_FILE = 'config.json';
const DEFAULT_HOME = path.join('.kiro', 'crew');
const BACKEND = 'codex';
/* KiroCrew 出厂默认（网关首次启动生成的 config.json 就是这两个值） */
const DEFAULT_BACKEND = 'kas';
const DEFAULT_MODEL = 'auto';
/* 网关可执行文件的路径特征：python.exe 跑在 <安装目录>/resources/backend-dist/kirocrew-backend/ 下 */
const GATEWAY_MARK = '\\kirocrew-backend\\';

function isObject(value) {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizedModels(cfg) {
	return [...new Set((cfg.models || []).map((id) => String(id || '').trim()).filter(Boolean))];
}

/** 网关配置：~/.kiro/crew/config.json */
function resolveConfigFile(client, detected, home = os.homedir()) {
	if (client && client.kirocrewConfigFile) return client.kirocrewConfigFile;
	const details = (detected && detected.details) || {};
	if (details.homeDir) return path.join(details.homeDir, CONFIG_FILE);
	return path.join(home, (client && client.homeDir) || DEFAULT_HOME, CONFIG_FILE);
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

function readConfig(file) {
	if (!fs.existsSync(file)) {
		throw new Error(`未找到 ${file}，请先启动一次 KiroCrew（它首次启动才会生成默认配置）再重试`);
	}
	const text = fs.readFileSync(file, 'utf8');
	const errors = [];
	const data = parseJsoncDocument(text, errors, { allowTrailingComma: false, disallowComments: true });
	if (errors.length || !isObject(data)) {
		throw new Error(`${CONFIG_FILE} 不是有效的 JSON 对象，未修改任何数据`);
	}
	if (!isObject(data.agent)) {
		throw new Error(`${CONFIG_FILE} 缺少 agent 段，未修改任何数据`);
	}
	return { text, data };
}

function documentFormat(text) {
	const indent = /(?:^|\n)( +)\S/.exec(text);
	return {
		formattingOptions: {
			insertSpaces: !/(?:^|\n)\t+\S/.test(text),
			tabSize: indent ? Math.min(indent[1].length, 8) : 2,
			eol: text.includes('\r\n') ? '\r\n' : '\n',
		},
	};
}

function editConfig(text, backend, model) {
	const format = documentFormat(text);
	let next = applyEdits(text, modifyJsonc(text, ['agent', 'acp_backend'], backend, format));
	next = applyEdits(next, modifyJsonc(next, ['agent', 'model'], model, format));
	return next;
}

/** 外壳被关掉后网关仍可能存活（托盘常驻 / 外壳崩溃留下的孤儿），它退出时会把内存里的旧配置
 *  写回 config.json，覆盖本轮写入；一键配置本来就要重启客户端，这里直接结束残留网关。 */
function killLingeringGateway(log) {
	if (process.platform !== 'win32') return false;
	const script = [
		"$procs = Get-CimInstance Win32_Process -Filter \"Name = 'python.exe' or Name = 'pythonw.exe'\"",
		`  | Where-Object { $_.ExecutablePath -and $_.ExecutablePath -like '*${GATEWAY_MARK}*' }`,
		'$procs | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }',
		'($procs | Measure-Object).Count',
	].join('\n');
	let count = 0;
	try {
		const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
			encoding: 'utf8', timeout: 15000, windowsHide: true,
		});
		count = Number.parseInt(String(result.stdout || '').trim(), 10) || 0;
	} catch {
		return false;
	}
	if (!count) return false;
	log(`检测到 ${count} 个残留的 KiroCrew 网关进程，已结束它们以便重新读取配置`);
	return true;
}

let gatewayStopper = killLingeringGateway;
function setGatewayStopper(fn) {
	gatewayStopper = fn || killLingeringGateway;
}

function verifyConfig(file, model, original) {
	const saved = readConfig(file).data;
	if (saved.agent.acp_backend !== BACKEND || saved.agent.model !== model) {
		throw new Error('KiroCrew 配置写入后校验失败，本轮改动已恢复');
	}
	for (const [key, value] of Object.entries(original)) {
		if (key === 'agent') continue;
		if (JSON.stringify(saved[key]) !== JSON.stringify(value)) {
			throw new Error('KiroCrew 配置写入后原有设置校验失败，本轮改动已恢复');
		}
	}
	for (const [key, value] of Object.entries(original.agent)) {
		if (key === 'acp_backend' || key === 'model') continue;
		if (JSON.stringify(saved.agent[key]) !== JSON.stringify(value)) {
			throw new Error('KiroCrew 配置写入后 agent 原有设置校验失败，本轮改动已恢复');
		}
	}
}

async function writeKiroCrew(cfg, log, client, detected) {
	const models = normalizedModels(cfg);
	if (!models.length) throw new Error('请至少选择一个模型');
	if (!cfg.apiKey) throw new Error('缺少 API Key');
	const model = models.includes(cfg.defaultModel) ? cfg.defaultModel : models[0];

	const file = resolveConfigFile(client, detected);
	const { text, data } = readConfig(file);
	const originalBytes = Buffer.from(text, 'utf8');

	gatewayStopper(log);
	backupOnce(file, log);
	try {
		atomicWrite(file, editConfig(text, BACKEND, model));
		verifyConfig(file, model, data);
	} catch (error) {
		try {
			atomicWrite(file, originalBytes);
		} catch (restoreError) {
			throw new Error(`${error.message}；恢复本轮写入前配置失败：${restoreError.message}`);
		}
		throw error;
	}

	log(`已写入 ${file}（agent.acp_backend = ${BACKEND}，agent.model = ${model}）`);
	return {
		ok: true,
		configFile: file,
		warning: 'KiroCrew 通过自带的 codex harness 走 CCB，需要已安装 codex-acp 适配器（npm i -g @agentclientprotocol/codex-acp）',
	};
}

async function rollbackKiroCrew(log, client, detected) {
	const file = resolveConfigFile(client, detected);
	const backup = `${file}.bak`;
	if (fs.existsSync(backup)) {
		fs.copyFileSync(backup, file);
		log(`已恢复 ${path.basename(file)}`);
		return { ok: true };
	}
	if (!fs.existsSync(file)) {
		log('没有找到需要回滚的 KiroCrew 配置。');
		return { ok: true };
	}
	/* 没有备份（被用户删掉了）：只能把这两项改回 KiroCrew 出厂默认 */
	const { text } = readConfig(file);
	atomicWrite(file, editConfig(text, DEFAULT_BACKEND, DEFAULT_MODEL));
	log(`已把 KiroCrew 的 agent.acp_backend / agent.model 改回默认值（${DEFAULT_BACKEND} / ${DEFAULT_MODEL}）。`);
	return { ok: true };
}

module.exports = {
	writeKiroCrew,
	rollbackKiroCrew,
	resolveConfigFile,
	setGatewayStopper,
	BACKEND,
	CONFIG_FILE,
};
