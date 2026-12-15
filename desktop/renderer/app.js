'use strict';

/* === CCB 模型选择规则开始（与 desktop/renderer/app.js 逐字一致，renderer-models-refresh.test.js 校验） ===
/* CCB 收录中转站全部服务商的最新型号，覆盖文本 / 图像 / 视频 / 音频全部类型：
 * 同类型只留最新型号（glm-5.3 与 glm-5.4 只留 glm-5.4），不同类型各留各的
 * （MiniMax-M4 文本与 MiniMax-H3 视频都留）。
 * 做法：把模型 id 拆成「系列名 + 版本号 + 日期戳」，按「模态 + 系列名」分组，
 * 每组只留版本号最大的（版本号相同再比日期戳，完全相同则都留）。
 * 系列名保留体积档（405b / a17b），所以同代不同参数规模的模型不会被当成同一个类型。
 * 取完最新后再过一遍排除清单（老系列 / 重复变体 / 动作端点 / 单价单位填错），最终目录约 64 个。 */
function parseModelId(id) {
	const tokens = String(id || '').toLowerCase().split(/[-_.\s]+/).filter(Boolean);
	const family = [];
	const version = [];
	const date = [];
	let inDate = false;
	const pushNumber = (raw) => {
		const parts = String(raw).split('.').map(Number);
		if (inDate) {
			date.push(...parts);
			return;
		}
		const digits = String(raw).replace('.', '');
		const isDate =
			/^\d{6}$/.test(digits) ||
			/^\d{8}$/.test(digits) ||
			(parts.length === 1 && parts[0] >= 1900 && parts[0] <= 2100);
		if (isDate) {
			inDate = true;
			date.push(...parts);
			return;
		}
		version.push(...parts);
	};
	for (const token of tokens) {
		if (/^\d+$/.test(token) || /^\d+\.\d+$/.test(token)) {
			pushNumber(token);
			continue;
		}
		if (/^v\d+(?:\.\d+)?$/.test(token)) {
			pushNumber(token.slice(1));
			continue;
		}
		if (/^[a-z]?\d+(?:\.\d+)?b$/.test(token)) {
			family.push(token);
			continue;
		}
		(token.match(/\d+(?:\.\d+)?/g) || []).forEach(pushNumber);
		const letters = token.replace(/\d+(?:\.\d+)?/g, '').replace(/[^a-z]/g, '');
		if (letters) family.push(letters);
	}
	return { family: family.join('-'), version, date };
}

function compareNumbers(a, b) {
	const max = Math.max(a.length, b.length);
	for (let i = 0; i < max; i++) {
		const x = a[i] ?? 0;
		const y = b[i] ?? 0;
		if (x !== y) return x > y ? 1 : -1;
	}
	return 0;
}

function compareModelId(a, b) {
	const byVersion = compareNumbers(a.version, b.version);
	return byVersion !== 0 ? byVersion : compareNumbers(a.date, b.date);
}

function selectLatestModels(models) {
	const groups = new Map();
	for (const model of Array.isArray(models) ? models : []) {
		if (!model || !model.id) continue;
		const parsed = parseModelId(model.id);
		const key = `${model.modality || 'text'}::${parsed.family}`;
		if (!groups.has(key)) groups.set(key, []);
		groups.get(key).push({ model, parsed });
	}
	const selected = [];
	for (const items of groups.values()) {
		let best = items[0];
		for (const item of items) {
			if (compareModelId(item.parsed, best.parsed) > 0) best = item;
		}
		for (const item of items) {
			if (compareModelId(item.parsed, best.parsed) === 0) selected.push(item.model);
		}
	}
	return selected;
}

/* 排除清单：老系列、同厂商重复变体、动作型端点，以及中转站把「每百万 token」价格
 * 填进 unit=token 的条目（会显示成天价）。排除在「取最新」之后执行，被排除的系列整体
 * 不进目录；中转站上新模型仍会自动收录，不需要再维护白名单。 */
const EXCLUDED_MODEL_IDS = new Set([
	/* 文本：老系列 / 上一代 / 同厂商开源尺寸 / 非 API 型号 */
	'llama-2-7b',
	'llama-3.1-8b',
	'llama-3.1-70b',
	'llama-3.1-405b',
	'llama-3.2-11b-vision-instruct',
	'llama-3.2-90b-vision-instruct',
	'gpt-4-turbo-2024-04-09',
	'gpt-4o-2024-11-20',
	'gpt-4o-mini-2024-07-18',
	'o3-mini-2025-01-31',
	'gpt-chat-latest',
	'gpt-5-codex',
	'gpt-5.4-mini',
	'gpt-5.4-nano-2026-03-17',
	'deepseek-v3-1',
	'doubao-seed-1-8-251228',
	'doubao-seed-2-0-code-preview-260215',
	'gemini-3-flash-preview',
	'gemini-3.5-flash-lite',
	'hy4-preview',
	'qwq-32b',
	'qwen-flash',
	'qwen-plus-character',
	'qwen3-vl-plus',
	'qwen3.7-plus',
	'qwen3.5-35b-a3b',
	'qwen3.5-122b-a10b',
	'qwen3.5-397b-a17b',
	'qwen3.6-27b',
	/* 图像：预览版重复 / 老版本 / 单价单位填错（保留同名的 -c 按次版） */
	'gpt-image-2',
	'gpt-image-2.6-flare',
	'gpt-image-2.6-sunburst',
	'gemini-3-pro-image-preview',
	'gemini-3.1-flash-image-preview',
	'gemini-3.1-flash-lite-image',
	'doubao-seedream-3-0-t2i-250415',
	'qwen-image-max-2025-12-30',
	'z-image-turbo',
	'kling-image-v4-long',
	'muse-image',
	/* 视频：同厂商多版本 / 重复条目 */
	'minimax-h3-z',
	'doubao-seedance-2-0-fast-260128',
	'doubao-seedance-2-0-mini-260615',
	'doubao-seedance-2-5-flash-261115',
	'wan2.5-i2v-preview',
	'wan2.6-i2v',
	'happyhorse-1.1-i2v',
	'happywan',
	'viduq2',
	'viduq3-turbo',
	'viduq3-pro',
	/* 音频：上一代 */
	'eleven_flash_v2_5',
	'eleven_multilingual_v2',
	'eleven_v3_conversational',
	/* 向量 / 重排：桌面客户端调不通，且单价单位填错 */
	'text-embedding-3-large',
	'text-embedding-3-small',
	'text-embedding-ada-002',
	'qwen3-rerank',
]);

/* Midjourney 的 mj_* 是动作端点（生图 / 变体 / 扩图…），不是模型 */
const EXCLUDED_MODEL_PREFIXES = ['mj_'];

function isExcludedModel(model) {
	const id = String((model && model.id) || '').toLowerCase();
	if (!id) return false;
	if (EXCLUDED_MODEL_IDS.has(id)) return true;
	return EXCLUDED_MODEL_PREFIXES.some((prefix) => id.startsWith(prefix));
}

function selectCatalogModels(models) {
	return selectLatestModels(models).filter((m) => !isExcludedModel(m));
}
/* === CCB 模型选择规则结束 === */

/* 即梦只写 CCB 为它精选的模型（agent 对话用的文本模型 + 音视频理解模型）：与
 * electron/lib/jimengwriter.js 的 JIMENG_MODEL_IDS 保持一致（jimengwriter.test.js 会校验两边相同）。 */
const JIMENG_MODEL_IDS = new Set([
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
]);
/* 教程与后续步骤里首推的模型（即梦围绕音视频素材工作） */
const JIMENG_PREFERRED_MODEL_ID = 'gpt-6.3-astra';

/* 模态标签：模型目录按类型分组展示 */
const MODALITY_LABELS = {
	text: '文本',
	image: '图像',
	video: '视频',
	audio: '音频',
	embedding: '向量',
	rerank: '重排',
};
const MODALITY_ORDER = ['text', 'image', 'video', 'audio', 'embedding', 'rerank'];
const modalityOf = (m) => (m && m.modality) || 'text';
const modalityLabel = (modality) => MODALITY_LABELS[modality] || modality;

/* 桌面客户端的模型选择器只能发对话请求：图像 / 视频 / 音频 / 向量 / 重排模型写进去也调不通
 * （Trae 系还会对每个模型跑连通性测试，白白拖慢配置），所以一键配置只写文本模型。 */
const isChatModel = (m) => modalityOf(m) === 'text';

/* TeleAgent 每个供应商最多 50 个模型（teleagentui.js 会直接报错） */
const TELEAGENT_MAX_MODELS = 50;

function filterAvailableModels(raw) {
	return selectCatalogModels(raw).filter((m) => m.available !== false);
}

const $ = (s, el) => (el || document).querySelector(s);
const $$ = (s, el) => Array.from((el || document).querySelectorAll(s));

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

let toastTimer = null;
function toast(msg) {
	const t = $('#toast');
	t.textContent = msg;
	t.classList.add('show');
	clearTimeout(toastTimer);
	toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
}

async function copyText(text) {
	try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

const state = {
	user: null,
	usage: null,     // { today, total }：/api/user/profile 返回的用量（美元，北京时间口径）
	models: [],
	client: null,
	clients: [],
	clientsReady: false,   // 是否已完成过一次客户端检测（决定「未检测到」提示是否可信）
	onboarded: false,      // 新手引导是否已看过（持久化在 config.json）
	selection: {},
	selectionInit: false,
	keys: {},        // provider -> { apiKey, baseUrl }
	keyError: '',    // ensureKey 最近一次失败原因（成功时清空），供结果区展示真实原因
	apiBase: 'https://code.btluo.com/v1',
	anthropicBase: 'https://code.btluo.com',
	accountApiBase: 'https://ccb.btluo.com',
	defaultModel: '',
	/* Cursor 接入模式：'byok'（官方自定义模型）| 'mitm'（本地代理接管，模仿 cursor-agent） */
	cursorMode: 'byok',
	/* Cursor MITM 上游高级参数（apiFormat / apiKeyHeader / maxTokens / temperature /
	 * timeout / contextTokenLimit / compression），持久化在 config.json.cursorUpstream */
	cursorUpstream: {},
	/* 高级选项折叠面板是否展开（仅界面状态，不持久化） */
	cuOpen: false,
	lastLog: {},
	results: {},     // clientId -> { ok, text, launch }
	running: {},
	/* 已点「稍后」的新版本号：同一版本不再自动弹横幅，点「检查更新」仍会提示 */
	dismissedUpdate: '',
	/* 路径校验待确认：用户选了「看起来不像该客户端」的路径，弹确认条等其决定。
	 * pendingPath 为待定路径；pendingClient 为对应客户端 id。null 表示无待确认项。 */
	pendingMismatch: null,
};

const selectedModels = () => state.models;
/* 写进客户端的模型：只有对话（文本）模型，见 isChatModel */
const chatModels = () => state.models.filter(isChatModel);
const modelIds = () => chatModels().map((m) => m.id);
const fmtCredits = (n) => '$' + Number(n || 0).toFixed(2);
/* 用量金额常小到 $0.000x 级别，固定 2 位小数会显示成 $0.00，这里用 4 位 */
const fmtUsage = (n) => {
	const v = Number(n || 0);
	return v === 0 ? '$0.00' : '$' + v.toFixed(4);
};

function maskedKey(key) {
	if (!key) return 'YOUR_API_KEY';
	if (key.length <= 12) return key.slice(0, 4) + '••••';
	return key.slice(0, 7) + '••••••' + key.slice(-4);
}

function ensureDefaultModel() {
	const ids = modelIds();
	if (!ids.includes(state.defaultModel)) state.defaultModel = ids[0] || '';
}

function persist() {
	window.ccb.saveState({
		apiBaseUrl: state.apiBase,
		anthropicBaseUrl: state.anthropicBase,
		accountApiBase: state.accountApiBase,
		models: state.models.map((m) => ({ id: m.id, modality: modalityOf(m), selected: true })),
	defaultModel: state.defaultModel,
	cursorMode: state.cursorMode,
	cursorUpstream: state.cursorUpstream || {},
});
}

/* ================= 视图切换 ================= */
function showAuth() {
	$('#viewAuth').hidden = false;
	$('#viewMain').hidden = true;
}

function enterMain() {
	$('#viewAuth').hidden = true;
	$('#viewMain').hidden = false;
	renderUser();
	renderClients();
	renderModels();
	renderUpdate();
	/* 静默检查一次更新：有新版本才弹横幅，失败不打扰 */
	setTimeout(() => checkUpdate(false), 600);
	/* 首次使用：进主界面后自动弹出三步引导（已看过则不再打扰） */
	if (!state.onboarded && !guideShownThisSession) setTimeout(startGuide, 350);
}

function setUser(user, usage) {
	state.user = user || null;
	/* 旧服务端 profile 无 usage 字段时保留上次值，登出时统一清空 */
	if (usage) state.usage = usage;
	renderUser();
}

function renderUser() {
	if (!state.user) return;
	$('#userChip').textContent = `${state.user.username || state.user.email || '用户'} · ${fmtCredits(state.user.credits)}`;
	const v = $('#balanceValue');
	v.textContent = fmtCredits(state.user.credits);
	v.classList.toggle('low', !(Number(state.user.credits) > 0));
	/* 今日 / 累计用量：客户端跑模型按量扣费后，这里能看到花了多少 */
	const t = $('#usageToday');
	const tot = $('#usageTotal');
	if (state.usage) {
		t.textContent = fmtUsage(state.usage.today);
		tot.textContent = fmtUsage(state.usage.total);
	} else {
		t.textContent = '—';
		tot.textContent = '—';
	}
	renderGuideHints();
}

/* ================= 登录 / 注册 / 登出 ================= */
let authMode = 'login';

function setAuthStatus(kind, msg) {
	const el = $('#authStatus');
	if (!kind) { el.className = 'status'; el.textContent = ''; return; }
	const icon = { ok: '✓', err: '✕', wait: '⟳' }[kind] || '';
	el.className = 'status ' + kind;
	el.textContent = (icon ? icon + ' ' : '') + msg;
}

function setAuthMode(mode) {
	authMode = mode === 'register' ? 'register' : 'login';
	const reg = authMode === 'register';
	$('#tabLogin').classList.toggle('on', !reg);
	$('#tabRegister').classList.toggle('on', reg);
	$('#fPass2Row').hidden = !reg;
	$('#authBtn').textContent = reg ? '注册并登录' : '登录';
	$('#fPass').setAttribute('autocomplete', reg ? 'new-password' : 'current-password');
	setAuthStatus('', '');
}

function clearAuthForm() {
	$('#fUser').value = '';
	$('#fPass').value = '';
	$('#fPass2').value = '';
}

async function submitAuth() {
	const reg = authMode === 'register';
	const username = $('#fUser').value.trim();
	const password = $('#fPass').value;

	if (!username) { setAuthStatus('err', '请输入用户名'); $('#fUser').focus(); return; }
	if (!password) { setAuthStatus('err', '请输入密码'); $('#fPass').focus(); return; }
	if (reg && password !== $('#fPass2').value) {
		setAuthStatus('err', '两次输入的密码不一致');
		$('#fPass2').focus();
		return;
	}

	$('#authBtn').disabled = true;
	$('#tabLogin').disabled = true;
	$('#tabRegister').disabled = true;
	setAuthStatus('wait', reg ? '正在注册…' : '正在登录…');

	const r = reg
		? await window.ccb.auth.register(username, password)
		: await window.ccb.auth.login(username, password);

	$('#authBtn').disabled = false;
	$('#tabLogin').disabled = false;
	$('#tabRegister').disabled = false;

	if (!r.ok) {
		setAuthStatus('err', r.error || (reg ? '注册失败，请重试' : '登录失败，请重试'));
		return;
	}

	clearAuthForm();
	setAuthStatus('ok', `欢迎，${(r.user && r.user.username) || '用户'}！`);
	setUser(r.user);
	enterMain();
	loadModelsSilently();
	/* 登录接口的返回不含用量数据，进主界面后静默补拉一次今日 / 累计用量 */
	window.ccb.api
		.profile()
		.then((p) => {
			if (p && p.user) setUser(p.user, p.usage);
		})
		.catch(() => {});
	toast(reg ? '注册成功，已自动登录' : '登录成功');
}

async function doLogout() {
	await window.ccb.auth.logout();
	state.user = null;
	state.usage = null;
	state.keys = {};
	state.results = {};
	state.running = {};
	clearAuthForm();
	setAuthMode('login');
	showAuth();
	toast('已退出登录');
}

/* ================= 模型 ================= */
async function loadModelsSilently() {
	/* 每次启动都静默刷新：服务端模型目录会持续新增，本地缓存只在请求失败时兜底，
	   否则老用户会永远停在首次配置时的旧模型列表（v1.0.13 及之前的缺陷） */
	try {
		const m = await window.ccb.api.models();
		if (m && Array.isArray(m.models)) {
			renderPricing(m.models);
			const list = filterAvailableModels(m.models);
			if (list.length) {
				state.models = toStateModels(list);
				ensureDefaultModel();
				persist();
				renderModels();
			}
		}
	} catch {
		/* 网络异常：保留本地缓存列表 */
		if (!$('#pricingRows').children.length) renderPricing([]);
	}
}

function toStateModels(list) {
	return list.map((x) => ({
		id: x.id,
		modality: modalityOf(x),
		codebuddyModel: x.codebuddyModel || x.id,
		selected: true,
	}));
}

function renderModels() {
	const box = $('#modelsBox');
	$('#modelCnt2').textContent = state.models.length;
	box.style.display = state.models.length ? '' : 'none';
	/* 已知模态按固定顺序排，未知模态（中转站新增的类型）追加在后面，不能漏显示 */
	const order = MODALITY_ORDER.concat(
		[...new Set(state.models.map(modalityOf))].filter((k) => !MODALITY_ORDER.includes(k))
	);
	$('#modelChips').innerHTML = state.models.length
		? order
				.map((modality) => {
					const ids = state.models.filter((m) => modalityOf(m) === modality);
					if (!ids.length) return '';
					return `<div class="chip-group"><span class="chip-label">${esc(modalityLabel(modality))}（${ids.length}）</span>${
						ids.map((m) => `<span class="chip">${esc(m.id)}</span>`).join('')
					}</div>`;
				})
				.join('')
		: '';
}

/* 单价可能小到 $0.00000975（按 token 计的视频模型），固定 2 位小数会显示成 $0.00；
 * 有效数字取 6 位，与 Codeb 站点的价目显示一致 */
function fmtPrice(n) {
	const v = Number(n);
	if (!Number.isFinite(v)) return '';
	return '$' + Number(v.toPrecision(6));
}

/* 非文本模型按 Codeb 标注的计费单位计价；unit=token 的单价是「每个 token」，
 * 显示时换算成每百万 token（与 Codeb 站点同一口径） */
const UNIT_LABELS = { second: '秒', call: '次', credit: 'credit', token: '百万 token' };

function tokenPriceCell(input, output) {
	if (!Number.isFinite(input) || !Number.isFinite(output)) return '';
	return `${fmtPrice(input)} / ${fmtPrice(output)}`;
}

function unitPriceCell(m) {
	if (!Number.isFinite(m.unitPrice)) return '';
	const scale = m.unit === 'token' ? 1e6 : 1;
	const out = Number.isFinite(m.unitPriceOutput) ? ` / ${fmtPrice(m.unitPriceOutput * scale)}` : '';
	return `${fmtPrice(m.unitPrice * scale)}${out} / ${UNIT_LABELS[m.unit] || m.unit || ''}`;
}

function renderPricing(models) {
	const rows = selectCatalogModels(models);
	if (!rows.length) {
		$('#pricingCnt').textContent = '0';
		$('#pricingRows').innerHTML = '';
		$('#pricingRule').textContent = 'Codeb 价格暂未完整返回，请稍后重新打开或刷新；不会使用旧价目代替。';
		return;
	}
	$('#pricingCnt').textContent = rows.length;
	$('#pricingRule').textContent = '价格与 Codeb 当前价目同步：文本模型按 USD / 1M tokens（输入 / 输出）计费；图像 / 视频 / 音频等按 Codeb 标注的计费单位（次 / 秒 / 张 / 字符 / credit / token）计费。';
	$('#pricingRows').innerHTML = rows.map((m) => {
		const availability = m.available === false ? '<small>暂不可用</small>' : '';
		const official = tokenPriceCell(m.officialInput, m.officialOutput) || '—';
		const ours = tokenPriceCell(m.input, m.output) || unitPriceCell(m) || '—';
		return `<tr><td>${esc(m.name || m.id)}<small>${esc(m.id)}</small><small>${esc(m.vendor || '')}</small>${availability}</td><td>${esc(modalityLabel(modalityOf(m)))}</td><td>${official}</td><td class="ours">${ours}</td></tr>`;
	}).join('');
}

/* ================= 平台密钥（按 provider 缓存） ================= */
/* ensureKey 的最近一次失败原因（成功时清空）：密钥没拿到就调写入器只会得到
 * 干巴巴的「缺少 API Key」，把真实原因（登录过期 / 网络异常）记下来传给结果区 */
async function ensureKey(provider, opts = {}) {
	if (!provider) return null;
	/* force：跳过会话缓存现拉一次。写入前必须刷新——密钥可能在网页端被重置/
	 * 吊销，拿旧缓存的密钥写进客户端会出现「配置成功但调用一直 401」 */
	if (!opts.force && state.keys[provider]) return state.keys[provider];
	const r = await window.ccb.api.currentKey(provider);
	if (!r || r.error) {
		state.keyError = (r && r.error) || '服务端无响应';
		return null;
	}
	let apiKey = null;
	if (r.key && typeof r.key === 'object') apiKey = r.key.apiKey || r.key.key || null;
	else if (typeof r.key === 'string') apiKey = r.key;
	if (!apiKey) {
		state.keyError = '服务端未返回密钥';
		return null;
	}
	state.keyError = '';
	state.keys[provider] = { apiKey, baseUrl: r.baseUrl || null };
	return state.keys[provider];
}

/** ensureKey 失败原因转成用户可读文案（写入结果区用）；无记录返回 null */
function keyFetchError() {
	const msg = state.keyError || '';
	if (!msg) return null;
	if (/未登录|已过期/.test(msg)) return '登录已过期，请重新登录后再配置';
	return `获取平台密钥失败：${msg}`;
}

function clientKey(c) {
	return state.keys[c.provider || 'openai'] || null;
}

/* 客户端对应的 base 地址（服务端下发优先） */
function clientApiBase(c) {
	const k = clientKey(c);
	return (k && k.baseUrl) || (c.provider === 'anthropic' ? state.anthropicBase : state.apiBase);
}

/* WorkBuddy / CodeBuddy 使用平台为 CodeBuddy 映射的模型名 */
function clientModelIds(c) {
	const chat = chatModels();
	let ids;
	if (c.writer === 'jimeng') ids = chat.map((m) => m.id).filter((id) => JIMENG_MODEL_IDS.has(id));
	else if (c.writer === 'workbuddy' || c.writer === 'codebuddy') ids = chat.map((m) => m.codebuddyModel || m.id);
	else ids = chat.map((m) => m.id);
	if (c.writer === 'teleagent' && ids.length > TELEAGENT_MAX_MODELS) {
		/* 超出上限时保留默认模型，其余按目录顺序截断（写入器会直接报错） */
		const preferred = ids.includes(state.defaultModel) ? state.defaultModel : ids[0];
		ids = [preferred, ...ids.filter((id) => id !== preferred)].slice(0, TELEAGENT_MAX_MODELS);
	}
	return ids;
}

/* ================= 兑换卡 ================= */
async function doRedeem() {
	const input = $('#redeemInput');
	const code = input.value.trim();
	const el = $('#redeemStatus');
	if (!code) { el.className = 'status err'; el.textContent = '✕ 请输入兑换卡卡密'; input.focus(); return; }

	const btn = $('#redeemBtn');
	btn.disabled = true;
	btn.textContent = '兑换中…';
	const r = await window.ccb.api.redeem(code);
	btn.disabled = false;
	btn.textContent = '兑换';

	if (r && !r.error) {
		input.value = '';
		const p = await window.ccb.api.profile();
		if (p && p.user) setUser(p.user, p.usage);
		el.className = 'status ok';
		el.textContent = `✓ 兑换成功，获得 ${fmtCredits(r.credits)}，当前余额 ${fmtCredits(state.user ? state.user.credits : 0)}`;
		toast('兑换成功');
		if (guideOpen()) renderGuideStep(); /* 引导停在第 1 步时刷新文案为「已就绪」 */
	} else {
		el.className = 'status err';
		el.textContent = '✕ ' + ((r && r.error) || '兑换失败，请核对卡密');
	}
}

/* ================= 购买兑换卡弹窗 ================= */
const buyCardOpen = () => !$('#buyCardModal').hidden;
function openBuyCard() {
	$('#buyCardDim').hidden = false;
	$('#buyCardModal').hidden = false;
}
function closeBuyCard() {
	$('#buyCardDim').hidden = true;
	$('#buyCardModal').hidden = true;
}

/* ================= 手动配置教程弹窗 =================
 * 一键配置失败/不可用时的自助兜底：选择客户端 → 展示服务地址与密钥（真实值，可复制）
 * + 该客户端的手动接入步骤。服务地址/密钥行复用 summary 样式，复制按钮复用全局
 * btn-copy 委托。教程内容按 writer 分组；Qoder 系桌面版因服务端权益校验无法手动
 * 接入（表现为「系统发生异常」），改为给一键失败的排查步骤，文案须与 qoderbridge.js
 * 的 Windows 指引保持一致。 */

const manualOpen = () => !$('#manualModal').hidden;

/* 代码片段块：pre + 右上角复制按钮（data-copy 放原始内容，esc 进属性） */
function codeBlock(text) {
	return `<pre class="manual-code"><button class="btn sm ghost btn-copy" data-copy="${esc(text)}" type="button">复制</button><code>${esc(text)}</code></pre>`;
}

/* 各客户端手动教程（v = { base, key, model, hasKey }），返回 HTML */
const MANUAL_GUIDES = {
	/* Trae 系（TRAE CN / Trae）：BYOK 自定义模型界面可填 base_url + 密钥 */
	traeui: (v) => `
		<div class="qa-note">需要客户端账号已登录，且账号开通了「自定义模型（BYOK）」功能；不同版本界面略有差异，以客户端实际显示为准。一键配置可一次配完全部模型并设默认模型，建议优先使用。</div>
		<ol class="qa-steps">
			<li>打开客户端并登录，进入 <b>设置 → 模型设置</b>（或在对话下方模型选择器里点「添加模型」）。</li>
			<li>选择「自定义模型」，接口类型选 <b>OpenAI 兼容</b>。</li>
			<li>粘贴上方的服务地址与 API 密钥，模型名填一个 CCB 模型（如 <code>${esc(v.model)}</code>，完整列表见第 1 步「可用模型」）。</li>
			<li>保存后在对话的模型选择器里选中它即可开始使用。</li>
		</ol>`,
	/* Qoder 系桌面版：自定义模型请求经服务端按权益校验，手填必被拒，不能手动接入 */
	qoderappcn: null,
	qoderwork: null,
	qwenwork: null,
	autoclaw: (v) => `
		<div class="qa-note">AutoClaw 的服务地址应填写 API 根地址（以 <code>/v1</code> 结尾），不要粘贴完整的 <code>/chat/completions</code> 请求地址。</div>
		<ol class="qa-steps">
			<li>打开 AutoClaw，进入 <b>设置 → 模型设置</b>，选择「添加自定义模型」。</li>
			<li>接口类型选 <b>OpenAI Chat Completions</b>，粘贴上方的服务地址与 API 密钥。</li>
			<li>模型名填 <code>${esc(v.model)}</code>，显示名可填 <code>CCB · ${esc(v.model)}</code>。</li>
			<li>保存后将其设为当前模型即可；其它 CCB 模型可按同样步骤添加。</li>
		</ol>`,
	marvis: (v) => `
		<div class="qa-note warn">Marvis 要求填写完整聊天接口地址：<code>${esc(v.base.replace(/\/+$/, '') + '/chat/completions')}</code>，不能只填 <code>${esc(v.base)}</code>。</div>
		<ol class="qa-steps">
			<li>打开 Marvis 并登录，进入模型管理，选择「自定义模型 / OpenAI 兼容」。</li>
			<li>接口地址填完整聊天接口地址，API 密钥填上方的密钥，模型 ID 填 <code>${esc(v.model)}</code>；显示名可填 <code>CCB ${esc(v.model)}</code>。</li>
			<li>验证并保存后，在首页模型选择器里选中该模型，再新建对话使用。</li>
			<li>Marvis 的首页模型选择只保留到本次运行结束；重启后会恢复官方默认模型，需要重新选择 CCB 模型。</li>
		</ol>`,
	teleagent: (v) => `
		<div class="qa-note">TeleAgent 3.1.1 的自定义供应商支持 OpenAI 兼容接口；服务地址以 <code>/v1</code> 结尾即可，不要追加 <code>/chat/completions</code>。</div>
		<ol class="qa-steps">
			<li>打开 TeleAgent 并登录，进入 <b>设置 → 模型设置</b>，选择「添加模型服务商」。</li>
			<li>名称填 <code>CCB</code>，认证方式选 Bearer Token，粘贴上方的服务地址与 API 密钥。</li>
			<li>添加模型 <code>${esc(v.model)}</code>，上下文窗口填 <code>204800</code>，最大输出 Token 填 <code>65535</code>，输入和输出类型选择文本。</li>
			<li>保存后在首页模型选择器中选择该模型；其它 CCB 模型可按同样步骤添加。</li>
		</ol>`,
	lobsterai: (v) => `
		<div class="qa-note">LobsterAI 的自定义供应商请选择 <b>OpenAI</b> 格式，并将 OpenAI 接口模式设为 <b>Chat Completions</b>；服务地址以 <code>/v1</code> 结尾即可，不要追加 <code>/chat/completions</code>。</div>
		<ol class="qa-steps">
			<li>打开 LobsterAI，进入 <b>设置 → 模型</b>，选择「添加自定义供应商」。</li>
			<li>显示名称填 <code>CCB</code>，接口格式选 <b>OpenAI</b>，OpenAI 接口模式选 <b>Chat Completions</b>，粘贴上方的服务地址与 API 密钥。</li>
			<li>添加模型 <code>${esc(v.model)}</code>，保存并启用该供应商；其它 CCB 模型可按同样步骤添加。</li>
			<li>在主 Agent 的模型选择器中选用 CCB 模型。已有对话和其他 Agent 的独立模型选择不会被一键配置强制覆盖。</li>
		</ol>`,
	aionclaw: (v) => `
		<div class="qa-note">AionClaw 的自定义供应商请选择 <b>OpenAI</b> 格式，并将 OpenAI 接口模式设为 <b>Chat Completions</b>；服务地址以 <code>/v1</code> 结尾即可，不要追加 <code>/chat/completions</code>。</div>
		<ol class="qa-steps">
			<li>打开 AionClaw，进入 <b>设置 → 模型 → 个人模型</b>，选择「添加自定义供应商」。</li>
			<li>显示名称填 <code>CCB</code>，接口格式选 <b>OpenAI</b>，OpenAI 接口模式选 <b>Chat Completions</b>，粘贴上方的服务地址与 API 密钥。</li>
			<li>添加模型 <code>${esc(v.model)}</code>，保存并启用该供应商；其它 CCB 模型可按同样步骤添加。</li>
			<li>将 CCB 模型设为全局默认模型。已有对话的独立模型覆盖和其他 Agent 已明确设置的模型需要单独切换。</li>
		</ol>`,
	kimi: (v) => `
		<div class="qa-note warn">Kimi 3.2.31 的原生 BYOK 入口有官方可用性限制，当前实测环境未开放。CCB 可以写入原生配置，但客户端未显示自定义来源时不能选择或使用，请勿把写入成功当作配置闭环。</div>
		<ol class="qa-steps">
			<li>打开 Kimi 并登录；仅当你的客户端实际提供<b>自定义模型 / BYOK</b>入口时，才能手动添加来源。</li>
			<li>接口类型选 <b>OpenAI Chat Completions</b>，粘贴上方的服务地址与 API 密钥。</li>
			<li>选择手动添加模型，模型名填 <code>${esc(v.model)}</code>，并启用工具调用能力；其它 CCB 模型按同样步骤添加。</li>
			<li>保存并等待模型状态变为可用，然后在模型选择器中选择 CCB 模型；没有该入口时需等待 Kimi 官方开放。</li>
		</ol>`,
	/* WorkBuddy / CodeBuddy：客户端自带 BYOK 自定义模型入口 */
	workbuddy: (v) => `
		<div class="qa-note">模型名使用平台的映射名（CodeBuddy/WorkBuddy 侧的别名）；若手填后调用报错，建议回到本窗口用「一键配置并启动」自动写入。</div>
		<ol class="qa-steps">
			<li>打开客户端并登录，进入 <b>设置 → 自定义模型</b>（BYOK 入口）。</li>
			<li>添加 OpenAI 兼容模型：粘贴上方的服务地址与 API 密钥，模型名填 <code>${esc(v.model)}</code>。</li>
			<li>保存后在新建对话 / 任务时选择该模型即可。</li>
		</ol>`,
	codebuddy: null, /* 复用 workbuddy 文案，见下方 MANUAL_GUIDES.codebuddy 赋值 */
	zcode: (v) => {
		const frag = JSON.stringify({
			name: 'CCB',
			kind: 'openai-compatible',
			source: 'custom',
			enabled: true,
			options: { apiKey: v.key, baseURL: v.base, apiKeyRequired: true },
			models: { [v.model]: {} },
		}, null, 2);
		const cli = JSON.stringify({
			model: `ccb/${v.model}`,
			provider: { ccb: { options: { baseURL: v.base, apiKey: v.key } } },
		}, null, 2);
		return `
		<div class="qa-note">ZCode 的配置在两个 JSON 文件里，<b>修改前请完全退出 ZCode</b>（启动时它会整文件重写配置）。密钥已代入下方片段，复制后直接粘贴即可。</div>
		<ol class="qa-steps">
			<li>完全退出 ZCode。</li>
			<li>编辑 <code>~/.zcode/v2/config.json</code>：在顶层 <code>provider</code> 对象里加入 <code>ccb</code> 条目（provider 不存在则在顶层新建）：${codeBlock('"provider": {\n  …原有内容…\n  "ccb": ' + frag + '\n}')}</li>
			<li>编辑 <code>~/.zcode/cli/config.json</code>：${codeBlock(cli)}</li>
			<li>保存后启动 ZCode，在模型选择器里选 CCB 供应商下的模型即可。</li>
		</ol>`;
	},
	cline: (v) => `
		<div class="qa-note">服务地址按 CCB 提供的原样填写（通常已含 <code>/v1</code>），不要再重复追加 <code>/v1</code>。</div>
		<ol class="qa-steps">
			<li>打开 Cline，进入 <b>Settings → API Configuration</b>。</li>
			<li>API Provider 选择 <b>OpenAI Compatible</b>，粘贴上方的服务地址与 API 密钥。</li>
			<li>Model 填 <code>${esc(v.model)}</code>，保存后在模型选择器中选用该模型。</li>
		</ol>`,
	opencode: (v) => `
		<div class="qa-note">OpenCode 桌面版与 CLI 共用全局配置。若已有旧版 <code>provider.codeb</code>，请原地修改，不要再添加同名 <code>providers.codeb</code>。</div>
		<ol class="qa-steps">
			<li>编辑 <code>~/.config/opencode/opencode.json</code>；若已有 <code>opencode.jsonc</code>，默认模型以后加载的该文件为准。</li>
			<li>合并以下新版供应商配置（已有其他供应商和设置必须保留）：${codeBlock(JSON.stringify({ model: `codeb/${v.model}`, providers: { codeb: { name: 'CCB', package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: v.base, apiKey: v.key }, models: { [v.model]: { name: v.model } } } } }, null, 2))}</li>
			<li>保存后重启 OpenCode；项目、会话或 Agent 单独指定的模型可能覆盖这里的默认模型。</li>
		</ol>`,
	ima: (v) => `
		<div class="qa-note">ima 的自定义模型保存在腾讯账号云端。接口地址必须填写<b>完整的 OpenAI Chat Completions 地址</b>，不能只填到 <code>/v1</code>，也不要再重复追加路径。</div>
		<ol class="qa-steps">
			<li>登录 ima，打开左下角 <b>设置 → 模型设置</b>，点击 <b>添加自定义模型</b>。</li>
			<li>模型厂商选择 <b>自定义</b>；接口地址填 <code>${esc(v.base)}</code>，粘贴上方 API 密钥，模型名称填 <code>${esc(v.model)}</code>，然后点「保存」。</li>
			<li>对其余模型重复添加上一步；模型清单：${codeBlock(JSON.stringify(v.models))}</li>
			<li>回到模型设置，把 <b>问问ima</b> 和 <b>我的copilot</b> 两个首选模型都设为要使用的 CCB 模型；这两处分别控制对应入口的新对话。</li>
		</ol>`,
	claudecode: (v) => `
		<div class="qa-note">Claude Code 桌面版是 Claude Desktop 的 <b>Code</b> 标签页。当前版本会两次过滤静态清单和发现目录中的非 Anthropic 模型名，因此 GLM、GPT、Gemini 等 CCB 模型必须使用「一键配置」：CCB 本地目录显示真实模型名，并用可路由的本地 ID 通过客户端校验；请求发往中转站前会还原为真实上游模型 ID。</div>
		<ol class="qa-steps">
			<li>优先使用本页面的 <b>一键配置并启动</b>，不要直接把完整 CCB 清单填入 Claude 的静态模型清单。</li>
			<li>如只需手动配置 Claude 自有模型，可打开 <b>Developer Mode → Configure Third-Party Inference</b>，选择 <b>Gateway</b>、<b>Static API key</b> 和 <b>Bearer</b>，填写服务地址与 API 密钥；服务地址不要追加 <code>/v1</code>。</li>
			<li>手动静态清单只能填写 Claude/Anthropic 路由名；其他模型：${codeBlock(JSON.stringify(v.models.filter((id) => !/claude|anthropic/i.test(id))))} 会被 Claude 删除，请改用一键配置。</li>
			<li>应用配置后完全退出并重新打开 Claude Desktop，再进入 Code 标签页。</li>
		</ol>`,
	cursor: (v) => `
		<div class="qa-note">此为官方「自定义 OpenAI」通道，聊天直接可用；Agent / Composer 等高级功能走 Cursor 官方通道不受影响。</div>
		<ol class="qa-steps">
			<li>打开 Cursor，进入 <b>Settings → Models</b>（快捷键 Ctrl+Shift+J）。</li>
			<li>打开「OpenAI API Key」开关，粘贴上方的 API 密钥。</li>
			<li>勾选 <b>Override Base URL</b>，粘贴上方的服务地址。</li>
			<li>点 Verify / Save 通过校验后，在模型列表里选一个 CCB 模型名（如 <code>${esc(v.model)}</code>）即可。</li>
		</ol>`,
	codex: (v) => `
		<div class="qa-note">顶部两行必须写在文件最上面（任何 <code>[表头]</code> 之前），否则会被并入上一个表；<code>wire_api</code> 必须是 <code>responses</code>，写成 chat 会导致应用无法启动。密钥已代入，复制后粘贴到文件顶部即可。</div>
		<ol class="qa-steps">
			<li>完全退出 Codex（开始菜单里显示为 ChatGPT）。</li>
			<li>编辑 <code>~/.codex/config.toml</code>，把下面内容加入文件（顶层两行放最上面）：${codeBlock(`model_provider = "ccb"\nmodel = "${v.model}"\n\n[model_providers.ccb]\nname = "CCB"\nbase_url = "${v.base}"\nwire_api = "responses"\nexperimental_bearer_token = "${v.key}"`)}</li>
			<li>启动 Codex 即按该模型对话；模型选择器仍显示内置模型属正常（选择器目录由一键配置写入，不影响手动配置生效）。</li>
		</ol>`,
	/* 即梦：界面没有 BYOK 入口，只能写本地 agent 声明的「可编辑本地模型清单」。
	 * 条目里绝不能带 transport（transport:"modelhub" 走有状态 Responses + ?ak= 鉴权，
	 * transport:"openai" 与 kind:"openai_responses" 则整轮发不出请求，见 jimengwriter.js）。
	 * 只写 CCB 为即梦精选的模型：目录里一个都没有时不给片段，免得用户手写一个用不上的模型。 */
	jimeng: (v) => {
		if (!v.model) {
			return `<div class="qa-note warn">即梦只能写 CCB 为它精选的模型，而当前可用模型里一个都没有（需要 <code>${esc([...JIMENG_MODEL_IDS].join('、'))}</code>），暂时无法为即梦生成配置片段。</div>`;
		}
		const base = v.base.replace(/\/+$/, '').replace(/\/(?:chat\/completions|responses)$/i, '').replace(/\/+$/, '');
		const frag = JSON.stringify({
			[`ccb-${v.model}`]: {
				kind: 'openai',
				context_window: 128000,
				compact_trigger_tokens: 96000,
				config: { model_name: v.model, endpoint_id: v.model, max_tokens: 8192, base_url: base, api_key: v.key },
			},
		}, null, 2);
		return `
		<div class="qa-note warn">即梦的界面<b>没有</b>可填自定义地址的入口，只能写它本地 agent 的模型清单；条目里<b>不要写 <code>transport</code></b>，否则会走有状态的 modelhub 通道或完全发不出请求。CCB 只给即梦写它精选的模型（首推 <code>${esc(v.model)}</code>），其余模型不用写；视频 / 图像 / 语音生成仍走即梦官方接口。密钥已代入下方片段。</div>
		<ol class="qa-steps">
			<li>完全退出即梦（含系统托盘），并确认任务管理器里没有残留的 <code>dreamina-pc-agent.exe</code>（agent 不会重读模型文件）。</li>
			<li>编辑 <code>~/.dreamina_agent/models.local.json</code>（若客户端带 <code>--user-data-dir</code> 启动过，则在 <code>%APPDATA%\\dreamina-desktop\\agent-home\\models.local.json</code>），把下面内容加进 <code>models</code> 对象：${codeBlock('"models": {\n  …原有内容…\n  ' + frag + '\n}')}</li>
			<li>启动即梦并<b>登录账号</b>（未登录时本地 agent 不启动，模型选择器里看不到自定义模型）。</li>
			<li>在对话的模型选择器里选带 <code>ccb-</code> 前缀的模型；模型选择按对话保存，<b>每个新对话都要重新选一次</b>。</li>
		</ol>`;
	},
	/* Loomy：设置 → 通用 → 模型里有官方「添加服务商」通道，写的是同一份
	 * ~/.loomy/config.json + ~/.loomy/secrets/<ref>.enc（服务商 ID 存成 provider-custom-<ID>，
	 * credentialRef 恒等于 id，重复 ID 会被拒）。 */
	loomy: (v) => {
		const base = v.base.replace(/\/+$/, '').replace(/\/(?:chat\/completions|responses)$/i, '').replace(/\/+$/, '');
		return `
		<div class="qa-note">Loomy 的自定义供应商与 API Key 都存在本机（<code>~/.loomy/config.json</code> 与 <code>~/.loomy/secrets/</code>），手动添加与一键配置等价；已经一键配置过就不要再重复添加（服务商 ID 重复会被拒绝）。API 地址只填到 <code>/v1</code>，<b>不要</b>带 <code>/chat/completions</code>。</div>
		<ol class="qa-steps">
			<li>打开 Loomy 的 <b>设置 → 通用 → 模型</b>，点 <b>添加服务商</b>。</li>
			<li>第一步：服务商 ID 填 <code>ccb</code>（英文、数字和连字符，创建后不可修改，客户端会存成 <code>provider-custom-ccb</code>），名称填 <code>CCB</code>，接口协议选 <b>OpenAI Chat Completions</b>，API 地址填 <code>${esc(base)}</code>，点「下一步」。</li>
			<li>第二步：粘贴上方的 API 密钥，点 <b>添加模型</b> 逐个填入模型 ID（必须是 CCB 的真实模型名）：${codeBlock(JSON.stringify(v.models))}；上下文窗口可填 <code>128000</code>、最大输出长度填 <code>8192</code>，保存。</li>
			<li>新建对话会使用这里选的模型；已有对话保留原来的模型，需要时在对话的模型选择器里切换。</li>
		</ol>`;
	},
	/* Perplexity：官方「Custom inference endpoint」通道，设置 → Advanced 里填
	 * Base URL / API key / Model / Vision，与一键配置写的是同一份
	 * ~/.perplexity/profiles/<profile>/runtime-app-settings.json。 */
	perplexity: (v) => {
		const base = v.base.replace(/\/+$/, '').replace(/\/(?:chat\/completions|responses)$/i, '').replace(/\/+$/, '');
		return `
		<div class="qa-note">Perplexity 桌面端有官方「自定义推理端点」入口，手动填写与一键配置等价。该端点<b>只在 Local mode 下生效</b>，不影响官方搜索与问答；Local mode 是否可用由客户端按订阅与本机 GPU 显存自行判定。</div>
		<ol class="qa-steps">
			<li>打开 Perplexity 的 <b>Settings → Advanced</b>，点 <b>Custom inference endpoint</b> 展开。</li>
			<li>Base URL 填 <code>${esc(base)}</code>（OpenAI 兼容 <code>/v1</code> 端点，不要带 <code>/chat/completions</code>），API key 粘贴上方的密钥。</li>
			<li>Model 填 <code>${esc(v.model)}</code>；Vision 按模型是否支持图片输入决定（不确定就先关掉）。</li>
			<li>保存后进入 <b>Local mode</b> 使用；端点会按 <code>/v1/models</code> 列出可用模型，可据此核对模型名。</li>
		</ol>`;
	},
	generic: (v) => `
		<ol class="qa-steps">
			<li>在客户端的「自定义模型 / BYOK」入口里，选择 OpenAI 兼容类型。</li>
			<li>粘贴上方的服务地址与 API 密钥，模型名填 <code>${esc(v.model)}</code>。</li>
			<li>保存后在对话里选用该模型。</li>
		</ol>
		<div class="qa-note">若你的客户端不在上列，可到官网 ccb.btluo.com 查看最新支持列表。</div>`,
};
/* KiroCrew：界面里没有可填自定义地址的入口（自带的 KAS 引擎必须登录 Kiro 账号、走 Kiro 官方
 * 私有协议），唯一通道是内置的 codex harness，供应商与密钥由 ~/.codex/config.toml 决定，
 * 因此手动配置等价于「自己改这两份文件」。 */
MANUAL_GUIDES.kirocrew = (v) => {
	const base = v.base.replace(/\/+$/, '').replace(/\/(?:chat\/completions|responses)$/i, '').replace(/\/+$/, '');
	return `
	<div class="qa-note warn">KiroCrew <b>没有</b>可填自定义地址 / 自定义模型的界面入口：它自带的引擎必须登录 Kiro 账号并走 Kiro 官方服务。CCB 走的是它内置的 <b>codex harness</b>，需要先装好适配器，否则新建会话会报 <code>codex-acp not found</code>。</div>
	<ol class="qa-steps">
		<li>先装适配器（需要本机已有 Node.js / npm）：${codeBlock('npm i -g @agentclientprotocol/codex-acp')}</li>
		<li>编辑 <code>~/.codex/config.toml</code>，把默认供应商指向 CCB（密钥内联在这份文件里，<b>不会</b>进 KiroCrew 的加密库）：${codeBlock(`model_provider = "ccb"\nmodel = "${v.model}"\n\n[model_providers.ccb]\nname = "CCB"\nbase_url = "${base}"\nwire_api = "responses"\nexperimental_bearer_token = "${v.key}"`)}</li>
		<li>编辑 <code>~/.kiro/crew/config.json</code>（该文件由 KiroCrew 的本机网关生成并会回写，<b>改前先完全退出 KiroCrew（含托盘）</b>），把 <code>agent</code> 段里的两项改成：${codeBlock('"acp_backend": "codex",\n"model": "' + v.model + '"')}</li>
		<li>重新启动 KiroCrew，新建会话即走 CCB；模型选择器里认准 CCB 写入的模型。</li>
	</ol>`;
};
MANUAL_GUIDES.codebuddy = MANUAL_GUIDES.workbuddy;

/* DeepSeek Harness：界面里可以手动添加自定义提供商（Models 页），但它只写 profile patch，
 * 一键配置额外把密钥写进凭据存储并设好默认模型。 */
MANUAL_GUIDES.dsh = (v) => `
	<div class="qa-note">一键配置会写 <code>~/.dsh/profiles/desktop/cordis.patch.yml</code>（客户端自己的配置层）与 <code>~/.dsh/.credentials.yaml</code>，写入前必须<b>完全退出</b> DeepSeek Harness（含系统托盘），配置只在启动时组合一次。手动添加走的是同一层文件。</div>
	<ol class="qa-steps">
		<li>打开 DeepSeek Harness，进入 <b>设置 → 模型</b>，添加自定义提供商。</li>
		<li>协议选 <b>Chat Completions</b>，API 地址粘贴上方的服务地址（以 <code>/v1</code> 结尾，不要带 <code>/chat/completions</code>），API 密钥粘贴上方的密钥。</li>
		<li>添加模型 <code>${esc(v.model)}</code>，上下文窗口填 <code>128000</code>、最大输出填 <code>8192</code>（可按模型实际能力调整）；其它 CCB 模型按同样步骤添加。</li>
		<li>若网关对每个请求都返回 400，在该提供商的兼容设置里把输出上限字段改为 <code>max_tokens</code>（pi-ai 默认发 <code>max_completion_tokens</code>）。</li>
		<li>保存后新建会话，在模型选择器里选中该模型；已有会话的模型选择不会被改动。</li>
	</ol>`;

/* Devin：界面里同样没有可填自定义地址 / 自定义模型的入口（模型全部来自 Devin 服务端目录），
 * 唯一通道是它内置的 ACP 客户端子系统：本地注册表里登记一个 agent，Devin 负责拉起，
 * 供应商与密钥由 ~/.codex/config.toml 决定。手动配置等价于「自己写这两份文件」。 */
MANUAL_GUIDES.devin = (v) => {
	const base = v.base.replace(/\/+$/, '').replace(/\/(?:chat\/completions|responses)$/i, '').replace(/\/+$/, '');
	return `
	<div class="qa-note warn">Devin <b>没有</b>可填自定义地址 / 自定义模型的界面入口：模型全部来自 Devin 服务端下发的目录，打包进去的 CLI 也不认 OpenAI 兼容后端。CCB 走的是它内置的 <b>ACP 客户端子系统</b>，需要先装好适配器。</div>
	<ol class="qa-steps">
		<li>先装适配器（需要本机已有 Node.js / npm）：${codeBlock('npm i -g @agentclientprotocol/codex-acp')}</li>
		<li>编辑 <code>~/.codex/config.toml</code>，把默认供应商指向 CCB（密钥内联在这份文件里，<b>不会</b>进 Devin 的任何配置）：${codeBlock(`model_provider = "ccb"\nmodel = "${v.model}"\n\n[model_providers.ccb]\nname = "CCB"\nbase_url = "${base}"\nwire_api = "responses"\nexperimental_bearer_token = "${v.key}"`)}</li>
		<li><b>完全退出 Devin</b> 后，编辑用户数据目录下的 <code>acp\\registry.json</code>（当前版本在 <code>%APPDATA%\\Code\\User\\acp\\registry.json</code>；一键配置的日志里会打印实际路径），加入下面这个 agent（<b>不要</b>加 <code>cognition.ai/bundled</code>，加上会被换回内置 CLI 并要求登录）：${codeBlock('{\n  "version": "1.0.0",\n  "agents": [\n    {\n      "id": "devin-cli",\n      "name": "CCB",\n      "version": "1.0.0",\n      "description": "CCB 中转模型（通过 codex-acp 适配器）",\n      "distribution": { "npx": { "package": "@agentclientprotocol/codex-acp" } }\n    }\n  ]\n}')}</li>
		<li>重新打开 Devin，<b>信任工作区</b>（非 websocket 的本地 agent 只在已信任的工作区里才会被拉起），在 agent 选择器里选 <b>CCB</b> 新建会话即走 CCB 中转。</li>
		<li>注意：<code>devin-cli</code> 这个 id 会顶掉自带的「Devin Local」（同一 id 本地优先），删掉这条 agent 即可恢复。</li>
	</ol>`;
};

/* QoderWork / 千问办公：聊天走 worker runtime 桥接补丁，手动接入必被服务端权益拒绝，给一键失败的排查步骤 */
const qoderManualHtml = () => `
	<div class="qa-note warn">该客户端<b>暂不支持手动配置</b>：它的自定义模型请求由服务端按账号权益校验，手动填入 CCB 地址会被拒绝（表现为对话报「系统发生异常」），必须由 CCB 写入本地桥接补丁后使用。</div>
	<p>一键配置失败时，按以下步骤排查后重试：</p>
	<ol class="qa-steps">
		<li>彻底退出该客户端（包括系统托盘里的后台进程），回到本窗口重新点「一键配置并启动」。</li>
		<li>仍失败：退出 CCB，右键 CCB 图标选「以管理员身份运行」后重试（客户端装在 C:\\Program Files 等系统目录时必须管理员权限）。</li>
		<li>检查杀毒软件 / 安全管家是否拦截了对该目录的写入，必要时将 CCB 与该目录加入白名单。</li>
		<li>仍不行：把该客户端「详情」里的日志内容反馈给我们排查。</li>
	</ol>`;
/* Qoder 桌面版（国际版 / CN 版，writer=qoderappcn）：0.6.9 起的自定义模型走 settings.json
 * 顶层 providers.ccb 通道，客户端界面里没有可填自定义地址的入口（BYOK 只能从内置 Provider
 * 目录里选），因此同样不能手动接入；排查步骤里去掉桥接补丁相关说法。 */
const qoderAppManualHtml = () => `
	<div class="qa-note warn">该客户端<b>暂不支持手动配置</b>：它的界面没有可填自定义地址的入口，必须由 CCB 写入本地 <code>settings.json</code> 的 <code>providers.ccb</code> 供应商通道；是否开放自定义模型由账号服务端权限决定。</div>
	<p>一键配置失败时，按以下步骤排查后重试：</p>
	<ol class="qa-steps">
		<li>彻底退出该客户端（包括系统托盘里的后台进程），回到本窗口重新点「一键配置并启动」。</li>
		<li>确认客户端已登录账号；未登录时模型选择器不显示自定义模型。</li>
		<li>仍失败：退出 CCB，右键 CCB 图标选「以管理员身份运行」后重试（客户端装在 C:\\Program Files 等系统目录时必须管理员权限）。</li>
		<li>检查杀毒软件 / 安全管家是否拦截了对该目录的写入，必要时将 CCB 与该目录加入白名单。</li>
		<li>仍不行：把该客户端「详情」里的日志内容反馈给我们排查。</li>
	</ol>`;
MANUAL_GUIDES.qoderappcn = qoderAppManualHtml;
MANUAL_GUIDES.qoderwork = qoderManualHtml;
MANUAL_GUIDES.qwenwork = qoderManualHtml;

function manualGuideHtml(c, v) {
	const g = MANUAL_GUIDES[c.id] || MANUAL_GUIDES[c.writer] || MANUAL_GUIDES.generic;
	return g(v);
}

function renderManual() {
	const sel = $('#manualClient');
	const c = state.clients.find((x) => x.id === sel.value);
	if (!c) { $('#manualKeyRow').innerHTML = ''; $('#manualBody').innerHTML = ''; return; }
	const k = clientKey(c);
	const base = clientApiBase(c);
	const displayBase = c.writer === 'ima'
		? `${base.replace(/\/+$/, '')}${base.replace(/\/+$/, '').endsWith('/chat/completions') ? '' : '/chat/completions'}`
		: base;
	const key = (k && k.apiKey) || '';
	$('#manualKeyRow').innerHTML = `
		<div class="summary">
			<div class="sum-item"><span class="si-label">服务地址</span><span class="si-value">${esc(displayBase)}</span><button class="btn sm ghost btn-copy" data-copy="${esc(displayBase)}" type="button">复制</button></div>
			<div class="sum-item"><span class="si-label">API 密钥</span><span class="si-value">${esc(maskedKey(key))}</span><button class="btn sm ghost btn-copy" data-copy="${esc(key)}" type="button" ${key ? '' : 'disabled'}>复制</button></div>
		</div>`;
	const model = state.defaultModel || modelIds()[0] || 'glm-5.3';
	const availableModels = clientModelIds(c);
	/* 即梦只写它精选的那份模型：教程片段里的模型必须取自那一份，首推音视频理解模型 */
	const jimeng = c.writer === 'jimeng';
	const guideModel = jimeng
		? (availableModels.includes(JIMENG_PREFERRED_MODEL_ID) ? JIMENG_PREFERRED_MODEL_ID : (availableModels[0] || ''))
		: model;
	const models = jimeng ? availableModels : [model, ...availableModels.filter((id) => id !== model)];
	$('#manualBody').innerHTML = manualGuideHtml(c, { base: displayBase, key: key || 'sk-ccb-你的密钥', model: guideModel, models, hasKey: !!key });
}

async function openManual() {
	/* 未登录主视图时不可用（密钥依赖账号） */
	if (!state.user) { toast('请先登录'); return; }
	/* 下拉选项：全部可见客户端（含未检测到的，用户可能装了但没扫到） */
	const sel = $('#manualClient');
	const visible = state.clients.filter((c) => !HIDDEN_CLIENTS.has(c.id));
	sel.innerHTML = visible
		.map((c) => `<option value="${esc(c.id)}" ${(state.client === c.id) ? 'selected' : ''}>${esc(c.name)}${c.variant ? '（' + esc(c.variant) + '）' : ''}${c.installed ? '' : ' · 未检测到'}</option>`)
		.join('');
	/* 默认选中：当前详情客户端 → 第一个已安装 → 第一项 */
	if (!visible.some((c) => c.id === state.client)) {
		const first = visible.find((c) => c.installed) || visible[0];
		if (first) sel.value = first.id;
	}
	$('#manualDim').hidden = false;
	$('#manualModal').hidden = false;
	renderManual();
	/* 密钥懒获取：先渲染占位，拿到后刷新（复制按钮解除禁用） */
	const c = state.clients.find((x) => x.id === sel.value);
	if (c && c.provider && !state.keys[c.provider]) {
		await ensureKey(c.provider);
		renderManual();
	}
}

function closeManual() {
	$('#manualDim').hidden = true;
	$('#manualModal').hidden = true;
}

/* 版本闸门弹窗：列出不是最新版的客户端。只有「我知道了」，没有「继续配置」——
 * 旧版客户端的写入方式与新版可能不同，强行写入容易出现「配置成功却没效果」。 */
function openUpgradeModal(outdated) {
	$('#upgradeList').innerHTML = outdated.map((c) => {
		const v = c.versionInfo || {};
		return `<div class="upgrade-item"><b>${esc(c.name)}</b><span>当前 ${esc(v.current || '未识别')} · 最新 ${esc(v.latest || '未知')}</span></div>`;
	}).join('');
	$('#upgradeDim').hidden = false;
	$('#upgradeModal').hidden = false;
}

function closeUpgradeModal() {
	$('#upgradeDim').hidden = true;
	$('#upgradeModal').hidden = true;
}

const upgradeOpen = () => !$('#upgradeModal').hidden;

/* ================= 客户端卡片 ================= */
/* 客户端图标：优先用真实品牌图标（icons/<brand>.png），加载失败回退到字母徽标 */
function clientIcon(c, cls) {
	if (c.icon) {
		return `<div class="cicon img ${cls || ''}" style="--a:${c.accent}"><img src="icons/${esc(c.icon)}.png" alt="" loading="lazy" onerror="this.parentNode.classList.remove('img');this.remove();this.parentNode.innerHTML='<span>${esc(c.glyph || '')}</span>';" /></div>`;
	}
	const wide = c.glyph && c.glyph.length > 1;
	return `<div class="cicon ${cls || ''}" style="--a:${c.accent}"><span class="${wide ? 'wide' : ''}">${esc(c.glyph)}</span></div>`;
}

/* Qoder IDE 系（qoder-intl 国际版 / qoder-cn 中国版）暂不可用：两者的聊天推理都在
 * Qoder 云端执行，模型端点由服务端按「服务商」写死，客户端无法指向第三方中转。逐步取证：
 *   1) CN IDE 的推理请求发往 gateway.qoder.com.cn/algo/api/v2/service/pro/sse/
 *      agent_chat_generation，鉴权用 Qoder 登录 token（不是 per-model 的 sk-ccb 密钥），
 *      请求体 CosyClient 加密（Encode=1）→ 本地 MITM 既识别不出、也改不了。
 *   2) 自定义模型的「服务商」是服务端下发的固定 7 家（bailian/qwencloud-cn/zhipu/kimi/
 *      minimax/deepseek/xiaomi-china），fields 只有 api_key，没有 endpoint/base_url 输入项。
 *   3) 实测两点互证（2026-10-07）：provider='custom'（自造 key）→ 云端 100400
 *      「Failed to generate custom pool」；provider='zhipu'（官方已知 key）→ 池建起来了，
 *      但按智谱官方端点鉴权我们的 sk-ccb → 「自定义模型认证失败」。即端点永远在官方，
 *      条目里的 baseUrl 不被采用（v3 挂 deepseek 时也是同一结论）。
 * 客户端仍保留写入器（老用户可回滚），但不再出现在一键配置清单里。
 * 已打通的是：Qoder CN 桌面版（qoder-app-cn，本机运行 worker + qoderbridge 桥）、
 * QoderWork 系（qoderwork-cn / qoderwork-intl，同 worker 桥方案）。 */
const UNSUPPORTED = new Set(['qoder-intl', 'qoder-cn']);
/* Kimi 桌面版从用户入口移除；主进程写入器保留，供已有配置回滚。 */
const HIDDEN_CLIENTS = new Set([...UNSUPPORTED, 'kimi']);

function clientStatus(c) {
	if (UNSUPPORTED.has(c.id)) return { cls: 'st-unsupported', label: '暂不可用' };
	if (!c.installed) return { cls: 'st-missing', label: '未检测到' };
	/* 用户强制的自定义路径与该客户端对不上（如把 Trae 指到 Qoder 目录），
	 * 或之前指定的路径已失效：仍允许配置/启动，但卡片标黄提示「路径待核对」。 */
	if (c.details && (c.details.pathMatched === 'none' || c.details.pathMatched === 'stale'))
		return { cls: 'st-warn', label: '路径待核对' };
	if (state.running[c.id]) return { cls: 'st-running', label: '配置中…' };
	const r = state.results[c.id];
	if (!r) return { cls: 'st-pending', label: '待配置' };
	return r.ok
		? { cls: 'st-done', label: '已配置 ✓' }
		: { cls: 'st-fail', label: '失败 · 点详情' };
}

/* 按 id 取当前检测结果（事件回调里多处用到） */
function c0(id) { return state.clients.find((x) => x.id === id); }

/* 保存路径后的提示语，按匹配等级区分，让用户知道是否需要进一步核对 */
function pathMatchToast(r, c) {
	const name = (c && c.name) || '客户端';
	if (!r || !r.ok) return `${name} 路径已保存`;
	if (r.matched === 'strong') return `${name} 路径已保存，已定位程序`;
	if (r.matched === 'medium') return `${name} 路径已保存，但程序名未确认，建议核对`;
	return `${name} 路径已保存`;
}

function renderClients() {
	/* 已下架或暂不可用的客户端不渲染卡片。 */
	const visible = state.clients.filter((c) => !HIDDEN_CLIENTS.has(c.id));
	$('#clientGrid').innerHTML = visible.map((c) => {
		const st = clientStatus(c);
		const checked = !!state.selection[c.id];
		const unsupported = UNSUPPORTED.has(c.id);
		const disabled = !c.installed || unsupported;
		return `
		<div class="client-card ${checked && !disabled ? 'sel' : ''} ${disabled ? 'disabled' : ''} ${unsupported ? 'unsupported' : ''}" data-client="${c.id}">
			<div class="cc-check"><input type="checkbox" ${checked && !unsupported ? 'checked' : ''} ${disabled ? 'disabled' : ''} aria-label="选择 ${esc(c.name)}" /></div>
			<div class="cc-top">
				${clientIcon(c)}
				<div class="cc-name" title="${esc(c.name)}${c.variant ? `（${esc(c.variant)}）` : ''}">${esc(c.name)}${c.variant ? `<span class="variant">${esc(c.variant)}</span>` : ''}</div>
			</div>
			<div class="cc-desc">${esc(c.vendor)} · ${unsupported ? '暂不可用' : '全自动写入'}</div>
			<div class="cc-badges">
				<span class="badge ${st.cls}">${st.label}</span>
				<button class="btn sm ghost detail-btn" data-detail="${c.id}" type="button">详情</button>
			</div>
		</div>`;
	}).join('');
	renderGuideHints();
}

function selectableClients() {
	return state.clients.filter((c) => c.installed && !HIDDEN_CLIENTS.has(c.id));
}

/* 单选模式：每次只能配置并启动一个客户端，默认选中第一个可配置的 */
function defaultSelection() {
	if (state.selectionInit) return;
	state.selectionInit = true;
	const first = selectableClients()[0];
	if (first) state.selection[first.id] = true;
}

/* 点卡片切换选择：选中新卡片时自动取消其它（单选）；再点已选中的卡片则取消选择 */
function toggleSelect(id) {
	if (state.selection[id]) {
		state.selection = {};
	} else {
		state.selection = { [id]: true };
	}
	renderClients();
}

/* ================= 一键配置并启动 ================= */
const BTN_HTML = `<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2L3 14h7l-1 8 10-12h-7l1-8z"/></svg> 一键配置并启动`;

/* 版本闸门：一键配置前查一次选中客户端的在线最新版本，确认落后（update-available）
 * 就弹窗要求先升级，本次不写入、不关闭、不启动任何客户端。
 * 查不到在线版本（MSIX 包、多数客户端没有可识别的更新源）或查询失败一律放行：
 * 把「无法确认」也拦下会让一键配置基本不可用。 */
async function ensureClientsUpToDate() {
	const selected = state.clients.filter((c) => state.selection[c.id] && c.installed && !HIDDEN_CLIENTS.has(c.id)).slice(0, 1);
	if (!selected.length) return true;
	let fresh;
	try {
		fresh = await window.ccb.checkClientVersions();
	} catch (e) {
		toast('客户端版本检测失败，已跳过版本检查：' + ((e && e.message) || e || '未知错误'));
		return true;
	}
	const versions = new Map((Array.isArray(fresh) ? fresh : []).map((c) => [c.id, c.versionInfo]));
	state.clients = state.clients.map((c) => (versions.has(c.id) ? { ...c, versionInfo: versions.get(c.id) } : c));
	renderClients();
	renderPanel();
	const outdated = selected
		.map((c) => state.clients.find((x) => x.id === c.id))
		.filter((c) => c && c.versionInfo && c.versionInfo.status === 'update-available');
	if (!outdated.length) return true;
	openUpgradeModal(outdated);
	return false;
}

async function applyAll() {
	const btn = $('#applyAllBtn');
	btn.disabled = true;
	btn.innerHTML = '正在检测客户端版本…';

	try {
		if (!(await ensureClientsUpToDate())) return;
		btn.innerHTML = '正在自动配置…';
		await applyAllInner();
	} catch (e) {
		/* IPC 异常（主进程处理抛错、窗口重载等）必须有可见反馈——
		 * 否则只有 finally 恢复按钮，用户看到「没反应」，无从排查 */
		toast('配置过程出错：' + ((e && e.message) || e || '未知错误'));
	} finally {
		btn.disabled = false;
		btn.innerHTML = BTN_HTML;
	}
}

async function applyAllInner() {
		/* 1. 校验登录态并刷新余额 */
		const p = await window.ccb.api.profile();
		if (p.error || !p.user) {
			/* 只有确属登录态失效才强制登出：网络抖动（超时 / DNS 失败 / 服务端 5xx）
			 * 也会走到这里，一律当「登录已过期」处理会把用户莫名登出、流程被迫中断
			 * （服务端登录失效的固定文案是「未登录或登录已过期」） */
			const msg = (p && p.error) || '获取账号信息失败';
			if (/未登录|已过期/.test(msg)) {
				toast('登录已过期，请重新登录');
				await doLogout();
			} else {
				toast(`${msg}，请检查网络后重试`);
			}
			return;
		}
		setUser(p.user, p.usage);
		if (!(Number(p.user.credits) > 0)) toast('提示：当前余额为 0，建议先在上方兑换卡密');

		/* 2. 获取模型列表 */
		let list = [];
		const m = await window.ccb.api.models();
		if (m && Array.isArray(m.models)) {
			list = filterAvailableModels(m.models);
		}
		if (!list.length) {
			const k = await ensureKey('openai');
			if (k) {
				const v = await window.ccb.verifyKey(k.baseUrl || state.apiBase, k.apiKey);
				if (v.ok) {
					/* 中转站 /v1/models 只给 id、不带模态：优先用本地缓存（带模态）按中转站
					 * 实际提供的 id 取交集，实在没有缓存才退回纯 id 列表（全部按文本处理） */
					const live = new Set(v.models);
					const cached = filterAvailableModels(state.models);
					list = cached.length
						? cached.filter((x) => live.has(x.id))
						: filterAvailableModels(v.models.map((id) => ({ id })));
					if (cached.length && !list.length) list = cached;
				}
			}
		}
		if (!list.length && state.models.length) {
			/* 配置写入本身是纯本地操作：模型接口临时不可用（中转站抖动 / 账号服务
			 * 缓存未热）不该拦住整次配置，退回本地缓存列表继续，让用户先配好 */
			list = filterAvailableModels(state.models);
			toast('模型列表暂时获取失败，已使用本地缓存的模型列表继续配置');
		}
		if (!list.length) {
			toast('未获取到可用模型，请稍后重试');
			return;
		}
		state.models = toStateModels(list);
		ensureDefaultModel();
		persist();
		renderModels();

		/* 3. 选中的客户端（单选：每次只配置并启动一个；slice 兜底防状态异常多选） */
		const selected = state.clients.filter((c) => state.selection[c.id] && c.installed && !HIDDEN_CLIENTS.has(c.id)).slice(0, 1);
		if (!selected.length) {
			toast('请先选择要配置的客户端');
			return;
		}

		/* 4. 拉取各 provider 的平台密钥（写入前强制刷新：密钥可能在网页端被重置/
		 * 吊销，拿会话缓存的旧密钥写进客户端会出现「配置成功但调用一直 401」） */
		const providers = [...new Set(selected.map((c) => c.provider).filter(Boolean))];
		for (const prov of providers) {
			const k = await ensureKey(prov, { force: true });
			if (!k) toast(`获取 ${prov} 平台密钥失败，相关客户端可能配置不完整`);
		}

		/* 5. 写入全部客户端配置 */
		state.results = {};
		state.running = {};
		for (const c of selected) {
			const k = clientKey(c) || {};
			state.running[c.id] = true;
			renderClients();
			try {
				if (!k.apiKey) {
					/* 密钥没拿到就不进写入器了：它只会报「缺少 API Key」，用户看不出
					 * 真正原因（登录过期 / 网络异常），把原因直接写进结果与日志 */
					const why = keyFetchError() || '获取平台密钥失败，请检查网络后重试';
					state.lastLog[c.id] = { ok: false, text: why };
					state.results[c.id] = { ok: false, text: why, warning: null, error: why, launch: null, proxyError: null, closed: false };
				} else {
					const r = await window.ccb.applyConfig(c.id, {
						apiKey: k.apiKey,
						apiBase: clientApiBase(c),
						anthropicBase: state.keys['anthropic'] ? (state.keys['anthropic'].baseUrl || state.anthropicBase) : state.anthropicBase,
						models: clientModelIds(c),
						defaultModel: state.defaultModel,
						cursorMitm: c.id === 'cursor' ? { enabled: state.cursorMode === 'mitm' } : undefined,
					});
					/* 本地代理（Qoder CN / Cursor MITM）启动失败必须浮出来：配置虽然写进去了，
					 * 但客户端的推理请求会全部转发失败——此前 proxy 结果被静默丢弃，
					 * 用户看到「已配置并启动」却一条消息都发不出去 */
					const proxyError =
						r.ok && r.proxy && r.proxy.ok === false
							? `本地代理启动失败（${r.proxy.error || '未知原因'}），客户端请求将无法转发到 CCB，请在「详情」里点「重新写入配置」重试`
							: null;
					const text = (r.log || [])
						.concat(r.ok ? [] : [r.error || '写入失败'])
						.concat(proxyError ? [proxyError] : [])
						.join('\n');
					state.lastLog[c.id] = { ok: !!r.ok, text };
					state.results[c.id] = {
						ok: !!r.ok, text, warning: r.warning || null, error: r.error || null,
						launch: r.keepRunning ? { status: 'launched', message: '已启动' } : null,
						proxyError,
						closed: !!r.closed,
					};
				}
			} catch (e) {
				/* 单个客户端的 IPC 异常记入结果继续走完流程，不能把 running 卡死在「配置中…」 */
				const why = '配置过程出错：' + ((e && e.message) || e || '未知错误');
				state.lastLog[c.id] = { ok: false, text: why };
				state.results[c.id] = { ok: false, text: why, warning: null, error: why, launch: null, proxyError: null, closed: false };
			} finally {
				state.running[c.id] = false;
				renderClients();
			}
		}

		/* 6. 启动 / 重启全部选中客户端 */
		for (const c of selected) {
			if (!state.results[c.id]) state.results[c.id] = { ok: null, text: '', error: null, launch: null, proxyError: null, closed: false };
			/* 写入没成功就不启动：launchClient 会先强杀正在运行的客户端，配置没写成却把
			 * 用户正在用的客户端关掉（未保存内容丢失），重启后也还是旧配置。 */
			if (state.results[c.id].ok !== true) continue;
			try {
				if (!state.results[c.id].launch) {
					const l = await window.ccb.launchClient(c.id);
					state.results[c.id].launch = l;
				}
			} catch (e) {
				state.results[c.id].launch = { status: 'failed', message: '启动请求失败：' + ((e && e.message) || e) };
			}
			renderClients();
		}

	showSummary(selected);
	const proxyFailNames = selected
		.filter((c) => { const r = state.results[c.id] || {}; return r.ok && r.proxyError; })
		.map((c) => c.name);
	const doneNames = selected.filter((c) => state.results[c.id] && state.results[c.id].ok).map((c) => c.name);
	const needLoginNames = selected.filter((c) => {
		const r = state.results[c.id] || {};
		if (!clientLoginReq(c)) return false;
		/* 失败 ≠ 未登录：只有错误明说未登录才提醒登录，其余失败交给摘要区的真实原因 */
		if (r.ok === false) return isClientLoginError(c, r.error);
		return !!r.warning;
	}).map((c) => c.name);
	const warnN = selected.filter((c) => {
		const r = state.results[c.id] || {};
		return r.ok && r.warning && !clientLoginReq(c);
	}).length;
	if (proxyFailNames.length) {
		toast(`${proxyFailNames.join('、')} 本地代理启动失败，客户端请求可能无法转发，请在「详情」里重试`);
	} else if (needLoginNames.length) {
		toast(`${needLoginNames.join('、')} 还差一步：先在客户端登录，再回来重新配置`);
	} else if (doneNames.length && warnN) {
		toast(`${doneNames.join('、')} 配置完成，需在客户端模型选择器里选一次 CCB 模型`);
	} else if (doneNames.length) {
		toast(`${doneNames.join('、')} 已配置并启动，即可直接使用`);
	}
	$('#allSummary').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

/* ================= 使用前提 / 后续步骤 =================
 * 各客户端的写入方式对「客户端登录态」的依赖不同（均为实测结论，勿凭产品名臆测）：
 *   - Trae 系（traeui）：自定义模型保存在 Trae 账号里，客户端未登录时界面上没有模型选择器，
 *     写入会被跳过 —— 必须先登录，再回来重跑一键配置。
 *   - WorkBuddy（workbuddyui）：界面默认模型按登录账号 uid 写入，未登录取不到 uid，
 *     只能把模型登记进列表、默认模型设不上 —— 登录后重跑，或在模型列表里手动选一次。
 *   - 其余客户端（CodeBuddy / ZCode / Cursor 等）：写入不依赖登录，打开即用；
 *     个别情况下界面当前模型没设上（写入器会带 warning），按提示手动选一次即可。
 * 一键配置完成后按实际结果给这些客户端醒目提示，省得用户以为「配置成功了却没效果」。
 */
const TRAE_IDS = new Set(['trae-intl', 'trae-cn']);

/** 该客户端是否要求先在客户端里登录才能写入；返回 null 表示打开即用 */
function clientLoginReq(c) {
	if (TRAE_IDS.has(c.id)) return 'Trae 账号';
	if (c.writer === 'workbuddy') return 'WorkBuddy 账号';
	/* QoderWork：BYOK 模型目录按登录账号存（~/.qoderworkcn/.models/<uid>），
	 * 未登录过则 .models 不存在，写入器会直接报「先启动并登录一次」 */
	if (c.writer === 'qoderwork') return 'Qoder 账号';
	if (c.writer === 'qwenwork') return '千问账号';
	if (c.writer === 'kimi') return 'Kimi 账号';
	if (c.writer === 'marvis') return 'Marvis 账号';
	if (c.writer === 'teleagent') return 'TeleAgent 账号';
	if (c.writer === 'ima') return 'ima 账号';
	return null;
}

function isClientLoginError(c, error) {
	return /未登录/.test(error || '') || (c.writer === 'teleagent' && /请先登录/.test(error || ''));
}

/** 一键配置后的「后续步骤」块；返回空串表示该客户端不需要用户再做什么 */
function nextStepsHtml(c) {
	const r = state.results[c.id] || {};
	const name = esc(c.name + (c.variant ? ' · ' + c.variant : ''));
	const login = clientLoginReq(c);

	/* 1) 写入失败：只有明确的客户端登录错误才给登录指引；
	 * 其余失败（超时 / 界面没就绪 / 提交被拦）给真实原因与重试指引，
	 * 免得已登录的用户被登录提示误导 */
	if (!r.ok) {
		if (!login) return '';
		if (c.writer === 'qwenwork' && /桥接失败/.test(r.error || '')) {
			/* 锚点对不上 = 客户端比 CCB 新，再让用户升级客户端没意义 */
			const steps = /版本不兼容/.test(r.error || '')
				? `<li>你的千问办公比当前 CCB 新：<b>升级 CCB 到最新版</b>（千问办公不用动）。</li>
					<li>升级后重新打开本窗口，再点一次「一键配置并启动」。</li>`
				: `<li>打开千问办公，检查更新并<b>升级到最新版</b>。</li>
					<li>升级后重启千问办公，再回到本窗口，重新点一次「一键配置并启动」。</li>`;
			return `<div class="as-steps fail">
				<div class="as-steps-head">${ICON_WARN}<span><b>${name}</b> 配置未完成：${esc(r.error || '未知原因')}</span></div>
				<ol class="as-steps-list">
					${steps}
					<li>仍然失败：点开「详情」查看日志，把日志内容反馈给我们排查。</li>
				</ol>
			</div>`;
		}
		if (!isClientLoginError(c, r.error)) {
			return `<div class="as-steps fail">
				<div class="as-steps-head">${ICON_WARN}<span><b>${name}</b> 配置未完成：${esc(r.error || '未知原因')}</span></div>
				<ol class="as-steps-list">
					<li>稍等片刻后回到本窗口，重新点一次「一键配置并启动」。</li>
					<li>多次失败：点开「详情」查看日志，把日志内容反馈给我们排查。</li>
				</ol>
			</div>`;
		}
		return `<div class="as-steps fail">
			<div class="as-steps-head">${ICON_WARN}<span><b>${name}</b> 还差一步：先在客户端登录，再回来重新配置</span></div>
			<ol class="as-steps-list">
				<li>打开 <b>${name}</b>，用你的 <b>${login}</b> 登录。</li>
				<li>回到本窗口，重新点一次「一键配置并启动」。${c.writer === 'teleagent' ? '登录并完成账号激活后，CCB 会写入供应商、模型和首页默认模型。' : '登录后全部模型会写进账号并自动设为当前模型，不需要在模型选择器里手动切换。'}</li>
			</ol>
			<div class="as-steps-note">${c.writer === 'teleagent' ? 'TeleAgent 的官方配置服务要求账号已激活；未登录时 CCB 会在写入前停止。' : '自定义模型保存在客户端账号里，未登录时客户端不提供模型选择器，CCB 无法写入。'}</div>
		</div>`;
	}

	if (c.writer === 'qoderappcn' && r.warning) {
		return `<div class="as-steps warn">
			<div class="as-steps-head">${ICON_WARN}<span><b>${name}</b> 原生模型配置已写入，客户端可用性待确认</span></div>
			<div class="as-steps-text">${esc(r.warning)}</div>
			<ol class="as-steps-list">
				<li>在聊天模型选择器的 CCB 分组中选择模型并发送消息确认。</li>
				<li>出现「当前版本暂不支持自定义模型」时，向 Qoder 支持或组织管理员确认 BYOK 权限。</li>
			</ol>
		</div>`;
	}

	if (c.writer === 'kimi') {
		return `<div class="as-steps warn">
			<div class="as-steps-head">${ICON_WARN}<span><b>${name}</b>：原生 BYOK 配置已写入，但当前客户端未开放自定义模型界面时仍不能使用</span></div>
			<div class="as-steps-text">Kimi 会验证并激活 CCB 来源，但是否展示该来源由官方可用性条件决定；若菜单中没有 CCB，重复写入或重启无法绕过此限制。</div>
		</div>`;
	}

	if (c.writer === 'ima') {
		return `<div class="as-steps ${r.warning ? 'warn' : 'ok'}">
			<div class="as-steps-head">${r.warning ? ICON_WARN : ICON_OK}<span><b>${name}</b>：${r.warning ? '部分模型未完成配置，其余模型已生效' : 'CCB 模型已写入，两个首选模型均已设置'}</span></div>
			${r.warning ? `<div class="as-steps-text">${esc(r.warning)}</div>` : ''}
			<ol class="as-steps-list">
				<li><b>问问ima</b> 和 <b>我的copilot</b> 的首选模型均已设为所选默认模型，新对话不需要再手动切换。</li>
				<li>其他自定义模型、官方模型、知识库和既有会话保持不变。${r.warning && r.warning.includes('同名') ? '如需接管被保留的同名条目，请先确认并删除该用户条目，再重新一键配置。' : ''}</li>
			</ol>
		</div>`;
	}

	if (c.writer === 'teleagent') {
		return `<div class="as-steps ok">
			<div class="as-steps-head">${ICON_OK}<span><b>${name}</b>：CCB 供应商、模型和首页默认模型已写入</span></div>
			<ol class="as-steps-list">
				<li>下一次从首页新建对话会使用所选 CCB 模型。</li>
				<li>已有对话、其他 Agent 的选择和其他供应商保持不变；需要时请在对应模型选择器中切换。</li>
			</ol>
		</div>`;
	}

	if (c.writer === 'marvis') {
		return `<div class="as-steps ${r.warning ? 'warn' : 'ok'}">
			<div class="as-steps-head">${r.warning ? ICON_WARN : ICON_OK}<span><b>${name}</b>：${r.warning ? '模型已写入，但首页选择尚未确认' : 'CCB 模型已写入并选为首页模型'}</span></div>
			${r.warning ? `<div class="as-steps-text">${esc(r.warning)}</div>` : ''}
			<ol class="as-steps-list">
				<li>保持当前 Marvis 窗口打开，下一次新建对话会使用所选 CCB 模型。</li>
				<li>Marvis 重启后首页会恢复官方默认模型；请重新选择 CCB 模型，或重新运行一键配置。</li>
			</ol>
		</div>`;
	}

	if (c.writer === 'lobsterai') {
		return `<div class="as-steps ok">
			<div class="as-steps-head">${ICON_OK}<span><b>${name}</b>：CCB 供应商、模型和主 Agent 默认选择已写入</span></div>
			<ol class="as-steps-list">
				<li>新建主 Agent 对话会使用所选 CCB 模型。</li>
				<li>已有对话和其他 Agent 的独立模型选择保持不变；需要时请在对应模型选择器中切换到 CCB。</li>
			</ol>
		</div>`;
	}

	if (c.writer === 'aionclaw') {
		return `<div class="as-steps ok">
			<div class="as-steps-head">${ICON_OK}<span><b>${name}</b>：CCB 供应商、模型和全局默认模型已写入</span></div>
			<ol class="as-steps-list">
				<li>重新打开 AionClaw 后，新对话默认使用所选 CCB 模型；未单独设置模型的 Agent 会继承此默认值。</li>
				<li>已有对话的独立模型覆盖和其他 Agent 已明确设置的模型不会被一键配置改写；需要时请手动切换到 CCB。</li>
			</ol>
		</div>`;
	}

	if (c.writer === 'claudecode') {
		return `<div class="as-steps ok">
			<div class="as-steps-head">${ICON_OK}<span><b>${name}</b>：CCB 网关、模型与默认模型已写入</span></div>
			<ol class="as-steps-list">
				<li>在 Claude Desktop 中打开 <b>Code</b> 标签页；每个新会话都会使用 CCB 中所选的默认模型。</li>
				<li>已有对话若沿用之前的模型，请在该对话的模型选择器中手动切换。</li>
				<li>一键方式使用 Windows 用户托管策略和本地 CCB 模型目录代理；安装版会恢复后台代理，便携版请保持 CCB 运行。</li>
				<li>点「回滚」可恢复原策略并停止本地 CCB 代理；应用内第三方推理设置页会只读。</li>
			</ol>
		</div>`;
	}

	if (c.writer === 'jimeng') {
		const written = clientModelIds(c);
		const pick = written.includes(JIMENG_PREFERRED_MODEL_ID)
			? JIMENG_PREFERRED_MODEL_ID
			: (written[0] || JIMENG_PREFERRED_MODEL_ID);
		return `<div class="as-steps warn">
			<div class="as-steps-head">${ICON_WARN}<span><b>${name}</b>：CCB 模型已写入本地模型清单，但默认模型仍是即梦官方模型</span></div>
			<ol class="as-steps-list">
				<li>确认 <b>即梦</b> 已登录账号（未登录时本地 agent 不启动，模型选择器里看不到自定义模型）。</li>
				<li>在对话的模型选择器里选一次带 <b>ccb-</b> 前缀的模型（音视频素材建议用 <code>ccb-${esc(pick)}</code>，其余为文本模型）。</li>
				<li>模型选择按对话保存，<b>每个新对话都要重新选一次</b>；官方模型和其他对话不受影响。</li>
			</ol>
			<div class="as-steps-note">即梦的默认模型写死在安装目录里，没有可写通道，CCB 无法替你设为默认。</div>
		</div>`;
	}

	if (c.writer === 'perplexity') {
		return `<div class="as-steps warn">
			<div class="as-steps-head">${ICON_WARN}<span><b>${name}</b>：CCB 推理端点已写入，但只在 Local mode 下生效</span></div>
			<ol class="as-steps-list">
				<li>在 Perplexity 里进入 <b>Local mode</b>；官方搜索与问答仍走 Perplexity 自己的模型，不受影响。</li>
				<li>若客户端提示 Local mode 不可用（订阅或 GPU 显存不足），CCB 写入的端点同样不会被调用。</li>
				<li>端点返回多个模型时，在 <b>Settings → Advanced → Model</b> 里切换；Vision 默认关闭，需要读图时自行打开。</li>
			</ol>
		</div>`;
	}

	if (c.writer === 'kirocrew') {
		return `<div class="as-steps warn">
			<div class="as-steps-head">${ICON_WARN}<span><b>${name}</b>：CCB 已写入 KiroCrew 的 codex 通道配置，但需要本机装有 codex-acp 适配器</span></div>
			<ol class="as-steps-list">
				<li>确认已执行 <code>npm i -g @agentclientprotocol/codex-acp</code>（需要本机有 Node.js / npm）；没装的话 KiroCrew 新建会话会报 <code>codex-acp not found</code>。</li>
				<li>重新打开 KiroCrew 后新建会话，即走 CCB 中转；它<b>不需要</b>登录 Kiro 账号。</li>
				<li>密钥只写在 <code>~/.codex/config.toml</code> 里，不会进 KiroCrew 的配置与加密库；CCB 写入前已自动结束残留的 KiroCrew 网关进程。</li>
			</ol>
		</div>`;
	}

	if (c.writer === 'devin') {
		return `<div class="as-steps warn">
			<div class="as-steps-head">${ICON_WARN}<span><b>${name}</b>：CCB 已写入 Devin 的本地 ACP agent 与 Codex 供应商配置，但需要本机装有 codex-acp 适配器</span></div>
			<ol class="as-steps-list">
				<li>确认已执行 <code>npm i -g @agentclientprotocol/codex-acp</code>（需要本机有 Node.js / npm）；没装的话 Devin 会在首次拉起时用 <code>npx</code> 现下载。</li>
				<li>重新打开 Devin 后<b>信任工作区</b>，在 agent 选择器里选 <b>CCB</b> 新建会话即走 CCB 中转；它<b>不需要</b>登录 Devin 账号。</li>
				<li>配置期间自带的「Devin Local」被同名的本地 agent 顶掉（本地注册表优先），Devin Cloud 不受影响；在「详情」里点「回滚」即可恢复。</li>
				<li>密钥只写在 <code>~/.codex/config.toml</code> 里，不进 Devin 的任何配置。</li>
			</ol>
		</div>`;
	}

	if (c.writer === 'loomy') {
		return `<div class="as-steps ok">
			<div class="as-steps-head">${ICON_OK}<span><b>${name}</b>：CCB 供应商、模型与新对话默认模型已写入</span></div>
			<ol class="as-steps-list">
				<li>重新打开 Loomy 后，<b>新建对话</b>会直接使用所选 CCB 模型。</li>
				<li>已有对话保留各自原来的模型，需要时在该对话的模型选择器里切到 CCB。</li>
			</ol>
		</div>`;
	}

	/* 2) 写入成功，但界面默认模型没设上（未登录 / 界面取不到模型选择器） */
	if (r.warning) {
		const steps = login
			? [
					`打开 <b>${name}</b>，用你的 <b>${login}</b> 登录。`,
					'回到本窗口点「一键配置并启动」（或在「详情」里点「重新写入配置」）—— 登录后界面默认模型会自动设为 CCB 的。',
					`不想重配也行：打开 <b>${name}</b>，在模型选择器里选一次带 <b>CCB</b> 的模型。`,
				]
			: [`打开 <b>${name}</b>，在模型选择器里选一次带 <b>CCB</b> 的模型。`];
		return `<div class="as-steps warn">
			<div class="as-steps-head">${ICON_WARN}<span><b>${name}</b>：模型已写入，但还差一步才能用上</span></div>
			<div class="as-steps-text">${esc(r.warning)}</div>
			<ol class="as-steps-list">${steps.map((s) => `<li>${s}</li>`).join('')}</ol>
		</div>`;
	}

	/* 3) 需要登录的客户端写入成功 = 当时已登录，明确告知不用再手动切模型 */
	if (login) {
		return `<div class="as-steps ok">
			<div class="as-steps-head">${ICON_OK}<span><b>${name}</b>：模型已随登录账号写入并设为当前模型，<b>不需要再手动切换</b>（若打开后仍显示别的模型，在模型选择器里选一次带 CCB 的即可）</span></div>
		</div>`;
	}
	return '';
}

function showSummary(selected) {
	const el = $('#allSummary');
	const lines = selected.map((c) => {
		const r = state.results[c.id] || {};
		const launch = r.launch || {};
		const launched = launch.status === 'launched' || launch.status === 'restarted';
		const name = esc(c.name + (c.variant ? ' · ' + c.variant : ''));

		/* 本地代理没起来：配置虽已写入，客户端请求也发不出去——按失败醒目提示 */
		if (r.ok && r.proxyError) {
			return `<div class="as-line fail"><b>${name}</b>：${esc(r.proxyError)}</div>`;
		}
		if (r.ok && launched && c.writer === 'qoderappcn' && r.warning) {
			return `<div class="as-line warn"><b>${name}</b> 原生配置已写入并启动，模型可用性待客户端确认。</div>`;
		}
		if (r.ok && launched && c.writer === 'kimi') {
			return `<div class="as-line warn"><b>${name}</b>：原生 BYOK 配置已写入；${esc(r.warning || '自定义模型入口是否开放由 Kimi 官方可用性条件决定，请确认模型菜单中实际显示 CCB 后再使用')}。</div>`;
		}
		if (r.ok && launched && c.writer === 'marvis') {
			return `<div class="as-line ${r.warning ? 'warn' : 'ok'}"><b>${name}</b>：${esc(r.warning || 'CCB 模型已写入并选为首页模型；当前窗口的下一次新对话生效，重启后需重新选择')}。</div>`;
		}
		if (r.ok && launched && c.writer === 'ima') {
			return `<div class="as-line ${r.warning ? 'warn' : 'ok'}"><b>${name}</b>：${esc(r.warning || 'CCB 模型已写入，问问ima与我的copilot的首选模型均已设置')}。</div>`;
		}
		if (r.ok && c.writer === 'jimeng') {
			return `<div class="as-line warn"><b>${name}</b>：CCB 模型已写入本地模型清单${launched ? '并' + (launch.status === 'restarted' ? '自动重启' : '启动') : ''}；每个对话仍要在模型选择器里选一次 ccb- 前缀的模型。</div>`;
		}
		if (r.ok && c.writer === 'perplexity') {
			return `<div class="as-line warn"><b>${name}</b>：CCB 推理端点已写入${launched ? '并' + (launch.status === 'restarted' ? '自动重启' : '启动') : ''}；仅在 Local mode 下生效。</div>`;
		}
		if (r.ok && c.writer === 'kirocrew') {
			return `<div class="as-line warn"><b>${name}</b>：codex 通道与 Codex 供应商配置已写入${launched ? '并' + (launch.status === 'restarted' ? '自动重启' : '启动') : ''}；需本机已装 codex-acp 适配器。</div>`;
		}
		if (r.ok && c.writer === 'devin') {
			return `<div class="as-line warn"><b>${name}</b>：本地 ACP agent 与 Codex 供应商配置已写入${launched ? '并' + (launch.status === 'restarted' ? '自动重启' : '启动') : ''}；需本机已装 codex-acp 适配器并信任工作区，配置期间 Devin Local 被顶掉。</div>`;
		}
		if (r.ok && launched && r.warning) {
			return `<div class="as-line warn"><b>${name}</b>：模型已写入，但${esc(r.warning)}。可稍后在「详情」中重试。</div>`;
		}
		if (r.ok && launched) {
			const writtenModels = c.writer === 'cline' ? '默认模型' : '全部模型';
			return `<div class="as-line ok"><b>${name}</b>：已写入${writtenModels}并${launch.status === 'restarted' ? '自动重启' : '启动'}，打开即可使用。</div>`;
		}
		if (r.ok) {
			return `<div class="as-line warn"><b>${name}</b>：配置已写入，但${esc(launch.message || '启动失败')}。可稍后在「详情」中重试。</div>`;
		}
		const closedHint = r.closed ? '；客户端在写入前已被自动关闭，未重新启动，请手动打开' : '';
		return `<div class="as-line fail"><b>${name}</b>：${esc(r.error || '配置失败')}，点击「详情」查看日志${closedHint}。</div>`;
	});

	/* 后续步骤：写入完成后还需要用户回客户端补一步的（登录 / 选模型），逐客户端写明 */
	const steps = selected.map(nextStepsHtml).filter(Boolean);

	el.innerHTML = lines.join('') + steps.join('');
	el.style.display = lines.length || steps.length ? '' : 'none';
}

/* ================= 详情面板 ================= */
function noKeyWarn(c) {
	const k = clientKey(c);
	if (k) return '';
	return `<div class="warnbox"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>
	<div>平台密钥尚未获取，正在自动获取…（也可点击「一键配置」）</div></div>`;
}

function jimengModelNote(c) {
	if (c.writer !== 'jimeng') return '';
	const ids = clientModelIds(c);
	return ids.length
		? `<div class="warnbox"><div>即梦只写 CCB 为它精选的模型，CCB 只写入：${esc(ids.join('、'))}；其余模型不会写进即梦，视频 / 图像 / 语音生成仍走即梦官方接口。</div></div>`
		: `<div class="warnbox"><div>即梦只能写 CCB 为它精选的模型，而当前可用模型里一个都没有（需要 ${esc([...JIMENG_MODEL_IDS].join('、'))}），暂时无法配置即梦。</div></div>`;
}

function autoPanel(c) {
	const k = clientKey(c) || {};
	const ids = clientModelIds(c);
	const ready = !!k.apiKey && ids.length > 0;
	const logHtml = state.lastLog[c.id]
		? `<div class="logbox ${state.lastLog[c.id].ok ? 'ok' : 'err'}">${esc(state.lastLog[c.id].text)}</div>`
		: '';

	return `
	<div class="summary">
		<div class="sum-item"><span class="si-label">服务地址</span><span class="si-value">${esc(clientApiBase(c))}</span><button class="btn sm ghost btn-copy" data-copy="${esc(clientApiBase(c))}" type="button">复制</button></div>
		<div class="sum-item"><span class="si-label">API 密钥</span><span class="si-value">${esc(maskedKey(k.apiKey))}</span><button class="btn sm ghost btn-copy" data-copy="${esc(k.apiKey || '')}" type="button">复制</button></div>
		<div class="sum-item"><span class="si-label">模型数量</span><span class="si-value">${ids.length} 个</span></div>
		<div class="sum-item"><span class="si-label">默认模型</span>
			<select class="model-select" id="defaultModelSel">
				${ids.map((id) => `<option value="${esc(id)}" ${id === state.defaultModel ? 'selected' : ''}>${esc(id)}</option>`).join('')}
			</select></div>
	</div>
	<div class="actionrow">
		<button class="btn primary big" id="applyBtn" type="button" ${ready ? '' : 'disabled'}>重新写入配置</button>
		<button class="btn ghost" id="launchBtn" type="button">启动 / 重启</button>
		<button class="btn danger" id="rollbackBtn" type="button">回滚</button>
		<span class="rolldesc">写入前自动备份原文件，回滚可恢复</span>
	</div>
	${noKeyWarn(c)}${jimengModelNote(c)}${logHtml}`;
}

const VERSION_STATUS = {
	unchecked: { label: '未检查', cls: 'unknown' },
	checking: { label: '检查中…', cls: 'unknown' },
	latest: { label: '已是最新版', cls: 'latest' },
	'update-available': { label: '需要升级', cls: 'update' },
	ahead: { label: '高于更新源', cls: 'unknown' },
	unknown: { label: '无法确认', cls: 'unknown' },
	error: { label: '检查失败', cls: 'update' },
	'not-installed': { label: '未安装', cls: 'unknown' },
};

function versionSection(c) {
	const v = c.versionInfo;
	if (!v) return '';
	const status = VERSION_STATUS[v.status] || VERSION_STATUS.unknown;
	const current = v.current || '未识别';
	const latest = v.latest || (v.status === 'unchecked' || v.status === 'checking' ? '尚未检查' : '未知');
	const source = v.latestSource ? `（${esc(v.latestSource)}）` : '';
	return `<div class="pathblock versionblock ${status.cls}">
		<div class="pb-head">
			<span class="pb-title">客户端版本</span>
			<span class="version-state">${esc(status.label)}</span>
		</div>
		<div class="pb-line">当前版本：${esc(current)}</div>
		<div class="pb-line">最新版本：${esc(latest)}${source}</div>
		${v.message ? `<div class="version-message">${esc(v.message)}</div>` : ''}
	</div>`;
}

/* ---- 客户端路径区 ---- */
/* 展示规则：
 *   - 自定义路径优先显示，并附「解析到的程序」一行，让用户直观确认指向对不对
 *   - pathMatched==='none'（强制使用的对不上路径）→ 黄色告警条 + 重新选择/清除
 *   - staleCustomPath（已失效）→ 红色告警条 + 重新选择
 *   - 未检测到 → 蓝色引导条，强调「手动选择路径」按钮 */
function pathSection(c) {
	const d = c.details || {};
	const custom = d.customPath || '';
	const stale = d.staleCustomPath || '';
	const resolved = d.customResolvedExe || '';
	const matched = d.pathMatched || '';
	const reason = d.pathReason || '';
	const evidence = (c.evidence || []).length ? c.evidence.map(esc).join('<br>') : '';

	const customLine = custom
		? `<div class="pb-line custom">用户指定：<span>${esc(custom)}</span></div>`
			+ (resolved && resolved !== custom ? `<div class="pb-line resolved">解析程序：<span>${esc(resolved)}</span></div>` : '')
		: '';

	const matchedBar = (custom && matched === 'none')
		? `<div class="pb-mismatch"><span>${ICON_WARN}<span>路径看起来不是 ${esc(c.name)}：${esc(reason)}。配置可能写不进或启动到别的程序。</span></span>
				<button class="btn sm ghost" id="rePickBtn" type="button">重新选择</button>
				<button class="btn sm ghost" id="clearPathBtn" type="button">清除</button></div>`
		: '';

	const staleBar = stale
		? `<div class="pb-stale"><span>${ICON_WARN}<span>自定义路径已失效（不存在）：<span>${esc(stale)}</span>。请重新选择正确位置。</span></span>
				<button class="btn sm ghost" id="rePickBtn" type="button">重新选择</button>
				<button class="btn sm ghost" id="clearPathBtn" type="button">清除</button></div>`
		: '';

	const missingHint = (!c.installed && !custom && !stale)
		? `<div class="pb-hint">未检测到 ${esc(c.name)}${c.variant ? ' · ' + esc(c.variant) : ''}。若已安装到非默认位置（自定义盘符 / 绿色版 / 便携包），点「手动选择路径」选中它的 <b>.exe 程序</b>或<b>安装目录</b>即可。</div>`
		: '';

	const evidenceLine = evidence
		? `<div class="pb-line">${evidence}</div>`
		: (!custom && !stale ? '<div class="pb-line">（自动检测未发现）</div>' : '');

	/* 待确认条：用户刚选了个对不上的路径，等其决定是否仍要使用 */
	const pending = (state.pendingMismatch && state.pendingMismatch.clientId === c.id)
		? `<div class="pb-pending"><span>${ICON_WARN}<span>所选路径 ${esc(state.pendingMismatch.picked)} 不像 ${esc(c.name)}：${esc(state.pendingMismatch.reason)}</span></span>
				<button class="btn sm primary" id="forcePathBtn" type="button">仍要使用此路径</button>
				<button class="btn sm ghost" id="rePickBtn" type="button">重新选择</button>
				<button class="btn sm ghost" id="dismissMismatchBtn" type="button">取消</button></div>`
		: '';

	return `
	${versionSection(c)}
	<div class="pathblock">
		<div class="pb-head">
			<span class="pb-title">客户端路径</span>
			<div class="pb-actions">
				<button class="btn sm ghost" id="pickPathBtn" type="button">${custom ? '更改路径' : '手动选择路径'}</button>
				${custom ? '<button class="btn sm ghost" id="clearPathBtn" type="button">清除自定义路径</button>' : ''}
			</div>
		</div>
		${customLine}${matchedBar}${staleBar}${evidenceLine}${pending}${missingHint}
	</div>`;
}

/* ---- Cursor MITM 上游高级参数（对应 cursor-agent proxy_ca_config.json 的 upstream / compression）----
 * 留空即用内置缺省（OpenAI 兼容 + Authorization: Bearer + 600s 超时 + 200k 上下文 + 自动压缩），
 * 所以新手完全不用碰；折叠起来避免干扰。 */
const CU_DEFAULTS = {
	apiFormat: 'openai',
	apiKeyHeader: 'Authorization',
	timeoutSec: 600,
	contextTokenLimit: 200000,
	tailTurns: 20,
};

function cursorUpstreamAdvanced() {
	const u = state.cursorUpstream || {};
	const cp = u.compression || {};
	const d = CU_DEFAULTS;
	const temp = u.temperature === undefined || u.temperature === null ? '' : u.temperature;
	const timeoutSec = Math.round((Number(u.timeout) || d.timeoutSec * 1000) / 1000);
	return `
	<details class="adv-details" id="cuDetails" ${state.cuOpen ? 'open' : ''}>
		<summary>高级选项 <em>一般不用改</em></summary>
		<div class="adv-grid">
			<label class="adv-item"><span>接口格式</span>
				<select id="cuApiFormat">
					<option value="openai" ${u.apiFormat === 'anthropic' ? '' : 'selected'}>OpenAI 兼容</option>
					<option value="anthropic" ${u.apiFormat === 'anthropic' ? 'selected' : ''}>Anthropic</option>
				</select>
			</label>
			<label class="adv-item"><span>认证头</span>
				<input type="text" id="cuApiKeyHeader" value="${esc(u.apiKeyHeader || '')}" placeholder="${d.apiKeyHeader}">
			</label>
			<label class="adv-item"><span>单次回复上限</span>
				<input type="number" id="cuMaxTokens" min="0" value="${Number(u.maxTokens) || ''}" placeholder="0 = 上游默认">
			</label>
			<label class="adv-item"><span>温度</span>
				<input type="number" id="cuTemperature" min="0" max="2" step="0.1" value="${esc(String(temp))}" placeholder="留空 = 不传">
			</label>
			<label class="adv-item"><span>请求超时（秒）</span>
				<input type="number" id="cuTimeout" min="30" value="${timeoutSec}">
			</label>
			<label class="adv-item"><span>上下文上限（tokens）</span>
				<input type="number" id="cuContextLimit" min="8000" value="${Number(u.contextTokenLimit) || d.contextTokenLimit}">
			</label>
		</div>
		<div class="adv-check">
			<label><input type="checkbox" id="cuCompress" ${cp.enabled === false ? '' : 'checked'}> 超长上下文自动压缩</label>
			<label>保留最近 <input type="number" id="cuTailTurns" min="2" value="${Number(cp.tailTurns) || d.tailTurns}"> 轮原文</label>
		</div>
		<div class="mitm-note">改动后点「停止代理 / 启动代理」或「重新写入配置」生效。</div>
	</details>`;
}

function saveCursorUpstream() {
	const u = { ...(state.cursorUpstream || {}) };
	u.apiFormat = $('#cuApiFormat').value === 'anthropic' ? 'anthropic' : 'openai';
	u.apiKeyHeader = $('#cuApiKeyHeader').value.trim();
	u.maxTokens = Math.max(0, Number($('#cuMaxTokens').value) || 0);
	const t = $('#cuTemperature').value.trim();
	u.temperature = t === '' ? null : Math.max(0, Number(t));
	u.timeout = Math.max(30, Number($('#cuTimeout').value) || CU_DEFAULTS.timeoutSec) * 1000;
	u.contextTokenLimit = Math.max(
		8000,
		Number($('#cuContextLimit').value) || CU_DEFAULTS.contextTokenLimit,
	);
	u.compression = {
		...(u.compression || {}),
		enabled: $('#cuCompress').checked,
		tailTurns: Math.max(2, Number($('#cuTailTurns').value) || CU_DEFAULTS.tailTurns),
	};
	state.cursorUpstream = u;
	persist();
	toast('已保存高级选项；重启代理后生效');
}

/* ---- Cursor MITM 代理模式（模仿 cursor-agent） ----
 * BYOK：官方自定义模型通道，稳定但只覆盖普通聊天；
 * MITM：本地代理（cursorproxy）接管 Cursor 全部 AI 流量转发 CCB 中转，解锁 Agent 等全功能（实验）。 */
function cursorMitmSection(c) {
	if (c.id !== 'cursor') return '';
	const mitm = state.cursorMode === 'mitm';
	return `
<div class="pathblock mitmblock">
	<div class="pb-head"><span class="pb-title">接入模式</span></div>
	<div class="mode-row">
		<label class="mode-pill ${mitm ? '' : 'on'}">
			<input type="radio" name="cursorMode" value="byok" ${mitm ? '' : 'checked'}>
			<span class="mode-name">官方自定义模型</span>
			<span class="mode-desc">稳定推荐：聊天中可选 CCB 模型；Agent / Tab 补全仍走 Cursor 官方</span>
		</label>
		<label class="mode-pill ${mitm ? 'on' : ''}">
			<input type="radio" name="cursorMode" value="mitm" ${mitm ? 'checked' : ''}>
			<span class="mode-name">MITM 代理模式 <em>实验</em></span>
			<span class="mode-desc">本地代理接管 Cursor 全部 AI 流量（仿 cursor-agent），尝试解锁 Agent 等全功能</span>
		</label>
	</div>
	${
		mitm
			? `
	<div class="mitm-status" id="mitmStatus">正在查询代理状态…</div>
	<div class="actionrow mitm-actions">
		<button class="btn sm" id="caInstallBtn" type="button">安装根证书</button>
		<button class="btn sm ghost" id="proxyToggleBtn" type="button">启动代理</button>
		<button class="btn sm ghost" id="caUninstallBtn" type="button">卸载根证书</button>
	</div>
	<div class="mitm-note">
		启用后 Cursor 的 AI 请求经本机代理 <code>127.0.0.1:9182</code> 转发到 CCB 中转：<br>
		① 先点「安装根证书」（Windows 会弹一次安全警告，点「是」）② 点「重新写入配置」③ 重启 Cursor。
		使用期间需保持本窗口运行；「回滚」会移除代理配置并停止代理。
	</div>
	${cursorUpstreamAdvanced()}`
			: ''
	}
</div>`;
}

async function refreshMitmStatus() {
	const el = $('#mitmStatus');
	if (!el) return;
	let s;
	try {
		s = await window.ccb.cursorProxy.status();
	} catch (e) {
		el.innerHTML = `<span class="dot red"></span>状态查询失败：${esc(e.message || e)}`;
		return;
	}
	if (!$('#mitmStatus')) return; /* 查询期间用户切走了 */
	el.innerHTML = `
		<span class="mitm-line"><span class="dot ${s.running ? 'green' : 'gray'}"></span>代理：${s.running ? `运行中（127.0.0.1:${s.port}）` : '未运行'}</span>
		<span class="mitm-line"><span class="dot ${s.caInstalled ? 'green' : 'amber'}"></span>根证书：${s.caInstalled ? '已安装' : '未安装（Cursor 会报证书错误）'}</span>
		${
			s.running
				? `<span class="mitm-line dim">已拦截 ${s.stats.intercepted} · 隧道 ${s.stats.tunneled} · 转发 ${s.stats.passthrough}</span>`
				: ''
		}`;
	const toggle = $('#proxyToggleBtn');
	if (toggle) toggle.textContent = s.running ? '停止代理' : '启动代理';
	const caBtn = $('#caInstallBtn');
	if (caBtn) {
		caBtn.disabled = !!s.caInstalled;
		caBtn.textContent = s.caInstalled ? '根证书已安装' : '安装根证书';
	}
}

async function toggleProxy() {
	const c = state.clients.find((x) => x.id === state.client);
	const s = await window.ccb.cursorProxy.status();
	if (s.running) {
		await window.ccb.cursorProxy.stop();
		toast('代理已停止');
	} else {
		const k = (c && clientKey(c)) || {};
		const r = await window.ccb.cursorProxy.start({
			apiKey: k.apiKey || '',
			baseUrl: c ? clientApiBase(c) : state.apiBase,
			models: c ? clientModelIds(c) : modelIds(),
			defaultModel: state.defaultModel,
		});
		toast(r.ok ? `代理已启动（127.0.0.1:${r.port}）` : '代理启动失败：' + (r.error || ''));
	}
	refreshMitmStatus();
}

/* ---- Qoder CN IDE 1.30+ 本地代理方案说明（v2：预定义 provider + 推理重定向） ----
 * 架构：模型挂官方预定义 provider（deepseek）过 UI 校验；apiKey 用 CCB 平台密钥；
 * 本地 MITM 代理拦截 Go 客户端发往 Qoder 网关的推理请求（按 sk-ccb 密钥识别），
 * 直接重定向到 CCB 中转站。代理通过 IDE 官方代理设置接入（任意方式启动均生效），
 * 且以独立后台进程常驻（CCB 关闭 / 电脑重启后仍在），不再依赖启动按钮。 */
function qoderProxySection(c) {
	if (c.id !== 'qoder-cn') return '';
	return `
<div class="pathblock mitmblock">
	<div class="pb-head"><span class="pb-title">Qoder CN IDE 本地代理模式</span></div>
	<div class="mitm-note">
		<b>「写入配置」后，从任意方式（开始菜单 / 桌面图标 / CCB 启动按钮）启动 IDE 均可使用。</b><br>
		原因：新版 IDE 的推理请求由内置 Go 客户端发往 Qoder 官方网关（忽略自定义
		<code>base_url</code>）。CCB 方案：模型挂官方预定义 provider 通过界面校验，
		密钥使用 CCB 平台密钥；本地代理常驻后台（CCB 写入配置时自动启动，并加入
		开机自启动），把携带 CCB 密钥的推理请求直接重定向到 CCB 中转站
		（首次使用会安装一张本地根证书，弹窗请点「是」）。<br>
		点击「回滚配置」会自动停掉本地代理、清理代理设置与自启动项。
	</div>
</div>`;
}

/* ---- Codex 桌面版说明 ----
 * 它的安装形态与其它客户端都不同：MSIX 应用包（开始菜单里显示为 ChatGPT），
 * 配置写在应用根 ~/.codex/config.toml 的 [model_providers.ccb] 里，密钥内联在该条目
 * （experimental_bearer_token）——不写全局环境变量、不碰 ChatGPT 登录凭据 auth.json。 */
function codexSection(c) {
	if (c.id !== 'codex') return '';
	return `
<div class="pathblock mitmblock">
	<div class="pb-head"><span class="pb-title">Codex 桌面版的接入方式</span></div>
	<div class="mitm-note">
		写入位置：<code>~/.codex/config.toml</code>（默认供应商指向 CCB，密钥内联在
		<code>[model_providers.ccb]</code> 条目里）。<br>
		<b>不会改动你的 ChatGPT 登录凭据</b>（<code>auth.json</code> 不写）：应用要求登录时，
		用你自己的账号登录即可，与 CCB 配置互不影响。<br>
		配置在应用启动时读取，写入后 CCB 会自动重启它；回滚会把 <code>config.toml</code>
		还原成配置前的样子。
	</div>
</div>`;
}

function renderPanel() {
	const el = $('#panel');
	const c = state.clients.find((x) => x.id === state.client);
	if (!c) {
		el.innerHTML = '<div class="empty"><div>点击客户端卡片上的「详情」查看配置详情、日志与回滚。</div></div>';
		return;
	}
	if (UNSUPPORTED.has(c.id)) {
		el.innerHTML = `
	<div class="panel">
		<div class="panel-head">
			${clientIcon(c)}
			<div>
				<div class="panel-title">${esc(c.name)}${c.variant ? ' · ' + esc(c.variant) : ''}</div>
				<div class="panel-sub">${esc(c.vendor)} · <b>暂不可用</b></div>
			</div>
		</div>
		<div class="panel-body">
				<div class="pathblock mitmblock">
					<div class="pb-head"><span class="pb-title">为什么暂不可用</span></div>
					<div class="mitm-note">
						Qoder IDE 系的聊天推理在 <b>Qoder 云端</b>执行：请求发往官方网关、用你的 Qoder 登录态鉴权，
						模型端点由服务端按「服务商」写死（服务商为固定的厂商列表，没有可填的地址项），
						请求体还是加密的 —— 第三方中转既接不进去，本地也改不了。<br><br>
						<b>可正常使用的是</b>：Qoder 桌面版（国际版 / CN 版）、QoderWork（国际版 / 中国版）、千问办公，
						以及 Trae 系 / CodeBuddy / WorkBuddy / ZCode / Cursor / Codex。
					</div>
				</div>
			</div>
	</div>`;
		return;
	}
	ensureDefaultModel();
	el.innerHTML = `
	<div class="panel">
		<div class="panel-head">
			${clientIcon(c)}
			<div>
				<div class="panel-title">${esc(c.name)}${c.variant ? ' · ' + esc(c.variant) : ''} 配置</div>
				<div class="panel-sub">${esc(c.vendor)} · 支持<b>全自动写入</b></div>
			</div>
		</div>
		<div class="panel-body">${autoPanel(c)}${cursorMitmSection(c)}${qoderProxySection(c)}${codexSection(c)}${pathSection(c)}</div>
	</div>`;
	if (c.id === 'cursor' && state.cursorMode === 'mitm') refreshMitmStatus();
}

/* ================= 单客户端操作 ================= */
async function applyOne(c) {
	const btn = $('#applyBtn');
	if (btn) { btn.disabled = true; btn.textContent = '正在写入…'; }
	try {
		/* 写入前强制刷新密钥（不用会话缓存的旧密钥，与一键配置一致） */
		await ensureKey(c.provider, { force: true });
		const k = clientKey(c) || {};
		if (!k.apiKey) {
			/* 密钥没拿到就不进写入器：把真实原因（登录过期 / 网络异常）写进结果区，
			 * 而不是让写入器报一句看不出原因的「缺少 API Key」 */
			const why = keyFetchError() || '获取平台密钥失败，请检查网络后重试';
			state.lastLog[c.id] = { ok: false, text: why };
			state.results[c.id] = {
				...(state.results[c.id] || {}),
				ok: false, text: why, warning: null, error: why,
				launch: (state.results[c.id] || {}).launch || null,
				proxyError: null,
				closed: false,
			};
			renderClients();
			renderPanel();
			showSummary([c]);
			toast(why);
			return;
		}
		const r = await window.ccb.applyConfig(c.id, {
			apiKey: k.apiKey,
			apiBase: clientApiBase(c),
			anthropicBase: state.keys['anthropic'] ? (state.keys['anthropic'].baseUrl || state.anthropicBase) : state.anthropicBase,
			models: clientModelIds(c),
			defaultModel: state.defaultModel,
			cursorMitm: c.id === 'cursor' ? { enabled: state.cursorMode === 'mitm' } : undefined,
		});
		/* 本地代理（Qoder CN / Cursor MITM）启动失败要浮出来，与一键配置一致 */
		const proxyError =
			r.ok && r.proxy && r.proxy.ok === false
				? `本地代理启动失败（${r.proxy.error || '未知原因'}），客户端请求将无法转发到 CCB，请再点一次「重新写入配置」`
				: null;
		const text = (r.log || [])
			.concat(r.ok ? [] : [r.error || '写入失败'])
			.concat(proxyError ? [proxyError] : [])
			.join('\n');
		state.lastLog[c.id] = { ok: !!r.ok, text };
		state.results[c.id] = {
			ok: !!r.ok, text, warning: r.warning || null, error: r.error || null,
			launch: r.keepRunning ? { status: 'launched', message: '已启动' } : (state.results[c.id] || {}).launch || null,
			proxyError,
			closed: !!r.closed,
		};
		renderClients();
		renderPanel();
		showSummary([c]);
		const needLogin = c.writer !== 'kimi' && clientLoginReq(c) && (r.ok === false ? isClientLoginError(c, r.error) : !!r.warning);
		if (proxyError) {
			toast(`${c.name} 配置已写入，但本地代理启动失败，客户端请求将无法转发`);
		} else if (needLogin) {
			toast(`${c.name} 还差一步：先在客户端登录，再回来重新配置`);
		} else if (r.ok && r.warning) {
			toast(c.writer === 'kimi'
				? `${c.name} 原生配置已写入；自定义模型入口未开放时仍不能使用`
				: `${c.name} 配置已写入，需在模型选择器里选一次 CCB 模型`);
		} else {
			toast(r.ok ? `${c.name} 配置已写入` : '写入失败，请查看日志');
		}
	} catch (e) {
		/* IPC 异常必须有可见反馈，且不能留下永远 disabled 的按钮 */
		toast('配置过程出错：' + ((e && e.message) || e || '未知错误'));
	} finally {
		if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = '重新写入配置'; }
	}
}

async function launchOne(c) {
	const r = await window.ccb.launchClient(c.id);
	if (state.results[c.id]) state.results[c.id].launch = r;
	else state.results[c.id] = { ok: null, text: '', launch: r };
	toast(r.status === 'failed' ? `${c.name}：${r.message}` : `${c.name} ${r.message}`);
	renderClients();
}

async function rollbackOne(c) {
	const r = await window.ccb.rollbackConfig(c.id);
	state.lastLog[c.id] = { ok: !!r.ok, text: (r.log || []).concat(r.ok ? [] : [r.error || '回滚失败']).join('\n') };
	delete state.results[c.id];
	const summary = $('#allSummary');
	summary.style.display = 'none';
	summary.textContent = '';
	renderClients();
	renderPanel();
	toast(r.ok ? '回滚完成' : '回滚失败：' + (r.error || ''));
}

async function scanClientVersions() {
	const btn = $('#versionScanBtn');
	if (btn.disabled) return;
	btn.disabled = true;
	btn.textContent = '正在检测版本…';
	try {
		state.clients = await window.ccb.checkClientVersions();
		state.clientsReady = true;
		defaultSelection();
		renderClients();
		renderPanel();
		const installed = state.clients.filter((c) => c.installed);
		const updates = installed.filter((c) => c.versionInfo && c.versionInfo.status === 'update-available').length;
		const latest = installed.filter((c) => c.versionInfo && c.versionInfo.status === 'latest').length;
		const unknown = installed.length - updates - latest;
		toast(`版本检测完成：${updates} 个需升级，${latest} 个已是最新版，${unknown} 个暂无法确认`);
	} catch (e) {
		toast(`客户端版本检测失败：${e.message || e}`);
	} finally {
		btn.disabled = false;
		btn.textContent = '检测客户端版本';
	}
}

async function rescan() {
	state.clients = await window.ccb.detectClients();
	state.clientsReady = true;
	defaultSelection();
	renderClients();
	renderPanel();
	toast('客户端检测已刷新');
}

/* ================= 新手引导 & 上下文提示 =================
 * 一次性引导：首次进入主界面自动弹出三步（余额 → 选择客户端 → 一键配置），
 *   完成后写入 config.json 的 onboarded，之后不再自动弹出（页脚「使用引导」可重看）。
 * 常驻提示：余额为 0 / 未选择客户端 / 未检测到客户端时，在对应卡片内给出提示条。
 */

const ICON_WARN = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>';
const ICON_INFO = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>';
const ICON_OK = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>';

let guideIndex = 0;
let guideShownThisSession = false;

/* target 用选择器指向要高亮的区块；text 可为函数，按当前状态给出不同文案 */
const GUIDE_STEPS = [
	{
		target: '#acctCard',
		title: '第 1 步 · 先看账户余额',
		text: () =>
			Number(state.user && state.user.credits) > 0
				? `当前余额 <code>${fmtCredits(state.user.credits)}</code>，已就绪，直接进入下一步即可。`
				: '各模型价格与 Codeb 保持一致，按输入 / 输出 token 实际用量从余额扣费，具体单价见账户区的模型价格表。余额为 0 时，先把兑换卡卡密粘到高亮区域里的输入框并点「兑换」，充值立即生效。',
	},
	{
		target: '#clientGrid',
		title: '第 2 步 · 选择要配置的客户端',
		text: () => {
			const n = selectableClients().length;
			return n
				? `已自动检测到 <b>${n}</b> 个客户端并默认选中第一个。点卡片可改选其它客户端（每次只配置一个），卡片上的徽标会显示「待配置 / 已配置」。没检测到的客户端可先安装，再点右上角「重新检测」。`
				: '暂未检测到已安装的客户端。请先安装你常用的 AI 编程客户端（Trae / Qoder / CodeBuddy / Cursor 等），再点右上角「重新检测」。';
		},
	},
	{
		target: '#applyAllBtn',
		title: '第 3 步 · 点「一键配置并启动」',
		text: '点这一个按钮就够了：CCB 自动获取平台密钥、把全部可用模型写进选中的客户端，并自动启动（运行中的会自动重启）。每次配置一个客户端，完成后可再选下一个。配置写入前会自动备份，随时可在「详情」里回滚。',
	},
];

function clearGuideFocus() {
	$$('.guide-focus').forEach((el) => el.classList.remove('guide-focus'));
}

/* 引导可见性：遮罩与引导卡是两个独立的固定层（遮罩不拦点击，卡片浮在最上） */
function setGuideVisible(v) {
	$('#guideDim').hidden = !v;
	$('#guideCard').hidden = !v;
	document.body.classList.toggle('guide-open', v);
}

const guideOpen = () => !$('#guideCard').hidden;

function focusGuideTarget(sel, smooth) {
	clearGuideFocus();
	const el = $(sel);
	if (!el) return;
	if (el.scrollIntoView) el.scrollIntoView({ behavior: smooth === false ? 'auto' : 'smooth', block: 'center' });
	el.classList.add('guide-focus');
}

function renderGuideStep() {
	const step = GUIDE_STEPS[guideIndex];
	if (!step) return;
	$('#guideProgress').textContent = `${guideIndex + 1} / ${GUIDE_STEPS.length}`;
	$('#guideTitle').textContent = step.title;
	$('#guideText').innerHTML = typeof step.text === 'function' ? step.text() : step.text;
	$('#guidePrev').disabled = guideIndex === 0;
	$('#guideNext').textContent = guideIndex === GUIDE_STEPS.length - 1 ? '知道了，开始使用' : '下一步';
	focusGuideTarget(step.target, false);
}

function startGuide() {
	guideIndex = 0;
	guideShownThisSession = true;
	setGuideVisible(true);
	renderGuideStep();
}

function endGuide(msg) {
	setGuideVisible(false);
	clearGuideFocus();
	if (!state.onboarded) {
		state.onboarded = true;
		window.ccb.saveState({ onboarded: true });
	}
	if (msg) toast(msg);
}

function guideNext() {
	if (guideIndex >= GUIDE_STEPS.length - 1) {
		endGuide('引导结束 · 之后可点页脚「使用引导」重看');
		return;
	}
	guideIndex += 1;
	renderGuideStep();
}

function guidePrev() {
	if (guideIndex === 0) return;
	guideIndex -= 1;
	renderGuideStep();
}

function setHint(el, kind, html) {
	if (!el) return;
	if (!html) { el.hidden = true; el.innerHTML = ''; return; }
	el.hidden = false;
	el.className = 'hintbar ' + kind;
	el.innerHTML = html;
}

/* 常驻提示：不依赖一次性引导，任何时候都能自查下一步该做什么 */
function renderGuideHints() {
	setHint(
		$('#balanceHint'),
		'warn',
		state.user && !(Number(state.user.credits) > 0)
			? ICON_WARN +
				'<div><b>余额为 0</b>：建议先用兑换卡充值再配置客户端——否则配置虽然会成功写入，但客户端调用模型时会因余额不足失败。在右侧输入卡密点「兑换」即可，立即生效。</div>'
			: ''
	);

	const sel = $('#selectHint');
	if (!state.clientsReady) { setHint(sel, 'info', ''); return; }
	const installed = selectableClients();
	if (!installed.length) {
		setHint(
			sel,
			'info',
			ICON_INFO +
				'<div>未检测到已安装的客户端。请先安装常用的 AI 编程客户端（Trae / Qoder / CodeBuddy / Cursor 等），安装后回到这里点右上角「重新检测」，无需其它设置，选中即可一键写入。</div>'
		);
		return;
	}
	const picked = installed.filter((c) => state.selection[c.id])[0];
	if (!picked) {
		setHint(sel, 'warn', ICON_WARN + '<div>还没有选择客户端：点下方卡片选中一个要配置的客户端，再点「一键配置并启动」。</div>');
		return;
	}
	setHint(
		sel,
		'ok',
		ICON_OK + `<div>已选择 <b>${esc(picked.name)}</b>。点下方「一键配置并启动」即可自动写入全部模型并启动，完成后可再选择下一个客户端。</div>`
	);
}

/* ================= 帮助文档（页面底部「遇到问题？」） =================
 * 内容内置在客户端本地（断网也能看），按「现象 → 解决办法」组织；页脚「常见问题」可直接跳转。
 * 顶部搜索框按关键词过滤（匹配问题标题与正文，命中时自动展开条目）。
 * 条目均来自实际排障经验，改动时请与各写入器（writers.js / traeui.js 等）的实际行为保持一致。 */
const HELP_ITEMS = [
	{
		q: '配置完成后，客户端里还是原来的模型 / 找不到 CCB 模型',
		a: `<ol class="qa-steps">
			<li>打开客户端，在<b>模型选择器</b>里选一次带 <b>CCB</b> 前缀的模型（形如 <code>CCB glm-5.3</code>）。</li>
			<li>Trae 系（TRAE CN / Trae）、WorkBuddy、QoderWork、千问办公的模型保存在你的客户端账号里：先在客户端登录，再回到本窗口重新点「一键配置并启动」。</li>
			<li>注意别选错：客户端自带模型可能与 CCB 模型同名（比如都叫 glm-5.3），只有带 <b>CCB</b> 前缀的才是走中转的。</li>
		</ol>`,
	},
	{
		q: '提示「还差一步：先在客户端登录，再回来重新配置」',
		a: `<p>这条提示只出现在部分客户端：它们的自定义模型保存在你的客户端账号里，未登录时无法写入。</p>
		<ol class="qa-steps">
			<li>打开该客户端，用你的账号登录。</li>
			<li>回到本窗口，再点一次「一键配置并启动」。</li>
		</ol>
		<div class="qa-note">登录后模型会自动写进账号并设为当前模型，不需要在模型选择器里手动切换。</div>`,
	},
	{
		q: '没检测到我的客户端 / 卡片显示「路径待核对」',
		a: `<ol class="qa-steps">
			<li>客户端装在非默认位置（自定义盘符 / 绿色版 / 便携包）时：点卡片上的「详情」→「手动选择路径」，选中它的安装目录或 <code>.exe</code> 程序。</li>
			<li>刚安装完新客户端：点第 2 步右上角「重新检测」再扫一次。</li>
			<li>显示「路径待核对」：说明之前指定的路径对不上，在详情里按提示「重新选择」或「清除自定义路径」。</li>
		</ol>`,
	},
	{
		q: '提示余额不足 / 怎么充值，怎么计费',
		a: `<ol class="qa-steps">
			<li>各模型价格与 Codeb 保持一致，按输入 / 输出 token 实际用量从余额扣费，具体单价见第 1 步的模型价格表。</li>
			<li>在第 1 步「账户余额」里粘贴兑换卡卡密，点「兑换」立即到账。</li>
			<li>没有卡密：点「购买兑换卡」，复制淘宝链接下单后即可获得卡密。</li>
		</ol>
		<div class="qa-note">余额为 0 时也能完成配置，但客户端调用模型会失败——建议先充值再使用。</div>`,
	},
	{
		q: '写入失败，提示「请先完全退出客户端」',
		a: `<p>客户端运行时会锁定自己的配置文件，CCB 无法写入。</p>
		<ol class="qa-steps">
			<li>完全退出该客户端（包括托盘里的后台进程）。</li>
			<li>回到本窗口，在该客户端的「详情」里点「重新写入配置」。</li>
		</ol>`,
	},
	{
		q: 'Cursor 代理模式报证书错误 / 没反应',
		a: `<ol class="qa-steps">
			<li>在 Cursor「详情」→「接入模式」里选「MITM 代理模式」。</li>
			<li>① 点「安装根证书」（Windows 弹安全警告点「是」）→ ② 点「重新写入配置」→ ③ 重启 Cursor。</li>
			<li>使用期间请保持本窗口运行：代理运行在你的电脑上，CCB 退出后代理会停止。</li>
		</ol>
		<div class="qa-note">只在聊天里用 CCB 模型的话，「官方自定义模型」模式更简单稳定，不用装证书。</div>`,
	},
	{
		q: 'Kimi 配置后在哪里选择 CCB 模型',
		a: `<p>CCB 会写入 Kimi 的原生「自定义模型 / BYOK」配置，但当前实测版本的入口受官方可用性条件限制，原生来源激活不代表模型菜单一定显示 CCB。</p>
		<p>只有客户端实际展示 CCB 来源时才能选择使用；未显示时，重复写入或重启无法绕过限制，需等待 Kimi 官方开放。官方模型同步还可能恢复官方默认模型。</p>`,
	},
	{
		q: '即梦配置后在哪里选 CCB 模型，为什么每个对话都要选一次',
		a: `<p>CCB 把模型写进即梦本地 agent 的模型清单（<code>~/.dreamina_agent/models.local.json</code>，条目键形如 <code>ccb-gpt-6.3-astra</code>），即梦的默认模型写死在安装目录里，CCB 改不了。</p>
		<ol class="qa-steps">
			<li>先确认<b>即梦已登录账号</b>：未登录时本地 agent 不启动，模型选择器里看不到自定义模型。</li>
			<li>在对话的模型选择器里选带 <code>ccb-</code> 前缀的模型。</li>
			<li>模型选择<b>按对话保存</b>，所以每个新对话都要重新选一次；官方模型和其他对话不受影响。</li>
			<li>看不到 CCB 模型：完全退出即梦（含托盘）后重新打开；写入时 CCB 已自动结束残留的 <code>dreamina-pc-agent.exe</code>，它不会重读模型文件。</li>
		</ol>`,
	},
	{
		q: 'Perplexity 配置后没反应 / 找不到 CCB 模型',
		a: `<p>CCB 写的是 Perplexity 的「自定义推理端点」（<b>Settings → Advanced → Custom inference endpoint</b>），它<b>只在 Local mode 下生效</b>；官方搜索与问答仍走 Perplexity 自己的模型。</p>
		<ol class="qa-steps">
			<li>在该页面确认 Base URL / API key / Model 已经填好（CCB 写入并重启后应已显示）。</li>
			<li>客户端提示 Local mode 不可用（订阅或 GPU 显存不足）时，端点不会被调用，CCB 无法绕过这一限制。</li>
			<li>端点返回多个模型时，在同一页的 <b>Model</b> 里切换；Vision 默认关闭，需要读图时自行打开。</li>
		</ol>`,
	},
	{
		q: 'KiroCrew 配置后新建会话报 codex-acp not found',
		a: `<p>KiroCrew <b>没有</b>自定义模型 / 自定义端点通道（自带的引擎必须登录 Kiro 账号、走 Kiro 官方服务），CCB 走的是它内置的 <b>codex harness</b>，这需要本机另装适配器。</p>
		<ol class="qa-steps">
			<li>先装适配器（需要本机已有 Node.js / npm）：<code>npm i -g @agentclientprotocol/codex-acp</code>，装完重开 KiroCrew。</li>
			<li>CCB 写了两处：<code>~/.kiro/crew/config.json</code> 的 <code>agent.acp_backend = "codex"</code> 与 <code>agent.model</code>，以及 <code>~/.codex/config.toml</code> 的 CCB 供应商与密钥。</li>
			<li>密钥<b>只在</b> <code>~/.codex/config.toml</code> 里，不进 KiroCrew 的配置与加密库；不需要登录 Kiro 账号。</li>
			<li>要恢复原样：在「详情」里点「回滚」，两处都会还原。</li>
		</ol>`,
	},
	{
		q: 'Devin 配置后 agent 选择器里看不到 CCB / Devin Local 没了',
		a: `<p>Devin <b>没有</b>自定义模型 / 自定义端点通道（模型全部来自 Devin 服务端下发的目录），CCB 走的是它内置的 <b>ACP 客户端子系统</b>：往本地注册表 <code>acp\\registry.json</code> 里登记一个 agent，Devin 用它拉起 codex-acp 适配器。</p>
		<ol class="qa-steps">
			<li>先装适配器（需要本机已有 Node.js / npm）：<code>npm i -g @agentclientprotocol/codex-acp</code>；没装时 Devin 会用 <code>npx</code> 现下载，首次启动会慢。</li>
			<li>本地注册表<b>只在 Devin 启动时读一次</b>：配置后必须完全退出 Devin 再打开（CCB 写入前已自动关闭并重启它）。</li>
			<li>非 websocket 的本地 agent 只在<b>已信任的工作区</b>里才会被拉起——打开文件夹后点「信任」。</li>
			<li>CCB 占的是 <code>devin-cli</code> 这个 id（唯一不受服务端「自定义 agent」开关限制的 id），所以配置期间自带的「Devin Local」会被顶掉，Devin Cloud 不受影响；在「详情」里点「回滚」即可恢复。</li>
			<li>密钥<b>只在</b> <code>~/.codex/config.toml</code> 里，不进 Devin 的任何配置；这个 agent 也不需要登录 Devin 账号。</li>
		</ol>`,
	},
	{
		q: 'Codex 桌面版在开始菜单里叫「ChatGPT」，会改写我的 ChatGPT 账号吗？',
		a: `<p>不会。CCB 只写应用根目录下的 <code>~/.codex/config.toml</code>：把默认供应商指向
		<code>[model_providers.ccb]</code>，密钥内联在该条目里。</p>
		<ol class="qa-steps">
			<li><b>不碰登录凭据</b>：<code>~/.codex/auth.json</code> 与 ChatGPT 账号登录态完全不动；应用要求登录时，用你自己的账号登录即可。</li>
			<li><b>配置在应用启动时读取</b>：CCB 写入后会自动重启它；如果你自己启动过，完全退出再打开即可生效。</li>
			<li><b>要恢复原样</b>：在「详情」里点「回滚」，<code>config.toml</code> 会还原成配置前的样子。</li>
		</ol>`,
	},
	{
		q: '想撤销配置 / 恢复原样',
		a: `<ol class="qa-steps">
			<li>打开对应客户端的「详情」，点「回滚」。</li>
			<li>CCB 写入前会自动备份原文件（<code>*.bak</code>），回滚会完整恢复写入前的配置。</li>
		</ol>`,
	},
	{
		q: '一键配置失败，能不能手动配置？',
		a: `<p>可以。点第 2 步右上角的「<b>手动配置教程</b>」：选择你的客户端后，会给出该客户端的手动接入步骤，服务地址和 API 密钥都能一键复制。</p>
		<div class="qa-note">Qoder 系桌面版（Qoder 国际版 / Qoder CN / QoderWork）与千问办公暂不支持手动配置，弹窗里给了对应的失败排查步骤。</div>`,
	},
	{
		q: '其他异常：聊天报错 / 没反应 / 很慢',
		a: `<ol class="qa-steps">
			<li>先确认余额大于 0（见第 1 步「账户余额」）。</li>
			<li>重启客户端后重试；仍不行就回到本窗口，在「详情」里点「重新写入配置」。</li>
			<li>以上都无效：到官网 <code>ccb.btluo.com</code> 查看最新说明。</li>
		</ol>`,
	},
];

/* 搜索关键词（仅界面状态，不持久化） */
let helpFilter = '';

/* 去掉 HTML 标签后参与匹配，避免搜 li、b 等标签名时误命中全部条目 */
const helpText = (it) => (it.q + ' ' + it.a.replace(/<[^>]+>/g, ' ')).toLowerCase();

function renderHelp() {
	const kw = (helpFilter || '').trim().toLowerCase();
	const items = kw ? HELP_ITEMS.filter((it) => helpText(it).includes(kw)) : HELP_ITEMS;
	$('#helpEmpty').hidden = !kw || items.length > 0;
	$('#helpClear').hidden = !kw;
	/* 搜索命中时自动展开，省得用户再逐条点开 */
	$('#helpList').innerHTML = items
		.map(
			(it) =>
				`<details class="qa"${kw ? ' open' : ''}><summary><span class="qa-q">${esc(it.q)}</span></summary><div class="qa-a">${it.a}</div></details>`,
		)
		.join('');
}

/* ================= events ================= */
function bindEvents() {
	$('#authForm').addEventListener('submit', (e) => { e.preventDefault(); submitAuth(); });
	$('#tabLogin').addEventListener('click', () => setAuthMode('login'));
	$('#tabRegister').addEventListener('click', () => setAuthMode('register'));
	$('#logoutBtn').addEventListener('click', doLogout);
	$('#redeemBtn').addEventListener('click', doRedeem);
	$('#redeemInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') doRedeem(); });

	/* 购买兑换卡弹窗（遮罩点击 / 关闭按钮 / Escape 均可关闭） */
	$('#buyCardBtn').addEventListener('click', openBuyCard);
	$('#buyCardClose').addEventListener('click', closeBuyCard);
	$('#buyCardDim').addEventListener('click', closeBuyCard);

	/* 手动配置教程弹窗（遮罩点击 / 关闭按钮 / Escape 均可关闭） */
	$('#manualBtn').addEventListener('click', openManual);
	$('#manualClose').addEventListener('click', closeManual);
	$('#manualDim').addEventListener('click', closeManual);
	$('#manualClient').addEventListener('change', async () => {
		renderManual();
		const c = state.clients.find((x) => x.id === $('#manualClient').value);
		if (c && c.provider && !state.keys[c.provider]) {
			await ensureKey(c.provider);
			renderManual();
		}
	});

	$('#applyAllBtn').addEventListener('click', applyAll);
	$('#rescanBtn').addEventListener('click', rescan);
	$('#versionScanBtn').addEventListener('click', scanClientVersions);

	/* 版本闸门弹窗（遮罩点击 / 关闭按钮 / 我知道了 / Escape 均可关闭） */
	$('#upgradeClose').addEventListener('click', closeUpgradeModal);
	$('#upgradeOk').addEventListener('click', closeUpgradeModal);
	$('#upgradeDim').addEventListener('click', closeUpgradeModal);

	/* 检查更新 / 新版本横幅 */
	$('#checkUpdateBtn').addEventListener('click', () => checkUpdate(true));
	$('#verChip').addEventListener('click', () => checkUpdate(true));
	$('#updateActionBtn').addEventListener('click', (e) => doUpdateAction(e.currentTarget.dataset.action));
	$('#updateManualBtn').addEventListener('click', manualDownload);
	$('#updateCloseBtn').addEventListener('click', () => {
		state.dismissedUpdate = upd.latest;
		window.ccb.saveState({ dismissedUpdate: upd.latest });
		renderUpdate();
		toast('已隐藏本次提示，随时可点右上角「检查更新」查看');
	});

	/* 新手引导 */
	$('#guideBtn').addEventListener('click', startGuide);
	$('#guideNext').addEventListener('click', guideNext);
	$('#guidePrev').addEventListener('click', guidePrev);
	$('#guideSkip').addEventListener('click', () => endGuide('已跳过引导 · 需要时可点页脚「使用引导」重看'));
	document.addEventListener('keydown', (e) => {
		if (e.key === 'Escape' && upgradeOpen()) { closeUpgradeModal(); return; }
		if (e.key === 'Escape' && manualOpen()) { closeManual(); return; }
		if (e.key === 'Escape' && buyCardOpen()) { closeBuyCard(); return; }
		if (!guideOpen()) return;
		if (e.key === 'Escape') endGuide('');
		else if (e.key === 'ArrowRight') guideNext();
		else if (e.key === 'ArrowLeft') guidePrev();
	});

	/* 帮助文档：搜索过滤 + 页脚「常见问题」跳转到底部文档区 */
	$('#helpSearch').addEventListener('input', (e) => { helpFilter = e.target.value; renderHelp(); });
	$('#helpClear').addEventListener('click', () => {
		helpFilter = '';
		$('#helpSearch').value = '';
		renderHelp();
		$('#helpSearch').focus();
	});
	$('#helpBtn').addEventListener('click', () => {
		$('#helpCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
		$('#helpSearch').focus({ preventScroll: true });
	});
	$('#helpSiteBtn').addEventListener('click', () => window.ccb.openExternal('https://ccb.btluo.com'));

	$('#userChip').addEventListener('click', () => window.ccb.openExternal(state.accountApiBase + '/app/'));
	$('#openSiteBtn').addEventListener('click', () => window.ccb.openExternal('https://ccb.btluo.com'));
	$('#endpointChip').addEventListener('click', async () => {
		if (await copyText(state.apiBase)) toast('服务地址已复制');
	});

	$('#advAccountBase').addEventListener('change', (e) => {
		const v = e.target.value.trim().replace(/\/+$/, '');
		if (!v) { e.target.value = state.accountApiBase; return; }
		state.accountApiBase = v; persist();
	});
	$('#advApiBase').addEventListener('change', (e) => {
		const v = e.target.value.trim().replace(/\/+$/, '');
		if (!v) { e.target.value = state.apiBase; return; }
		state.apiBase = v; persist(); renderPanel();
	});
	$('#advAnthropicBase').addEventListener('change', (e) => {
		const v = e.target.value.trim().replace(/\/+$/, '');
		if (!v) { e.target.value = state.anthropicBase; return; }
		state.anthropicBase = v; persist(); renderPanel();
	});

	document.addEventListener('click', async (e) => {
		const copyBtn = e.target.closest('.btn-copy');
		if (copyBtn) {
			if (await copyText(copyBtn.dataset.copy)) {
				const old = copyBtn.textContent;
				copyBtn.textContent = '已复制';
				copyBtn.classList.add('done');
				setTimeout(() => { copyBtn.textContent = old; copyBtn.classList.remove('done'); }, 1400);
			}
			return;
		}

		const detailBtn = e.target.closest('.detail-btn');
		if (detailBtn) {
			state.client = detailBtn.dataset.detail;
			renderClients();
			renderPanel();
			const c = state.clients.find((x) => x.id === state.client);
			if (c && c.provider && !state.keys[c.provider]) {
				await ensureKey(c.provider);
				renderPanel();
			}
			$('#panel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
			return;
		}

		const card = e.target.closest('.client-card');
		if (card) {
			const c = state.clients.find((x) => x.id === card.dataset.client);
			if (c && c.installed) toggleSelect(c.id);
			return;
		}

		if (e.target.closest('#applyBtn')) { applyOne(state.clients.find((x) => x.id === state.client)); return; }
		if (e.target.closest('#launchBtn')) { launchOne(state.clients.find((x) => x.id === state.client)); return; }
		if (e.target.closest('#rollbackBtn')) { rollbackOne(state.clients.find((x) => x.id === state.client)); return; }

		/* Cursor MITM 代理控制 */
		if (e.target.closest('#caInstallBtn')) {
			const btn = e.target.closest('#caInstallBtn');
			btn.disabled = true;
			btn.textContent = '正在安装…';
			const r = await window.ccb.cursorProxy.installCa();
			toast(r.ok ? (r.already ? '根证书此前已安装' : '根证书已安装') : '安装失败：' + (r.error || ''));
			refreshMitmStatus();
			return;
		}
		if (e.target.closest('#caUninstallBtn')) {
			const r = await window.ccb.cursorProxy.uninstallCa();
			toast(r.ok ? '根证书已卸载' : '卸载失败：' + (r.error || ''));
			refreshMitmStatus();
			return;
		}
		if (e.target.closest('#proxyToggleBtn')) { toggleProxy(); return; }

	if (e.target.closest('#pickPathBtn')) {
		const p = await window.ccb.pickClientPath();
		if (!p) return;
		const r = await window.ccb.setCustomPath(state.client, p);
		if (r.ok) {
			state.clients = r.clients;
			state.pendingMismatch = null;
			renderClients(); renderPanel();
			toast(pathMatchToast(r, c0(state.client)));
		} else if (r.mismatch) {
			/* 路径像别的客户端：不落库，弹确认条让用户决定。clients 已是最新检测（未改动）。 */
			state.clients = r.clients;
			state.pendingMismatch = { clientId: state.client, picked: p, reason: r.reason };
			renderClients(); renderPanel();
		} else {
			toast(r.error || '保存失败');
		}
		return;
	}
	if (e.target.closest('#forcePathBtn')) {
		/* 用户确认「仍要使用此路径」：带 force=true 二次提交 */
		const pm = state.pendingMismatch;
		if (pm) {
			const r = await window.ccb.setCustomPath(pm.clientId, pm.picked, true);
			if (r.ok) {
				state.clients = r.clients;
				state.pendingMismatch = null;
				renderClients(); renderPanel();
				toast('已按用户指定保存路径（程序名未确认，启动/写入可能异常）');
			} else {
				toast(r.error || '保存失败');
			}
		}
		return;
	}
	if (e.target.closest('#dismissMismatchBtn')) {
		state.pendingMismatch = null;
		renderPanel();
		return;
	}
	if (e.target.closest('#rePickBtn')) {
		state.pendingMismatch = null;
		renderPanel();   /* 先收起确认条再弹选择框 */
		const p = await window.ccb.pickClientPath();
		if (!p) return;
		const r = await window.ccb.setCustomPath(state.client, p);
		if (r.ok) {
			state.clients = r.clients;
			renderClients(); renderPanel();
			toast(pathMatchToast(r, c0(state.client)));
		} else if (r.mismatch) {
			state.clients = r.clients;
			state.pendingMismatch = { clientId: state.client, picked: p, reason: r.reason };
			renderClients(); renderPanel();
		} else {
			toast(r.error || '保存失败');
		}
		return;
	}
	if (e.target.closest('#clearPathBtn')) {
		const r = await window.ccb.clearCustomPath(state.client);
		if (r.ok) {
			state.clients = r.clients;
			state.pendingMismatch = null;
			renderClients(); renderPanel();
			toast('已清除自定义路径');
		}
		return;
	}
	});

	document.addEventListener('change', (e) => {
		if (e.target.id === 'defaultModelSel') {
			state.defaultModel = e.target.value;
			persist();
		}
	if (e.target.name === 'cursorMode') {
		state.cursorMode = e.target.value === 'mitm' ? 'mitm' : 'byok';
		persist();
		renderPanel();
		toast(
			state.cursorMode === 'mitm'
				? '已切换到 MITM 代理模式：请先安装根证书，再点「重新写入配置」并重启 Cursor'
				: '已切换到官方自定义模型模式：请点「重新写入配置」并重启 Cursor',
		);
	}
	if (
		[
			'cuApiFormat',
			'cuApiKeyHeader',
			'cuMaxTokens',
			'cuTemperature',
			'cuTimeout',
			'cuContextLimit',
			'cuCompress',
			'cuTailTurns',
		].includes(e.target.id)
	) {
		saveCursorUpstream();
	}
});

/* details 的 toggle 不冒泡，必须用捕获阶段；否则面板重渲染后会折叠回去 */
document.addEventListener(
	'toggle',
	(e) => {
		if (e.target && e.target.id === 'cuDetails') state.cuOpen = !!e.target.open;
	},
	true,
);
}

/* ================= 检查更新 ================= */
/* 主进程（desktop/electron/lib/updater.js）负责拉版本、下载、安装，
 * 这里只做展示：右上角版本号 + 「检查更新」按钮 + 顶部新版本横幅。 */
const upd = {
	status: 'idle',      // idle | checking | latest | available | downloading | ready | error
	current: '',
	latest: '',
	notes: '',
	downloadUrl: '',
	portableUrl: '',
	percent: 0,
	error: '',
	canAutoUpdate: false,
	busy: false,         // 手动点「检查更新」进行中（按钮转圈）
};

function setUpdState(s) {
	if (!s) return;
	Object.assign(upd, s);
	renderUpdate();
}

/* 横幅当前该显示什么；返回 null 表示不显示 */
function updateBanner() {
	const hasNew = !!upd.latest && upd.latest !== upd.current;
	if (!hasNew) return null;

	if (upd.status === 'downloading') {
		return {
			kind: 'info',
			title: `正在下载新版本 v${upd.latest}…`,
			sub: `已完成 <b>${upd.percent}%</b>，下载期间可以继续使用；下完再点「重启并安装」即可。`,
			action: 'downloading',
			manual: false,
			closable: false,
		};
	}
	if (upd.status === 'ready') {
		return {
			kind: 'ok',
			title: `新版本 v${upd.latest} 已下载完成`,
			sub: '点「重启并安装」会自动关闭本程序、静默安装并重新打开，无需其它操作。',
			action: 'install',
			manual: false,
			closable: false,
		};
	}
	if (upd.status === 'error') {
		return {
			kind: 'warn',
			title: `更新失败：${upd.error || '未知错误'}`,
			sub: upd.canAutoUpdate ? '可以点「重试」再试一次，或直接手动下载安装包覆盖安装。' : '请手动下载安装包覆盖安装。',
			action: 'retry',
			manual: upd.canAutoUpdate,
			closable: true,
		};
	}
	if (upd.status === 'available') {
		/* 点过「稍后」的版本不再自动打扰 */
		if (state.dismissedUpdate === upd.latest) return null;
		return {
			kind: 'info',
			title: `发现新版本 v${upd.latest}（当前 v${upd.current}）`,
			sub: esc(upd.notes || '建议更新到最新版本，以获得更好的客户端兼容性。'),
			action: upd.canAutoUpdate ? 'download' : 'manual',
			manual: upd.canAutoUpdate,
			closable: true,
		};
	}
	return null;
}

const UPDATE_ACTION_LABEL = {
	download: '立即更新',
	manual: '手动下载',
	retry: '重试',
	install: '重启并安装',
	downloading: '下载中…',
};

function renderUpdate() {
	const hasNew = !!upd.latest && upd.latest !== upd.current;

	const chip = $('#verChip');
	chip.textContent = hasNew ? `v${upd.current} → v${upd.latest}` : `v${upd.current}`;
	chip.classList.toggle('has-new', hasNew);
	chip.classList.toggle('busy', upd.busy || upd.status === 'checking' || upd.status === 'downloading');

	const busy = upd.busy || upd.status === 'checking' || upd.status === 'downloading';
	$('#checkUpdateLabel').textContent = upd.busy ? '检查中…' : '检查更新';
	$('#checkUpdateBtn').disabled = busy;

	const bar = $('#updateBar');
	const m = updateBanner();
	if (!m) { bar.hidden = true; return; }

	bar.hidden = false;
	bar.className = 'updatebar ' + m.kind;
	$('#updateTitle').textContent = m.title;
	$('#updateSub').innerHTML = m.sub;

	const progress = $('#updateProgress');
	progress.hidden = m.action !== 'downloading';
	if (!progress.hidden) $('#updateProgressFill').style.width = upd.percent + '%';

	const act = $('#updateActionBtn');
	act.textContent = UPDATE_ACTION_LABEL[m.action] || '立即更新';
	act.disabled = m.action === 'downloading';
	act.dataset.action = m.action;
	$('#updateManualBtn').hidden = !m.manual;
	$('#updateCloseBtn').hidden = !m.closable;
}

function manualDownload() {
	/* 便携版/免安装场景优先给便携版链接，安装版优先给安装包 */
	const url = upd.canAutoUpdate
		? upd.downloadUrl || upd.portableUrl
		: upd.portableUrl || upd.downloadUrl;
	window.ccb.openExternal(url || 'https://ccb.btluo.com/#download');
}

async function checkUpdate(manual) {
	if (upd.busy || upd.status === 'checking' || upd.status === 'downloading') return;
	upd.busy = true;
	renderUpdate();
	const r = await window.ccb.update.check();
	upd.busy = false;
	renderUpdate();
	if (!r || r.ok === false) {
		if (manual) toast('检查更新失败：' + ((r && r.error) || '未知错误'));
		return;
	}
	if (!manual) return;
	toast(r.hasUpdate ? `发现新版本 v${r.latest}，请看页面顶部提示` : `已是最新版本 v${r.current}`);
}

async function doUpdateAction(action) {
	if (action === 'manual') { manualDownload(); return; }
	if (action === 'install') {
		const r = await window.ccb.update.install();
		if (r && r.ok === false) toast(r.error || '安装失败');
		return;
	}
	if (action === 'download' || action === 'retry') {
		toast('开始下载新版本…');
		const r = await window.ccb.update.download();
		if (r && r.ok === false) toast('更新失败：' + r.error);
	}
}

/* ================= init ================= */
async function init() {
	const info = await window.ccb.appInfo();
	upd.current = info.version;

	/* 更新状态由主进程推送（下载进度等），先订阅，等本地状态读完再同步一次 */
	window.ccb.update.onState(setUpdState);

	const saved = await window.ccb.getState();
	state.apiBase = saved.apiBaseUrl || state.apiBase;
	state.anthropicBase = saved.anthropicBaseUrl || state.anthropicBase;
	state.accountApiBase = saved.accountApiBase || state.accountApiBase;
	state.onboarded = !!saved.onboarded;
	state.dismissedUpdate = saved.dismissedUpdate || '';
	setUpdState(await window.ccb.update.state());
	state.cursorMode = saved.cursorMode === 'mitm' ? 'mitm' : 'byok';
	state.cursorUpstream =
		saved.cursorUpstream && typeof saved.cursorUpstream === 'object' ? saved.cursorUpstream : {};
	if (Array.isArray(saved.models)) {
		state.models = toStateModels(filterAvailableModels(saved.models));
	}
	ensureDefaultModel();

	$('#advAccountBase').value = state.accountApiBase;
	$('#advApiBase').value = state.apiBase;
	$('#advAnthropicBase').value = state.anthropicBase;
	$('#endpointChip').textContent = state.apiBase.replace(/^https?:\/\//, '');

	state.clients = await window.ccb.detectClients();
	state.clientsReady = true;
	defaultSelection();
	renderClients();
	renderModels();
	renderHelp();
	bindEvents();

	/* 自动登录：本地 token 拉取档案，失败则回登录页 */
	const st = await window.ccb.auth.status();
	if (st.loggedIn) {
		const p = await window.ccb.api.profile();
		if (p && p.user) {
			setUser(p.user, p.usage);
			enterMain();
			loadModelsSilently();
			return;
		}
		await window.ccb.auth.logout();
	}
	setAuthMode('login');
	showAuth();
}

if (!window.ccb) {
	document.body.innerHTML = '<div style="padding:40px;font-family:sans-serif;color:#17203a;background:#ffffff;height:100vh">请在 CCB 桌面应用中打开此页面。</div>';
} else {
	init();
}
