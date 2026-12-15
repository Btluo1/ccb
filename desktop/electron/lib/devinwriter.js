'use strict';

/**
 * Devin 桌面端写入器
 *
 * 客户端形态：Windsurf / Codeium 分支（VS Code 内核），自带一个 261MB 的 devin.exe CLI
 * （resources/app/extensions/windsurf/devin/bin/devin.exe）。
 *
 * Devin **没有**自定义模型 / 自定义端点通道：
 *   - 模型全部来自 Devin 服务端下发的目录（AppData\Local\devin\cli\model_configs_v7.*.bin），
 *     CLI 配置 %APPDATA%\devin\config.json 里只有 agent.model / pinned_models / proxy /
 *     sandbox / permissions，没有 base_url 与 key；
 *   - 打包进去的 devin.exe 也不认 OpenAI 兼容后端（实测 ACP_BACKEND=openai 直接报
 *     「Unknown backend type: openai」，其余 DEVIN_* / OPENAI_* 环境变量都要先登录 Devin
 *     账号才会用到，登录不了就一句「Please log in to use Devin」）。
 *
 * 唯一可用的官方通道是它内置的 **ACP 客户端子系统**：本地注册表
 * `<用户数据目录>/acp/registry.json` 里登记的 agent 会被 Devin 用 cross-spawn 拉起，
 * 供应商、密钥、模型完全由 agent 自己的配置决定，Devin 只负责转发 ACP 协议。
 *
 * 因此这里只做一件事：往本地注册表里写一个 agent 条目
 *   id          = "devin-cli"（见下方「为什么占用这个 id」）
 *   name        = "CCB"
 *   distribution= 本机已装的 codex-acp 适配器绝对路径；没装则 npx -y @agentclientprotocol/codex-acp
 * 供应商、密钥、模型目录由 writeCodex 写进 ~/.codex/config.toml（见 writers.js applyDevin），
 * 密钥不进 Devin 的任何配置。
 *
 * 为什么占用 devin-cli 这个 id：
 *   本地注册表里的条目按 id 分三类——devin-cloud → devin-cloud、devin-cli → devin-terminal、
 *   其余一律 custom。custom 类在 register() 与界面可见性里都要过服务端开关
 *   isCustomAcpEnabled()（planInfo.defaultTeamConfig.customAcpEnabled，默认 false），
 *   账号没开这个开关时条目会被静默丢弃（日志：Skipping custom agent "x" — acp-custom-enabled
 *   is disabled）。devin-cli 是唯一不经过这个开关、又能用本地 distribution 拉起的 id。
 *   代价：同名会顶掉服务端注册表里自带的「Devin Local」（canLoadAgent 见本地已登记的 id 就跳过
 *   服务端同名条目），配置期间 Devin Local 不可用；回滚即恢复。
 *
 * 其它必须知道的行为（都取自 extensions/windsurf/dist/extension.js）：
 *   - 条目**不能**带 "cognition.ai/bundled"：带上就会被强制换成内置 devin.exe 并要求登录；
 *     不带时 needsSignIn() 为 false，连接器直接 initialize，不需要登录 Devin 账号。
 *   - 非 websocket 的 distribution 需要**工作区已信任**（isTrusted）才会真正建连接器。
 *   - 本地注册表只在 Devin 启动时读一次 → 写入前必须完全退出 Devin（needsClosed）。
 *   - 注册表按 JSONC 解析（允许注释与尾逗号），单个条目不合法会被整体丢弃——所以写入后必须回读校验。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { parse: parseJsoncDocument, modify: modifyJsonc, applyEdits } = require('jsonc-parser');

const AGENT_ID = 'devin-cli';
const AGENT_NAME = 'CCB';
const AGENT_VERSION = '1.0.0';
const AGENT_DESCRIPTION = 'CCB 中转模型（通过 codex-acp 适配器）';
const AGENT_PACKAGE = '@agentclientprotocol/codex-acp';
const REGISTRY_VERSION = '1.0.0';
const REGISTRY_FILE = path.join('acp', 'registry.json');
/* 与客户端一致的 semver 判定（extension.js 里是 /^[0-9]+\.[0-9]+\.[0-9]+/，不锚定结尾） */
const SEMVER_RE = /^[0-9]+\.[0-9]+\.[0-9]+/;

function isObject(value) {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizedModels(cfg) {
	return [...new Set((cfg.models || []).map((id) => String(id || '').trim()).filter(Boolean))];
}

/** Devin 的用户数据目录：与 extension.js 的 getWindsurfConfigDirectory() 完全一致。
 *  product.json 里有 edition（cell 版）→ %APPDATA%\<nameLong>\User；
 *  没有 edition（或读不到）→ %APPDATA%\Code\User。
 *  这条分支不是想当然：当前 Devin 3000.17.19 的 product.json 没有 edition 字段，
 *  本地注册表实际落在 %APPDATA%\Code\User\acp\registry.json。 */
function userDataDir(product) {
	const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
	const edition = product && product.edition != null ? String(product.edition) : null;
	if (edition === null) return path.join(appData, 'Code', 'User');
	const appName = String((product && (product.nameLong || product.nameShort)) || 'Devin');
	return path.join(appData, appName, 'User');
}

/** 本地注册表路径 */
function resolveRegistryFile(client, detected) {
	if (client && client.devinRegistryFile) return client.devinRegistryFile;
	const details = (detected && detected.details) || {};
	const candidates = [
		details.customResolvedExe,
		details.exePath,
		...((details.apps || []).map((app) => app && app.exe)),
	].filter((p) => !!p && /\.exe$/i.test(p) && fs.existsSync(p));
	const exe = candidates[0];
	if (!exe) {
		throw new Error('未找到 Devin 的安装目录（需要读 resources\\app\\product.json 才能确定本地 ACP 注册表的位置），请在卡片里手动指定安装路径后重试');
	}
	let product = null;
	try {
		product = JSON.parse(fs.readFileSync(path.join(path.dirname(exe), 'resources', 'app', 'product.json'), 'utf8'));
	} catch {
		/* 读不到就按客户端的兜底分支走（Code\User） */
	}
	return path.join(userDataDir(product), REGISTRY_FILE);
}

/** 本机是否已全局安装 codex-acp：有就写绝对路径（免得每次启动都让 npx 去解析 / 联网），没有就退回 npx */
function detectAgentCommand() {
	if (process.platform === 'win32') {
		const shims = [process.env.APPDATA, process.env.LOCALAPPDATA]
			.filter(Boolean)
			.map((dir) => path.join(dir, 'npm', 'codex-acp.cmd'));
		for (const shim of shims) {
			if (fs.existsSync(shim)) return { kind: 'binary', command: shim };
		}
		try {
			const result = spawnSync('where', ['codex-acp'], { encoding: 'utf8', timeout: 8000, windowsHide: true });
			if (result.status === 0 && result.stdout) {
				const hit = result.stdout
					.split(/\r?\n/)
					.map((line) => line.trim())
					.find((line) => /\.(cmd|exe|bat)$/i.test(line) && fs.existsSync(line));
				if (hit) return { kind: 'binary', command: hit };
			}
		} catch {}
	}
	return { kind: 'npx' };
}

let agentResolver = detectAgentCommand;
function setAgentResolver(fn) {
	agentResolver = fn || detectAgentCommand;
}

/** 当前平台的 binary distribution 键（extension.js 的 platform-arch：windows-x86_64 / windows-aarch64） */
function platformKey() {
	if (process.platform !== 'win32') return null;
	if (process.arch === 'x64') return 'windows-x86_64';
	if (process.arch === 'arm64') return 'windows-aarch64';
	return null;
}

function buildAgent(resolved) {
	const distribution = { npx: { package: AGENT_PACKAGE } };
	const key = resolved && resolved.kind === 'binary' ? platformKey() : null;
	if (key && resolved.command) {
		/* archive 留空字符串：连接器只在 archive 非空时才把命令名截成 basename 并检查 PATH，
		 * 留空即按绝对路径直接 spawn（cross-spawn 能直接跑 .cmd）。 */
		distribution.binary = { [key]: { archive: '', cmd: resolved.command, args: [] } };
	}
	return {
		id: AGENT_ID,
		name: AGENT_NAME,
		version: AGENT_VERSION,
		description: AGENT_DESCRIPTION,
		distribution,
	};
}

function launchSpec(agent) {
	if (agent.distribution.binary) {
		const target = Object.values(agent.distribution.binary)[0];
		return target.cmd;
	}
	return `npx -y ${AGENT_PACKAGE}`;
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

function readRegistry(file) {
	const text = fs.readFileSync(file, 'utf8');
	const errors = [];
	const data = parseJsoncDocument(text, errors, { allowTrailingComma: true, disallowComments: false });
	if (errors.length || !isObject(data)) {
		throw new Error(`${file} 不是有效的 JSON 对象，未修改任何数据`);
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

function agentsOf(data) {
	return Array.isArray(data.agents) ? data.agents.filter(isObject) : [];
}

function isOurs(agent) {
	return isObject(agent) && agent.id === AGENT_ID && agent.name === AGENT_NAME;
}

/** 在原文上定点改：保住用户自己加的注释与其它 agent */
function editRegistry(text, data, agent) {
	const format = documentFormat(text);
	let next = text;
	if (!SEMVER_RE.test(String(data.version || ''))) {
		/* 缺 version 的注册表客户端会整体解析失败（连带丢掉其它 agent），顺手补上 */
		next = applyEdits(next, modifyJsonc(next, ['version'], REGISTRY_VERSION, format));
	}
	if (!Array.isArray(data.agents)) {
		return applyEdits(next, modifyJsonc(next, ['agents'], [agent], format));
	}
	const index = data.agents.findIndex((entry) => isObject(entry) && entry.id === agent.id);
	return applyEdits(next, modifyJsonc(next, ['agents', index === -1 ? data.agents.length : index], agent, format));
}

function verifyRegistry(file, agent, others) {
	const { data } = readRegistry(file);
	if (!SEMVER_RE.test(String(data.version || ''))) {
		throw new Error('Devin ACP 注册表写入后版本号校验失败，本轮改动已恢复');
	}
	const agents = Array.isArray(data.agents) ? data.agents : [];
	const mine = agents.filter((entry) => isObject(entry) && entry.id === agent.id);
	if (mine.length !== 1 || JSON.stringify(mine[0]) !== JSON.stringify(agent)) {
		throw new Error('Devin ACP 注册表写入后校验失败，本轮改动已恢复');
	}
	const rest = agents.filter((entry) => !(isObject(entry) && entry.id === agent.id));
	if (JSON.stringify(rest) !== JSON.stringify(others)) {
		throw new Error('Devin ACP 注册表写入后其它 agent 校验失败，本轮改动已恢复');
	}
}

async function writeDevin(cfg, log, client, detected) {
	const models = normalizedModels(cfg);
	if (!models.length) throw new Error('请至少选择一个模型');
	if (!cfg.apiKey) throw new Error('缺少 API Key');

	const file = resolveRegistryFile(client, detected);
	const agent = buildAgent(agentResolver());
	const existed = fs.existsSync(file);
	const originalBytes = existed ? fs.readFileSync(file) : null;
	const before = existed ? readRegistry(file) : { text: '', data: { version: REGISTRY_VERSION, agents: [] } };
	const others = agentsOf(before.data).filter((entry) => entry.id !== agent.id);

	if (existed) backupOnce(file, log);
	try {
		const text = existed
			? editRegistry(before.text, before.data, agent)
			: `${JSON.stringify({ version: REGISTRY_VERSION, agents: [agent] }, null, 2)}\n`;
		atomicWrite(file, text);
		verifyRegistry(file, agent, others);
	} catch (error) {
		try {
			if (originalBytes) atomicWrite(file, originalBytes);
			else fs.rmSync(file, { force: true });
		} catch (restoreError) {
			throw new Error(`${error.message}；恢复本轮写入前注册表失败：${restoreError.message}`);
		}
		throw error;
	}

	log(`已写入 ${file}（本地 ACP agent ${AGENT_ID} → ${launchSpec(agent)}）`);
	return {
		ok: true,
		registryFile: file,
		warning: 'Devin 通过本地 ACP agent 走 CCB，需要本机装有 codex-acp 适配器（npm i -g @agentclientprotocol/codex-acp），并信任工作区；配置期间自带的 Devin Local 被顶掉，回滚即恢复',
	};
}

async function rollbackDevin(log, client, detected) {
	const file = resolveRegistryFile(client, detected);
	const backup = `${file}.bak`;
	if (fs.existsSync(backup)) {
		fs.copyFileSync(backup, file);
		log(`已恢复 ${path.basename(file)}`);
		return { ok: true };
	}
	if (!fs.existsSync(file)) {
		log('没有找到需要回滚的 Devin ACP 注册表。');
		return { ok: true };
	}
	/* 没有备份（被用户删掉了）：只摘掉我们自己写的那一条 */
	const { text, data } = readRegistry(file);
	const agents = Array.isArray(data.agents) ? data.agents : [];
	const index = agents.findIndex(isOurs);
	if (index === -1) {
		log('Devin ACP 注册表里没有 CCB 写入的条目，无需回滚。');
		return { ok: true };
	}
	const next = applyEdits(text, modifyJsonc(text, ['agents', index], undefined, documentFormat(text)));
	const remaining = agentsOf(readRegistryFrom(next)).filter((entry) => entry.id !== AGENT_ID);
	if (!remaining.length) {
		fs.rmSync(file);
		log(`已删除 ${path.basename(file)}（CCB 写入的本地 ACP 注册表）`);
		return { ok: true };
	}
	atomicWrite(file, next);
	log(`已从 ${path.basename(file)} 移除 CCB 写入的 agent`);
	return { ok: true };
}

function readRegistryFrom(text) {
	const errors = [];
	const data = parseJsoncDocument(text, errors, { allowTrailingComma: true, disallowComments: false });
	return errors.length || !isObject(data) ? {} : data;
}

module.exports = {
	writeDevin,
	rollbackDevin,
	resolveRegistryFile,
	setAgentResolver,
	AGENT_ID,
	AGENT_NAME,
	AGENT_PACKAGE,
	REGISTRY_FILE,
};
