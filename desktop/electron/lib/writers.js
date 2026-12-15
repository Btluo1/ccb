const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { webcrypto } = require('node:crypto');
const { parse: parseJsoncDocument, modify: modifyJsonc, applyEdits } = require('jsonc-parser');
const { getClient, regQueryUserEnv, APPDATA } = require('./clients');
const { findLaunchExe, stopClient, clientProcessState } = require('./launcher');
const { addCustomModels } = require('./traeui');
/* 两个 UI 驱动模块同名导出，按客户端分路导入：WorkBuddy 系走 workbuddyui
 * （cb-newtask:model:<uid> 键、需登录取 uid），ZCode 走 zcodeui
 * （zcode-last-agent-config:<agent>:<scope> 键、无需登录）。接错线会把 A 产品的
 * localStorage 键写进 B 产品，界面默认模型静默不生效。 */
const {
	selectDefaultModel: selectWorkBuddyModel,
	restoreDefaultModel: restoreWorkBuddyModel,
} = require('./workbuddyui');
const {
	selectDefaultModel: selectZCodeModel,
	restoreDefaultModel: restoreZCodeModel,
} = require('./zcodeui');
const vscdb = require('./vscdb');
const { ensureQoderWorkBridge, removeQoderWorkBridge, findQoderWorkRuntimes } = require('./qoderbridge');
const { ensureQwenWorkBridge, removeQwenWorkBridge } = require('./qwenworkbridge');
const { writeKimi, rollbackKimi, setSafeStorage: setKimiSafeStorage } = require('./kimiwriter');
const { writeAutoClaw2, rollbackAutoClaw2, setSafeStorage: setAutoClaw2SafeStorage } = require('./autoclaw2writer');
const { writeMarvis, rollbackMarvis, setMarvisSafeStorage, setMarvisSessionFactory } = require('./marvisui');
const { writeLobsterAi, rollbackLobsterAi } = require('./lobsteraiwriter');
const { writeAionClaw, rollbackAionClaw } = require('./aionclawwriter');
const { writeEasyClaw, rollbackEasyClaw } = require('./easyclawwriter');
const { writeJimeng, rollbackJimeng } = require('./jimengwriter');
const { writePerplexity, rollbackPerplexity } = require('./perplexitywriter');
const { writeKiroCrew, rollbackKiroCrew } = require('./kirocrewwriter');
const { writeDevin, rollbackDevin } = require('./devinwriter');
const { writeLoomy, rollbackLoomy } = require('./loomywriter');
const { writeDsh, rollbackDsh } = require('./dshwriter');
const { writeTeleAgent, rollbackTeleAgent } = require('./teleagentui');
const { writeIma, rollbackIma, setImaSafeStorage, setImaUiRunner } = require('./imaui');
const claudeProxyManager = require('./claudeproxy-manager');

const HOME = os.homedir();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* 流程结束（无论成败）必须关掉带调试端口拉起的实例：调试端口开着时本机任何进程都能
 * 接入并读取客户端内的凭据。进程状态查不出来时不按映像名强杀（可能误杀同名的其它
 * 程序），把实情写进日志，让用户手动退出。 */
async function closeDebugInstance(client, log) {
	await sleep(800);
	const stop = await stopClient(client);
	if (stop.unknown) {
		log(`警告：暂时无法确认 ${client.name} 的进程状态，未能关闭带调试端口的实例，请手动退出 ${client.name} 后再试。`);
		return;
	}
	if (!stop.stopped) {
		log('警告：客户端未能自动退出，正在强制结束以关闭调试端口…');
		await stopClient(client);
	}
}

/* CCB 托管条目的统一标识：写入各客户端后，靠它识别并清理上一轮写入的内容 */
const CCB_LABEL = 'CCB';

function readText(file) {
	return fs.readFileSync(file, 'utf8');
}

/* 原子写入：先写同目录临时文件再 rename。直接覆盖写时进程崩溃/断电会留下
 * 截断的配置文件（models.json、settings.json、config.toml 都是解析失败即影响
 * 客户端启动的关键文件）；rename 在同卷下是原子的，要么旧文件要么新文件。 */
function writeText(file, content) {
	const tmp = file + '.ccb-tmp';
	fs.writeFileSync(tmp, content, { encoding: 'utf8' });
	try {
		fs.renameSync(tmp, file);
	} catch (e) {
		/* 极少数环境 rename 跨设备/被占用失败：清掉临时文件后回退直接写 */
		try { fs.rmSync(tmp, { force: true }); } catch {}
		fs.writeFileSync(file, content, { encoding: 'utf8' });
	}
}

function backup(file, log) {
	if (fs.existsSync(file)) {
		fs.copyFileSync(file, file + '.bak');
		log(`已备份 ${file} → ${path.basename(file)}.bak`);
		return true;
	}
	return false;
}

/** 从 .bak 恢复；无备份返回 false */
function restoreBackup(file, log) {
	const bak = file + '.bak';
	if (!fs.existsSync(bak)) return false;
	fs.copyFileSync(bak, file);
	log(`已恢复 ${file}`);
	return true;
}

/** 仅当尚无备份时才备份：保证 .bak 始终是「首次写入前」的原始状态，
 *  避免二次写入把已含 CCB 内容的快照覆盖上去，导致回滚不干净 */
function backupOnce(file, log) {
	if (!fs.existsSync(file)) return false;
	const bak = file + '.bak';
	if (fs.existsSync(bak)) return false;
	fs.copyFileSync(file, bak);
	log(`已备份 ${path.basename(file)} → ${path.basename(bak)}`);
	return true;
}

/** 默认模型的健壮取值：必须落在本次写入的模型清单内。
 *  cfg.defaultModel 是平台原始 id，而清单可能按客户端做过映射（WorkBuddy /
 *  CodeBuddy 用平台映射名），两者不一致时若照写，客户端会把「清单外的默认
 *  模型」静默回落到自家内置模型——正是「配置成功却没效果」的一类隐性来源。
 *  取不到清单内的值就退回清单第一个，保证写进去的默认模型一定真实存在。 */
function pickDefaultModel(cfg) {
	const models = Array.isArray(cfg.models) ? cfg.models : [];
	if (cfg.defaultModel && models.includes(cfg.defaultModel)) return cfg.defaultModel;
	return models[0] || '';
}

/* ---------- WorkBuddy / CodeBuddy（本地自定义模型 models.json） ----------
 * 腾讯系产品共用一套本地自定义模型机制：把模型写进用户主目录下的 models.json。
 * 读取路径（逆向自 app 内 main/module-base.js 的 getUserConfigPath）：
 *   产品名含 "workbuddy" → ~/.workbuddy/models.json
 *   否则（CodeBuddy 系） → ~/.codebuddy/models.json
 * WorkBuddy AI（国际版）用 product.json 的 customUserDataDir=.workbuddy-ai 覆盖为
 *   ~/.workbuddy-ai/models.json（对应 clients.js 里各自的 configDirs）。
 * models.json 支持顶层数组或 { models, availableModels }；模型项必填 id，
 * 可选 name/vendor/url/apiKey/maxInputTokens/maxOutputTokens/supportsToolCall 等；
 * 客户端读取时会自动补 tags:["custom"] 与 disabled:false，apiKey 明文存储。
 * 默认模型：CLI/headless 读 settings.json 的 model 字段（实测为裸 id，
 * 不带 custom-local: 前缀；客户端的白名单过滤会自行剥离该前缀）。
 */
function workbuddyModelEntries(cfg) {
	const chatUrl = cfg.apiBase.replace(/\/+$/, '') + '/chat/completions';
	return cfg.models.map((id) => ({
		id, name: id, vendor: 'CCB', url: chatUrl, apiKey: cfg.apiKey,
		maxInputTokens: 128000, maxOutputTokens: 8192,
		supportsToolCall: true, supportsImages: true,
		/* 客户端按模型 id 去匹配内置模型目录（enrichLanguageModelFromCatalog），撞名的模型
		 * （如 glm-5.3，目录里 thinkingLevelMap.off=null）会被归并成「不可关思考」，
		 * 用户一关深度思考就 REFUSAL「Current model does not support disabling thinking」。
		 * 显式声明 canDisableThinking=true 后该归并不再覆盖，关思考被放行
		 * （请求体不会附加思考参数，走上游默认行为）。 */
		reasoning: { canDisableThinking: true },
		/* 撞名 glm 目录条目还会继承 thinkingFormat:"zai"（请求管线 pickEntry 按 provider
		 * 优先级表命中 zai），开思考时会附加 thinking.clear_thinking 字段，GLM 上游直接
		 * 400「未知请求字段：thinking.clear_thinking」。条目自带 compat 可覆盖目录值：
		 * 改成 deepseek 格式后开思考发 thinking:{type:"enabled"}（reasoning_effort 档位
		 * 可共存，均实测 200）；关思考因继续继承目录 thinkingLevelMap.off=null 而不发
		 * 任何思考字段，同样 200（glm-5.3 上游已强制开思考，发 {type:"disabled"} 反而
		 * 400「当前模型必须开启深度思考」，故必须依赖 off=null 的「不发字段」路径）。
		 * 仅 glm 系覆盖：其他撞名模型（qwen/deepseek/kimi 等）维持目录原生格式，
		 * 避免破坏其上游真正接受的思考字段。 */
		...(id.startsWith('glm') ? { compat: { thinkingFormat: 'deepseek' } } : {}),
	}));
}

/** 写入单个配置目录的 models.json（保留用户自有模型，仅替换 CCB 条目）
 *
 *  格式必须按产品区分（实测）：
 *    - WorkBuddy 客户端自己用**顶层数组**重写 models.json，若我们写 `{models, availableModels}`
 *      这种对象形态，它读不出来，启动后会把整个文件替换成自己的空数组 `[]`（CCB 模型全丢）。
 *      改成顶层数组后实测存活。
 *    - CodeBuddy 保持对象形态即可（实测启动后未被改动）。
 */
function writeModelsJson(dir, cfg, log, asArray) {
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, 'models.json');
	let keep = [];
	if (fs.existsSync(file)) {
		/* 用 backupOnce：二次写入不得覆盖首次写入前的快照，否则回滚会把 CCB 条目还原回来 */
		backupOnce(file, log);
		try {
			const data = JSON.parse(readText(file));
			const arr = Array.isArray(data) ? data : data && Array.isArray(data.models) ? data.models : [];
			keep = arr.filter((m) => m && m.vendor !== 'CCB');
		} catch {
			log(`警告：${file} 解析失败，将覆盖写入（原文件已备份）`);
		}
	}
	const newModels = workbuddyModelEntries(cfg);
	const all = [...keep, ...newModels];
	const payload = asArray ? all : { models: all, availableModels: all.map((m) => m.id) };
	writeText(file, JSON.stringify(payload, null, 2));
	log(`已写入 ${file}（共 ${all.length} 个模型，其中 CCB ${newModels.length} 个）`);
}

/** 把默认模型写进 settings.json 的 model 字段（保留其余字段，如用户自己的 env 密钥） */
function writeDefaultModelField(dir, model, log) {
	const file = path.join(dir, 'settings.json');
	let data = {};
	if (fs.existsSync(file)) {
		backupOnce(file, log);
		try {
			data = JSON.parse(readText(file));
		} catch {
			log(`警告：${file} 解析失败，跳过默认模型写入（原文件已备份）`);
			return;
		}
	}
	if (typeof data !== 'object' || data === null || Array.isArray(data)) return;
	data.model = model;
	writeText(file, JSON.stringify(data, null, 2));
	log(`已将 ${path.basename(dir)}/settings.json 的默认模型设为 ${model}`);
}

/* 界面默认模型（localStorage）的原始值快照。文件名带 ccb 前缀，便于识别与清理。 */
const GUI_SNAPSHOT_FILES = {
	workbuddy: 'ccb-workbuddy-gui.json',
	zcode: 'ccb-zcode-gui.json',
};

/** 记下界面默认模型的原始值供回滚用。
 *  已记过的键不覆盖（与 backupOnce 同理）：二次写入时键里已是我们自己写的 CCB 模型，
 *  覆盖上去回滚就还原不回用户原本的选择了。多账号场景下新触达的键要补进快照，
 *  否则后来换的账号永远还原不掉。 */
function saveGuiChoice(dirs, fileName, entries, log) {
	for (const dir of dirs) {
		const file = path.join(dir, fileName);
		let existing = [];
		if (fs.existsSync(file)) {
			try {
				const d = JSON.parse(readText(file));
				if (d && Array.isArray(d.entries)) existing = d.entries;
			} catch { /* 解析失败按无快照处理，整体重建 */ }
		}
		const known = new Set(existing.map((e) => e && e.key).filter(Boolean));
		const merged = existing.concat((entries || []).filter((e) => e && e.key && !known.has(e.key)));
		if (merged.length === existing.length) continue;
		try {
			fs.mkdirSync(dir, { recursive: true });
			writeText(file, JSON.stringify({ entries: merged }, null, 2));
			log('已记下界面默认模型的原始值（回滚用）');
		} catch (e) {
			log(`警告：界面默认模型快照保存失败：${e.message}`);
		}
	}
}

/** 读取界面默认模型快照；返回 { entries, file }（无快照时 entries 为空数组） */
function loadGuiChoice(dirs, fileName, log) {
	const entries = [];
	const files = [];
	for (const dir of dirs) {
		const file = path.join(dir, fileName);
		if (!fs.existsSync(file)) continue;
		files.push(file);
		try {
			const d = JSON.parse(readText(file));
			if (d && Array.isArray(d.entries)) entries.push(...d.entries);
		} catch {
			log(`警告：${fileName} 解析失败，界面默认模型未还原`);
		}
	}
	return { entries, files };
}

/* 客户端按账号存数据的目录名是账号 uid（UUID）。默认模型键带 uid，换号后旧键失明，
 * 所以除了当前登录账号，把这些历史账号也一并写入，配置才能扛得住换号/重登。 */
const ACCOUNT_DIR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function accountUidsUnder(dir) {
	try {
		return fs.readdirSync(dir).filter((n) => ACCOUNT_DIR_RE.test(n));
	} catch {
		return [];
	}
}

async function writeWorkBuddy(cfg, log, client, detected) {
	const dirs = (client && client.configDirs) || [];
	if (!dirs.length) return { ok: false, error: '未找到 WorkBuddy 配置目录' };
	for (const dir of dirs) writeModelsJson(dir, cfg, log, true);
	const model = pickDefaultModel(cfg);
	for (const dir of dirs) writeDefaultModelField(dir, model, log);

	/* models.json 只负责「把模型登记进列表」，界面默认用哪个模型由客户端自己存在 renderer 的
	 * localStorage 里（settings.json 的 model 只有 CLI/headless 读）。不驱动界面的话，
	 * 一键配置看起来成功、聊天实际还走内置模型——这正是「配置后没效果」的根因。
	 * 取证与实现见 workbuddyui.js。 */
	const exe = findLaunchExe(client, detected);
	if (!exe) {
		log('未找到程序位置，无法自动设置界面默认模型。请点「详情」手动选择路径后重新配置。');
		log('完成。模型已写入，打开客户端后在模型列表里选带 CCB 的模型即可。');
		return { ok: true };
	}

	const extraUids = [...new Set(dirs.flatMap((d) => accountUidsUnder(d)))];
	/* selectDefaultModel 为了写 localStorage 会把客户端以「调试端口」方式拉起来。调试端口开着时
	 * 本机任何进程都能接入并读取客户端内的凭据，所以无论成功、失败还是中途抛异常都必须立刻
	 * 关掉（try/finally）：一键配置随后会正常重新启动它，单点「重新写入配置」也不会在用户
	 * 机器上留一个带调试端口的实例。等待一小会儿是给 Chromium 落盘 localStorage 留余量。 */
	let r;
	try {
		r = await selectWorkBuddyModel({ exePath: exe, modelId: model, label: client.name, log, extraUids });
		if (r.entries && r.entries.length) saveGuiChoice(dirs, GUI_SNAPSHOT_FILES.workbuddy, r.entries, log);
	} finally {
		await closeDebugInstance(client, log);
	}

	if (!r.ok) {
		/* 模型列表已经写好了，只是界面默认模型没设上（多数是还没登录，取不到账号 uid），
		 * 所以不算配置失败，但必须让用户知道还差一步。 */
		log(r.error);
		log('完成。模型已写入，但界面默认模型未能自动设置。');
		return { ok: true, warning: r.error };
	}
	if (r.unverified) log('界面默认模型已写入（当前界面看不到模型选择器，未能直观确认），打开客户端发一条消息即可验证。');
	log('完成。已写入全部模型与默认模型，点「启动 / 重启」打开即可使用。');
	return { ok: true };
}

/* CodeBuddy（VS Code 分支 IDE）的当前选中模型缓存在 state.vscdb 的
 * Tencent-Cloud.coding-copilot 里（字段 chatSelectedModelMapV2，模式 → modelId）。
 * 逐条取证（逆向 F:\CodeBuddy CN\resources\app\extensions\genie\out\extension\index.js）：
 *   - chatSelectedModelMapV2 / chatSelectedMode / chatModelThinkingMap 都在
 *     ConfigServiceImpl 的 WorkspaceStateKeys 里，读写走 extensionContext.workspaceState
 *     —— 即**每个工作区自己的** state.vscdb（User\workspaceStorage\<hash>\state.vscdb）。
 *     全局库里只有已废弃的 chatSelectedModelGlobalMap（GlobalStateClean 的清理对象），
 *     写全局库没有任何效果。
 *   - 发消息时 resolveCurrentModelId 先读会话自己的选择，新会话没有才回落到该 map；
 *     且 modelId 必须能在产品模型列表里找到，否则静默回退客户端默认。
 *   - CustomModelIdPrefix 特性开启时（本机全局库有 chatCustomModelIdPrefixMigrated
 *     迁移标记），models.json 的自定义模型 id 会被加上 custom-local: 前缀，
 *     界面保存自定义模型选择时存的也是带前缀的 id。
 * 所以这里把已有选择项全部重指向 CCB；用户从未选过模型时补种 craft / ask 两个模式键，
 * 保证打开任何项目聊天默认都走 CCB，不必再手动选一次。 */
const CODEBUDDY_ITEM_KEY = 'Tencent-Cloud.coding-copilot';
const CODEBUDDY_SELECT_FIELD = 'chatSelectedModelMapV2';
const CODEBUDDY_MODES = ['craft', 'ask'];
const CUSTOM_LOCAL_PREFIX = 'custom-local:';

function parseMaybeJson(v) {
	if (typeof v !== 'string') return v;
	try {
		return JSON.parse(v);
	} catch {
		return null;
	}
}

/** 枚举一个产品数据目录下全部工作区的 state.vscdb */
function codebuddyWorkspaceDbs(appDataDir) {
	const ws = path.join(appDataDir, 'User', 'workspaceStorage');
	try {
		return fs
			.readdirSync(ws, { withFileTypes: true })
			.filter((e) => e.isDirectory())
			.map((e) => path.join(ws, e.name, 'state.vscdb'))
			.filter((f) => fs.existsSync(f));
	} catch {
		return [];
	}
}

/** 把一个产品数据目录下所有工作区的选中模型指向 CCB；返回改写的工作区库数量 */
function repointCodeBuddySelection(appDataDir, model, log) {
	const prefixed = CUSTOM_LOCAL_PREFIX + model;
	let touched = 0;
	for (const file of codebuddyWorkspaceDbs(appDataDir)) {
		try {
			const raw = vscdb.readItem(file, CODEBUDDY_ITEM_KEY);
			const data = raw == null ? {} : parseMaybeJson(raw);
			if (!data || typeof data !== 'object' || Array.isArray(data)) continue;

			/* 字段原本不存在时按扩展的规范编码（字符串化）写；原本是对象才保持对象 */
			const prev = data[CODEBUDDY_SELECT_FIELD];
			const asString = prev === undefined || typeof prev === 'string';
			let map = parseMaybeJson(prev);
			if (!map || typeof map !== 'object' || Array.isArray(map)) map = {};
			for (const mode of Object.keys(map)) map[mode] = prefixed;
			for (const mode of CODEBUDDY_MODES) {
				if (!(mode in map)) map[mode] = prefixed;
			}

			backupSqlite(file, log);
			data[CODEBUDDY_SELECT_FIELD] = asString ? JSON.stringify(map) : map;
			vscdb.writeItem(file, CODEBUDDY_ITEM_KEY, JSON.stringify(data));
			touched++;
		} catch (e) {
			log(`警告：跳过工作区库 ${path.basename(path.dirname(file))}：${e.message}`);
		}
	}
	if (touched) log(`已把 ${path.basename(appDataDir)} 的 ${touched} 个工作区默认模型指向 ${prefixed}`);
	return touched;
}

async function writeCodeBuddy(cfg, log, client) {
	const dirs = (client && client.configDirs) || [];
	if (!dirs.length) return { ok: false, error: '未找到 CodeBuddy 配置目录' };
	for (const dir of dirs) writeModelsJson(dir, cfg, log);

	const model = pickDefaultModel(cfg);
	for (const dir of dirs) writeDefaultModelField(dir, model, log);

	let repointed = 0;
	for (const dir of (client && client.appDirs) || []) {
		repointed += repointCodeBuddySelection(path.join(APPDATA, dir), model, log);
	}
	if (!repointed) {
		log('提示：本机还没有任何已打开过的项目工作区，首次在 CodeBuddy 里打开项目后再重新写入一次配置，默认模型即可生效。');
	}

	log('完成。请完全退出 CodeBuddy 后重新打开。');
	return { ok: true };
}

/* ---------- Trae 系（UI 自动化写入） ----------
 * Trae / TRAE CN 两端共用 @byted-icube/ai-modules-chat，模型列表键为
 * `AI.agent.model.model_list_map`。逐条取证（详见 clients.js 的 TRAE 说明）：
 *   - 该键由 storeModelListMap() 写入，客户端只把 getModelListMapFromCache() 当缓存读；
 *   - 真实来源是服务端 RPC（ModelService → model-list-service），启动即整表重取覆盖本地；
 *   - 实测：写入 171 条 CCB 条目，客户端启动后该键回到写入前的字节级内容（CCB 条目归零）；
 *   - 自定义模型有官方通道（客户端内「设置 → 模型 → 添加模型」，服务端 RPC add_custom_model），
 *     配置存在 Trae 账号下，因此**本地文件写入无效，必须走官方通道**。
 * 走法是复用客户端自己的网络栈（见 traeui.js）：优先页面内直调其 ModelAPIService RPC
 * （2026-10-10 方案 A，零 UI 点击），不可用时降级 CDP 驱动「添加模型」界面点击提交。
 */
async function writeTraeUi(cfg, log, client, detected) {
	const exe = findLaunchExe(client, detected);
	if (!exe) return { ok: false, error: '未找到程序位置，请点击「详情」手动选择路径' };
	try {
		return await addCustomModels({
			exePath: exe,
			exeNames: client.exeNames,
			label: client.name,
			cfg,
			log,
		});
	} finally {
		/* addCustomModels 会带调试端口拉起客户端；调试端口开着时本机任何进程都能接入
		 * 并读取客户端内的凭据，所以和 WorkBuddy / ZCode 一样，流程结束（无论成败）立刻
		 * 关掉，用户点「启动 / 重启」再正常打开。 */
		await closeDebugInstance(client, log);
	}
}

/** 回滚：Trae 的自定义模型存在账号里，本地无法代删，只能指路 */
async function rollbackTraeUi(log, client) {
	const label = (client && client.name) || 'Trae';
	log(`${label} 的自定义模型保存在你的 ${label} 账号里，本地无法代删。`);
	log(`请在客户端内打开「设置 → 模型 → 模型管理」，删除带「CCB 」前缀的条目即可。`);
	return { ok: true };
}

/* ---------- Cursor（state.vscdb） ----------
 * Cursor 使用自定义 OpenAI 兼容服务需要两处同时到位：
 *   1) reactive storage blob（ItemTable key 见下）
 *        openAIBaseUrl —— 自定义服务地址，必须带 /v1（Cursor 会自行拼 ${baseUrl}/chat/completions）
 *        useOpenAIKey  —— 必须为 true，否则 Cursor 忽略自定义 Key（默认 false，最易漏）
 *   2) ItemTable key cursorAuth/openAIKey —— API Key 明文位。
 *        新版 Cursor 启动时会把它迁移到 DPAPI 加密的 secret://cursorAuth/openAIKey 并删除明文，
 *        属「写一次即生效」；被迁移后 Cursor 侧仍保留该 Key，无需重复写入。
 */

const CURSOR_BLOB_KEY =
	'src.vs.platform.reactivestorage.browser.reactiveStorageServiceImpl.persistentStorage.applicationUser';
const CURSOR_OPENAI_KEY_ITEM = 'cursorAuth/openAIKey';

/* ---------- Cursor MITM 代理模式（模仿 cursor-agent 4.x 的做法） ----------
 * cursor-agent 配置 Cursor 的核心不是改域名，而是把 Cursor 的 HTTP 流量导入本地
 * MITM 代理：settings.json 写 http.proxy=http://127.0.0.1:<port>、
 * http.proxySupport=override、cursor.general.disableHttp2=true（强制 HTTP/1.1，
 * 降低 MITM 难度），代理由 cursorproxy.js 实现 Cursor 后端协议并转发到 CCB 中转。
 * BYOK 与 MITM 互斥：MITM 开启时不再写 BYOK blob/key，并清理残留的 CCB BYOK 内容。 */
const CURSOR_PROXY_DEFAULT_PORT = 9182;

/** settings.json 是 JSONC（允许注释与尾逗号），解析前先做最小清洗 */
function parseJsonc(text) {
	let out = '';
	let inStr = false;
	let quote = '';
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (inStr) {
			out += ch;
			if (ch === '\\') {
				out += text[i + 1] || '';
				i++;
			} else if (ch === quote) {
				inStr = false;
			}
			continue;
		}
		if (ch === '"' || ch === "'") {
			inStr = true;
			quote = ch;
			out += ch;
			continue;
		}
		if (ch === '/' && text[i + 1] === '/') {
			while (i < text.length && text[i] !== '\n') i++;
			out += '\n';
			continue;
		}
		if (ch === '/' && text[i + 1] === '*') {
			i += 2;
			while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
			i++;
			continue;
		}
		out += ch;
	}
	/* 尾逗号：},  ] 前的逗号 */
	out = out.replace(/,(\s*[}\]])/g, '$1');
	return JSON.parse(out);
}

function cursorSettingsPath(appDataDir) {
	return path.join(appDataDir, 'User', 'settings.json');
}

/* ---------- 代理设置归属标记 ----------
 * 回滚代理三件套时按「值像 127.0.0.1 代理」删除有个漏洞：用户在 CCB 写入之后
 * 自己又在客户端里配了本机代理（如 Clash 127.0.0.1:7890），无 .bak 时回滚会把
 * 用户自己的代理删掉。因此写入时把「我们写进哪个文件、写了什么 URL」记到
 * ~/.ccb/proxy-owners.json，回滚只删与记录一致的值；无记录时才退回默认端口匹配。 */
const PROXY_OWNER_FILES = {
	cursor: 'cursor',
	qoder: 'qoder',
};
const PROXY_OWNERS_PATH = () => path.join(HOME, '.ccb', 'proxy-owners.json');

function readProxyOwners() {
	try {
		const d = JSON.parse(fs.readFileSync(PROXY_OWNERS_PATH(), 'utf8'));
		return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
	} catch {
		return {};
	}
}

function markProxyOwnership(kind, settingsFile, proxyUrl) {
	try {
		const owners = readProxyOwners();
		if (!owners[kind] || typeof owners[kind] !== 'object') owners[kind] = {};
		owners[kind][settingsFile] = proxyUrl;
		fs.mkdirSync(path.dirname(PROXY_OWNERS_PATH()), { recursive: true });
		writeText(PROXY_OWNERS_PATH(), JSON.stringify(owners, null, 2));
	} catch { /* 标记失败只弱化回滚精度，不影响写入 */ }
}

function unmarkProxyOwnership(kind, settingsFile) {
	try {
		const owners = readProxyOwners();
		if (owners[kind] && owners[kind][settingsFile]) {
			delete owners[kind][settingsFile];
			writeText(PROXY_OWNERS_PATH(), JSON.stringify(owners, null, 2));
		}
	} catch {}
}

/** 判断 settings 里的代理 URL 是否「归我们所有」（可安全删除）。
 *  有归属记录按记录判定；无记录（老版本写入的）只认我们的默认端口，不再宽匹配任意端口。 */
function proxyUrlOwnedByUs(kind, settingsFile, url, defaultPort) {
	const owners = readProxyOwners();
	const rec = owners[kind] && owners[kind][settingsFile];
	if (rec) return url === rec;
	return url === `http://127.0.0.1:${defaultPort}`;
}

/** 写入代理三件套；返回是否有改动 */
function writeCursorProxySettings(appDataDir, port, log) {
	const file = cursorSettingsPath(appDataDir);
	const proxyUrl = `http://127.0.0.1:${port || CURSOR_PROXY_DEFAULT_PORT}`;
	let settings = {};
	let existed = fs.existsSync(file);
	if (existed) {
		try {
			settings = parseJsonc(readText(file));
		} catch (e) {
			log(`警告：Cursor settings.json 解析失败（${e.message}），跳过代理配置写入`);
			return false;
		}
		if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
			log('警告：Cursor settings.json 不是对象，跳过代理配置写入');
			return false;
		}
	}
	const want = {
		'http.proxy': proxyUrl,
		'http.proxySupport': 'override',
		'cursor.general.disableHttp2': true,
	};
	const dirty = Object.entries(want).some(([k, v]) => settings[k] !== v);
	if (!dirty) {
		log('Cursor 代理配置已是最新，无需写入');
		return true;
	}
	if (existed) backupOnce(file, log);
	Object.assign(settings, want);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	writeText(file, JSON.stringify(settings, null, '\t') + '\n');
	markProxyOwnership(PROXY_OWNER_FILES.cursor, file, proxyUrl);
	log(`已写入 Cursor 代理配置（${proxyUrl}，override，禁用 HTTP/2）`);
	return true;
}

/** 回滚代理三件套：优先整体恢复 .bak，否则只摘除「确认归我们所有」的键。
 *  用户在 CCB 写入后自己配的同形态代理（127.0.0.1 其它端口）不得误删。 */
function rollbackCursorProxySettings(appDataDir, log) {
	const file = cursorSettingsPath(appDataDir);
	if (!fs.existsSync(file)) return 0;
	if (restoreBackup(file, log)) {
		unmarkProxyOwnership(PROXY_OWNER_FILES.cursor, file);
		return 1;
	}
	let settings;
	try {
		settings = parseJsonc(readText(file));
	} catch {
		return 0;
	}
	if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return 0;
	let touched = false;
	const proxyUrl = typeof settings['http.proxy'] === 'string' ? settings['http.proxy'] : '';
	const proxyOurs =
		/^http:\/\/127\.0\.0\.1:\d+$/.test(proxyUrl) &&
		proxyUrlOwnedByUs(PROXY_OWNER_FILES.cursor, file, proxyUrl, CURSOR_PROXY_DEFAULT_PORT);
	if (proxyOurs) {
		delete settings['http.proxy'];
		touched = true;
	}
	/* proxySupport=override 与 disableHttp2 只有在我们写入代理时才配套出现；
	 * 代理键不归我们时保留（可能是用户自己的代理配套设置） */
	if (proxyOurs && settings['http.proxySupport'] === 'override') {
		delete settings['http.proxySupport'];
		touched = true;
	}
	if (proxyOurs && settings['cursor.general.disableHttp2'] === true) {
		delete settings['cursor.general.disableHttp2'];
		touched = true;
	}
	if (touched) {
		writeText(file, JSON.stringify(settings, null, '\t') + '\n');
		unmarkProxyOwnership(PROXY_OWNER_FILES.cursor, file);
		log('已移除 Cursor 代理配置');
		return 1;
	}
	return 0;
}

/** Cursor settings.json 是否仍指向我们的本地代理（app 重启后据此决定是否自动恢复代理） */
function isCursorProxyActive(client) {
	for (const dir of (client && client.appDirs) || []) {
		const file = cursorSettingsPath(path.join(APPDATA, dir));
		if (!fs.existsSync(file)) continue;
		try {
			const settings = parseJsonc(readText(file));
			if (
				settings &&
				typeof settings === 'object' &&
				/^http:\/\/127\.0\.0\.1:\d+$/.test(String(settings['http.proxy'] || ''))
			) {
				return true;
			}
		} catch {}
	}
	return false;
}

/** MITM 开启前清理残留的 CCB BYOK 写入（两模式互斥；不整库恢复，只清我们写的内容） */
function cleanupCursorByokRemnants(file, log) {
	const blob = vscdb.readJson(file, CURSOR_BLOB_KEY);
	if (blob && typeof blob === 'object' && !Array.isArray(blob)) {
		let touched = false;
		if (blob.useOpenAIKey === true) {
			blob.useOpenAIKey = false;
			touched = true;
		}
		if (typeof blob.openAIBaseUrl === 'string' && blob.openAIBaseUrl) {
			blob.openAIBaseUrl = null;
			touched = true;
		}
		if (touched) {
			vscdb.writeItem(file, CURSOR_BLOB_KEY, blob);
			log('已关闭残留的 BYOK 自定义服务地址（MITM 模式不再需要）');
		}
	}
	const key = vscdb.readItem(file, CURSOR_OPENAI_KEY_ITEM);
	if (key && key.startsWith('sk-ccb-') && vscdb.deleteItem(file, CURSOR_OPENAI_KEY_ITEM)) {
		log('已移除残留的 BYOK API Key');
	}
}

function writeCursorForDir(appDataDir, cfg, log) {
	const file = vscdb.stateDbPath(appDataDir);
	if (!fs.existsSync(file)) return false;

	/* MITM 模式（模仿 cursor-agent）：写 settings.json 代理三件套，
	 * 清掉残留 BYOK，不再走官方 BYOK 通道 */
	if (cfg.cursorMitm && cfg.cursorMitm.enabled) {
		cleanupCursorByokRemnants(file, log);
		return writeCursorProxySettings(appDataDir, cfg.cursorMitm.port, log);
	}

	/* BYOK 模式：与 MITM 互斥，先摘掉可能存在的代理三件套 */
	rollbackCursorProxySettings(appDataDir, log);

	backupOnce(file, log);

	const blob = vscdb.readJson(file, CURSOR_BLOB_KEY);
	if (blob && typeof blob === 'object' && !Array.isArray(blob)) {
		blob.openAIBaseUrl = cfg.apiBase.replace(/\/+$/, ''); // 必须带 /v1
		blob.useOpenAIKey = true;

		const ai =
			blob.aiSettings && typeof blob.aiSettings === 'object' && !Array.isArray(blob.aiSettings)
				? blob.aiSettings
				: {};
		/* 自定义模型登记：Cursor 用 userAddedModels + modelOverrideEnabled 记录「用户手动添加的模型」，
		 * 后者让模型在 defaultOn=false 时也出现在选择器里。
		 * availableDefaultModels2 是 Cursor 服务端下发的目录（含服务端模型哈希），不能手写。 */
		const mergeIds = (arr) => [
			...new Set([...(Array.isArray(arr) ? arr.filter((x) => typeof x === 'string') : []), ...cfg.models]),
		];
		ai.userAddedModels = mergeIds(ai.userAddedModels);
		ai.modelOverrideEnabled = mergeIds(ai.modelOverrideEnabled);

		/* 默认模型：把各场景当前模型指向我们的默认模型（自定义模型不支持 maxMode） */
		const model = pickDefaultModel(cfg);
		if (ai.modelConfig && typeof ai.modelConfig === 'object' && !Array.isArray(ai.modelConfig)) {
			for (const scene of Object.keys(ai.modelConfig)) {
				const cur = ai.modelConfig[scene];
				if (!cur || typeof cur !== 'object' || Array.isArray(cur)) continue;
				ai.modelConfig[scene] = {
					...cur,
					modelName: model,
					maxMode: false,
					selectedModels: [{ modelId: model, parameters: [] }],
				};
			}
		}
		blob.aiSettings = ai;
		/* blob 与 API Key 必须同事务落库：分两次独立写入时，中途崩溃会留下
		 *「地址已改、密钥未写」的半配置，Cursor 拿着旧密钥打新地址必然鉴权失败 */
		vscdb.tx(file, (t) => {
			t.write(CURSOR_BLOB_KEY, blob);
			t.write(CURSOR_OPENAI_KEY_ITEM, cfg.apiKey);
		});
		log('已写入 Cursor 服务地址、开启自定义 Key、登记自定义模型，并把各场景默认模型指向 CCB');
	} else {
		log('警告：未找到 Cursor 设置存储，跳过服务地址写入（API Key 仍会写入）。');
		vscdb.writeItem(file, CURSOR_OPENAI_KEY_ITEM, cfg.apiKey);
	}

	log('已写入 Cursor API Key');
	return true;
}

function rollbackCursorForDir(appDataDir, log) {
	let changed = rollbackCursorProxySettings(appDataDir, log);
	const file = vscdb.stateDbPath(appDataDir);
	if (!fs.existsSync(file)) return changed;
	if (restoreBackup(file, log)) return changed + 1;

	const blob = vscdb.readJson(file, CURSOR_BLOB_KEY);
	if (blob && typeof blob === 'object' && !Array.isArray(blob)) {
		let touched = false;
		if (blob.useOpenAIKey === true) {
			blob.useOpenAIKey = false;
			touched = true;
		}
		if (typeof blob.openAIBaseUrl === 'string' && blob.openAIBaseUrl) {
			blob.openAIBaseUrl = null; // Cursor 的默认值
			touched = true;
		}
		if (touched) {
			vscdb.writeItem(file, CURSOR_BLOB_KEY, blob);
			log('已关闭 Cursor 的自定义服务地址与自定义 Key 开关');
			changed++;
		}
	}
	const key = vscdb.readItem(file, CURSOR_OPENAI_KEY_ITEM);
	if (key && key.startsWith('sk-ccb-') && vscdb.deleteItem(file, CURSOR_OPENAI_KEY_ITEM)) {
		log('已移除 Cursor 中 CCB 写入的 API Key');
		changed++;
	}
	return changed;
}

async function writeCursor(cfg, log, client) {
	const mitm = cfg.cursorMitm && cfg.cursorMitm.enabled;
	let hits = 0;
	for (const dir of (client && client.appDirs) || []) {
		if (writeCursorForDir(path.join(APPDATA, dir), cfg, log)) hits++;
	}
	if (!hits) return { ok: false, error: '未找到 Cursor 配置库，请先启动一次 Cursor 再重试' };
	if (mitm) {
		log('完成。请重启 Cursor：流量将经由本机 CCB 代理转发（需保持 CCB 代理运行）。');
	} else {
		log('完成。启动 Cursor 后，在 Settings → Models 中即可选择 CCB 模型。');
	}
	return { ok: true };
}

async function rollbackCursor(log, client) {
	let changed = 0;
	for (const dir of (client && client.appDirs) || []) {
		changed += rollbackCursorForDir(path.join(APPDATA, dir), log);
	}
	log(changed ? '回滚完成。请重启 Cursor。' : '没有找到需要回滚的内容。');
	return { ok: true };
}

/* ---------- Qoder（~/.qoder） ----------
 * Qoder 的自定义模型（BYOK）有两个写入点，我们两个都写，互为兜底：
 *   1) ~/.qoder/settings.json 的 modelConfigs.customModels[] —— 明文 JSON，官方 settings 结构，
 *      重启后生效，不受 Qoder 内部加密格式变化影响（主路径）。
 *   2) ~/.qoder/.models/<uid>/customs —— AES-256-GCM 加密文件，启动时读取，免重启即时生效。
 * 加密格式（逆向自 Qoder 内置的 qoder_auth_wasm，src/model_cache_crypto.rs）：
 *   base64( "QMC" + 0x01 + nonce[12] + AES-256-GCM 密文 + tag[16] )
 *   密钥 = HKDF-SHA256(ikm = .auth/machine_id 内容, salt="qoder-model-cache-enc",
 *                      info="model-cache-v1", L=32) → AES-256-GCM key
 * 该格式带版本头，可能随 Qoder 版本变化，故加密写入失败只告警、不影响 settings.json 生效。
 */

const QODER_KEY_PREFIX = 'ccb/';
const QODER_MAGIC = 'QMC';
const QODER_SALT = 'qoder-model-cache-enc';
const QODER_INFO = 'model-cache-v1';
const QODER_DEFAULT_MAX_INPUT = 128000;

/** Qoder 系的产品数据目录：Qoder IDE 为 ~/.qoder，Qoder CN IDE 为 ~/.qoder-cn */
function qoderRoot(client) {
	return path.join(HOME, (client && client.homeDir) || '.qoder');
}

/** 当前 uid：优先取 .models/default 的 uid，回退到 .models 下唯一的目录名 */
function qoderUid(root) {
	const modelsDir = path.join(root, '.models');
	try {
		const def = JSON.parse(readText(path.join(modelsDir, 'default')));
		if (def && typeof def.uid === 'string' && def.uid) return def.uid;
	} catch {
		/* 无 default 文件或格式变化，走目录扫描 */
	}
	try {
		const dirs = fs
			.readdirSync(modelsDir, { withFileTypes: true })
			.filter((d) => d.isDirectory())
			.map((d) => d.name);
		return dirs[0] || null;
	} catch {
		return null;
	}
}

function qoderMachineId(root) {
	try {
		return readText(path.join(root, '.auth', 'machine_id')).trim();
	} catch {
		return null;
	}
}

/** .models 下每个 uid 目录的加密 customs 路径（不论文件是否存在）。
 *  客户端按「当前登录账号的 uid」加载 customs（worker 的 readStoredModels 取
 *  authManager.getUserInfo().uid），而 .models/default 里记录的 uid 可能是旧账号的
 *  （本机实测 default 指向旧 uid，登录账号目录下根本没有 customs）——只看一个目录
 *  会漏掉真正生效的那份，切换账号后撞键同样会停用全部自定义 provider。 */
function qoderCustomsPaths(root) {
	const modelsDir = path.join(root, '.models');
	try {
		return fs
			.readdirSync(modelsDir, { withFileTypes: true })
			.filter((d) => d.isDirectory())
			.map((d) => path.join(modelsDir, d.name, 'customs'));
	} catch {
		return [];
	}
}

/** HKDF-SHA256 派生 AES-256-GCM 密钥 */
async function qoderCacheKey(ikm) {
	const base = await webcrypto.subtle.importKey('raw', Buffer.from(ikm, 'utf8'), 'HKDF', false, [
		'deriveBits',
	]);
	const bits = await webcrypto.subtle.deriveBits(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: Buffer.from(QODER_SALT, 'utf8'),
			info: Buffer.from(QODER_INFO, 'utf8'),
		},
		base,
		256
	);
	return webcrypto.subtle.importKey('raw', bits, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function qoderEncrypt(plaintext, ikm) {
	const key = await qoderCacheKey(ikm);
	const iv = webcrypto.getRandomValues(new Uint8Array(12));
	const ct = await webcrypto.subtle.encrypt(
		{ name: 'AES-GCM', iv },
		key,
		Buffer.from(plaintext, 'utf8')
	);
	// Web Crypto 的 AES-GCM 输出即「密文 + 16 字节 tag」，与 Qoder 的文件布局一致
	return Buffer.concat([
		Buffer.from(QODER_MAGIC, 'ascii'),
		Buffer.from([1]),
		Buffer.from(iv),
		Buffer.from(ct),
	]).toString('base64');
}

/** 解密（用于回滚时读回用户原有内容）；格式不符返回 null */
async function qoderDecrypt(text, ikm) {
	let raw;
	try {
		raw = Buffer.from(String(text).trim(), 'base64');
	} catch {
		return null;
	}
	if (
		raw.length < 4 + 12 + 16 ||
		raw.subarray(0, 3).toString('ascii') !== QODER_MAGIC ||
		raw[3] !== 1
	) {
		return null;
	}
	try {
		const key = await qoderCacheKey(ikm);
		const pt = await webcrypto.subtle.decrypt(
			{ name: 'AES-GCM', iv: raw.subarray(4, 16) },
			key,
			raw.subarray(16)
		);
		return Buffer.from(pt).toString('utf8');
	} catch {
		return null;
	}
}

/** 构造 Qoder 自定义模型条目（snake_case 用于 customs，camelCase 用于 settings.json） */
function qoderEntries(cfg) {
	return cfg.models.map((model) => ({
		key: QODER_KEY_PREFIX + model,
		model,
		apiKey: cfg.apiKey,
		url: cfg.apiBase.replace(/\/+$/, ''),
		maxInputTokens: QODER_DEFAULT_MAX_INPUT,
	}));
}

function toQoderCustoms(e, provider = 'custom') {
	/* provider 按 Qoder 两系客户端分别取值（来源不同，不能混用）：
	 * - Qoder IDE / Qoder CN IDE（v4）：必须是 'custom'，与 qoderproxy 注入到
	 *   /api/v2/byok/config 的自定义 provider key 一致；v3 的 'ccb' / 挂 'deepseek'
	 *   均已实证失败（网关对非 custom provider 按官方端点鉴权 sk-ccb → 认证失败 /
	 *   'ccb' 无路由 → 10408）。'custom' 是唯一透传条目 url 的通道；
	 * - QoderWork（Node worker runtime）：同样是 'custom'（或空）——worker 的 SDI
	 *   模型解析里 Zxn(provider, url) 只对空/'custom' 透传条目 url，其它 provider 值
	 *   一律丢弃 url → 直连桥拿不到中转地址（2026-10-01 实测 missing custom model url）。
	 */
	return {
		key: e.key,
		display_name: e.model,
		provider,
		model: e.model,
		parameters: { api_key: e.apiKey },
		url: e.url,
		format: 'openai',
		is_vl: false,
		is_reasoning: false,
		max_input_tokens: e.maxInputTokens,
	};
}

function toQoderSettings(e) {
	/* provider 与 toQoderCustoms 保持同源（'custom'），指向 qoderproxy 注入的 BYOK provider */
	return {
		key: e.key,
		displayName: e.model,
		provider: 'custom',
		model: e.model,
		apiKey: e.apiKey,
		baseURL: e.url,
		format: 'openai',
		isVl: false,
		isReasoning: false,
		maxInputTokens: e.maxInputTokens,
	};
}

/** 0.5.14+ 新通道：settings.json 顶层 providers.<key>（customProviderManager 从磁盘加载）。
 *  2026-11-20 逆向 0.5.14 worker 实证：GUI 模型列表只认 settings.providers 注册的自定义
 *  provider（reloadModelConfigFromDisk → replaceCustomProviderSettings），旧字段
 *  modelConfigs.customModels 仅剩 CLI 终端对话框读取，桌面版 GUI 不消费——0.5.14 起必须
 *  双写。schema（SIc 解析器）：models 为对象数组（model 必填）；protocol/authType 缺省即
 *  openai/bearer；accessMode 默认 'local'，加载路径无权益门禁（门禁只拦 UI 创建操作）。 */
function toQoderProviders(cfg) {
	return {
		displayName: 'CCB',
		baseUrl: cfg.apiBase.replace(/\/+$/, ''),
		apiKey: cfg.apiKey,
		models: cfg.models.map((model) => ({
			model,
			displayName: model,
			contextWindow: QODER_DEFAULT_MAX_INPUT,
		})),
	};
}

function toQoderIntlProvider(cfg) {
	return {
		providerId: 'ccb',
		baseUrl: cfg.apiBase.replace(/\/+$/, ''),
		apiKey: cfg.apiKey,
		type: 'openai-compatible',
		protocol: 'openai',
		authType: 'bearer',
		displayName: 'CCB',
		model: pickDefaultModel(cfg),
		models: cfg.models.map((model) => ({
			model,
			displayName: model,
			contextWindow: QODER_DEFAULT_MAX_INPUT,
			maxOutputTokens: 8192,
			capabilities: {
				vision: false,
				thinking: { modes: [], supportsEffort: false, supportedEffortLevels: [] },
			},
		})),
	};
}

const isOursQoder = (m) => m && typeof m.key === 'string' && m.key.startsWith(QODER_KEY_PREFIX);

/** 把默认模型指向我们的模型：改 .models/default 的 key（保留 uid/scene 等原有字段）
 *  scene 各产品不同：Qoder IDE 为 app，QoderWork 为 assistant */
function writeQoderDefaultModel(root, model, log, scene, label, strict = false) {
	const file = path.join(root, '.models', 'default');
	let data = {};
	if (fs.existsSync(file)) {
		backupOnce(file, log);
		try {
			data = JSON.parse(readText(file));
		} catch (error) {
			if (strict) throw new Error(`${file} 解析失败，已停止写入`);
			data = {};
		}
	} else {
		fs.mkdirSync(path.dirname(file), { recursive: true });
	}
	if (typeof data !== 'object' || data === null || Array.isArray(data)) {
		if (strict) throw new Error(`${file} 不是 JSON 对象，已停止写入`);
		data = {};
	}
	data.key = QODER_KEY_PREFIX + model;
	if (!data.uid) {
		const uid = qoderUid(root);
		if (uid) data.uid = uid;
	}
	if (!data.scene) data.scene = scene;
	data.updatedAt = Date.now();
	writeText(file, JSON.stringify(data));
	log(`已将 ${label} 默认模型设为 ${model}`);
}

/** 写加密 customs（免重启即时生效，尽力而为）；返回是否成功。
 *  provider：默认 'custom'（Qoder 系唯一透传条目 url 的通道，详见 toQoderCustoms
 *  注释；QoderWork 侧此前已实证，IDE 侧 2026-10-01 v4 起同样取 'custom'）。 */
async function writeQoderCustoms(root, cfg, log, provider = 'custom', options = {}) {
	const uid = qoderUid(root);
	const machineId = qoderMachineId(root);
	if (!uid || !machineId) {
		log('提示：未找到 uid 或 machine_id，跳过加密缓存写入；重启后配置同样生效。');
		return false;
	}
	const dir = path.join(root, '.models', uid);
	const customsPath = path.join(dir, 'customs');
	try {
		fs.mkdirSync(dir, { recursive: true });
		let kept = [];
		if (fs.existsSync(customsPath)) {
			backupOnce(customsPath, log);
			const plain = await qoderDecrypt(readText(customsPath), machineId);
			if (plain) {
				try {
					const arr = JSON.parse(plain);
					if (!Array.isArray(arr)) throw new Error('customs 明文不是数组');
					kept = arr.filter((m) => !isOursQoder(m));
				} catch (error) {
					if (options.strict) throw new Error(`${customsPath} 明文解析失败，已停止写入`);
					log('警告：原有 customs 明文解析失败，将保留为空数组（原文件已备份）');
				}
			} else {
				if (options.strict) throw new Error(`${customsPath} 加密格式无法识别，已停止写入以保护原有模型`);
				log('警告：原有 customs 格式无法识别（可能已升级加密格式），仅重写 CCB 条目（原文件已备份）');
			}
		}
		const payload = [...kept, ...qoderEntries(cfg).map((e) => toQoderCustoms(e, provider))];
		writeText(customsPath, await qoderEncrypt(JSON.stringify(payload, null, 2), machineId));
		log(`已写入 ${customsPath}（免重启即时生效）`);
		return true;
	} catch (e) {
		if (options.strict) throw e;
		log(`提示：加密缓存写入失败（${e.message}），已跳过；重启后配置同样生效。`);
		return false;
	}
}

async function rollbackQoderCustoms(root, log, options = {}) {
	const uid = qoderUid(root);
	const machineId = qoderMachineId(root);
	if (!uid || !machineId) return 0;
	const customsPath = path.join(root, '.models', uid, 'customs');
	if (!fs.existsSync(customsPath)) {
		/* 新版链路写入时会删掉只含 CCB 条目的 customs，回滚必须把它从首次备份还原回来 */
		if (options.restoreMissing && restoreBackup(customsPath, log)) return 1;
		return 0;
	}
	if (restoreBackup(customsPath, log)) return 1;
	try {
		const plain = await qoderDecrypt(readText(customsPath), machineId);
		const arr = plain ? JSON.parse(plain) : [];
		const kept = (Array.isArray(arr) ? arr : []).filter((m) => !isOursQoder(m));
		if (options.removeEmpty && !kept.length) {
			fs.rmSync(customsPath);
			log(`已删除 ${customsPath}（原文件不存在，且没有其它自定义模型）`);
			return 1;
		}
		writeText(customsPath, await qoderEncrypt(JSON.stringify(kept, null, 2), machineId));
		log(`已从 ${customsPath} 移除 CCB 模型`);
		return 1;
	} catch (e) {
		log(`跳过加密缓存回滚：${e.message}`);
		return 0;
	}
}

/** 只移除我们写入的加密 customs 条目，保留用户其它模型；无法解密或格式异常时原文件不动。
 *  与 rollbackQoderCustoms 的区别：不还原备份（还原会丢掉用户在 CCB 首次写入之后自建的模型），
 *  供「继续写入」时清理旧版遗留用。
 *  覆盖 .models 下全部 uid 目录：客户端只读登录账号那份，但 CCB 无法可靠得知当前登录的是
 *  哪个账号，任何一个账号的 customs 里留着 ccb/ 模型，都会在切到该账号时让全部自定义
 *  provider 被判 invalid_configuration 而停用。 */
async function pruneQoderCustoms(root, log) {
	const machineId = qoderMachineId(root);
	if (!machineId) return 0;
	let changed = 0;
	for (const customsPath of qoderCustomsPaths(root)) {
		if (!fs.existsSync(customsPath)) continue;
		try {
			const plain = await qoderDecrypt(readText(customsPath), machineId);
			const arr = plain ? JSON.parse(plain) : null;
			if (!Array.isArray(arr)) {
				log(`提示：${customsPath} 无法解密或格式无法识别，保持原样未做清理。`);
				continue;
			}
			const kept = arr.filter((m) => !isOursQoder(m));
			if (kept.length === arr.length) continue;
			backupOnce(customsPath, log);
			if (!kept.length) {
				fs.rmSync(customsPath);
				log(`已删除 ${customsPath}（其中只有 CCB 模型）`);
			} else {
				writeText(customsPath, await qoderEncrypt(JSON.stringify(kept, null, 2), machineId));
				log(`已从 ${customsPath} 移除 CCB 模型（与自定义 provider 的模型键冲突）`);
			}
			changed++;
		} catch (e) {
			log(`提示：清理 ${customsPath} 失败（${e.message}），保持原样。`);
		}
	}
	return changed;
}

/** 写 settings.json 的 modelConfigs.customModels（明文主路径，Qoder 系桌面端与 IDE 共用）。
 *  保留用户其它设置字段与用户自建的自定义模型，只替换我们前缀下的条目。 */
function writeQoderSettingsModels(root, cfg, log, options = {}) {
	const settingsPath = path.join(root, 'settings.json');
	let settings = {};
	if (fs.existsSync(settingsPath)) {
		backupOnce(settingsPath, log);
		try {
			settings = JSON.parse(readText(settingsPath));
		} catch (error) {
			if (options.strict) throw new Error(`${settingsPath} 解析失败，已停止写入`);
			log(`警告：${settingsPath} 解析失败，将重建配置对象（原文件已备份）`);
			settings = {};
		}
	}
	if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) {
		if (options.strict) throw new Error(`${settingsPath} 不是 JSON 对象，已停止写入`);
		settings = {};
	}
	if (options.strict && settings.modelConfigs !== undefined
		&& (typeof settings.modelConfigs !== 'object' || settings.modelConfigs === null || Array.isArray(settings.modelConfigs))) {
		throw new Error(`${settingsPath} 的 modelConfigs 格式无法识别，已停止写入`);
	}
	if (options.strict && settings.providers !== undefined
		&& (typeof settings.providers !== 'object' || settings.providers === null || Array.isArray(settings.providers))) {
		throw new Error(`${settingsPath} 的 providers 格式无法识别，已停止写入`);
	}
	const mc =
		settings.modelConfigs && typeof settings.modelConfigs === 'object' && !Array.isArray(settings.modelConfigs)
			? settings.modelConfigs
			: {};
	if (options.strict && mc.customModels !== undefined && !Array.isArray(mc.customModels)) {
		throw new Error(`${settingsPath} 的 modelConfigs.customModels 格式无法识别，已停止写入`);
	}
	const kept = (Array.isArray(mc.customModels) ? mc.customModels : []).filter((m) => !isOursQoder(m));
	const entries = qoderEntries(cfg);
	settings.modelConfigs = { ...mc, customModels: [...kept, ...entries.map(toQoderSettings)] };
	const providers =
		settings.providers && typeof settings.providers === 'object' && !Array.isArray(settings.providers)
			? settings.providers
			: {};
	if (options.skipProviders) {
		/* 旧版链路不读 settings.providers；与加密 customs 的模型键撞键会让全部自定义 provider 停用，
		 * 因此不写，并清掉历史 CCB 写入留下的 providers.ccb（只动我们自己的 key） */
		if (Object.hasOwn(providers, 'ccb')) {
			const rest = Object.fromEntries(Object.entries(providers).filter(([key]) => key !== 'ccb'));
			if (Object.keys(rest).length) settings.providers = rest;
			else delete settings.providers;
		}
	} else {
		/* 0.5.14+ 双写：顶层 providers.ccb（GUI 模型列表的真实数据源，见 toQoderProviders 注释）。
		 * 只替换我们名下的 key，用户自建 provider 原样保留。 */
		settings.providers = { ...providers, ccb: options.intlByok ? toQoderIntlProvider(cfg) : toQoderProviders(cfg) };
	}
	writeText(settingsPath, JSON.stringify(settings, null, 4));
	log(`已写入 ${settingsPath}（${entries.length} 个 CCB 模型${options.skipProviders ? '' : '，含 0.5.14+ providers 通道'}）`);
}

/** 回滚 settings.json：优先还原备份，否则只移除 CCB 条目；返回改动处数 */
function rollbackQoderSettingsModels(root, log, options = {}) {
	const settingsPath = path.join(root, 'settings.json');
	if (!fs.existsSync(settingsPath)) return 0;
	if (restoreBackup(settingsPath, log)) return 1;
	try {
		const settings = JSON.parse(readText(settingsPath));
		let changed = false;
		if (settings && settings.modelConfigs && Array.isArray(settings.modelConfigs.customModels)) {
			const kept = settings.modelConfigs.customModels.filter((m) => !isOursQoder(m));
			if (kept.length !== settings.modelConfigs.customModels.length) {
				settings.modelConfigs.customModels = kept;
				changed = true;
			}
		}
		/* 0.5.14+ providers.ccb 一并剥除；providers 因此为空时删除整个字段 */
		if (settings && settings.providers && typeof settings.providers === 'object' && !Array.isArray(settings.providers)) {
			if (Object.hasOwn(settings.providers, 'ccb')) {
				const rest = Object.fromEntries(Object.entries(settings.providers).filter(([k]) => k !== 'ccb'));
				if (Object.keys(rest).length) settings.providers = rest;
				else delete settings.providers;
				changed = true;
			}
		}
		if (options.removeEmpty && settings && settings.modelConfigs
			&& Array.isArray(settings.modelConfigs.customModels) && !settings.modelConfigs.customModels.length
			&& Object.keys(settings.modelConfigs).length === 1) {
			delete settings.modelConfigs;
		}
		if (options.removeEmpty && settings && !Object.keys(settings).length) {
			fs.rmSync(settingsPath);
			log(`已删除 ${settingsPath}（CCB 首次写入前不存在）`);
			return 1;
		}
		if (changed) {
			writeText(settingsPath, JSON.stringify(settings, null, 4));
			log(`已从 ${settingsPath} 移除 CCB 模型`);
			return 1;
		}
	} catch {}
	return 0;
}

/** 回滚 .models/default：优先还原备份；无备份且 key 是我们写入的则删除该缓存文件
 *  （它是 qodercli 的默认模型缓存，会自行重建；留着会指向已被移除的 CCB 模型） */
function rollbackQoderDefaultModel(root, log, options = {}) {
	const file = path.join(root, '.models', 'default');
	if (!fs.existsSync(file)) return 0;
	if (options.onlyOurs) {
		/* 新版链路不写默认模型缓存：key 不是我们写的就一律不碰（包括历史遗留的 .bak） */
		let data;
		try {
			data = JSON.parse(readText(file));
		} catch {
			return 0;
		}
		if (!data || typeof data.key !== 'string' || !data.key.startsWith(QODER_KEY_PREFIX)) return 0;
	}
	if (restoreBackup(file, log)) return 1;
	try {
		const data = JSON.parse(readText(file));
		if (data && typeof data.key === 'string' && data.key.startsWith(QODER_KEY_PREFIX)) {
			fs.rmSync(file);
			log('已删除 .models/default（CCB 写入的默认模型缓存，客户端会自行重建）');
			return 1;
		}
	} catch {}
	return 0;
}

function qoderIntlSnapshots(root, includeDefault = true, allCustoms = false) {
	const files = [path.join(root, 'settings.json')];
	if (includeDefault) files.push(path.join(root, '.models', 'default'));
	if (allCustoms) {
		files.push(...qoderCustomsPaths(root));
	} else {
		const uid = qoderUid(root);
		if (uid && qoderMachineId(root)) files.push(path.join(root, '.models', uid, 'customs'));
	}
	return files.map((file) => ({
		file,
		existed: fs.existsSync(file),
		content: fs.existsSync(file) ? fs.readFileSync(file) : null,
	}));
}

function restoreQoderIntlSnapshots(snapshots) {
	const errors = [];
	for (const snapshot of [...snapshots].reverse()) {
		try {
			if (snapshot.existed) writeText(snapshot.file, snapshot.content);
			else fs.rmSync(snapshot.file, { force: true });
		} catch (error) {
			errors.push(`${snapshot.file}: ${error.message}`);
		}
	}
	return errors;
}

async function verifyQoderIntl(root, cfg, options = {}) {
	const settings = JSON.parse(readText(path.join(root, 'settings.json')));
	const expected = cfg.models.map((model) => QODER_KEY_PREFIX + model);
	const customModels = settings.modelConfigs && settings.modelConfigs.customModels;
	const actual = Array.isArray(customModels) ? customModels.filter(isOursQoder).map((model) => model.key) : [];
	if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('Qoder 旧版模型通道写入后校验失败');

	const uid = qoderUid(root);
	const machineId = qoderMachineId(root);
	const customsFile = uid && machineId ? path.join(root, '.models', uid, 'customs') : null;
	const readCustoms = async () => {
		if (!customsFile || !fs.existsSync(customsFile)) return null;
		const plain = await qoderDecrypt(readText(customsFile), machineId);
		if (!plain) return null;
		try {
			return JSON.parse(plain);
		} catch {
			return null;
		}
	};

	if (options.providerChannel) {
		const provider = settings && settings.providers && settings.providers.ccb;
		if (JSON.stringify(provider) !== JSON.stringify(toQoderIntlProvider(cfg))) {
			throw new Error('Qoder providers.ccb 写入后校验失败');
		}
		const customs = await readCustoms();
		if (Array.isArray(customs)) {
			if (customs.some(isOursQoder)) throw new Error('Qoder 加密缓存仍残留 CCB 模型（与自定义 provider 撞键）');
		} else if (customsFile && fs.existsSync(customsFile) && options.log) {
			options.log(`警告：${customsFile} 无法解密或格式无法识别，未能确认其中是否残留 CCB 模型；若模型选择器里看不到 CCB 分组，请回滚后手动删除该文件。`);
		}
		return;
	}

	/* 旧版链路：providers.ccb 必须不存在（撞键会停用全部自定义 provider） */
	if (settings && settings.providers && Object.hasOwn(settings.providers, 'ccb')) {
		throw new Error('Qoder 旧版链路残留 providers.ccb');
	}
	const selected = JSON.parse(readText(path.join(root, '.models', 'default')));
	if (!selected || selected.key !== QODER_KEY_PREFIX + pickDefaultModel(cfg)) {
		throw new Error('Qoder 默认模型写入后校验失败');
	}
	const customs = await readCustoms();
	if (Array.isArray(customs)) {
		const keys = customs.filter(isOursQoder).map((model) => model.key);
		if (JSON.stringify(keys) !== JSON.stringify(expected)) throw new Error('Qoder 加密缓存写入后校验失败');
	}
}

/** 新版 Qoder IDE（国际版）判定：按客户端实际加载的 worker runtime 内容识别自定义 provider 通道
 *  （activateCustomProvidersFromSettings + customProviderRegistry），不写死版本号；定位不到 runtime
 *  或读取失败时一律按旧链路处理（两条通道只能写一条，撞键会停用全部自定义 provider）。 */
function qoderIntlProviderChannel(client, log, detected) {
	if (!detected || !detected.details) return false;
	try {
		const [runtime] = findQoderWorkRuntimes(client, log, detected);
		if (!runtime) return false;
		const text = fs.readFileSync(runtime, 'utf8');
		return text.includes('activateCustomProvidersFromSettings') && text.includes('customProviderRegistry');
	} catch {
		return false;
	}
}

async function writeQoderIntl(cfg, log, client, detected) {
	const root = qoderRoot(client);
	if (!fs.existsSync(root)) {
		return { ok: false, error: `未找到 ${root} 目录，请先安装并启动一次 ${client.name}` };
	}
	const providerChannel = qoderIntlProviderChannel(client, log, detected);
	const snapshots = qoderIntlSnapshots(root);
	try {
		if (providerChannel) {
			/* 新版：settings.providers.ccb（客户端直连中转，无 BYOK 权益门禁）；
			 * 清掉旧版写入的加密 customs —— 同名模型键会让全部自定义 provider 停用 */
			writeQoderSettingsModels(root, cfg, log, { strict: true, intlByok: true });
			await pruneQoderCustoms(root, log);
		} else {
			/* 旧版：加密 customs（原生 BYOK）+ 默认模型缓存，不写 providers */
			writeQoderSettingsModels(root, cfg, log, { strict: true, skipProviders: true });
			await writeQoderCustoms(root, cfg, log, 'custom', { strict: true });
			writeQoderDefaultModel(root, pickDefaultModel(cfg), log, 'app', client.name, true);
		}
		await verifyQoderIntl(root, cfg, { providerChannel, log });
	} catch (error) {
		const rollbackErrors = restoreQoderIntlSnapshots(snapshots);
		return {
			ok: false,
			error: `${error.message}；${rollbackErrors.length ? `自动恢复失败：${rollbackErrors.join('；')}` : '本次改动已恢复原文件'}`,
		};
	}
	if (providerChannel) {
		log('已按新版 Qoder IDE 写入自定义 provider（settings.providers.ccb）：聊天由客户端直连中转，无需 BYOK 权益。');
		log(`完成。请重启 ${client.name}，在模型选择器的 CCB 分组下选择模型即可聊天（自定义模型不能设为默认模型）。`);
	} else {
		log(`完成。Qoder 国际版旧版 BYOK（加密 customs）已写入并通过读回校验；重启 ${client.name} 后默认使用 CCB ${pickDefaultModel(cfg)}。`);
	}
	return { ok: true };
}

async function writeQoder(cfg, log, client, detected) {
	if (client && client.id === 'qoder-intl') return writeQoderIntl(cfg, log, client, detected);
	const root = qoderRoot(client);
	if (!fs.existsSync(root)) {
		return { ok: false, error: `未找到 ${root} 目录，请先安装并启动一次 ${client.name}` };
	}

	/* 1) settings.json（明文，主路径） */
	writeQoderSettingsModels(root, cfg, log);

	/* 2) 加密 customs（免重启即时生效，尽力而为） */
	await writeQoderCustoms(root, cfg, log);

	/* 3) 默认模型指向 CCB，打开即为我们的模型 */
	writeQoderDefaultModel(root, pickDefaultModel(cfg), log, 'app', client.name);

	/* 4) Qoder CN IDE 1.30+：vscdb 写入 + BYOK 配置注入（v4）。
	 *    官方架构：自定义模型存 state.vscdb（aicoding.customModels + v10 加密 apiKey secret），
	 *    推理请求（CosyClient 加密体）由 Go 客户端发往 Qoder 网关，网关按 provider 解析端点。
	 *    历史方案实证：
	 *      Plan A（provider='ccb'）：网关无 'ccb' 路由 → 10408；
	 *      Plan B/v3（挂 'deepseek'）：网关按 DeepSeek 官方端点鉴权 sk-ccb →
	 *              「自定义模型认证失败」（加密体 MITM 改不了）。
	 *    v4（当前方案）：provider='custom'（Qoder 官方「自定义服务商」通道，QoderWork
	 *    worker 同语义——只对空/'custom' 透传条目 url）：
	 *      a) qoderproxy 向 /api/v2/byok/config 注入 custom provider（source='custom'，
	 *         base_url 指向 CCB 中转，生产 https://code.btluo.com/v1）；
	 *      b) vscdb 条目 provider='custom' + baseUrl=中转地址，apiKey 写 sk-ccb-*
	 *         （safeStorage 加密，密文由 main.js 的 qoder-secret-helper 子进程生成，
	 *         经 cfg.qoderSecretBlob 传入）；
	 *      c) MITM 代理仍承担：byok/config 注入、user/status、user/plan 的 allow_byok=1
	 *         注入（IDE 必须认为 BYOK 可用），以及 qoder 域的流量管理。
	 *    已知问题对冲：IDE 退出时会清空外部写入的 customModels + secret（机制未定），
	 *    因此持久化一份参数（~/.ccb/qoder-apply.json），每次启动前由 reapplyQoderCn 重写。 */
	if (client && client.id === 'qoder-cn') {
		const vsc = writeQoderCnVscdbModels(client, cfg, log);
		if (!vsc.ok) {
			log(`注意：vscdb 写入失败（${vsc.error}），IDE 界面内暂不可用，CLI 通道仍有效。`);
		}
		/* Qoder 官方代理设置（User/settings.json 的 app.configAdvancedProxyMode）：
		 * IDE 会把它同步给内置 Go 客户端的 HTTP 栈——这样无论用户从哪里启动 IDE，
		 * sk-ccb 推理请求都会经过本地代理被重定向到中转站。仅靠启动按钮注入的
		 * HTTPS_PROXY 环境变量覆盖不了「用户用自己的快捷方式启动」的生产场景。 */
		const port = (cfg.qoderMitm && Number(cfg.qoderMitm.port)) || 9183;
		writeQoderCnProxySettings(client, port, log);
	}

	log(`完成。本地代理已在后台运行，从任意方式启动 ${client.name} 均可使用 CCB 模型。`);
	return { ok: true };
}

/* ---------- Qoder CN IDE vscdb 写入（Plan B） ---------- */
const QODER_CN_MODELS_KEY = 'aicoding.customModels';
const QODER_CN_SECRET_PREFIX = 'secret://aicoding.customModel.apiKey.';
const QODER_CN_SELECTED_KEY = 'aicoding.aicoding-agent';
/* 参数持久化：启动前重写 vscdb 用（对冲 IDE 退出清空） */
const QODER_CN_APPLY_FILE = () => path.join(HOME, '.ccb', 'qoder-apply.json');

function qoderCnStateDb(client) {
	/* client.stateDbPath：测试隔离用（指向临时库，避免 E2E 污染真机 state.vscdb） */
	if (client && typeof client.stateDbPath === 'string' && client.stateDbPath) return client.stateDbPath;
	const appData = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
	const dir = (client && Array.isArray(client.appDirs) && client.appDirs[0]) || 'QoderCN';
	return path.join(appData, dir, 'User', 'globalStorage', 'state.vscdb');
}

/** vscdb 条目是否是我们写的（1.30+ Plan B）。
 *  按 displayName 'CCB ' 前缀判定：providerDisplayName 会被 IDE 归一化为服务端
 *  BYOK 配置里 provider 的 display_name（deepseek 时代是 'DeepSeek'），拿它判定
 *  永远匹配不上 → 旧条目不被替换、逐轮堆积（2026-10-01 实测 84 条 = 21 模型 × 4 轮）。 */
const isOursQoderCnModel = (m) =>
	m && typeof m === 'object' &&
	typeof m.displayName === 'string' && m.displayName.startsWith('CCB ');

function qoderCnGenId() {
	return `model_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
}

/**
 * 写 state.vscdb 的自定义模型 + 加密 apiKey secret + 选中模型。
 * cfg.qoderSecretBlob：base64(v10 blob)，由 main.js 经 safeStorage 子进程生成。
 */
function writeQoderCnVscdbModels(client, cfg, log) {
	const db = qoderCnStateDb(client);
	if (!fs.existsSync(db)) {
		return { ok: false, error: `未找到 ${db}（请先启动一次 Qoder CN IDE）` };
	}
	const blobB64 = cfg && cfg.qoderSecretBlob;
	if (!blobB64) {
		return { ok: false, error: '缺少加密密钥 blob（qoderSecretBlob）' };
	}
	const models = Array.isArray(cfg.models) && cfg.models.length ? cfg.models : [];
	if (!models.length) return { ok: false, error: '模型列表为空' };

	vscdb.backupDb(db, log);
	const secretValue = JSON.stringify({ type: 'Buffer', data: Array.from(Buffer.from(blobB64, 'base64')) });

	/* 保留非 CCB 条目，替换我们的（旧条目的 secret 一并清掉，避免孤儿 key 堆积）。
	 * 注意区分「键不存在」与「解析失败」：readJson 对两者都返回 null，若按空数组
	 * 继续写会把 IDE 尚未被我们理解的格式（比如新版改成了加密/非 JSON）整体覆盖、
	 * 静默丢用户已有自定义模型。解析失败必须中止。 */
	const rawModels = vscdb.readItem(db, QODER_CN_MODELS_KEY);
	let existing = [];
	if (rawModels != null) {
		try {
			const parsed = JSON.parse(rawModels);
			existing = Array.isArray(parsed) ? parsed : [];
		} catch {
			return {
				ok: false,
				error: '无法解析 IDE 现有的自定义模型数据（格式可能已随版本变化），已中止写入以避免覆盖。请更新 CCB 后重试',
			};
		}
	}
	const staleOurs = existing.filter(isOursQoderCnModel);
	const kept = existing.filter((m) => !isOursQoderCnModel(m));
	for (const m of staleOurs) {
		if (m && m.id) vscdb.deleteItem(db, QODER_CN_SECRET_PREFIX + m.id);
	}
	const now = Date.now();
	const added = models.map((m) => ({
		id: qoderCnGenId(),
		/* v4：provider 用 'custom'（Qoder 官方「自定义服务商」通道）。v3 的 'deepseek'
		 * 已实证失败：推理请求（CosyClient 加密体）发到 Qoder 网关后按 DeepSeek 官方
		 * 端点鉴权 sk-ccb →「自定义模型认证失败」。'custom' 语义下端点由条目
		 * baseUrl / 注入的 byok 配置 base_url 决定（QoderWork worker 同语义），
		 * 指向 CCB 中转（生产 https://code.btluo.com/v1）。 */
		provider: cfg.qoderProvider || 'custom',
		byokTypeKey: 'pg',
		providerDisplayName: 'CCB',
		model: m,
		displayName: `CCB ${m}`,
		baseUrl: cfg.apiBase,
		visible: true,
		hasApiKey: true,
		is_vl: false,
		is_reasoning: false,
		max_input_tokens: QODER_DEFAULT_MAX_INPUT,
		createTime: now,
	}));
	vscdb.writeItem(db, QODER_CN_MODELS_KEY, JSON.stringify([...kept, ...added]));
	log(`vscdb：已写入 ${added.length} 个 CCB 模型（provider=${added[0] ? added[0].provider : 'custom'}，保留原有 ${kept.length} 条）`);

	/* 每个模型一条 apiKey secret（同一密钥）；顺带清扫孤儿 secret
	 * （模型条目已不存在但 secret 残留——IDE 清空 customModels 时可能只删一半，
	 * 以及本写入器旧版本替换条目时不删旧 secret 遗留的） */
	for (const m of added) vscdb.writeItem(db, QODER_CN_SECRET_PREFIX + m.id, secretValue);
	log(`vscdb：已写入 ${added.length} 条加密 apiKey secret`);
	try {
		const liveIds = new Set([...kept, ...added].map((m) => m && m.id).filter(Boolean));
		const allSecrets = vscdb.listKeys(db, QODER_CN_SECRET_PREFIX + '%');
		let swept = 0;
		for (const k of allSecrets) {
			const id = k.slice(QODER_CN_SECRET_PREFIX.length);
			if (!liveIds.has(id) && vscdb.deleteItem(db, k)) swept++;
		}
		if (swept) log(`vscdb：清扫 ${swept} 条孤儿 apiKey secret`);
	} catch {};

	/* 默认聊天模型指向 CCB */
	const want = cfg.defaultModel && models.includes(cfg.defaultModel) ? cfg.defaultModel : models[0];
	const target = added.find((m) => m.model === want);
	if (target) {
		const agentState = vscdb.readJson(db, QODER_CN_SELECTED_KEY) || {};
		agentState['globalstate-selected-models'] = {
			...(agentState['globalstate-selected-models'] || {}),
			chat: `custom:${target.id}`,
		};
		vscdb.writeItem(db, QODER_CN_SELECTED_KEY, JSON.stringify(agentState));
		log(`vscdb：默认聊天模型 → CCB ${want}`);
	}

	/* 持久化参数（启动前重写用；blob 与 QoderCN 的 DPAPI 密钥绑定，本机稳定）。
	 * cfg.qoderApplyFile / client.qoderApplyFile 可覆盖持久化目标（测试隔离用，
	 * 避免 E2E 污染真机 ~/.ccb/qoder-apply.json）。 */
	const applyFile = cfg.qoderApplyFile ||
		(client && typeof client.qoderApplyFile === 'string' && client.qoderApplyFile) ||
		QODER_CN_APPLY_FILE();
	try {
		fs.mkdirSync(path.dirname(applyFile), { recursive: true });
		fs.writeFileSync(applyFile, JSON.stringify({
			apiKey: cfg.apiKey,
			apiBase: cfg.apiBase,
			models,
			defaultModel: want,
			qoderSecretBlob: blobB64,
			qoderProvider: cfg.qoderProvider || 'custom',
			savedAt: now,
		}));
	} catch (e) {
		log(`参数持久化失败（不影响本次写入）：${e.message}`);
	}
	return { ok: true, added: added.length };
}

/** 启动前重写（对冲 IDE 退出清空 customModels 的问题）。参数来自 ~/.ccb/qoder-apply.json */
function reapplyQoderCn(client, log) {
	/* client.qoderApplyFile：测试隔离用（读临时参数文件而不是真机 ~/.ccb/qoder-apply.json） */
	const applyFile = (client && typeof client.qoderApplyFile === 'string' && client.qoderApplyFile) || QODER_CN_APPLY_FILE();
	let saved;
	try {
		saved = JSON.parse(fs.readFileSync(applyFile, 'utf8'));
	} catch {
		return false; /* 从未配置过，静默跳过 */
	}
	if (!saved || !saved.qoderSecretBlob || !Array.isArray(saved.models) || !saved.models.length) return false;
	const clientDef = client || { id: 'qoder-cn', appDirs: ['QoderCN'] };
	/* 若 IDE 没清空且条目与持久化参数一致，跳过重写（避免无谓的 id 变更导致选中
	 * 模型失效）。一致性 = 条目数够 + 每条 baseUrl/provider 与参数一致 + 每条的
	 * apiKey secret 都在。只看条目数量会漏掉「参数已更新、条目还挂着旧地址」的
	 * 漂移：曾出现 vscdb 条目仍指向失效的测试隧道而参数已是生产中转，IDE 一直
	 * 按旧地址生成 custom pool 失败（「自定义模型服务异常」）。 */
	try {
		const db = qoderCnStateDb(clientDef);
		const existing = vscdb.readJson(db, QODER_CN_MODELS_KEY) || [];
		const ours = existing.filter(isOursQoderCnModel);
		const wantBase = String(saved.apiBase || '');
		const wantProvider = saved.qoderProvider || 'custom';
		let consistent = ours.length >= saved.models.length &&
			ours.every((m) => String(m.baseUrl || '') === wantBase && String(m.provider || 'custom') === wantProvider);
		if (consistent) {
			try {
				const liveSecrets = new Set(vscdb.listKeys(db, QODER_CN_SECRET_PREFIX + '%'));
				consistent = ours.every((m) => liveSecrets.has(QODER_CN_SECRET_PREFIX + m.id));
			} catch { /* secret 清点失败不强制重写，按一致处理 */ }
		}
		if (consistent) return true;
	} catch {}
	writeQoderCnVscdbModels(clientDef, {
		apiKey: saved.apiKey,
		apiBase: saved.apiBase,
		models: saved.models,
		defaultModel: saved.defaultModel,
		qoderSecretBlob: saved.qoderSecretBlob,
		qoderProvider: saved.qoderProvider,
	}, log || (() => {}));
	return true;
}

/** vscdb 是否还有我们的模型（app 启动时据此恢复本地代理） */
function hasQoderCnModels(client) {
	try {
		const db = qoderCnStateDb(client || { appDirs: ['QoderCN'] });
		if (!fs.existsSync(db)) return false;
		const existing = vscdb.readJson(db, QODER_CN_MODELS_KEY) || [];
		return existing.some(isOursQoderCnModel);
	} catch {
		return false;
	}
}

/** 回滚 vscdb：移除我们的模型 + secret，恢复选中模型 */
function rollbackQoderCnVscdbModels(client, log) {
	const db = qoderCnStateDb(client);
	if (!fs.existsSync(db)) return 0;
	const existing = vscdb.readJson(db, QODER_CN_MODELS_KEY) || [];
	const ours = existing.filter(isOursQoderCnModel);
	if (!ours.length) return 0;
	const ourIds = new Set(ours.map((m) => m.id));
	const kept = existing.filter((m) => !isOursQoderCnModel(m));
	vscdb.writeItem(db, QODER_CN_MODELS_KEY, JSON.stringify(kept));
	for (const id of ourIds) vscdb.deleteItem(db, QODER_CN_SECRET_PREFIX + id);
	/* 选中模型若指向我们的条目则清除（IDE 回落到默认模型） */
	try {
		const agentState = vscdb.readJson(db, QODER_CN_SELECTED_KEY) || {};
		const sel = agentState['globalstate-selected-models'] || {};
		const m = /^custom:(.+)$/.exec(String(sel.chat || ''));
		if (m && ourIds.has(m[1])) {
			delete sel.chat;
			agentState['globalstate-selected-models'] = sel;
			vscdb.writeItem(db, QODER_CN_SELECTED_KEY, JSON.stringify(agentState));
		}
	} catch {}
	try { fs.rmSync(QODER_CN_APPLY_FILE()); } catch {}
	log(`vscdb：已移除 ${ours.length} 个 CCB 模型及对应 secret`);
	return 1;
}

/* ---------- Qoder CN IDE 1.30+ 本地 MITM 代理（qoderproxy） ----------
 * 1.30+ 的自定义模型存于 state.vscdb 的 aicoding.customModels，且 provider 必须存在于
 * 服务端 BYOK 配置（gateway.qoder.com.cn/api/v2/byok/config）中，否则模型被禁用
 * （provider_unavailable，发送按钮置灰）。配套方案：本地 MITM 代理（lib/qoderproxy.js，
 * 127.0.0.1:9183）拦截该接口注入 ccb provider。这里把 Qoder 的官方代理设置指向本地代理
 * （app.configAdvancedProxyMode/URL，IDE 会同步给内置 qoderclicn 的 HTTP 客户端）。 */
function qoderCnUserSettingsPath(client) {
	const appData = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
	const dir = (client && Array.isArray(client.appDirs) && client.appDirs[0]) || 'QoderCN';
	return path.join(appData, dir, 'User', 'settings.json');
}

/** Qoder CN settings.json 是否仍指向我们的本地代理（app 重启后据此决定是否自动恢复代理）
 *  与 isCursorProxyActive 对称：只有 manual 模式 + 127.0.0.1:<port> 才算「还挂着我们的代理」 */
function isQoderProxyActive(client) {
	const file = qoderCnUserSettingsPath(client);
	if (!fs.existsSync(file)) return false;
	try {
		const settings = parseJsonc(readText(file));
		const app = settings && typeof settings === 'object' && !Array.isArray(settings) ? settings.app : null;
		if (!app || typeof app !== 'object' || Array.isArray(app)) return false;
		return (
			app.configAdvancedProxyMode === 'manual' &&
			/^http:\/\/127\.0\.0\.1:\d+$/.test(String(app.configAdvancedProxyURL || ''))
		);
	} catch {
		return false;
	}
}

function writeQoderCnProxySettings(client, port, log) {
	const file = qoderCnUserSettingsPath(client);
	const proxyUrl = `http://127.0.0.1:${port || 9183}`;
	let settings = {};
	const existed = fs.existsSync(file);
	if (existed) {
		try {
			settings = parseJsonc(readText(file));
		} catch (e) {
			/* 解析失败绝不能按空对象重写——那会把用户 settings.json 里全部其它
			 * 设置（快捷键、主题、编辑器偏好…）整体抹掉（有 .bak 但用户无感知）。
			 * 与 writeCursorProxySettings 的解析失败跳过策略保持一致。 */
			log(`警告：Qoder settings.json 解析失败（${e.message}），跳过代理配置写入（原文件未改动）`);
			return false;
		}
		if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
			log('警告：Qoder settings.json 不是对象，跳过代理配置写入（原文件未改动）');
			return false;
		}
	}
	if (existed) backupOnce(file, log);
	const app = settings.app && typeof settings.app === 'object' && !Array.isArray(settings.app) ? settings.app : {};
	app.configAdvancedProxyMode = 'manual';
	app.configAdvancedProxyURL = proxyUrl;
	settings.app = app;
	fs.mkdirSync(path.dirname(file), { recursive: true });
	writeText(file, JSON.stringify(settings, null, '\t') + '\n');
	/* 记录我们写入的代理地址：回滚时只删「值与我们一致」的键，
	 * 避免把用户后来自己配置的同形态（127.0.0.1）代理误删 */
	markProxyOwnership(PROXY_OWNER_FILES.qoder, file, proxyUrl);
	log(`已写入 Qoder 代理设置（manual → ${proxyUrl}）`);
	return true;
}

function rollbackQoderCnProxySettings(client, log) {
	const file = qoderCnUserSettingsPath(client);
	if (!fs.existsSync(file)) return 0;
	if (restoreBackup(file, log)) {
		unmarkProxyOwnership(PROXY_OWNER_FILES.qoder, file);
		return 1;
	}
	let settings;
	try {
		settings = parseJsonc(readText(file));
	} catch {
		return 0;
	}
	if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return 0;
	const app = settings.app;
	if (!app || typeof app !== 'object' || Array.isArray(app)) return 0;
	let touched = false;
	/* 只删「确认归我们所有」的代理设置（归属标记或默认端口），
	 * 用户自己在 IDE 里配的同形态本机代理不得误删 */
	const url = typeof app.configAdvancedProxyURL === 'string' ? app.configAdvancedProxyURL : '';
	const urlOurs =
		/^http:\/\/127\.0\.0\.1:\d+$/.test(url) &&
		proxyUrlOwnedByUs(PROXY_OWNER_FILES.qoder, file, url, 9183);
	if (app.configAdvancedProxyMode === 'manual' && urlOurs) {
		delete app.configAdvancedProxyMode;
		touched = true;
	}
	if (urlOurs) {
		delete app.configAdvancedProxyURL;
		touched = true;
	}
	if (touched) {
		writeText(file, JSON.stringify(settings, null, '\t') + '\n');
		unmarkProxyOwnership(PROXY_OWNER_FILES.qoder, file);
		log('已移除 Qoder 代理设置');
		return 1;
	}
	return 0;
}

async function rollbackQoder(log, client) {
	const root = qoderRoot(client);
	const intl = client && client.id === 'qoder-intl';
	let changed = 0;

	/* settings.json：优先恢复备份，否则移除 CCB 条目 */
	changed += rollbackQoderSettingsModels(root, log, { removeEmpty: intl });

	/* 加密 customs：优先恢复备份，否则移除 CCB 条目后重新加密；
	 * 新版链路写入时可能已删掉整个文件，此时要从首次备份还原 */
	changed += await rollbackQoderCustoms(root, log, { removeEmpty: intl, restoreMissing: intl });

	/* 默认模型：优先从备份恢复，无备份则清掉我们写入的缓存；
	 * 新版链路不写它，只有 key 确实是我们写的才动 */
	changed += rollbackQoderDefaultModel(root, log, { onlyOurs: intl });

	/* Qoder CN IDE 1.30+：移除 vscdb 里的 CCB 模型与 secret */
	if (client && client.id === 'qoder-cn') {
		changed += rollbackQoderCnVscdbModels(client, log);
		changed += rollbackQoderCnProxySettings(client, log);
	}

	log(changed ? '回滚完成。请重启 Qoder。' : '没有找到需要回滚的内容。');
	return { ok: true };
}

/* ---------- Qoder CN 桌面版（~/.qoder-cn） ----------
 * 本写入器不写 main.sqlite —— 逐 bundle 取证结论（见下），写库在本版本是无效路径：
 *   1) 桌面版把内置 qodercli 的配置目录设为 ~/.qoder-cn（asar 内 product 配置
 *      cliConfigDirectoryName:".qoder-cn"，vD() 用 QODERCN_CONFIG_DIR / 主目录拼接，
 *      并作为 QODERCN_CONFIG_DIR 传给 CLI）。模型选择器的数据来自 CLI 的 get_models
 *      （platformModels），而 CLI 会把两处「本地 BYOK 声明」注入模型目录：
 *        a) settings.json 的 modelConfigs.customModels —— 官方 settings schema 字段
 *           （CLI 内 customModels 定义：provider/apiKey/model 必填，baseURL/format/
 *            displayName/isReasoning/isVl/maxInputTokens 可选，允许 format=openai）
 *        b) .models/<uid>/customs —— 加密文件（CLI 内 loadBYOKModels → model_cache_decrypt，
 *           与 QoderWork 的 customs 同一格式），运行时注入。
 *   2) main.sqlite 的 byok_model_profiles / byok_model_credentials 已是「旧版存储」：
 *      整个 bundle 里只有 migrateLegacyProfiles 读它，且迁移会先要求 CLI 具备
 *      byok_config_management_v1 能力（本机 qoderclicn 1.1.42 的能力清单里没有该能力，
 *      也没有 list_byok_configs / create_byok_config 命令）→ 迁移直接放弃。
 *      因此写库既不会被读取，也不会让模型出现在客户端里，故本写入器不写库。
 * 2026-10-01 补充（旧版链路）：桌面版聊天走 @qoder-ai/qoder-cn-agent-sdk 的 Node worker（与
 *   QoderWork 同源），通过 qoderbridge.js 运行时补丁实现 CCB BYOK 直连：
 *   - provider='custom' 让 worker 的 Zxn 透传条目 url 到 CCB 中转；
 *   - reconcile 补丁让 worker 优先读 .models/default 作为默认模型（原逻辑目录默认优先）；
 *   - openCall guard 拦截 sk-ccb- 请求短路到中转，跳过服务端权益门禁。
 *   因此旧版里 CCB 模型可成为默认模型，.models/default 生效，无需手动选择。
 * 2026-12-12 补充（0.6.9 起的新版链路，逆向 worker runtime + electronMain.js + 实机日志）：
 *   - 真正生效的只有 settings.json 顶层 providers.ccb：worker 的 customProviderRegistry 把它
 *     注册成自定义 provider，聊天由客户端直连 baseUrl 的 /chat/completions（Bearer sk-ccb-*，
 *     body 的 model 已剥掉 providerId 前缀），不经网关，也不需要 CCB 的 runtime 桥；main 侧投影成
 *     configurationKind:"custom-endpoint"、status:"ready"、selectionKey "byok:ccb/<model>"，
 *     模型选择器里以「CCB」分组出现。实机：custom_provider_count:1、byokModelCount:53。
 *   - modelConfigs.customModels 在 0.6.9 只存在于 settings schema，没有任何读取方（惰性字段），
 *     继续写是为了与共用 ~/.qoder-cn 的 Qoder CN IDE 保持一致。
 *   - 加密 customs 必须清掉：worker 把 customs 条目的 source 固定成 "qoder"，而自定义 provider 的
 *     模型键是 <providerId>/<modelId> = ccb/<model>，两者撞键时 worker 判 invalid_configuration
 *     并清空全部自定义 provider（CCB 模型整体从选择器消失）。customs 按「登录账号 uid」加载
 *     （worker 的 readStoredModels 取 authManager.getUserInfo().uid），与 .models/default 记录的
 *     uid 未必一致，因此清理与回滚都覆盖 .models 下全部 uid 目录。
 *   - .models/default 在 0.6.9 已无读写方（defaultModelCache 相关代码整段移除），且自定义模型
 *     不能成为默认模型，写它只会误导用户。
 *   - 旧版链路留下的 worker runtime 桥接补丁在新版链路用不到（自定义 provider 请求走
 *     customProviderRequest 直连，不经 remoteChat 的 streamFrames），写入成功后顺手还原。
 * 2026-12-14：Qoder 独立桌面 App 国际版（qoder-app-intl，~/.qoder）加载的是同一份 worker
 * runtime bundle（只差字符串混淆密钥），因此共用本写入器；文案一律取 client.name。
 */

/** 新版 Qoder CN（自定义 provider 客户端直连）判定：按客户端实际加载的 worker runtime 内容识别
 *  （customProviderConfig = 直连客户端配置对象），不写死版本号；定位不到 runtime 或读取失败时
 *  一律按旧链路处理。 */
function qoderAppCnProviderChannel(client, log, detected) {
	if (!detected || !detected.details) return false;
	try {
		const [runtime] = findQoderWorkRuntimes(client, log, detected);
		if (!runtime) return false;
		const source = fs.readFileSync(runtime, 'utf8');
		return source.includes('customProviderConfigFromRuntime') && source.includes('customProviderRegistry');
	} catch {
		return false;
	}
}

async function writeQoderAppCn(cfg, log, client, detected) {
	const root = qoderRoot(client);
	const settingsPath = path.join(root, 'settings.json');
	/* 要求 settings.json 已存在：说明该客户端确实安装并启动过（否则会凭空造出配置目录） */
	if (!fs.existsSync(settingsPath)) {
		return {
			ok: false,
			error: `未找到 ${settingsPath}，请先安装并启动一次 ${client.name} 再重试`,
		};
	}

	if (qoderAppCnProviderChannel(client, log, detected)) {
		const snapshots = qoderIntlSnapshots(root, false, true);
		try {
			writeQoderSettingsModels(root, cfg, log, { strict: true });
			const saved = JSON.parse(readText(settingsPath));
			const expectedKeys = cfg.models.map((model) => QODER_KEY_PREFIX + model);
			const writtenKeys = Array.isArray(saved.modelConfigs?.customModels)
				? saved.modelConfigs.customModels.filter(isOursQoder).map((model) => model.key)
				: [];
			if (JSON.stringify(saved.providers?.ccb) !== JSON.stringify(toQoderProviders(cfg))
				|| JSON.stringify(writtenKeys) !== JSON.stringify(expectedKeys)) {
				throw new Error(`${client.name} 原生供应商配置读回校验失败`);
			}
			await pruneQoderCustoms(root, log);
			/* 逐个 uid 目录复核：任何一个 customs 仍含 ccb/ 模型（或无法解密、无法确认），
			 * 客户端切到该账号时就会把全部自定义 provider 判 invalid_configuration 并停用，
			 * 因此宁可整单停止并恢复原状，也不留「配置成功却看不到 CCB 模型」的隐患。 */
			const machineId = qoderMachineId(root);
			for (const customsFile of qoderCustomsPaths(root)) {
				if (!fs.existsSync(customsFile)) continue;
				const plain = machineId ? await qoderDecrypt(readText(customsFile), machineId) : null;
				let customs;
				try { customs = plain ? JSON.parse(plain) : null; } catch { customs = null; }
				if (!Array.isArray(customs) || customs.some(isOursQoder)) {
					throw new Error(`旧版 ${client.name} 加密模型缓存无法安全清理或仍含 CCB 模型（${customsFile}）；为避免新供应商被停用，本次配置已停止`);
				}
			}
		} catch (error) {
			const failures = restoreQoderIntlSnapshots(snapshots);
			return { ok: false, error: `${error.message}；${failures.length ? `恢复失败：${failures.join('；')}` : '已恢复写入前的配置'}` };
		}
		/* 旧版链路留下的 worker runtime 桥接补丁在新版链路里用不到（自定义 provider 由客户端
		 * 直连中转，不经网关），留着只会拦截走网关的 sk-ccb- 请求；顺手还原，失败只记日志。 */
		try {
			if (removeQoderWorkBridge(client, log, detected)) log('已还原旧版链路留下的 worker runtime 桥接补丁。');
		} catch (e) {
			log(`提示：旧版 worker runtime 桥接补丁未能还原（${e.message}），不影响新版链路。`);
		}
		log(`已按 ${client.name} 新版原生供应商通道写入 providers.ccb，并校验模型清单；没有修改客户端程序或服务端权限状态。`);
		const warning = `${client.name} 的 BYOK 可用性由账号服务端权限控制。重启后请在聊天模型选择器的 CCB 分组选择模型；若客户端显示「当前版本暂不支持自定义模型」，请联系 Qoder 支持或组织管理员开通 BYOK。`;
		log(warning);
		return { ok: true, warning };
	}

	writeQoderSettingsModels(root, cfg, log);
	/* 旧版链路：加密 customs（provider='custom' 让 worker 透传 url 到中转） */
	await writeQoderCustoms(root, cfg, log, 'custom');

	/* 默认模型：写 .models/default，worker reconcile 补丁启动时优先读此值，
	 * 否则 BYOK 模型永远解析回平台目录默认（与 QoderWork 同理） */
	writeQoderDefaultModel(root, pickDefaultModel(cfg), log, 'assistant', client.name);

	/* worker runtime 桥接补丁（关键链路）：旧版聊天走 Node worker（原生 gRPC → 网关），服务端按
	 * 权益开关拒绝自定义模型。不打补丁配置必然不可用，因此桥失败如实报整体失败。 */
	try {
		ensureQoderWorkBridge(client, log, detected);
	} catch (e) {
		return { ok: false, error: `${client.name} runtime 桥接失败：${e.message}` };
	}

	log(`完成。启动 ${client.name} 后默认模型即为 CCB ${pickDefaultModel(cfg)}，直接聊天即可。`);
	return { ok: true };
}

/** 回滚 .models 下全部 uid 目录的加密 customs（新版链路的清理跨 uid，回滚必须同样覆盖）：
 *  文件已被清掉时从备份还原；文件还在时优先还原备份，无备份则只移除 CCB 条目
 *  （与 rollbackQoderCustoms 一致：留下空数组文件，不删除——旧版链路写入前该文件本就不存在）。 */
async function rollbackQoderAppCnCustoms(root, log) {
	const machineId = qoderMachineId(root);
	let changed = 0;
	for (const customsPath of qoderCustomsPaths(root)) {
		if (!fs.existsSync(customsPath)) {
			if (restoreBackup(customsPath, log)) changed++;
			continue;
		}
		if (restoreBackup(customsPath, log)) {
			changed++;
			continue;
		}
		if (!machineId) continue;
		try {
			const plain = await qoderDecrypt(readText(customsPath), machineId);
			const arr = plain ? JSON.parse(plain) : null;
			/* 无法解密或格式异常时原文件不动（写空数组会把用户的缓存直接抹掉） */
			if (!Array.isArray(arr)) continue;
			const kept = arr.filter((m) => !isOursQoder(m));
			if (kept.length === arr.length) continue;
			writeText(customsPath, await qoderEncrypt(JSON.stringify(kept, null, 2), machineId));
			log(`已从 ${customsPath} 移除 CCB 模型`);
			changed++;
		} catch (e) {
			log(`跳过加密缓存回滚：${e.message}`);
		}
	}
	return changed;
}

async function rollbackQoderAppCn(log, client, detected) {
	const root = qoderRoot(client);
	let changed = 0;

	/* settings.json：优先恢复备份，否则移除 CCB 条目 */
	changed += rollbackQoderSettingsModels(root, log);

	/* 加密 customs：逐个 uid 目录还原（新版链路会清掉只含 CCB 条目的文件，必须从备份还原回来） */
	changed += await rollbackQoderAppCnCustoms(root, log);

	/* 默认模型：优先从备份恢复，无备份则清掉我们写入的缓存 */
	changed += rollbackQoderDefaultModel(root, log);

	/* runtime 桥：还原 worker runtime 补丁（失败只记日志，不让回滚整体失败） */
	if (removeQoderWorkBridge(client, log, detected)) changed++;

	log(changed ? `回滚完成。请重启 ${client.name}。` : '没有找到需要回滚的内容。');
	return { ok: true };
}

/* ---------- QoderWork（~/.qoderworkcn、~/.qoderwork） ----------
 * QoderWork 与 Qoder IDE 同源，共用同一套 .models 加密缓存（customs 格式一致），但：
 *   - 没有 settings.json 的 modelConfigs 通道；
 *   - 自定义模型的主存储是桌面端 SQLite：%APPDATA%\<userData>\data\agents.db 的
 *     byok_custom_models 表（字段来源：asar 内 drizzle 表定义 + rowToConfiguredModel）。
 *     api_key 存在 encrypted_parameters，客户端 encodeParameter 在 safeStorage 不可用时
 *     会回落到 plainBase64，decodeParameter 也支持该分支 → 我们写 plainBase64 即可被读取。
 *   - 默认模型：.models/default 的 key，scene 为 assistant。
 *   - url 是「完整端点」：openai 风格拼 /chat/completions（见 asar 内 j0e）。
 */
const QODERWORK_MAX_OUTPUT = 8192;

function qoderWorkDbPath(client) {
	const dir = ((client && client.appDirs) || [])[0];
	return dir ? path.join(APPDATA, dir, 'data', 'agents.db') : null;
}

/** SQLite 备份（连同 WAL/SHM），只在无备份时做一次 */
function backupSqlite(file, log) {
	if (!fs.existsSync(file) || fs.existsSync(file + '.bak')) return false;
	for (const suffix of ['', '-wal', '-shm']) {
		const src = file + suffix;
		if (fs.existsSync(src)) fs.copyFileSync(src, file + '.bak' + suffix);
	}
	log(`已备份数据库 ${path.basename(file)} → ${path.basename(file)}.bak`);
	return true;
}

function restoreSqlite(file, log) {
	const bak = file + '.bak';
	if (!fs.existsSync(bak)) return false;
	for (const suffix of ['', '-wal', '-shm']) {
		const src = bak + suffix;
		const dst = file + suffix;
		if (fs.existsSync(src)) fs.copyFileSync(src, dst);
		else if (suffix && fs.existsSync(dst)) fs.rmSync(dst);
	}
	log(`已从备份恢复 ${path.basename(file)}`);
	return true;
}

/** 构造 byok_custom_models 的一行（纯函数，便于测试字段名与编码格式） */
function qoderWorkRow(cfg, model, now) {
	const base = cfg.apiBase.replace(/\/+$/, '');
	return {
		key: QODER_KEY_PREFIX + model,
		source: 'byok',
		display_name: model,
		provider: null,
		type: null,
		url: base + '/chat/completions',
		style: 'openai',
		model,
		format: 'openai',
		is_vl: 0,
		is_reasoning: 0,
		max_input_tokens: QODER_DEFAULT_MAX_INPUT,
		max_output_tokens: QODERWORK_MAX_OUTPUT,
		encrypted_parameters: JSON.stringify({
			api_key: { encoding: 'plainBase64', value: Buffer.from(cfg.apiKey, 'utf8').toString('base64') },
		}),
		extra_params: JSON.stringify({
			baseUrl: base,
			displayName: model,
			maxInputTokensK: QODER_DEFAULT_MAX_INPUT / 1024,
			maxOutputTokensK: QODERWORK_MAX_OUTPUT / 1024,
		}),
		created_at: now,
		updated_at: now,
	};
}

function writeQoderWorkDb(client, cfg, log) {
	const file = qoderWorkDbPath(client);
	if (!file || !fs.existsSync(file)) {
		log(`提示：未找到 ${client.name} 数据库（请先启动一次），已跳过 BYOK 模型写入。`);
		return false;
	}
	const { DatabaseSync } = require('node:sqlite');
	backupSqlite(file, log);
	const db = new DatabaseSync(file);
	try {
		const has = db
			.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='byok_custom_models'")
			.get();
		if (!has) {
			log(`提示：当前 ${client.name} 版本没有 byok_custom_models 表，已跳过 BYOK 模型写入。`);
			return false;
		}
		db.prepare('DELETE FROM byok_custom_models WHERE key LIKE ?').run(QODER_KEY_PREFIX + '%');
		const stmt = db.prepare(
			`INSERT OR REPLACE INTO byok_custom_models
			 (key, source, display_name, provider, type, url, style, model, format,
			  is_vl, is_reasoning, max_input_tokens, max_output_tokens,
			  encrypted_parameters, extra_params, created_at, updated_at)
			 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
		);
		const now = Math.floor(Date.now() / 1000);
		for (const model of cfg.models) {
			const r = qoderWorkRow(cfg, model, now);
			stmt.run(
				r.key, r.source, r.display_name, r.provider, r.type, r.url, r.style, r.model, r.format,
				r.is_vl, r.is_reasoning, r.max_input_tokens, r.max_output_tokens,
				r.encrypted_parameters, r.extra_params, r.created_at, r.updated_at
			);
		}
		if (client.id === 'qwenwork-cn') {
			// 千问办公 2.3.4 的新任务读取 app_settings.modelLevel，.models/default 只是兼容缓存。
			db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES ('modelLevel', ?, ?)
				ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
				.run(JSON.stringify(QODER_KEY_PREFIX + pickDefaultModel(cfg)), now);
			log(`已写入 ${client.name} 全局默认模型 ${pickDefaultModel(cfg)}`);
		}
		log(`已写入 ${file} 的 byok_custom_models（${cfg.models.length} 个 CCB 模型）`);
		return true;
	} finally {
		db.close();
	}
}

async function writeQoderWork(cfg, log, client, detected) {
	const root = qoderRoot(client);
	/* 要求 .models 已存在：说明该客户端确实安装并登录过（否则会凭空造出配置目录） */
	if (!fs.existsSync(path.join(root, '.models'))) {
		return {
			ok: false,
			error: `未找到 ${path.join(root, '.models')}，请先安装、启动并登录一次 ${client.name} 再重试`,
		};
	}
	/* QoderWork 的 customs 条目 provider 用 'custom'：worker 的 SDI/Zxn 只对空/custom
	 * 透传 url（'ccb' 会被丢 url → 桥 missing custom model url）。IDE 链路不受影响
	 * （writeQoder 走默认 'ccb'），两者 customs 分属不同目录。 */
	await writeQoderCustoms(root, cfg, log, 'custom');
	writeQoderWorkDb(client, cfg, log);
	writeQoderDefaultModel(root, pickDefaultModel(cfg), log, 'assistant', client.name);
	/* 关键链路：worker runtime 桥接补丁。QoderWork 聊天走 Node worker 的原生 gRPC，
	 * 服务端按权益开关拒绝自定义模型（FORBIDDEN 100406），不打补丁配置必然不可用，
	 * 因此桥失败要如实报整体失败（详见 qoderbridge.js 头注释）。 */
	try {
		ensureQoderWorkBridge(client, log, detected);
	} catch (e) {
		return { ok: false, error: `QoderWork runtime 桥接失败：${e.message}` };
	}
	log(`完成。启动 ${client.name} 后即可在模型列表中选择 CCB 模型。`);
	return { ok: true };
}

async function rollbackQoderWork(log, client, detected) {
	const root = qoderRoot(client);
	let changed = await rollbackQoderCustoms(root, log);

	const file = qoderWorkDbPath(client);
	if (file && fs.existsSync(file)) {
		if (restoreSqlite(file, log)) {
			changed++;
		} else {
			try {
				const { DatabaseSync } = require('node:sqlite');
				const db = new DatabaseSync(file);
				try {
					const r = db.prepare('DELETE FROM byok_custom_models WHERE key LIKE ?').run(QODER_KEY_PREFIX + '%');
					if (r && r.changes) {
						log(`已从 ${path.basename(file)} 移除 ${r.changes} 个 CCB 模型`);
						changed++;
					}
				} finally {
					db.close();
				}
			} catch (e) {
				log(`跳过数据库回滚：${e.message}`);
			}
		}
	}

	/* 默认模型：优先从备份恢复，无备份则清掉我们写入的缓存 */
	changed += rollbackQoderDefaultModel(root, log);

	/* runtime 桥：还原 worker runtime 补丁（失败只记日志，不让回滚整体失败） */
	if (removeQoderWorkBridge(client, log, detected)) changed++;

	log(changed ? '回滚完成。请重启 QoderWork。' : '没有找到需要回滚的内容。');
	return { ok: true };
}

async function writeQwenWork(cfg, log, client, detected) {
	const root = qoderRoot(client);
	if (!fs.existsSync(path.join(root, '.models'))) {
		return {
			ok: false,
			error: `未登录或尚未初始化：未找到 ${path.join(root, '.models')}，请先安装、启动并登录一次 ${client.name} 再重试`,
		};
	}
	if (!writeQoderWorkDb(client, cfg, log)) {
		return { ok: false, error: `未登录或尚未初始化：未找到 ${client.name} 的 BYOK 数据库，请先启动并登录一次再重试` };
	}
	writeQoderDefaultModel(root, pickDefaultModel(cfg), log, 'qwork', client.name);
	try {
		ensureQwenWorkBridge(client, log, detected);
	} catch (e) {
		await rollbackQwenWork(log, client, detected);
		/* 锚点对不上说明客户端比 CCB 新（用户已是最新版），再让用户升级客户端没用 */
		const hint = /版本不兼容/.test(e.message)
			? '当前 CCB 还不支持这个版本的千问办公，请升级 CCB 后重试'
			: '请将千问办公升级到最新版后重试';
		return { ok: false, error: `千问办公主进程桥接失败：${e.message}；${hint}；本次配置已回滚` };
	}
	log(`完成。启动 ${client.name} 后即可在模型列表中选择 CCB 模型。`);
	return { ok: true };
}

async function rollbackQwenWork(log, client, detected) {
	const root = qoderRoot(client);
	let changed = 0;
	const file = qoderWorkDbPath(client);
	if (file && fs.existsSync(file)) {
		if (restoreSqlite(file, log)) {
			changed++;
		} else {
			try {
				const { DatabaseSync } = require('node:sqlite');
				const db = new DatabaseSync(file);
				try {
					const r = db.prepare('DELETE FROM byok_custom_models WHERE key LIKE ?').run(QODER_KEY_PREFIX + '%');
					if (r && r.changes) {
						log(`已从 ${path.basename(file)} 移除 ${r.changes} 个 CCB 模型`);
						changed++;
					}
				} finally {
					db.close();
				}
			} catch (e) {
				log(`跳过数据库回滚：${e.message}`);
			}
		}
	}
	changed += rollbackQoderDefaultModel(root, log);
	if (removeQwenWorkBridge(client, log, detected)) changed++;
	log(changed ? '回滚完成。请重启千问办公。' : '没有找到需要回滚的内容。');
	return { ok: true };
}

/* AutoClaw 启动时会按 settings.json 的 catalog 重建 OpenClaw providers，并删除目录外的
 * 供应商；两份配置必须同步写，已有的 runtime 快照也要更新，否则启动后 CCB 会被移除。 */
const AUTOCLAW_PROVIDER = 'ccb';

function autoClawPaths(client) {
	const root = path.join(HOME, (client && client.homeDir) || '.openclaw-autoclaw');
	const appDir = (client && client.appDirs && client.appDirs[0]) || 'AutoClaw';
	return {
		settings: path.join(APPDATA, appDir, 'settings.json'),
		config: path.join(root, 'openclaw.json'),
		runtime: path.join(root, 'openclaw.runtime.json'),
	};
}

function readAutoClawJson(file) {
	const value = JSON.parse(readText(file));
	if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${file} 不是有效的配置对象`);
	return value;
}

function mergeAutoClawOpenClaw(config, cfg, entries, model) {
	const providers = config.models && config.models.providers && typeof config.models.providers === 'object' && !Array.isArray(config.models.providers)
		? config.models.providers
		: {};
	providers[AUTOCLAW_PROVIDER] = {
		baseUrl: cfg.apiBase.replace(/\/+$/, ''),
		apiKey: cfg.apiKey,
		api: 'openai-completions',
		timeoutSeconds: 7200,
		models: entries.map((m) => ({
			id: m.model,
			name: m.alias,
			contextWindow: m.contextWindow,
			maxTokens: m.maxTokens,
			reasoning: false,
		})),
	};
	config.models = { ...(config.models || {}), providers };

	const agents = config.agents && typeof config.agents === 'object' && !Array.isArray(config.agents) ? config.agents : {};
	const defaults = agents.defaults && typeof agents.defaults === 'object' && !Array.isArray(agents.defaults) ? agents.defaults : {};
	const nextDefaults = {
		...defaults,
		model: { ...(defaults.model || {}), primary: `${AUTOCLAW_PROVIDER}/${model}` },
	};
	if (defaults.models && typeof defaults.models === 'object' && !Array.isArray(defaults.models) && Object.keys(defaults.models).length) {
		nextDefaults.models = { ...defaults.models };
		for (const id of cfg.models) nextDefaults.models[`${AUTOCLAW_PROVIDER}/${id}`] = {};
	}
	config.agents = { ...agents, defaults: nextDefaults };
	return config;
}

async function writeAutoClaw(cfg, log, client) {
	const files = autoClawPaths(client);
	if (!fs.existsSync(files.settings) || !fs.existsSync(files.config)) {
		return { ok: false, error: '未找到 AutoClaw 配置文件，请先启动一次 AutoClaw 再重试' };
	}

	let settings;
	let config;
	let runtime = null;
	try {
		settings = readAutoClawJson(files.settings);
		config = readAutoClawJson(files.config);
		if (fs.existsSync(files.runtime)) runtime = readAutoClawJson(files.runtime);
	} catch (e) {
		return { ok: false, error: `AutoClaw 配置解析失败，未做任何修改：${e.message}` };
	}

	const base = cfg.apiBase.replace(/\/+$/, '');
	const model = pickDefaultModel(cfg);
	const entries = cfg.models.map((id) => ({
		provider: AUTOCLAW_PROVIDER,
		model: id,
		alias: `CCB · ${id}`,
		isCustom: true,
		api: 'openai-completions',
		baseUrl: base,
		apiKey: cfg.apiKey,
		contextWindow: 200000,
		maxTokens: 32000,
		reasoning: false,
		input: ['text'],
	}));
	const oldModels = settings.models && typeof settings.models === 'object' && !Array.isArray(settings.models) ? settings.models : {};
	const oldCatalog = Array.isArray(oldModels.catalog) ? oldModels.catalog : [];
	const catalog = oldCatalog.filter((m) => String(m && m.provider || '').trim().toLowerCase() !== AUTOCLAW_PROVIDER);
	const primary = entries.find((m) => m.model === model);
	settings.models = { ...oldModels, primary, catalog: [...catalog, ...entries] };
	mergeAutoClawOpenClaw(config, cfg, entries, model);
	if (runtime) mergeAutoClawOpenClaw(runtime, cfg, entries, model);

	backupOnce(files.settings, log);
	backupOnce(files.config, log);
	if (runtime) backupOnce(files.runtime, log);
	try {
		writeText(files.settings, JSON.stringify(settings, null, 2));
		writeText(files.config, JSON.stringify(config, null, 2));
		if (runtime) writeText(files.runtime, JSON.stringify(runtime, null, 2));
	} catch (e) {
		await rollbackAutoClaw(log, client);
		return { ok: false, error: `AutoClaw 配置写入失败：${e.message}；本次配置已回滚` };
	}
	log(`已写入 AutoClaw 自定义供应商 ${AUTOCLAW_PROVIDER}（${entries.length} 个模型），默认模型 ${model}`);
	log('完成。启动 AutoClaw 后可在模型选择器中切换其它 CCB 模型。');
	return { ok: true };
}

async function rollbackAutoClaw(log, client) {
	const files = autoClawPaths(client);
	let changed = 0;
	for (const file of [files.settings, files.config, files.runtime]) {
		if (restoreBackup(file, log)) changed++;
	}
	log(changed ? '回滚完成。请重启 AutoClaw。' : '没有找到需要回滚的内容。');
	return { ok: true };
}

/* ---------- ZCode（~/.zcode） ----------
 * 新版（4.2.0+）把个人供应商写在 ~/.zcode/v2/provider_config.json：客户端按严格 schema
 * 校验，解析或校验失败时「保留磁盘状态并以内存空配置降级」，随后可能用空配置覆盖磁盘，
 * 所以只做就地增量改写，结构不符就整单拒绝写入，绝不重建文件。
 * 旧版只认两处：
 *   1) ~/.zcode/v2/config.json 的 provider.<key> —— 自定义供应商注册表。
 *      source:"custom" 且 key 不带 builtin: 前缀即被识别为「自定义供应商」；
 *      kind: "openai-compatible" → 客户端自动拼 /chat/completions；
 *      apiKey 明文放在 options.apiKey。
 *   2) ~/.zcode/cli/config.json 的 model = "<providerId>/<modelId>" —— 桌面端判定
 *      「当前模型」的权威来源（逆向自 tZe()：读 config.model 与 provider.<id>.options.baseURL）。
 * provider_config.json 不存在时新版会从这两个文件导入，故旧链路原样保留。
 * 新版界面的「当前模型」按工作区存在客户端内部状态里，renderer 的 zcode-last-agent-config:*
 * 键已不存在（见 zcodeui.js），因此新版不再拉调试端口改界面。
 */
const ZCODE_PROVIDER_KEY = 'ccb';
const ZCODE_PERSONAL_CONFIG = 'provider_config.json';
const ZCODE_API_TYPE = 'openai-chat-completions';

function zcodeIsObject(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function zcodePersonalConfigFile(root) {
	return path.join(root, 'v2', ZCODE_PERSONAL_CONFIG);
}

/** 新版个人供应商规则：键集合与客户端严格 schema（providerId/providerName/enabled/config，
 *  config 内 group/access/api/personalModelIds/modelOrder）逐项对齐，多写一个键就会被判非法 */
function zcodePersonalRule(cfg) {
	const models = [...cfg.models];
	return {
		providerId: ZCODE_PROVIDER_KEY,
		providerName: CCB_LABEL,
		enabled: true,
		config: {
			group: 'standard-personal',
			access: { type: 'api-key', apiKey: cfg.apiKey },
			api: { type: ZCODE_API_TYPE, baseUrl: cfg.apiBase.replace(/\/+$/, '') },
			personalModelIds: models,
			modelOrder: [...models],
		},
	};
}

/** 读新版个人供应商配置；结构与客户端严格 schema 不符就抛错，由调用方整单拒绝写入 */
function readZCodePersonalConfig(file) {
	let data;
	try {
		data = JSON.parse(readText(file));
	} catch {
		throw new Error(`${file} 解析失败，为避免覆盖你的其它供应商已停止写入`);
	}
	if (!zcodeIsObject(data) || data.schemaVersion !== 1) {
		throw new Error(`${file} 不是新版 ZCode 的配置格式（schemaVersion 须为 1），已停止写入`);
	}
	const config = data.config;
	if (!zcodeIsObject(config)) throw new Error(`${file} 缺少 config 对象，已停止写入`);
	const rules = config.providerConfigRules;
	if (!zcodeIsObject(rules) || Object.keys(rules).some((k) => k !== 'providerRules') || !Array.isArray(rules.providerRules)) {
		throw new Error(`${file} 的 providerConfigRules 结构与新版格式不符，已停止写入`);
	}
	const ids = new Set();
	for (const rule of rules.providerRules) {
		if (!zcodeIsObject(rule) || typeof rule.providerId !== 'string' || !rule.providerId) {
			throw new Error(`${file} 的 providerRules 含无法识别的条目，已停止写入`);
		}
		if (ids.has(rule.providerId)) {
			throw new Error(`${file} 的 providerRules 含重复的 providerId ${rule.providerId}，已停止写入`);
		}
		ids.add(rule.providerId);
	}
	const modelRules = config.modelConfigRules;
	if (!zcodeIsObject(modelRules) || !Array.isArray(modelRules.providerModelRules) || !Array.isArray(modelRules.manualProviderModelRules)) {
		throw new Error(`${file} 的 modelConfigRules 结构与新版格式不符，已停止写入`);
	}
	return data;
}

async function writeZCodePersonal(file, cfg, log) {
	const models = Array.isArray(cfg.models) ? cfg.models : [];
	if (!models.length || models.some((m) => typeof m !== 'string' || !m.trim())) {
		return { ok: false, error: '本次没有可写入的模型清单，已停止写入' };
	}
	if (typeof cfg.apiKey !== 'string' || !cfg.apiKey || typeof cfg.apiBase !== 'string' || !cfg.apiBase) {
		return { ok: false, error: '缺少服务地址或 API 密钥，已停止写入' };
	}
	let data;
	try {
		data = readZCodePersonalConfig(file);
	} catch (e) {
		return { ok: false, error: e.message };
	}
	const rule = zcodePersonalRule(cfg);
	backupOnce(file, log);
	data.config.providerConfigRules.providerRules = [
		...data.config.providerConfigRules.providerRules.filter((r) => r.providerId !== ZCODE_PROVIDER_KEY),
		rule,
	];
	writeText(file, JSON.stringify(data, null, 2));
	try {
		const after = readZCodePersonalConfig(file);
		const written = after.config.providerConfigRules.providerRules.find((r) => r.providerId === ZCODE_PROVIDER_KEY);
		if (JSON.stringify(written) !== JSON.stringify(rule)) throw new Error('写入结果与预期不一致');
	} catch (e) {
		restoreBackup(file, log);
		return { ok: false, error: `写入 ${path.basename(file)} 后校验失败，已恢复原文件：${e.message}` };
	}
	log(`已写入 ${file}（个人供应商 ${ZCODE_PROVIDER_KEY}，${models.length} 个模型）`);
	log('完成。新版 ZCode 的当前模型按工作区存在客户端内，请在模型选择器的 CCB 分组下选择模型。');
	return { ok: true };
}

/** 精确回滚：只摘掉 CCB 规则与它的模型覆盖，其余内容原样保留。不用 .bak 覆盖——这个文件
 *  由客户端自己频繁重写，还原旧快照会连带丢掉用户之后新增的供应商与设置。 */
function rollbackZCodePersonal(file, log) {
	let data;
	try {
		data = readZCodePersonalConfig(file);
	} catch (e) {
		log(`${e.message}（如需还原请手动处理该文件）`);
		return false;
	}
	const rules = data.config.providerConfigRules.providerRules;
	const modelRules = data.config.modelConfigRules;
	const ours = (r) => zcodeIsObject(r) && r.providerId === ZCODE_PROVIDER_KEY;
	if (!rules.some(ours) && !modelRules.providerModelRules.some(ours) && !modelRules.manualProviderModelRules.some(ours)) {
		return false;
	}
	data.config.providerConfigRules.providerRules = rules.filter((r) => !ours(r));
	modelRules.providerModelRules = modelRules.providerModelRules.filter((r) => !ours(r));
	modelRules.manualProviderModelRules = modelRules.manualProviderModelRules.filter((r) => !ours(r));
	writeText(file, JSON.stringify(data, null, 2));
	log(`已从 ${file} 移除 CCB 供应商及其模型覆盖`);
	return true;
}

function zcodeProviderEntry(cfg) {
	return {
		name: 'CCB',
		kind: 'openai-compatible',
		source: 'custom',
		enabled: true,
		options: {
			apiKey: cfg.apiKey,
			baseURL: cfg.apiBase.replace(/\/+$/, ''),
			apiKeyRequired: true,
		},
		models: Object.fromEntries(cfg.models.map((m) => [m, {}])),
	};
}

function readJsonObject(file, log) {
	if (!fs.existsSync(file)) return {};
	try {
		const v = JSON.parse(readText(file));
		return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
	} catch {
		if (log) log(`警告：${file} 解析失败，将重建配置对象（原文件已备份）`);
		return {};
	}
}

async function writeZCode(cfg, log, client, detected) {
	const root = path.join(HOME, (client && client.homeDir) || '.zcode');
	const personal = zcodePersonalConfigFile(root);
	if (fs.existsSync(personal)) return writeZCodePersonal(personal, cfg, log);
	const v2 = path.join(root, 'v2', 'config.json');
	if (!fs.existsSync(v2)) {
		return { ok: false, error: '未找到 ~/.zcode/v2/config.json，请先启动一次 ZCode 再重试' };
	}
	backupOnce(v2, log);
	const data = readJsonObject(v2, log);
	const providers =
		data.provider && typeof data.provider === 'object' && !Array.isArray(data.provider) ? data.provider : {};
	providers[ZCODE_PROVIDER_KEY] = zcodeProviderEntry(cfg);
	data.provider = providers;
	writeText(v2, JSON.stringify(data, null, 2));
	log(`已写入 ${v2}（自定义供应商 ${ZCODE_PROVIDER_KEY}，${cfg.models.length} 个模型）`);

	/* 当前模型：~/.zcode/cli/config.json */
	const cliDir = path.join(root, 'cli');
	fs.mkdirSync(cliDir, { recursive: true });
	const cliFile = path.join(cliDir, 'config.json');
	backupOnce(cliFile, log);
	const cliCfg = readJsonObject(cliFile, log);
	const base = cfg.apiBase.replace(/\/+$/, '');
	const model = pickDefaultModel(cfg);
	cliCfg.model = `${ZCODE_PROVIDER_KEY}/${model}`;
	cliCfg.provider = {
		...(cliCfg.provider && typeof cliCfg.provider === 'object' && !Array.isArray(cliCfg.provider)
			? cliCfg.provider
			: {}),
		[ZCODE_PROVIDER_KEY]: { options: { baseURL: base, apiKey: cfg.apiKey } },
	};
	writeText(cliFile, JSON.stringify(cliCfg, null, 2));
	log(`已将 ZCode 当前模型设为 ${cliCfg.model}`);

	/* 上面两处是 CLI/注册表口径；GUI 的当前模型另存 renderer 的 localStorage
	 * （zcode-last-agent-config:<agent>:<scope>，值 custom:<供应商>:<模型>），不驱动界面的话
	 * 界面仍用用户旧供应商、聊天不走 CCB——实测只写文件时界面停留在「中转1/glm-5.3」。
	 * 取证与实现见 zcodeui.js。 */
	const exe = findLaunchExe(client, detected);
	if (!exe) {
		log('未找到程序位置，无法自动设置界面当前模型。请点「详情」手动选择路径后重新配置。');
		log('完成。模型已注册；打开客户端后请在模型选择器里选 CCB 的模型。');
		return { ok: true };
	}

	/* selectDefaultModel 会以调试端口拉起客户端；调试端口开着时本机任意进程可读取
	 * 客户端内凭据，所以无论成败还是中途抛异常都必须立刻关掉（try/finally，
	 * 同 WorkBuddy / Trae 的处理） */
	let r;
	try {
		r = await selectZCodeModel({ exePath: exe, providerId: ZCODE_PROVIDER_KEY, modelId: model, label: client.name, log });
		if (r.entries && r.entries.length) saveGuiChoice([root], 'ccb-zcode-gui.json', r.entries, log);
	} finally {
		await closeDebugInstance(client, log);
	}

	if (!r.ok) {
		log(r.error);
		log('完成。模型已注册，但界面当前模型未能自动设置。');
		return { ok: true, warning: r.error };
	}
	log('完成。已写入全部模型并把界面当前模型设为 CCB 的。');
	return { ok: true };
}

/** 旧版两个文件的清理：useBackup 为真时优先还原 .bak（既有语义）；新版链路不写这两个文件，
 *  只做精确清理，避免用旧快照覆盖用户后来的改动 */
function rollbackZCodeLegacyFiles(root, log, useBackup) {
	let changed = 0;
	const v2 = path.join(root, 'v2', 'config.json');
	if (fs.existsSync(v2)) {
		if (useBackup && restoreBackup(v2, log)) {
			changed++;
		} else {
			const data = readJsonObject(v2);
			if (data.provider && data.provider[ZCODE_PROVIDER_KEY]) {
				delete data.provider[ZCODE_PROVIDER_KEY];
				writeText(v2, JSON.stringify(data, null, 2));
				log(`已从 ${v2} 移除 CCB 供应商`);
				changed++;
			}
		}
	}
	const cliFile = path.join(root, 'cli', 'config.json');
	if (fs.existsSync(cliFile)) {
		if (useBackup && restoreBackup(cliFile, log)) {
			changed++;
		} else {
			const cliCfg = readJsonObject(cliFile);
			let touched = false;
			if (typeof cliCfg.model === 'string' && cliCfg.model.startsWith(ZCODE_PROVIDER_KEY + '/')) {
				delete cliCfg.model;
				touched = true;
			}
			if (cliCfg.provider && cliCfg.provider[ZCODE_PROVIDER_KEY]) {
				delete cliCfg.provider[ZCODE_PROVIDER_KEY];
				touched = true;
			}
			if (cliCfg.provider && typeof cliCfg.provider === 'object' && !Object.keys(cliCfg.provider).length) {
				delete cliCfg.provider;
			}
			if (touched) {
				if (Object.keys(cliCfg).length === 0) fs.rmSync(cliFile);
				else writeText(cliFile, JSON.stringify(cliCfg, null, 2));
				log('已清理 ZCode 的当前模型与供应商');
				changed++;
			}
		}
	}
	return changed;
}

async function rollbackZCode(log, client, detected) {
	const root = path.join(HOME, (client && client.homeDir) || '.zcode');
	const personal = zcodePersonalConfigFile(root);
	const isNew = fs.existsSync(personal);
	let changed = 0;
	if (isNew && rollbackZCodePersonal(personal, log)) changed++;
	changed += rollbackZCodeLegacyFiles(root, log, !isNew);

	if (isNew) {
		log('新版 ZCode 的当前模型按工作区存在客户端内，没有可自动还原的界面键；如界面仍选中 CCB 模型，请在模型选择器里改回。');
	} else {
		/* 界面当前模型存在客户端自己的 localStorage 里，不还原的话回滚后界面还指着
		 * 已被移除的 CCB 供应商。快照在写入时留下（见 saveGuiChoice），照它还原。 */
		const { entries, files } = loadGuiChoice([root], GUI_SNAPSHOT_FILES.zcode, log);
		if (entries.length) {
			const exe = findLaunchExe(client, detected);
			if (!exe) {
				log('未找到程序位置，界面当前模型未还原。请点「详情」手动选择路径后重新回滚。');
			} else {
				/* restore 同样以调试端口拉起客户端，异常时也必须保证关掉（try/finally） */
				let r;
				try {
					r = await restoreZCodeModel({ exePath: exe, entries, label: client.name, log });
				} finally {
					await closeDebugInstance(client, log);
				}
				if (r.ok) {
					changed++;
					for (const f of files) {
						try { fs.rmSync(f); } catch {}
					}
				} else {
					/* 快照留着，用户修好问题后再点一次回滚还能还原 */
					log(r.error);
				}
			}
		}
	}

	log(changed ? '回滚完成。请重启 ZCode。' : '没有找到需要回滚的内容。');
	return { ok: true };
}

/* Cline 桌面版与 CLI/扩展共用 ~/.cline，但只有桌面版需要 cline-app.exe 作为安装凭据。 */
function clineProvidersFile(client) {
	const override = process.env.CLINE_PROVIDER_SETTINGS_PATH;
	if (override) return override;
	return path.join(HOME, (client && client.homeDir) || '.cline', 'data', 'settings', 'providers.json');
}

function readClineProviders(file) {
	if (!fs.existsSync(file)) return { version: 1, modes: {}, providers: {} };
	let data;
	try {
		data = JSON.parse(readText(file));
	} catch {
		throw new Error(`Cline 配置解析失败，为避免覆盖用户配置已停止写入：${file}`);
	}
	if (!data || typeof data !== 'object' || Array.isArray(data)) {
		throw new Error(`Cline 配置格式不受支持，为避免覆盖用户配置已停止写入：${file}`);
	}
	if (data.providers !== undefined && (!data.providers || typeof data.providers !== 'object' || Array.isArray(data.providers))) {
		throw new Error(`Cline providers 格式不受支持，为避免覆盖用户配置已停止写入：${file}`);
	}
	const current = data.providers && data.providers['openai-compatible'];
	if (current !== undefined && (!current || typeof current !== 'object' || Array.isArray(current))) {
		throw new Error(`Cline openai-compatible 配置格式不受支持：${file}`);
	}
	if (current && current.settings !== undefined && (!current.settings || typeof current.settings !== 'object' || Array.isArray(current.settings))) {
		throw new Error(`Cline openai-compatible settings 格式不受支持：${file}`);
	}
	return data;
}

async function writeCline(cfg, log, client) {
	const file = clineProvidersFile(client);
	const data = readClineProviders(file);
	if (fs.existsSync(file)) backupOnce(file, log);

	const providers = data.providers || {};
	const previous = providers['openai-compatible'] || {};
	const model = pickDefaultModel(cfg);
	providers['openai-compatible'] = {
		...previous,
		settings: {
			...(previous.settings || {}),
			provider: 'openai-compatible',
			apiKey: cfg.apiKey,
			model,
			baseUrl: cfg.apiBase.replace(/\/+$/, ''),
		},
		updatedAt: new Date().toISOString(),
		tokenSource: 'manual',
	};
	data.version = 1;
	data.lastUsedProvider = 'openai-compatible';
	data.modes = data.modes || {};
	data.providers = providers;
	fs.mkdirSync(path.dirname(file), { recursive: true });
	writeText(file, JSON.stringify(data, null, 2) + '\n');
	log(`已写入 Cline 的 OpenAI 兼容供应商，当前模型设为 ${model}`);
	log('已激活 CCB 供应商；Cline 账号与其他供应商配置保持不变。');
	return { ok: true };
}

async function rollbackCline(log, client) {
	const file = clineProvidersFile(client);
	if (!fs.existsSync(file)) {
		log('没有找到需要回滚的 Cline 配置。');
		return { ok: true };
	}
	if (restoreBackup(file, log)) {
		log('回滚完成。请重启 Cline。');
		return { ok: true };
	}

	const data = readClineProviders(file);
	const providers = data.providers || {};
	if (!providers['openai-compatible'] && data.lastUsedProvider !== 'openai-compatible') {
		log('没有找到需要回滚的 Cline 配置。');
		return { ok: true };
	}
	delete providers['openai-compatible'];
	const remaining = Object.keys(providers);
	if (!remaining.length && data.lastUsedProvider === 'openai-compatible') {
		fs.rmSync(file);
		log('已删除 CCB 新建的 Cline 配置文件。');
		return { ok: true };
	}
	if (data.lastUsedProvider === 'openai-compatible') {
		if (providers.cline) data.lastUsedProvider = 'cline';
		else if (remaining.length) data.lastUsedProvider = remaining[0];
		else delete data.lastUsedProvider;
	}
	data.providers = providers;
	writeText(file, JSON.stringify(data, null, 2) + '\n');
	log('已移除 CCB 供应商并恢复其他 Cline 供应商。');
	return { ok: true };
}

/* ---------- Codex 桌面版（MSIX 包 OpenAI.Codex，开始菜单显示为 ChatGPT） ----------
 * 逐条取证（2026-10-07，本机应用包 v26.930.4958.0 / core 0.153.2）：
 *   1) 应用根 = ~/.codex：包内主进程 resolveCodexHome() = process.env.CODEX_HOME ??
 *      path.join(os.homedir(), '.codex')；该目录下 .codex-global-state.json 全是
 *      electron-* 键、goals/queue/thread_history 等 sqlite 也只有桌面端会建，
 *      且主进程读 <codexHome>/config.toml（asar 内 vCe = 'config.toml'）。
 *   2) 桌面端建会话时：只有接了 VS Code Copilot 通道才会传 model_provider，
 *      否则 modelProvider = null（走 config.toml 的默认供应商）——即 config.toml 生效。
 *   3) 供应商表可用字段（从包内 core 二进制里抠出的 ModelProviderInfo 定义）：
 *      base_url / model_catalog_url / env_key / env_key_instructions /
 *      experimental_bearer_token / gateway_oauth / wire_api / query_params /
 *      request_max_retries / stream_max_retries / stream_idle_timeout_ms /
 *      websocket_connect_timeout_ms / requires_openai_auth / supports_websockets /
 *      supports_standalone_web_search —— **没有 http_headers**，因此密钥只能二选一：
 *        a) env_key + 用户级环境变量（OPENAI_API_KEY 是通用变量名，全局设置会波及其它
 *           OpenAI 兼容工具，还要额外备份/还原注册表值）；
 *        b) experimental_bearer_token 内联在 config.toml（桌面端自己的 Copilot 通道
 *           就是用这个字段传密钥，本版本 core 必然支持）。
 *      这里取 b：密钥跟着配置文件走，回滚 = 还原 .bak，没有全局副作用。
 *   4) 绝不写 ~/.codex/auth.json：那是 ChatGPT 账号登录凭据，覆盖会破坏用户登录态。
 * 默认模型：config.toml 的 model 字段写 cfg.defaultModel；模型选择器的可选项来自
 * model_catalog_json 指向的模型目录（见下方 2026-10-08 补充 4 与常量区取证）。
 *
 * 2026-10-08 补充（应用自动升级到 v26.1002.7124.0；core 同代 CLI 0.161.0 实测）：
 *   1) wire_api 只能写 "responses"：chat/completions 已被 OpenAI 移除，含 chat 的配置在
 *      加载期硬报错（「'wire_api = "chat"' is no longer supported. How to fix: set
 *      wire_api = "responses"」，应用弹「Codex configuration could not be loaded」拒绝启动，
 *      官方公告见 discussions/7782）。
 *   2) 校验覆盖**全部** provider 表，不光是当前激活的供应商：配置里任何一处遗留的
 *      wire_api = "chat"（例如未激活的旧中转条目）都会让整份配置加载失败（CLI 实测 exit 1，
 *      报错定位到 model_providers.<旧 id>.wire_api）。因此写入时必须把用户其它 provider 表
 *      里遗留的 chat 一并迁移为 responses，否则「打开即用」不成立——这些条目在新版 Codex
 *      里本来也无法再被使用；缺省 wire_api 的条目实测不报错，保持原样不动。
 *      experimental_bearer_token 在新 core 二进制里仍然存在，密钥内联方案不变。
 *   3) CCB 网关 /v1/responses 端点已上线：2026-10-08 实测 /v1/models 返回 200、
 *      /v1/responses 携带 Key 的请求已进入上游路由（当时上游池 503 属运营问题），
 *      Codex 走 responses 的链路成立。
 *   4) 自定义模型要出现在客户端模型选择器里，必须写 model_catalog_json + 模型目录文件；
 *      只写 model 字段时选择器只显示内置模型——这是「一键配置后客户端里没有我们的
 *      自定义模型」的根因（取证与 schema 要求见常量区注释）。
 */
const CODEX_PROVIDER_ID = 'ccb';
const CODEX_PROVIDER_NAME = 'CCB';
const CODEX_PROVIDER_HEADER = /^\s*\[\s*model_providers\s*\.\s*"?ccb"?\s*\]\s*$/i;
/* 旧版 chat wire_api 行（新版 Codex 硬拒绝；值区分单双引号，允许行尾注释） */
const CODEX_CHAT_WIRE_API_RE = /^(\s*wire_api\s*=\s*)(["'])chat\2(\s*(?:#.*)?)$/i;
/* 写入参数持久化（回滚时用来精准摘掉我们写的 model 行） */
const CODEX_APPLY_FILE = () => path.join(HOME, '.ccb', 'codex-apply.json');

/* 模型目录（model_catalog_json 指向的文件）——Codex 模型选择器的数据源。
 * 2026-10-08 取证（CLI 0.161.0 / 桌面版同代 core 实测）：
 *   1) 不设 model_catalog_json 时，选择器只显示编译进二进制的内置模型（gpt-6-astra 等
 *      11 个），自定义模型无从出现——这正是「一键配置后客户端里没有我们的模型」的根因。
 *   2) 一旦设置该键，内置目录被**整体替换**（debug models 只剩我们写的条目），因此必须
 *      把 CCB 模型全量写进去，不能依赖内置目录兜底。
 *   3) 条目有强 schema：缺 support_verbosity / truncation_policy /
 *      experimental_supported_tools，或缺 base_instructions（或 model_messages.
 *      instructions_template）任一项，Codex 拒绝加载整份配置（应用弹「Codex
 *      configuration could not be loaded」）。字段集与官方 Codex 系统提示词内置在
 *      codex-model-template.json（取自 Codex 自身模型条目；同一份提示词 DeepSeek 官方
 *      配置脚本也在用），逐模型克隆后只改标识字段。 */
const CODEX_CATALOG_NAME = 'models.json';
/* 目录条目的上下文窗口：账号服务只下发模型 id，没有窗口大小；取 256K 这一常见网关档位。
 * 写小了只会让 Codex 提前压缩上下文（安全），写大了可能把超出上游上限的请求发出去。 */
const CODEX_CATALOG_CONTEXT_WINDOW = 262144;
const CODEX_MODEL_TEMPLATE = require('./codex-model-template.json');

function codexRoot(client) {
	return path.join(HOME, (client && client.homeDir) || '.codex');
}

function codexApplyPath(client) {
	return (client && typeof client.codexApplyFile === 'string' && client.codexApplyFile) || CODEX_APPLY_FILE();
}

/** 模型目录文件路径 */
function codexCatalogPath(client) {
	return path.join(codexRoot(client), CODEX_CATALOG_NAME);
}

/** 我们的顶层键。TOML 顶层键必须写在任何表头之前，否则会被并入上一个表 */
function codexTopLevelLines(cfg, catalogPath) {
	const model = cfg.defaultModel || (cfg.models && cfg.models[0]) || '';
	const lines = [`model_provider = "${CODEX_PROVIDER_ID}"`, `model = "${model}"`];
	if (catalogPath) {
		/* Windows 路径必须写正斜杠：反斜杠在 TOML 字符串里是转义字符 */
		lines.push(`model_catalog_json = "${String(catalogPath).replace(/\\/g, '/')}"`);
	}
	return lines;
}

/** 由模板克隆出单个模型条目，只改标识字段 */
function codexCatalogEntry(id, priority) {
	const e = JSON.parse(JSON.stringify(CODEX_MODEL_TEMPLATE));
	e.slug = id;
	e.display_name = id;
	e.description = `CCB 中转模型 ${id}`;
	e.priority = priority;
	e.context_window = CODEX_CATALOG_CONTEXT_WINDOW;
	e.max_context_window = CODEX_CATALOG_CONTEXT_WINDOW;
	return e;
}

/** 我们的模型 id 列表（cfg.models + defaultModel，去重保序） */
function codexModelIds(cfg) {
	const ids = (Array.isArray(cfg.models) ? cfg.models : []).map(String).filter(Boolean);
	if (cfg.defaultModel && !ids.includes(String(cfg.defaultModel))) ids.unshift(String(cfg.defaultModel));
	return ids;
}

/** 解析目录文件内容为条目数组（空文件 / 解析失败按空数组处理） */
function codexCatalogParse(text) {
	try {
		const data = JSON.parse(String(text || ''));
		return Array.isArray(data) ? data : data && Array.isArray(data.models) ? data.models : [];
	} catch {
		return [];
	}
}

/** 目录里不属于我们（slug 不在 ids 中）的条目 */
function codexCatalogForeign(text, ids) {
	return codexCatalogParse(text).filter((m) => m && typeof m.slug === 'string' && !ids.includes(m.slug));
}

/** 生成模型目录内容：保留已有目录里**不属于我们**的条目（按 slug 区分），再补上我们的模型。
 *  这样与 DeepSeek 官方脚本等同样写 ~/.codex/models.json 的工具可以共存、互不覆盖。 */
function codexCatalogJson(cfg, existingText) {
	const ids = codexModelIds(cfg);
	const keep = codexCatalogForeign(existingText, ids);
	const models = [...keep, ...ids.map((id, i) => codexCatalogEntry(id, keep.length + i + 1))];
	return JSON.stringify({ models }, null, 2) + '\n';
}

/** 从目录内容里摘掉我们的条目、保留其余（回滚用）。解析失败返回 null。 */
function codexCatalogWithout(text, ids) {
	try {
		JSON.parse(String(text || ''));
	} catch {
		return null;
	}
	return JSON.stringify({ models: codexCatalogForeign(text, ids) }, null, 2) + '\n';
}

/** 回滚用：目录里是否只剩我们写入的模型（是则可整个删除） */
function codexCatalogIsOursOnly(text, ids) {
	const arr = codexCatalogParse(text);
	if (!arr.length) return true;
	return arr.every((m) => m && ids.includes(m.slug));
}

/** 我们的供应商表（表头 + 键） */
function codexProviderLines(cfg) {
	const base = String(cfg.apiBase || '').replace(/\/+$/, '');
	return [
		`[model_providers.${CODEX_PROVIDER_ID}]`,
		`name = "${CODEX_PROVIDER_NAME}"`,
		`base_url = "${base}"`,
		'wire_api = "responses"', /* 新版 Codex 已移除 chat：只认 responses，见上方 2026-10-08 取证 */
		`experimental_bearer_token = "${cfg.apiKey}"`,
	];
}

/** 去掉首尾空行 */
function trimBlankEdges(lines) {
	let a = 0;
	let b = lines.length;
	while (a < b && !lines[a].trim()) a++;
	while (b > a && !lines[b - 1].trim()) b--;
	return lines.slice(a, b);
}

/* 我们 provider 表里只会有这几个键 */
const CODEX_OWN_PROVIDER_KEYS = new Set([
	'name',
	'base_url',
	'wire_api',
	'experimental_bearer_token',
]);

/* 顶层赋值行（`key = value`）的键名 */
const CODEX_TOPLEVEL_KEY_RE = /^\s*([A-Za-z0-9_-]+)\s*=/;

/**
 * 合并多组顶层行，按键名去重（保留首次出现的那行）。
 * 旧版写入器可能把同一个用户键既留在顶层、又被 TOML 语义吞进 provider 表：
 * 救回时若不去重就会写出重复键，TOML duplicate key 会让整份配置加载失败
 * （比「ignored」更严重——2026-10-08 实机 doctor 取证）。
 */
function dedupeTopLevelKeys(groups) {
	const seen = new Set();
	const out = [];
	for (const line of groups) {
		const m = CODEX_TOPLEVEL_KEY_RE.exec(line);
		if (m) {
			if (seen.has(m[1])) continue;
			seen.add(m[1]);
		}
		out.push(line);
	}
	return out;
}

/**
 * 摘掉 [model_providers.ccb] 段（到下一个表头或文件尾）。
 * 返回 { lines, rescued }：表内出现的**非我们**的键，是旧版把用户顶层键排在 provider
 * 表之后、被 TOML 语义并入该表的残留（Codex 会报 unrecognized 并忽略它们）。重建该表
 * 时若不救回，它们会随表一起消失——所以调用方要把 rescued 放回顶层。
 */
function dropCodexProviderTable(lines) {
	const out = [];
	const rescued = [];
	let dropping = false;
	for (const line of lines) {
		if (CODEX_PROVIDER_HEADER.test(line)) {
			dropping = true;
			continue;
		}
		if (dropping) {
			if (/^\s*\[/.test(line)) {
				dropping = false; /* 下面是别的表，落回正常 */
			} else {
				const m = /^\s*([A-Za-z0-9_-]+)\s*=/.exec(line);
				if (m && !CODEX_OWN_PROVIDER_KEYS.has(m[1])) rescued.push(line);
				continue;
			}
		}
		out.push(line);
	}
	return { lines: out, rescued };
}

/** 摘掉顶层（第一个表头之前）满足 hit 的赋值行——TOML 的顶层键必须写在任何表头之前 */
function dropTopLevelLines(lines, hit) {
	const out = [];
	let inTable = false;
	for (const line of lines) {
		if (/^\s*\[/.test(line)) inTable = true;
		if (!inTable && hit(line)) continue;
		out.push(line);
	}
	return out;
}

/**
 * 行级合并 config.toml：保留用户其它键与其它 provider，只替换我们这套；
 * 顺带把其它 provider 表里遗留的 wire_api = "chat" 迁移为 "responses"
 * （新版 Codex 校验全部 provider，任一处 chat 都会让配置整体加载失败，详见上方取证）。
 *
 * 关键：TOML 里表头之后的所有键都属于该表，再也回不到顶层。因此用户的其它顶层键
 * （model_reasoning_effort / notify / approval_policy 等）必须留在我们的 provider
 * 表之前——否则会被吞进 [model_providers.ccb]，Codex 报「ignoring N unrecognized
 * configuration settings」、用户设置静默失效（2026-10-08 实机 doctor 取证）。
 * 所以布局固定为：我们的顶层键 → 用户顶层键 → 我们的 provider 表 → 用户的表。
 * 纯函数（不碰文件系统），便于测试。
 */
function mergeCodexToml(text, cfg, catalogPath) {
	const raw = String(text == null ? '' : text);
	const eol = /\r\n/.test(raw) ? '\r\n' : '\n';
	let lines = raw.replace(/\r\n/g, '\n').split('\n');

	/* 1) 摘掉我们自己的 provider 表（可能在任意位置），并救回旧版误吞进该表的用户顶层键 */
	const dropped = dropCodexProviderTable(lines);
	lines = dropped.lines;
	const rescued = trimBlankEdges(dropped.rescued);

	/* 2) 以第一个表头为界切成「顶层区 / 表区」 */
	const firstTable = lines.findIndex((l) => /^\s*\[/.test(l));
	const head = firstTable === -1 ? lines : lines.slice(0, firstTable);
	const rest = firstTable === -1 ? [] : lines.slice(firstTable);

	/* 3) 顶层区只摘掉用户自己的 model_provider / model / model_catalog_json（换成我们的）。
	 *    model_catalog_json 必须一起摘：重复键会让整份配置加载失败。 */
	const headOut = trimBlankEdges(
		head.filter((l) => !/^\s*(model_provider|model|model_catalog_json)\s*=/.test(l))
	);

	/* 4) 用户表区：迁移遗留 chat → responses（只动这一行，其余原样） */
	const restOut = trimBlankEdges(
		rest.map((line) => {
			const m = CODEX_CHAT_WIRE_API_RE.exec(line);
			return m ? `${m[1]}"responses"${m[3]}` : line;
		})
	);

	/* 用户顶层键 + 救回的键合并去重：同一键在顶层与 provider 表里各存一份时，
	 * 只留顶层那份，避免写出重复键让配置整体加载失败 */
	const userTop = trimBlankEdges(dedupeTopLevelKeys([...headOut, ...rescued]));

	const parts = [codexTopLevelLines(cfg, catalogPath).join('\n')];
	if (userTop.length) parts.push(userTop.join('\n'));
	parts.push(codexProviderLines(cfg).join('\n'));
	if (restOut.length) parts.push(restOut.join('\n'));
	return (parts.join('\n\n').replace(/\n+$/, '') + '\n').replace(/\n/g, eol);
}

/** 摘掉我们写入的内容（无备份时的兜底回滚）。model 从持久化的写入参数里取。纯函数。 */
function stripCodexToml(text, model, catalogPath) {
	const raw = String(text == null ? '' : text);
	const eol = /\r\n/.test(raw) ? '\r\n' : '\n';
	const esc = String(model || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const pats = [/^\s*model_provider\s*=\s*"ccb"\s*$/i];
	if (model) pats.push(new RegExp(`^\\s*model\\s*=\\s*"${esc}"\\s*$`));
	/* 只摘掉指向我们目录的那一行：用户自己的 model_catalog_json 不动 */
	if (catalogPath) {
		const cEsc = String(catalogPath).replace(/\\/g, '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		pats.push(new RegExp(`^\\s*model_catalog_json\\s*=\\s*"${cEsc}"\\s*$`));
	}
	const dropped = dropCodexProviderTable(raw.replace(/\r\n/g, '\n').split('\n'));
	let lines = dropTopLevelLines(dropped.lines, (l) => pats.some((re) => re.test(l)));

	/* 旧版误吞进 provider 表的用户顶层键：放回顶层，别随表一起删掉。
	 * 与顶层已有键去重，避免回滚反而写出重复键。 */
	const rescued = trimBlankEdges(dropped.rescued);
	if (rescued.length) {
		const firstTable = lines.findIndex((l) => /^\s*\[/.test(l));
		const at = firstTable === -1 ? lines.length : firstTable;
		lines = dedupeTopLevelKeys(lines.slice(0, at).concat(rescued)).concat(lines.slice(at));
	}

	lines = trimBlankEdges(lines);
	if (!lines.length) return '';
	return lines.join('\n') + eol;
}

async function writeCodex(cfg, log, client) {
	const root = codexRoot(client);
	const label = (client && client.name) || 'Codex';
	if (!fs.existsSync(root)) {
		return { ok: false, error: `未找到 ${root}，请先安装并启动一次 ${label} 再重试` };
	}
	const file = path.join(root, 'config.toml');
	const catalog = codexCatalogPath(client);
	const catalogIds = codexModelIds(cfg);
	backupOnce(file, log);
	const before = fs.existsSync(file) ? readText(file) : '';
	/* 模型目录：Codex 模型选择器读 model_catalog_json 指向的这份文件。
	 * 不写它，客户端里就不会出现我们的自定义模型（见上方 2026-10-08 取证）。
	 * 注意：空目录 {"models":[]} 会被 Codex 直接拒绝（「failed to parse
	 * model_catalog_json」→ 应用弹「Codex configuration could not be loaded」），
	 * 所以拿不到模型列表时宁可不写这个键，退回显示内置模型。 */
	const writeCatalog = catalogIds.length > 0;
	writeText(file, mergeCodexToml(before, cfg, writeCatalog ? catalog : null));

	if (writeCatalog) {
		backupOnce(catalog, log);
		const catalogBefore = fs.existsSync(catalog) ? readText(catalog) : '';
		writeText(catalog, codexCatalogJson(cfg, catalogBefore));
		log(`已写入 ${catalog}（${catalogIds.length} 个模型进入 Codex 模型选择器：${catalogIds.join('、')}）`);
	} else {
		log('提示：未获取到模型列表，已跳过 Codex 模型目录（客户端将只显示内置模型）');
	}

	const legacyChat = before.split(/\r?\n/).filter((l) => CODEX_CHAT_WIRE_API_RE.test(l)).length;
	if (legacyChat) {
		log(`已将 ${legacyChat} 处遗留的 wire_api = "chat" 迁移为 "responses"（新版 Codex 不再支持 chat，任一处都会导致客户端无法启动）`);
	}
	const model = cfg.defaultModel || (cfg.models && cfg.models[0]) || '';
	log(`已写入 ${file}（供应商 ${CODEX_PROVIDER_ID} → ${String(cfg.apiBase || '').replace(/\/+$/, '')}，默认模型 ${model}）`);

	/* 记下写入参数：回滚且没有 .bak 时按它精准摘掉 model 行、判断目录可否整个删除 */
	try {
		const applyFile = codexApplyPath(client);
		fs.mkdirSync(path.dirname(applyFile), { recursive: true });
		fs.writeFileSync(applyFile, JSON.stringify({ model, models: catalogIds, savedAt: Date.now() }));
	} catch (e) {
		log(`提示：参数记录写入失败（不影响本次配置）：${e.message}`);
	}

	log(`完成。启动 ${label} 后请求即走 CCB 中转${writeCatalog ? '，模型选择器里可选 CCB 模型' : ''}，无需再手动改任何设置。`);
	return { ok: true };
}

async function rollbackCodex(log, client) {
	const root = codexRoot(client);
	const file = path.join(root, 'config.toml');
	const catalog = codexCatalogPath(client);
	const applyFile = codexApplyPath(client);
	let saved = null;
	try {
		saved = JSON.parse(readText(applyFile));
	} catch {
		/* 没有写入参数（或已删除）：无备份时无法确定要摘哪一行 model，按无 model 处理 */
	}
	const savedIds = Array.isArray(saved && saved.models) ? saved.models.map(String) : [];

	let changed = 0;
	if (fs.existsSync(file)) {
		if (restoreBackup(file, log)) {
			changed++;
		} else {
			const before = readText(file);
			const after = stripCodexToml(before, saved && saved.model, catalog);
			if (after !== before) {
				if (!after.trim()) {
					fs.rmSync(file);
					log(`已删除 ${file}（CCB 新建的配置文件）`);
				} else {
					writeText(file, after);
					log(`已从 ${file} 移除 CCB 供应商与默认模型`);
				}
				changed++;
			}
		}
	}

	/* 模型目录：优先还原备份；无备份时只在「只剩我们的模型」时删除，否则摘掉我们的条目 */
	if (fs.existsSync(catalog)) {
		if (restoreBackup(catalog, log)) {
			changed++;
		} else {
			const before = readText(catalog);
			if (codexCatalogIsOursOnly(before, savedIds)) {
				fs.rmSync(catalog);
				log(`已删除 ${catalog}（CCB 写入的模型目录）`);
				changed++;
			} else {
				const after = codexCatalogWithout(before, savedIds);
				if (after != null && after !== before) {
					writeText(catalog, after);
					log(`已从 ${catalog} 移除 CCB 模型条目`);
					changed++;
				}
			}
		}
	}
	try { fs.rmSync(applyFile); } catch {}

	log(changed ? '回滚完成。请重启 Codex。' : '没有找到需要回滚的内容。');
	return { ok: true };
}

/* ---------- KiroCrew（走它自带的 codex harness） ---------- */
/* 参数记录单独一份：不与 Codex 桌面版的 ~/.ccb/codex-apply.json 共用，否则两边交替配置后，
 * 回滚会按另一方留下的记录去摘 model 行 / 判断模型目录该不该删。 */
const KIROCREW_CODEX_APPLY_FILE = () => path.join(HOME, '.ccb', 'kirocrew-codex-apply.json');

/** KiroCrew 不自带 Codex，供应商 / 密钥 / 模型目录一律写进 Codex 自己的配置，
 *  所以这里给 Codex 写入器传一个只带路径的假客户端，不依赖 Codex 桌面版是否安装。 */
function kiroCrewCodexClient(client) {
	return {
		name: 'KiroCrew',
		homeDir: (client && client.codexHomeDir) || '.codex',
		codexApplyFile: (client && client.codexApplyFile) || KIROCREW_CODEX_APPLY_FILE(),
	};
}

async function applyKiroCrew(cfg, log, client, detected) {
	const codexClient = kiroCrewCodexClient(client);
	/* Codex 写入器要求目录已存在（Codex 桌面版首次启动才会建）；这里我们自己建 */
	fs.mkdirSync(codexRoot(codexClient), { recursive: true });
	const codex = await writeCodex(cfg, log, codexClient);
	if (!codex || codex.ok === false) return codex;
	return writeKiroCrew(cfg, log, client, detected);
}

async function rollbackKiroCrewAll(log, client, detected) {
	const crew = await rollbackKiroCrew(log, client, detected);
	if (!crew || crew.ok === false) return crew;
	return rollbackCodex(log, kiroCrewCodexClient(client));
}

/* ---------- Devin（走它内置的 ACP 客户端子系统） ---------- */
/* 参数记录单独一份：不与 Codex 桌面版 / KiroCrew 的记录共用，否则两边交替配置后，
 * 回滚会按另一方留下的记录去摘 model 行 / 判断模型目录该不该删。 */
const DEVIN_CODEX_APPLY_FILE = () => path.join(HOME, '.ccb', 'devin-codex-apply.json');

/** Devin 只负责拉起 ACP agent，供应商 / 密钥 / 模型目录一律由 agent 自己读的
 *  ~/.codex/config.toml 决定，所以这里给 Codex 写入器传一个只带路径的假客户端，
 *  不依赖 Codex 桌面版是否安装。 */
function devinCodexClient(client) {
	return {
		name: 'Devin',
		homeDir: (client && client.codexHomeDir) || '.codex',
		codexApplyFile: (client && client.codexApplyFile) || DEVIN_CODEX_APPLY_FILE(),
	};
}

async function applyDevin(cfg, log, client, detected) {
	const codexClient = devinCodexClient(client);
	/* Codex 写入器要求目录已存在（Codex 桌面版首次启动才会建）；这里我们自己建 */
	fs.mkdirSync(codexRoot(codexClient), { recursive: true });
	const codex = await writeCodex(cfg, log, codexClient);
	if (!codex || codex.ok === false) return codex;
	try {
		return await writeDevin(cfg, log, client, detected);
	} catch (e) {
		/* 注册表没写进去就把刚写的 Codex 配置还原，免得留下「一半配置」 */
		log(`Devin 本地 ACP 注册表写入失败，正在回滚刚写入的 Codex 配置：${e.message}`);
		try { await rollbackCodex(log, codexClient); } catch {}
		return { ok: false, error: e.message };
	}
}

async function rollbackDevinAll(log, client, detected) {
	const registry = await rollbackDevin(log, client, detected);
	if (!registry || registry.ok === false) return registry;
	return rollbackCodex(log, devinCodexClient(client));
}

/* ---------- 回滚 ---------- */
/** 回滚单个配置目录的 models.json / settings.json（WorkBuddy 与 CodeBuddy 共用） */
function modelsJsonIsCcbOnly(file) {
	try {
		const data = JSON.parse(readText(file));
		const models = Array.isArray(data) ? data : data && Array.isArray(data.models) ? data.models : [];
		return models.length > 0 && models.every((m) => m && m.vendor === 'CCB');
	} catch {
		/* 解析失败按「含其他内容」处理，不删除 */
		return false;
	}
}

function rollbackModelsJsonDir(dir, log) {
	let changed = 0;
	const file = path.join(dir, 'models.json');
	const bak = file + '.bak';
	const hadBak = fs.existsSync(bak);
	if (hadBak) {
		fs.copyFileSync(bak, file);
		log(`已恢复 ${file}`);
		changed++;
	}
	if (fs.existsSync(file) && modelsJsonIsCcbOnly(file)) {
		/* 备份里也只有 CCB 内容 → 该文件本就是我们新建的，直接删除并清掉备份 */
		fs.rmSync(file);
		if (hadBak) fs.rmSync(bak);
		log(`已删除 ${file}（CCB 新建的配置文件）`);
		changed++;
	} else if (fs.existsSync(file) && !hadBak) {
		log(`跳过 ${file}：包含非 CCB 模型且没有备份，未做修改`);
	}

	/* settings.json（默认模型所在）：优先还原备份；
	 * 无备份且内容只剩 model 一个字段，说明是我们新建的（backupOnce 只对已存在文件备份），删除 */
	const settingsFile = path.join(dir, 'settings.json');
	if (restoreBackup(settingsFile, log)) {
		changed++;
	} else if (fs.existsSync(settingsFile)) {
		try {
			const d = JSON.parse(readText(settingsFile));
			if (d && typeof d === 'object' && !Array.isArray(d) && Object.keys(d).length === 1 && 'model' in d) {
				fs.rmSync(settingsFile);
				log(`已删除 ${settingsFile}（CCB 新建的配置文件）`);
				changed++;
			}
		} catch {
			/* 解析失败则不动它 */
		}
	}
	return changed;
}

async function rollbackWorkBuddy(log, client, detected) {
	let changed = 0;
	const dirs = (client && client.configDirs) || [];
	for (const dir of dirs) {
		changed += rollbackModelsJsonDir(dir, log);
	}

	/* 界面默认模型存在客户端自己的 localStorage 里，不还原的话回滚后界面还指着一个
	 * 已经不存在的 CCB 模型。快照在写入时留下（见 saveGuiChoice），照它还原。 */
	const snapshotName = GUI_SNAPSHOT_FILES.workbuddy;
	const entries = [];
	const snapshots = [];
	for (const dir of dirs) {
		const file = path.join(dir, snapshotName);
		if (!fs.existsSync(file)) continue;
		snapshots.push(file);
		try {
			const d = JSON.parse(readText(file));
			if (d && Array.isArray(d.entries)) entries.push(...d.entries);
		} catch {
			log(`警告：${snapshotName} 解析失败，界面默认模型未还原`);
		}
	}
	if (entries.length) {
		const exe = findLaunchExe(client, detected);
		if (!exe) {
			log('未找到程序位置，界面默认模型未还原。请点「详情」手动选择路径后重新回滚。');
		} else {
			/* restore 同样以调试端口拉起客户端，异常时也必须保证关掉（try/finally） */
			let r;
			try {
				r = await restoreWorkBuddyModel({ exePath: exe, entries, label: client.name, log });
			} finally {
				await closeDebugInstance(client, log);
			}
			if (r.ok) {
				changed++;
				for (const f of snapshots) {
					try { fs.rmSync(f); } catch {}
				}
			} else {
				/* 快照留着，用户修好问题（比如手动选路径）后再点一次回滚还能还原 */
				log(r.error);
			}
		}
	}

	log(changed ? '回滚完成。请重启 WorkBuddy。' : '没有找到需要回滚的内容。');
	return { ok: true };
}

function rollbackCodeBuddy(log, client) {
	let changed = 0;
	for (const dir of (client && client.configDirs) || []) {
		changed += rollbackModelsJsonDir(dir, log);
	}
	for (const dir of (client && client.appDirs) || []) {
		const appData = path.join(APPDATA, dir);
		/* 各工作区库：从首次写入前的备份还原（连同 WAL/SHM） */
		for (const file of codebuddyWorkspaceDbs(appData)) {
			if (restoreSqlite(file, log)) changed++;
		}
		/* 旧版曾把选中模型错写进全局库，一并尝试还原（通常无备份，no-op） */
		if (restoreBackup(vscdb.stateDbPath(appData), log)) changed++;
	}
	log(changed ? '回滚完成。请重启 CodeBuddy。' : '没有找到需要回滚的内容。');
	return { ok: true };
}

/* ---------- 旧版遗留：Kiro 环境变量清理 ----------
 * 1.0.0 版曾用 setx 把 ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN / ANTHROPIC_MODEL
 * 写进 HKCU\Environment，但 Kiro 从不读它们（取证见 clients.js「已下架」），属无效配置；
 * 而 ANTHROPIC_BASE_URL 是全局变量，会连带影响本机其它 Anthropic 兼容工具，
 * 所以 Kiro 下架后仍保留这个显式清理入口（改由「高级设置」提供）。
 */
const LEGACY_KIRO_ENV = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL'];

function cleanupLegacyKiroEnv(log) {
	let removed = 0;
	for (const name of LEGACY_KIRO_ENV) {
		if (regQueryUserEnv(name) === null) continue;
		const r = spawnSync('reg', ['delete', 'HKCU\\Environment', '/v', name, '/f'], {
			encoding: 'utf8', timeout: 10000, windowsHide: true,
		});
		if (r.status === 0) {
			log(`已删除环境变量 ${name}`);
			removed++;
		} else {
			log(`失败：删除环境变量 ${name} 出错`);
		}
	}
	log(removed ? '清理完成。请注销重登或重启后生效。' : '当前没有旧版写入的环境变量。');
	return { ok: true };
}

/* ---------- OpenCode 桌面版（全局 JSON / JSONC） ---------- */
const OPENCODE_FILENAMES = ['opencode.json', 'opencode.jsonc'];
const OPENCODE_NATIVE_PACKAGE = '@opencode/ai/providers/openai-compatible';
const OPENCODE_LEGACY_PACKAGE = '@ai-sdk/openai-compatible';

function openCodeDir(client) {
	return process.env.OPENCODE_CONFIG_DIR || path.join(HOME, (client && client.homeDir) || '.config/opencode');
}

function openCodeIsObject(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readOpenCodeLayer(file) {
	if (!fs.existsSync(file)) return { file, exists: false, text: '', data: {} };
	const text = readText(file);
	const errors = [];
	const data = parseJsoncDocument(text, errors, { allowTrailingComma: true, disallowComments: false });
	if (errors.length || !openCodeIsObject(data)) {
		throw new Error(`${path.basename(file)} 不是有效的 JSON/JSONC 对象，已停止写入`);
	}
	return { file, exists: true, text, data };
}

function openCodeLayers(client) {
	return OPENCODE_FILENAMES.map((name) => readOpenCodeLayer(path.join(openCodeDir(client), name)));
}

function openCodeDefinitions(layers) {
	const found = [];
	for (const layer of layers) {
		for (const container of ['provider', 'providers']) {
			const providers = layer.data[container];
			if (providers === undefined) continue;
			if (!openCodeIsObject(providers)) {
				throw new Error(`${path.basename(layer.file)} 的 ${container} 必须是对象`);
			}
			if (!Object.prototype.hasOwnProperty.call(providers, 'codeb')) continue;
			if (!openCodeIsObject(providers.codeb)) {
				throw new Error(`${path.basename(layer.file)} 的 ${container}.codeb 必须是对象`);
			}
			found.push({ layer, container, entry: providers.codeb });
		}
	}
	return found;
}

function openCodeFormat(text) {
	const eol = text.includes('\r\n') ? '\r\n' : '\n';
	const indent = /(?:^|\n)( +)\S/.exec(text);
	return {
		formattingOptions: {
			insertSpaces: !/(?:^|\n)\t+\S/.test(text),
			tabSize: indent ? Math.min(indent[1].length, 8) : 2,
			eol,
		},
	};
}

function editOpenCode(text, propertyPath, value, format) {
	return applyEdits(text, modifyJsonc(text, propertyPath, value, format));
}

function openCodeModelMap(models) {
	return Object.fromEntries(models.map((id) => [id, { name: id }]));
}

function updateOpenCodeProvider(layer, container, entry, cfg) {
	const legacy = container === 'provider';
	const packageKey = legacy ? 'npm' : 'package';
	const packageName = legacy ? OPENCODE_LEGACY_PACKAGE : OPENCODE_NATIVE_PACKAGE;
	const settingsKey = legacy ? 'options' : 'settings';
	const basePath = [container, 'codeb'];
	const format = openCodeFormat(layer.text);
	let text = layer.text;
	if (entry[packageKey] !== packageName) {
		text = editOpenCode(text, [...basePath, packageKey], packageName, format);
	}
	if (typeof entry.name !== 'string' || !entry.name) {
		text = editOpenCode(text, [...basePath, 'name'], CCB_LABEL, format);
	}
	const settings = entry[settingsKey];
	const baseURL = cfg.apiBase.replace(/\/+$/, '');
	if (settings === undefined) {
		text = editOpenCode(text, [...basePath, settingsKey], { baseURL, apiKey: cfg.apiKey }, format);
	} else {
		if (!openCodeIsObject(settings)) {
			throw new Error(`${path.basename(layer.file)} 的 ${container}.codeb.${settingsKey} 必须是对象`);
		}
		if (settings.baseURL !== baseURL) {
			text = editOpenCode(text, [...basePath, settingsKey, 'baseURL'], baseURL, format);
		}
		if (settings.apiKey !== cfg.apiKey) {
			text = editOpenCode(text, [...basePath, settingsKey, 'apiKey'], cfg.apiKey, format);
		}
	}
	if (entry.models === undefined) {
		text = editOpenCode(text, [...basePath, 'models'], openCodeModelMap(cfg.models), format);
	} else {
		if (!openCodeIsObject(entry.models)) {
			throw new Error(`${path.basename(layer.file)} 的 ${container}.codeb.models 必须是对象`);
		}
		for (const id of Object.keys(entry.models)) {
			if (!cfg.models.includes(id)) {
				text = editOpenCode(text, [...basePath, 'models', id], undefined, format);
			}
		}
		for (const id of cfg.models) {
			if (!openCodeIsObject(entry.models[id])) {
				text = editOpenCode(text, [...basePath, 'models', id], { name: id }, format);
			}
		}
	}
	return text;
}

function writeOpenCode(cfg, log, client) {
	const touched = [];
	try {
		const defaultModel = pickDefaultModel(cfg);
		if (!defaultModel) throw new Error('没有可写入 OpenCode 的模型');
		const layers = openCodeLayers(client);
		const definitions = openCodeDefinitions(layers);
		if (definitions.length > 1) {
			throw new Error('检测到多个 provider/providers 中的 codeb 定义；请先手动合并，避免 OpenCode 供应商冲突');
		}
		const modelLayer = [...layers].reverse().find((layer) => layer.exists) || layers[0];
		const target = definitions[0] || { layer: modelLayer, container: 'providers', entry: null };
		const texts = new Map(layers.map((layer) => [layer.file, layer.text]));
		let providerText;
		if (target.entry) {
			providerText = updateOpenCodeProvider(target.layer, target.container, target.entry, cfg);
		} else {
			const provider = {
				name: CCB_LABEL,
				package: OPENCODE_NATIVE_PACKAGE,
				settings: { baseURL: cfg.apiBase.replace(/\/+$/, ''), apiKey: cfg.apiKey },
				models: openCodeModelMap(cfg.models),
			};
			providerText = editOpenCode(
				target.layer.text, ['providers', 'codeb'], provider, openCodeFormat(target.layer.text)
			);
		}
		texts.set(target.layer.file, providerText);
		const modelText = editOpenCode(
			texts.get(modelLayer.file), ['model'], `codeb/${defaultModel}`, openCodeFormat(modelLayer.text)
		);
		texts.set(modelLayer.file, modelText);
		const plans = layers
			.filter((layer) => texts.get(layer.file) !== layer.text)
			.map((layer) => ({ ...layer, next: texts.get(layer.file) }));
		if (!plans.length) {
			log('OpenCode 配置已经是最新状态。');
			return { ok: true };
		}
		for (const plan of plans) {
			if (plan.exists) backupOnce(plan.file, log);
		}
		try {
			for (const plan of plans) {
				fs.mkdirSync(path.dirname(plan.file), { recursive: true });
				touched.push(plan);
				writeText(plan.file, plan.next);
			}
		} catch (error) {
			for (const plan of touched.reverse()) {
				try {
					if (plan.exists) writeText(plan.file, plan.text);
					else fs.rmSync(plan.file, { force: true });
				} catch (restoreError) {
					log(`恢复 ${path.basename(plan.file)} 失败：${restoreError.message}`);
				}
			}
			throw error;
		}
		log(`已写入 OpenCode 的 codeb 供应商、${cfg.models.length} 个模型和默认模型 ${defaultModel}。`);
		log('OpenCode 桌面版与 CLI 共用此全局配置；项目级或会话级模型选择可能覆盖默认模型。');
		return { ok: true };
	} catch (error) {
		log(`OpenCode 配置失败：${error.message}`);
		return { ok: false, error: error.message };
	}
}

function cleanOpenCodeWithoutBackup(layer) {
	const format = openCodeFormat(layer.text);
	let text = layer.text;
	for (const container of ['provider', 'providers']) {
		const providers = layer.data[container];
		if (!openCodeIsObject(providers) || !Object.prototype.hasOwnProperty.call(providers, 'codeb')) continue;
		text = editOpenCode(text, [container, 'codeb'], undefined, format);
		if (Object.keys(providers).length === 1) {
			text = editOpenCode(text, [container], undefined, format);
		}
	}
	if (typeof layer.data.model === 'string' && layer.data.model.startsWith('codeb/')) {
		text = editOpenCode(text, ['model'], undefined, format);
	}
	const freshNative = Object.keys(layer.data).length === 2
		&& openCodeIsObject(layer.data.providers)
		&& Object.keys(layer.data.providers).length === 1
		&& Object.prototype.hasOwnProperty.call(layer.data.providers, 'codeb')
		&& typeof layer.data.model === 'string'
		&& layer.data.model.startsWith('codeb/');
	return { text, remove: freshNative };
}

function rollbackOpenCode(log, client) {
	let changed = 0;
	try {
		for (const name of OPENCODE_FILENAMES) {
			const file = path.join(openCodeDir(client), name);
			if (restoreBackup(file, log)) {
				changed++;
				continue;
			}
			if (!fs.existsSync(file)) continue;
			const layer = readOpenCodeLayer(file);
			const cleaned = cleanOpenCodeWithoutBackup(layer);
			if (cleaned.remove) {
				fs.rmSync(file);
				changed++;
				log(`已删除 ${name}`);
			} else if (cleaned.text !== layer.text) {
				writeText(file, cleaned.text);
				changed++;
				log(`已清理 ${name} 中的 CCB 配置`);
			}
		}
		log(changed ? 'OpenCode 配置已回滚。' : '没有找到需要回滚的 OpenCode 配置。');
		return { ok: true };
	} catch (error) {
		log(`OpenCode 回滚失败：${error.message}`);
		return { ok: false, error: error.message };
	}
}

/* ---------- Claude Code 桌面版（Claude Desktop 的 Code 标签页） ----------
 * 桌面端不读 ~/.claude/settings.json 的 ANTHROPIC_*；HKCU 用户策略只合并
 * 本通道的八个值，其它策略保持原样。 */
const CLAUDE_POLICY_NAMES = [
	'inferenceProvider',
	'inferenceCredentialKind',
	'inferenceGatewayBaseUrl',
	'inferenceGatewayApiKey',
	'inferenceGatewayAuthScheme',
	'inferenceModels',
	'modelDiscoveryEnabled',
	'alwaysStartWithDefaultModel',
];
const CLAUDE_BACKUP_ENCRYPTION = 'safeStorage.v1';
let claudeCodeSafeStorage = null;
let claudeCodeProxy = claudeProxyManager;

function setClaudeCodeSafeStorage(adapter) {
	claudeCodeSafeStorage = adapter || null;
}

function setClaudeCodeProxy(adapter) {
	claudeCodeProxy = adapter || claudeProxyManager;
}

function claudeSafeStorage() {
	const storage = claudeCodeSafeStorage || require('electron').safeStorage;
	if (!storage || !storage.isEncryptionAvailable()) {
		throw new Error('Claude 策略备份需要 Windows 当前用户安全存储，但当前不可用');
	}
	return storage;
}

function claudeRegError(result, fallback) {
	const detail = (result.error && result.error.message) || (result.stderr && result.stderr.trim());
	return new Error(detail ? `${fallback}：${detail}` : fallback);
}

function claudeRegRead(root) {
	const r = spawnSync('reg', ['query', root], { encoding: 'utf8', timeout: 8000, windowsHide: true });
	if (r.error) throw claudeRegError(r, '读取 Claude 策略失败');
	if (r.status === 1) return null;
	if (r.status !== 0) throw claudeRegError(r, '读取 Claude 策略失败');
	const values = {};
	for (const line of (r.stdout || '').split(/\r?\n/)) {
		const m = /^\s*(.+?)\s+(REG_[A-Z_]+)(?:\s+(.*))?$/.exec(line);
		if (m) values[m[1]] = { type: m[2], data: m[3] || '' };
	}
	return values;
}

function claudeRegWrite(root, name, value) {
	const match = /^(HKCU|HKLM)\\(.+)$/.exec(root);
	const type = { REG_SZ: 'String', REG_EXPAND_SZ: 'ExpandString', REG_DWORD: 'DWord' }[value.type];
	if (!match || !type) throw new Error(`不支持的 Claude 策略写入格式：${name}`);
	const hive = match[1] === 'HKCU' ? 'HKEY_CURRENT_USER' : 'HKEY_LOCAL_MACHINE';
	const script = `$ErrorActionPreference = 'Stop'
$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
$keyPath = 'Registry::' + $payload.root
if (-not (Test-Path -LiteralPath $keyPath)) { New-Item -Path $keyPath -Force | Out-Null }
Set-ItemProperty -LiteralPath $keyPath -Name $payload.name -Type $payload.type -Value $payload.data`;
	const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
		input: JSON.stringify({ root: `${hive}\\${match[2]}`, name, type, data: String(value.data) }),
		encoding: 'utf8', timeout: 8000, windowsHide: true,
	});
	if (r.error || r.status !== 0) throw claudeRegError(r, `写入 Claude 策略 ${name} 失败`);
}

function claudeRegDelete(root, name) {
	const r = spawnSync('reg', ['delete', root, '/v', name, '/f'], {
		encoding: 'utf8', timeout: 8000, windowsHide: true,
	});
	if (r.error || r.status !== 0) throw claudeRegError(r, `删除 Claude 策略 ${name} 失败`);
}

function claudeRegRemove(root) {
	const r = spawnSync('reg', ['delete', root, '/f'], {
		encoding: 'utf8', timeout: 8000, windowsHide: true,
	});
	if (r.error || r.status !== 0) throw claudeRegError(r, '清理空 Claude 策略项失败');
}

const systemClaudeCodeRegistry = {
	read: claudeRegRead,
	write: claudeRegWrite,
	delete: claudeRegDelete,
	remove: claudeRegRemove,
};
let claudeCodeRegistry = systemClaudeCodeRegistry;
function setClaudeCodeRegistry(adapter) {
	claudeCodeRegistry = adapter || systemClaudeCodeRegistry;
}

function readClaudeBackup(file, policyKey) {
	if (!fs.existsSync(file)) return null;
	const data = JSON.parse(readText(file));
	if (!data || data.version !== 2 || data.policyKey !== policyKey
		|| typeof data.keyExisted !== 'boolean' || !data.values || Array.isArray(data.values)) {
		throw new Error('Claude 策略备份格式无效');
	}
	for (const name of CLAUDE_POLICY_NAMES) {
		/* 1.0.38 及更早版本的备份没有两个布尔策略，缺失等同于原值不存在。 */
		const value = data.values[name] ?? null;
		data.values[name] = value;
		if (value !== null && (!value || typeof value.type !== 'string' || typeof value.data !== 'string')) {
			throw new Error('Claude 策略备份内容无效');
		}
		if (!value) continue;
		if (name === 'inferenceGatewayApiKey') {
			if (value.encryption !== CLAUDE_BACKUP_ENCRYPTION) throw new Error('Claude 策略备份中的原 API Key 未加密');
			value.data = claudeSafeStorage().decryptString(Buffer.from(value.data, 'base64'));
			delete value.encryption;
		} else if (value.encryption !== undefined) {
			throw new Error('Claude 策略备份内容无效');
		}
	}
	return data;
}

function snapshotClaudeValues(policyKey, current) {
	const values = {};
	for (const name of CLAUDE_POLICY_NAMES) values[name] = current && current[name] ? { ...current[name] } : null;
	return { version: 2, policyKey, keyExisted: current !== null, values };
}

function createClaudeBackup(file, policyKey, current) {
	const existing = readClaudeBackup(file, policyKey);
	if (existing) return existing;
	const snapshot = snapshotClaudeValues(policyKey, current);
	const stored = JSON.parse(JSON.stringify(snapshot));
	const apiKey = stored.values.inferenceGatewayApiKey;
	if (apiKey) {
		apiKey.data = claudeSafeStorage().encryptString(apiKey.data).toString('base64');
		apiKey.encryption = CLAUDE_BACKUP_ENCRYPTION;
	}
	fs.mkdirSync(path.dirname(file), { recursive: true });
	writeText(file, JSON.stringify(stored, null, 2) + '\n');
	return snapshot;
}

function restoreClaudeSnapshot(registry, snapshot) {
	const errors = [];
	let current;
	try {
		current = registry.read(snapshot.policyKey);
	} catch (error) {
		return [error.message];
	}
	for (const name of CLAUDE_POLICY_NAMES) {
		try {
			const value = snapshot.values[name];
			if (value) registry.write(snapshot.policyKey, name, value);
			else if (current && Object.hasOwn(current, name)) registry.delete(snapshot.policyKey, name);
		} catch (error) {
			errors.push(error.message);
		}
	}
	if (!snapshot.keyExisted) {
		try {
			const current = registry.read(snapshot.policyKey);
			if (current && Object.keys(current).length === 0) registry.remove(snapshot.policyKey);
		} catch (error) {
			errors.push(error.message);
		}
	}
	return errors;
}

async function writeClaudeCode(cfg, log, client) {
	const defaultModel = pickDefaultModel(cfg);
	if (!defaultModel) throw new Error('没有可写入 Claude Code 的模型');
	const base = String(cfg.anthropicBase || '').trim().replace(/\/+$/, '').replace(/\/v1$/i, '').replace(/\/+$/, '');
	if (!base) throw new Error('缺少 Anthropic 服务地址');
	const policyKey = client.policyKey;
	const backupFile = client.policyBackupFile;
	const registry = claudeCodeRegistry;
	const managed = registry.read(client.managedPolicyKey);
	if (managed && Object.keys(managed).length) {
		throw new Error('检测到 HKLM 机器级 Claude 管理策略，用户级配置不会生效；请先由管理员调整策略');
	}
	const current = registry.read(policyKey);
	const attemptSnapshot = snapshotClaudeValues(policyKey, current);
	createClaudeBackup(backupFile, policyKey, current);
	const models = [...new Set([defaultModel, ...cfg.models.filter((id) => id !== defaultModel)])];
	let proxySession = null;
	let registryAttempted = false;
	try {
		proxySession = await claudeCodeProxy.begin({ upstream: base, models, defaultModel });
		const next = {
			inferenceProvider: { type: 'REG_SZ', data: 'gateway' },
			inferenceCredentialKind: { type: 'REG_SZ', data: 'static' },
			inferenceGatewayBaseUrl: { type: 'REG_SZ', data: proxySession.baseUrl },
			inferenceGatewayApiKey: { type: 'REG_SZ', data: cfg.apiKey },
			inferenceGatewayAuthScheme: { type: 'REG_SZ', data: 'bearer' },
			modelDiscoveryEnabled: { type: 'REG_DWORD', data: '1' },
			alwaysStartWithDefaultModel: { type: 'REG_DWORD', data: '1' },
		};
		registryAttempted = true;
		for (const name of CLAUDE_POLICY_NAMES) {
			if (name === 'inferenceModels') {
				if (current && Object.hasOwn(current, name)) registry.delete(policyKey, name);
			} else {
				registry.write(policyKey, name, next[name]);
			}
		}
		proxySession.commit();
	} catch (error) {
		if (proxySession) proxySession.rollback();
		const rollbackErrors = registryAttempted ? restoreClaudeSnapshot(registry, attemptSnapshot) : [];
		throw new Error(`${error.message}；${rollbackErrors.length ? `原策略恢复失败：${rollbackErrors.join('；')}` : '已恢复原策略'}`);
	}
	log(`已备份 Claude 用户级策略到 ${path.basename(backupFile)}`);
	log(`已通过本地 CCB 目录配置 ${models.length} 个模型，默认模型：${defaultModel}`);
	log('已配置 Anthropic Messages 网关（Bearer，Windows 用户托管策略）；Claude Desktop 完全重启后生效。');
	return { ok: true };
}

async function rollbackClaudeCode(log, client) {
	const snapshot = readClaudeBackup(client.policyBackupFile, client.policyKey);
	if (!snapshot) {
		log('没有找到需要回滚的 Claude Code 策略备份。');
		return { ok: true };
	}
	const errors = restoreClaudeSnapshot(claudeCodeRegistry, snapshot);
	if (errors.length) throw new Error(errors.join('；'));
	await claudeCodeProxy.stop();
	log('Claude Code 用户级策略已按原始类型和值回滚，本地 CCB 代理已停止。');
	return { ok: true };
}

/* ---------- 分发 ----------
 * needsClosed：该客户端配置存在 SQLite 数据库中，写入前必须完全退出。
 *   运行中的客户端会在退出时用内存状态回写，覆盖我们的修改；并发写还有损坏风险。
 *   需关闭的进程名取自 clients.js 的 exeNames（同一份清单，避免两处维护）。
 *   WorkBuddy 同样必须关闭：它是托盘应用，主进程持有 models.json 的内存副本，
 *   运行中写入会在其后续落盘时被覆盖（实测会把自己的空数组写回去，CCB 模型全丢）。
 */
const WRITERS = {
	workbuddy: { apply: writeWorkBuddy, rollback: rollbackWorkBuddy, needsClosed: true },
	codebuddy: { apply: writeCodeBuddy, rollback: rollbackCodeBuddy, needsClosed: true },
	traeui: { apply: writeTraeUi, rollback: rollbackTraeUi },
	cursor: { apply: writeCursor, rollback: rollbackCursor, needsClosed: true },
	qoder: { apply: writeQoder, rollback: rollbackQoder, needsClosed: true },
	qoderappcn: { apply: writeQoderAppCn, rollback: rollbackQoderAppCn, needsClosed: true },
	qoderwork: { apply: writeQoderWork, rollback: rollbackQoderWork, needsClosed: true },
	qwenwork: { apply: writeQwenWork, rollback: rollbackQwenWork, needsClosed: true },
	autoclaw: { apply: writeAutoClaw, rollback: rollbackAutoClaw, needsClosed: true },
	autoclaw2: { apply: writeAutoClaw2, rollback: rollbackAutoClaw2, needsClosed: true },
	easyclaw: { apply: writeEasyClaw, rollback: rollbackEasyClaw, needsClosed: true },
	teleagent: { apply: writeTeleAgent, rollback: rollbackTeleAgent },
	ima: { apply: writeIma, rollback: rollbackIma },
	kimi: { apply: writeKimi, rollback: rollbackKimi, needsClosed: true },
	cline: { apply: writeCline, rollback: rollbackCline, needsClosed: true },
	opencode: { apply: writeOpenCode, rollback: rollbackOpenCode },
	claudecode: { apply: writeClaudeCode, rollback: rollbackClaudeCode, needsClosed: true },
	marvis: { apply: writeMarvis, rollback: rollbackMarvis },
	lobsterai: { apply: writeLobsterAi, rollback: rollbackLobsterAi, needsClosed: true },
	aionclaw: { apply: writeAionClaw, rollback: rollbackAionClaw, needsClosed: true },
	zcode: { apply: writeZCode, rollback: rollbackZCode, needsClosed: true },
	codex: { apply: writeCodex, rollback: rollbackCodex, needsClosed: true },
	jimeng: { apply: writeJimeng, rollback: rollbackJimeng, needsClosed: true },
	loomy: { apply: writeLoomy, rollback: rollbackLoomy, needsClosed: true },
	dsh: { apply: writeDsh, rollback: rollbackDsh, needsClosed: true },
	perplexity: { apply: writePerplexity, rollback: rollbackPerplexity, needsClosed: true },
	kirocrew: { apply: applyKiroCrew, rollback: rollbackKiroCrewAll, needsClosed: true },
	devin: { apply: applyDevin, rollback: rollbackDevinAll, needsClosed: true },
};

/** 返回需要先关闭的进程名列表（空数组表示无需关闭） */
function guardProcesses(entry, client) {
	if (!entry.needsClosed) return [];
	return client.exeNames || [];
}

/**
 * 写入前把目标客户端关干净。
 *
 * 托盘类应用（WorkBuddy）关掉窗口只是收进托盘，进程仍在跑并持有配置，必须强制结束整棵
 * 进程树。一键配置的语义是「配置并启动」，客户端本来就要重启，所以这里直接自动关闭，
 * 不再让用户手动退出后「再点一次」。
 * @returns {string|null} 关闭失败时的错误信息
 */
async function closeBeforeWrite(client, running, log) {
	log(`检测到 ${running.join('、')} 正在运行，正在自动关闭以便安全写入（若客户端里有未保存的编辑，请先保存；等待正常关闭超时后将强制结束进程）…`);
	const { stopped, unknown } = await stopClient(client);
	if (unknown) {
		const msg = `暂时无法确认 ${client.name} 的进程状态，未关闭客户端，请稍后重试`;
		log(msg);
		return msg;
	}
	if (!stopped) {
		const msg = `请先完全退出 ${client.name}（检测到 ${running.join('、')} 正在运行），再点一次一键配置`;
		log(msg);
		return msg;
	}
	log(`已关闭 ${client.name}，继续写入配置。`);
	return null;
}

/**
 * 写入 / 回滚前的进程守卫。
 * @returns {{ error: string|null, closed: boolean }} error 非空时调用方须直接失败返回
 */
async function guardBeforeWrite(entry, client, log) {
	if (!guardProcesses(entry, client).length) return { error: null, closed: false };
	const state = clientProcessState(client);
	if (state.status === 'unknown') {
		const msg = `暂时无法确认 ${client.name} 的进程状态，为避免写坏正在运行的客户端，本次未做任何修改，请稍后重试`;
		log(msg);
		return { error: msg, closed: false };
	}
	if (state.status !== 'running') return { error: null, closed: false };
	const err = await closeBeforeWrite(client, state.names, log);
	return { error: err, closed: !err };
}

async function applyConfig(clientId, cfg, detected) {
	const client = getClient(clientId);
	if (!client) return { ok: false, error: '未知客户端' };
	const entry = client.writer ? WRITERS[client.writer] : null;
	if (!entry) return { ok: false, error: '该客户端暂不支持自动写入' };
	if (!cfg.apiKey) return { ok: false, error: '缺少 API Key' };
	if (!cfg.models || !cfg.models.length) return { ok: false, error: '请至少选择一个模型' };

	const logLines = [];
	const log = (msg) => logLines.push(msg);

	/* 运行中先自动关闭，再写入 */
	const guard = await guardBeforeWrite(entry, client, log);
	if (guard.error) return { ok: false, error: guard.error, log: logLines, closed: false };

	try {
		const result = await entry.apply(cfg, log, client, detected);
		return { ...result, log: logLines, closed: guard.closed };
	} catch (e) {
		logLines.push(`错误：${e.message}`);
		return { ok: false, error: e.message, log: logLines, closed: guard.closed };
	}
}

async function rollbackConfig(clientId, detected) {
	const client = getClient(clientId);
	const entry = client && client.writer ? WRITERS[client.writer] : null;
	if (!entry) return { ok: false, error: '该客户端暂不支持回滚' };
	const logLines = [];
	const log = (msg) => logLines.push(msg);
	const guard = await guardBeforeWrite(entry, client, log);
	if (guard.error) return { ok: false, error: guard.error, log: logLines, closed: false };
	try {
		const result = await entry.rollback(log, client, detected);
		return { ...result, log: logLines, closed: guard.closed };
	} catch (e) {
		logLines.push(`错误：${e.message}`);
		return { ok: false, error: e.message, log: logLines, closed: guard.closed };
	}
}

module.exports = {
	applyConfig,
	rollbackConfig,
	cleanupLegacyKiroEnv,
	pickDefaultModel,
	writeQoderSettingsModels,
	qoderWorkRow,
	qoderEncrypt,
	qoderDecrypt,
	writeCursorForDir,
	rollbackCursorForDir,
	writeCursorProxySettings,
   rollbackCursorProxySettings,
   isCursorProxyActive,
	writeQoderCnProxySettings,
	rollbackQoderCnProxySettings,
	qoderCnUserSettingsPath,
	isQoderProxyActive,
	writeQoderCnVscdbModels,
	rollbackQoderCnVscdbModels,
	reapplyQoderCn,
	hasQoderCnModels,
	parseJsonc,
	CURSOR_PROXY_DEFAULT_PORT,
	saveGuiChoice,
	accountUidsUnder,
	mergeCodexToml,
	stripCodexToml,
	codexCatalogJson,
	codexCatalogWithout,
	codexCatalogIsOursOnly,
	setKimiSafeStorage,
	setMarvisSafeStorage,
	setMarvisSessionFactory,
	setAutoClaw2SafeStorage,
	setImaSafeStorage,
	setImaUiRunner,
	setClaudeCodeRegistry,
	setClaudeCodeSafeStorage,
	setClaudeCodeProxy,
};
