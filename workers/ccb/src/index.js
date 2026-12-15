/**
 * CCB 账号服务（Cloudflare Workers + D1）
 *
 * 与中转站 codeb（code.btluo.com，H:\codeb 项目）共享同一 D1（detstcc-db）：
 *   - 用户写入中转站 users 表（email=NULL，仅经 CCB 渠道登录；余额即中转余额）
 *   - 平台密钥 sk-ccb-* 写入中转站 platform_api_keys 表（label='ccb'，AES-256-GCM 加密），
 *     由中转站 /v1/* 端点认证计费（同表同计费，prefix 已在 codeb proxy.js 支持）
 *   - 兑换卡写入中转站 redeem_codes 表（code 前缀 CCB-，created_by=0）
 *   - 消费统计读中转站 proxy_usage_daily / proxy_usage_monthly
 *   - 兑换到账后删除 KV pak:{keyHash} 认证缓存，中转站立即可用新余额
 *
 * 桌面客户端（desktop/）依赖的接口契约：
 *   POST /api/auth/register     注册 → { token, user }
 *   POST /api/auth/login        登录 → { token, user }
 *   POST /api/auth/logout       登出（token_version +1 使旧 JWT 失效）
 *   GET  /api/user/profile      档案 → { user, usage: { today, total } }
 *   POST /api/user/redeem       兑换卡 → { credits(本次到账), balance(新余额) }
 *   GET  /api/user/current-key  平台密钥（注册时已生成，此接口对历史账号懒创建兜底）→ { key: { apiKey }, baseUrl }
 *   GET  /api/models            CCB 模型目录（中转站全部服务商最新型号，同类型只留最新）→ { models: [{ id, modality, available, …定价 }] }
 *
 * 管理端：
 *   管理页 /admin/ 用「用户名 + 密码」登录，以 users.is_admin = 1 判定权限，
 *   且要求用户存在于 CCB 自有表 ccb_users（隔离中转站超管与邮箱用户）。
 *   全部管理端点见 src/admin.js；其中两个兑换卡端点同时接受 X-Admin-Key
 *   （兼容既有运维脚本与测试），bootstrap 仅接受 X-Admin-Key。
 *
 * 公共：/api/config、/api/pricing、/api/health、/api/latest
 */

import {
	signJwt,
	verifyJwt,
	hashPassword,
	verifyPassword,
	generateApiKey,
	sha256Hex,
	initEncryptionKey,
	encryptKeyValue,
	decryptKeyValue,
} from './auth.js';
import { json, fail, readJsonBody, JSON_HEADERS } from './http.js';
import { handleAdmin } from './admin.js';

const DEFAULT_CONFIG = {
	apiBaseUrl: 'https://code.btluo.com/v1',
	anthropicBaseUrl: 'https://code.btluo.com',
	relayOrigin: 'https://code.btluo.com',
};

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

const DEFAULT_LATEST = {
	version: '1.0.50',
	platform: 'windows',
	downloadUrl: 'https://ccb.btluo.com/download/ccb-setup.exe',
	portableUrl: 'https://ccb.btluo.com/download/ccb-portable.exe',
	notes: '新增 DeepSeek Harness 官方桌面版一键配置：自动写入客户端配置层与凭据文件，支持回滚',
};

const PRICING_RULE = '价格直接同步自 Codeb：文本模型按输入/输出 token 实际用量从账户余额扣费，单位为 USD / 1M tokens；图像 / 视频 / 语音等非文本模型按 Codeb 标注的计费单位（次 / 秒 / 张 / 字符 / credit / token）扣费。中转价以官方价 20% 为保底，按保本渠道成本与 30% 目标毛利调整，最高不超过官方价。';

const TOKEN_TTL_SECONDS = 30 * 24 * 3600; // 30 天：桌面端自动登录

/* Codeb 模型与定价共用缓存；失败时保留同来源的最近有效数据。 */
let modelsCache = { at: 0, origin: '', data: null, failed: false };

/* ===================== Turnstile（可选） ===================== */

/* 桌面客户端标识：官方客户端在注册/登录请求上带此头，服务端据此跳过 Turnstile。
 * 桌面端跑不了人机验证（Electron 渲染层是 file:// 来源，Cloudflare Turnstile
 * 不支持该来源），所以对第一方客户端放行。该标识固定写在客户端内，理论上可被
 * 逆向伪造——只影响注册接口的机器人防护强度，账号安全仍由密码校验保证。 */
const DESKTOP_CLIENT_HEADER = 'X-CCB-Client';
const DESKTOP_CLIENT_ID = 'ccb-desktop';

function isDesktopClient(request) {
	return (request.headers.get(DESKTOP_CLIENT_HEADER) || '').trim() === DESKTOP_CLIENT_ID;
}

/** 网页端强制人机验证；桌面客户端免验证 */
async function passHumanCheck(request, token, secret) {
	if (isDesktopClient(request)) return true;
	return verifyTurnstile(token, secret);
}

async function verifyTurnstile(token, secret) {
	if (!secret) return true; // 未配置则不启用
	if (!token) return false;
	try {
		const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ secret, response: token }),
		});
		const data = await res.json();
		return !!data.success;
	} catch {
		return false;
	}
}

/* ===================== 登录态 ===================== */

function bearerToken(request) {
	const h = request.headers.get('Authorization') || '';
	return h.startsWith('Bearer ') ? h.slice(7).trim() : null;
}

/** 校验 JWT 并加载用户（token_version 不匹配则视为已登出），失败返回 null
 *  同时带出封禁状态（ccb_users.banned_at），由各 handler 决定是否拒绝 */
async function requireAuth(request, env) {
	const token = bearerToken(request);
	if (!token || !env.AUTH_SECRET) return null;
	const payload = await verifyJwt(token, env.AUTH_SECRET);
	if (!payload || typeof payload.uid !== 'number') return null;
	const user = await env.DB.prepare(
		`SELECT u.id, u.username, u.email, u.credits, u.is_admin, u.token_version, u.created_at,
		        c.banned_at
		   FROM users u
		   LEFT JOIN ccb_users c ON c.user_id = u.id
		  WHERE u.id = ?`
	)
		.bind(payload.uid)
		.first();
	if (!user || user.token_version !== payload.tv) return null;
	return user;
}

/** 账号已停用时的统一响应 */
const failBanned = () => fail('账号已被停用，请联系管理员', 403);

function issueToken(user, env) {
	return signJwt(
		{ uid: user.id, tv: user.token_version, exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS },
		env.AUTH_SECRET
	);
}

function publicUser(user) {
	return {
		id: user.id,
		username: user.username,
		email: user.email || null,
		credits: Number(user.credits) || 0,
		isAdmin: user.is_admin === 1,
		createdAt: user.created_at,
	};
}

/** 今日 / 累计消费（中转 API 实际用量，与 codeb 个人中心口径一致，北京时间） */
async function getUserUsage(env, userId) {
	const today = await env.DB.prepare(
		"SELECT COALESCE(cost, 0) AS used FROM proxy_usage_daily WHERE user_id = ? AND day = date('now', '+8 hours')"
	)
		.bind(userId)
		.first();
	const total = await env.DB.prepare(
		'SELECT COALESCE(SUM(cost), 0) AS used FROM proxy_usage_monthly WHERE user_id = ?'
	)
		.bind(userId)
		.first();
	return { today: Number(today?.used) || 0, total: Number(total?.used) || 0 };
}

/** 兑换到账后删除该用户平台密钥的 KV 认证缓存（pak:{keyHash}，60s TTL），
 *  使中转站立即可用新余额；未绑定 KV（本地测试）时跳过 */
async function invalidatePakCache(env, userId) {
	if (!env.CACHE) return;
	try {
		const rows = await env.DB.prepare(
			"SELECT key_hash FROM platform_api_keys WHERE user_id = ? AND status = 'active'"
		)
			.bind(userId)
			.all();
		await Promise.all(
			(rows.results || []).filter((r) => r.key_hash).map((r) => env.CACHE.delete('pak:' + r.key_hash))
		);
	} catch {
		/* 缓存失效失败不影响兑换结果（60s TTL 自然过期） */
	}
}

/* ===================== 校验 ===================== */

function validUsername(name) {
	return typeof name === 'string' && /^[\p{L}\p{N}_-]{2,30}$/u.test(name);
}

function validPassword(pwd) {
	return typeof pwd === 'string' && pwd.length >= 6 && pwd.length <= 128;
}

/* ===================== 处理器 ===================== */

async function handleRegister(request, env) {
	const body = await readJsonBody(request);
	if (!body) return fail('请求体无效');
	const { username, password, turnstileToken } = body;
	if (!validUsername(username)) {
		return fail('用户名需 2-30 个字符，仅限字母/数字/下划线/连字符（也支持中文）');
	}
	if (!validPassword(password)) return fail('密码至少 6 位');
	if (!env.AUTH_SECRET) return fail('服务端未配置 AUTH_SECRET，请联系管理员', 500);
	if (!(await passHumanCheck(request, turnstileToken, env.TURNSTILE_SECRET_KEY))) {
		return fail('人机验证未通过，请重试', 403);
	}

	const passwordHash = await hashPassword(password);
	const name = username.trim();
	/* 注册即生成 CCB 平台密钥：保证每个用户从注册起就有密钥，不必等客户端首次取用。
	 * 与 users / ccb_users 同批写入（D1 batch 为单事务），任一失败整体回滚。 */
	const { keyHash, stored } = await buildCcbKey(env);
	try {
		/* email=NULL：CCB 用户仅经 CCB 渠道登录，不经中转站网页邮箱流程。
		 * 同一批内写入 CCB 成员表：行存在即代表该账号属于 CCB 渠道
		 * （不能靠 email IS NULL 判断——中转站超管同样 email 为 NULL） */
		await env.DB.batch([
			env.DB.prepare('INSERT INTO users (username, password_hash, email) VALUES (?, ?, NULL)').bind(
				name,
				passwordHash
			),
			env.DB.prepare(
				"INSERT OR IGNORE INTO ccb_users (user_id, source) SELECT id, 'register' FROM users WHERE username = ?"
			).bind(name),
			env.DB.prepare(
				"INSERT INTO platform_api_keys (user_id, key_value, key_hash, label) SELECT id, ?, ?, 'ccb' FROM users WHERE username = ?"
			).bind(stored, keyHash, name),
		]);
		const user = await env.DB.prepare(
			'SELECT id, username, email, credits, is_admin, token_version, created_at FROM users WHERE username = ?'
		)
			.bind(name)
			.first();
		return json({ token: await issueToken(user, env), user: publicUser(user) });
	} catch (e) {
		if (String(e?.message || '').includes('UNIQUE')) return fail('用户名已被注册', 409);
		throw e;
	}
}

async function handleLogin(request, env) {
	const body = await readJsonBody(request);
	if (!body) return fail('请求体无效');
	const { username, password, turnstileToken } = body;
	if (!env.AUTH_SECRET) return fail('服务端未配置 AUTH_SECRET，请联系管理员', 500);
	if (!(await passHumanCheck(request, turnstileToken, env.TURNSTILE_SECRET_KEY))) {
		return fail('人机验证未通过，请重试', 403);
	}

	const user = await env.DB.prepare(
		'SELECT id, username, email, credits, is_admin, token_version, password_hash, created_at FROM users WHERE username = ?'
	)
		.bind(typeof username === 'string' ? username.trim() : '')
		.first();
	const ok = user && (await verifyPassword(String(password || ''), user.password_hash));
	if (!ok) return fail('用户名或密码错误', 401);

	/* 已封禁的 CCB 账号不得登录（只查 CCB 成员表，不影响中转站自有账号） */
	const ban = await env.DB.prepare('SELECT banned_at FROM ccb_users WHERE user_id = ?')
		.bind(user.id)
		.first();
	if (ban && ban.banned_at) return failBanned();

	return json({ token: await issueToken(user, env), user: publicUser(user) });
}

async function handleLogout(request, env) {
	const user = await requireAuth(request, env);
	if (!user) return fail('未登录或登录已过期', 401);
	/* token_version +1：使所有已签发 JWT 失效 */
	await env.DB.prepare('UPDATE users SET token_version = token_version + 1 WHERE id = ?')
		.bind(user.id)
		.run();
	return json({ ok: true });
}

async function handleProfile(request, env) {
	const user = await requireAuth(request, env);
	if (!user) return fail('未登录或登录已过期', 401);
	if (user.banned_at) return failBanned();
	const usage = await getUserUsage(env, user.id);
	return json({ user: publicUser(user), usage });
}

async function handleRedeem(request, env) {
	const user = await requireAuth(request, env);
	if (!user) return fail('未登录或登录已过期', 401);
	if (user.banned_at) return failBanned();

	const body = await readJsonBody(request);
	const code = typeof body?.code === 'string' ? body.code.replace(/\s+/g, '').toUpperCase() : '';
	if (!code) return fail('请输入兑换卡卡密');

	/* 原子认领：仅当卡为 unused 时可更新，天然防止并发重复兑换（与中转站兑换逻辑同款） */
	const claim = await env.DB.prepare(
		"UPDATE redeem_codes SET status = 'used', used_by = ?, used_at = datetime('now') WHERE code = ? AND status = 'unused'"
	)
		.bind(user.id, code)
		.run();
	if (!claim.meta || claim.meta.changes !== 1) {
		return fail('卡密无效或已被使用', 400);
	}

	const card = await env.DB.prepare('SELECT id, credits FROM redeem_codes WHERE code = ?')
		.bind(code)
		.first();
	try {
		await env.DB.batch([
			env.DB.prepare('UPDATE users SET credits = credits + ? WHERE id = ?').bind(
				card.credits,
				user.id
			),
			env.DB.prepare(
				"INSERT INTO usage_logs (user_id, action, detail, credits_cost) VALUES (?, 'redeem', ?, ?)"
			)
				.bind(user.id, `兑换码 ${code} 兑换 $${card.credits}`, -card.credits),
		]);
	} catch (e) {
		/* 入账失败回滚认领，卡密可重试 */
		await env.DB.prepare(
			"UPDATE redeem_codes SET status = 'unused', used_by = NULL, used_at = NULL WHERE id = ? AND used_by = ?"
		)
			.bind(card.id, user.id)
			.run();
		throw e;
	}

	/* 余额已变：删除平台密钥 KV 认证缓存，中转站立即可用新余额 */
	await invalidatePakCache(env, user.id);

	const fresh = await env.DB.prepare('SELECT credits FROM users WHERE id = ?')
		.bind(user.id)
		.first();
	return json({ credits: Number(card.credits), balance: Number(fresh.credits) });
}

/** 生成一条 CCB 平台密钥的待写入值：明文（返回给客户端/写入客户端）、哈希与加密密文（落库） */
async function buildCcbKey(env) {
	const keyValue = generateApiKey();
	const keyHash = await sha256Hex(keyValue);
	const stored = await encryptKeyValue(keyValue, await initEncryptionKey(env));
	return { keyValue, keyHash, stored };
}

async function handleCurrentKey(request, env, url) {
	const user = await requireAuth(request, env);
	if (!user) return fail('未登录或登录已过期', 401);
	if (user.banned_at) return failBanned();

	const provider = (url.searchParams.get('provider') || 'openai').toLowerCase();
	const encKey = await initEncryptionKey(env);

	/* CCB 密钥以 label='ccb' 标记（加密后无法按前缀过滤），与用户在中转站网页自建的 cb-* 密钥互不干扰 */
	let apiKey = null;
	const existing = await env.DB.prepare(
		"SELECT key_value FROM platform_api_keys WHERE user_id = ? AND label = 'ccb' AND status = 'active' ORDER BY id DESC LIMIT 1"
	)
		.bind(user.id)
		.first();
	if (existing) {
		apiKey = await decryptKeyValue(existing.key_value, encKey);
		/* 解密失败（如加密密钥不匹配）：视为不可用，下方生成新密钥行 */
	}
	if (!apiKey) {
		const { keyValue, keyHash, stored } = await buildCcbKey(env);
		try {
			await env.DB.prepare(
				"INSERT INTO platform_api_keys (user_id, key_value, key_hash, label) VALUES (?, ?, ?, 'ccb')"
			)
				.bind(user.id, stored, keyHash)
				.run();
			apiKey = keyValue;
		} catch {
			/* 并发下撞唯一约束：重查取已有密钥 */
			const again = await env.DB.prepare(
				"SELECT key_value FROM platform_api_keys WHERE user_id = ? AND label = 'ccb' AND status = 'active' ORDER BY id DESC LIMIT 1"
			)
				.bind(user.id)
				.first();
			apiKey = again ? await decryptKeyValue(again.key_value, encKey) : null;
		}
	}
	if (!apiKey) return fail('密钥生成失败，请重试', 500);

	const baseUrl =
		provider === 'anthropic'
			? env.ANTHROPIC_BASE_URL || DEFAULT_CONFIG.anthropicBaseUrl
			: env.API_BASE_URL || DEFAULT_CONFIG.apiBaseUrl;

	return json({ key: { apiKey }, baseUrl, provider });
}

/* 中转站目录 → CCB 模型目录：先按「模态 + 系列名」只留最新型号，再过排除清单，最后把定价原样带出。
 * 文本模型带 token 价（officialInput / officialOutput / input / output），
 * 非文本模型带计费单位（unit / unitPrice / unitPriceOutput），两类都可能缺价，缺价时为 null。 */
export function buildModelCatalog(raw) {
	const models = selectCatalogModels(raw).map((m) => ({
		id: m.id,
		name: m.name || m.id,
		vendor: m.provider || m.vendor || '',
		modality: m.modality || 'text',
		available: m.available !== false,
		officialInput: m.pricing?.officialInputPer1M ?? null,
		officialOutput: m.pricing?.officialOutputPer1M ?? null,
		input: m.pricing?.inputPer1M ?? null,
		output: m.pricing?.outputPer1M ?? null,
		unit: m.pricing?.unit ?? null,
		unitPrice: m.pricing?.pricePerUnit ?? null,
		unitPriceOutput: m.pricing?.pricePerUnitOutput ?? null,
	}));
	if (new Set(models.map((m) => m.id)).size !== models.length) {
		throw new Error('Codeb 定价目录存在重复模型 ID');
	}
	return models;
}

export function buildPricingFromCodeb(raw) {
	return { rule: PRICING_RULE, models: buildModelCatalog(raw) };
}

async function loadCodebPricing(env) {
	const origin = (env.RELAY_ORIGIN || DEFAULT_CONFIG.relayOrigin).replace(/\/+$/, '');
	const sameOrigin = modelsCache.origin === origin;
	const ttl = modelsCache.failed || !modelsCache.data ? 60_000 : 300_000;
	if (sameOrigin && Date.now() - modelsCache.at < ttl) return modelsCache.data;

	try {
		const res = await fetch(origin + '/api/models?locale=zh-CN', {
			signal: AbortSignal.timeout(10_000),
		});
		if (!res.ok) throw new Error(`Codeb models HTTP ${res.status}`);
		const data = await res.json();
		modelsCache = {
			at: Date.now(),
			origin,
			data: buildPricingFromCodeb(data?.models),
			failed: false,
		};
	} catch {
		modelsCache = {
			at: Date.now(),
			origin,
			data: sameOrigin ? modelsCache.data : null,
			failed: true,
		};
	}
	return modelsCache.data;
}

async function handleModels(env) {
	const pricing = await loadCodebPricing(env);
	return json({ models: pricing?.models || [] });
}

async function handlePricing(env) {
	const pricing = await loadCodebPricing(env);
	if (!pricing) return fail('暂时无法获取 Codeb 定价，请稍后重试', 503);
	return json(pricing);
}

/* ===================== 安装包下载 ===================== */

/**
 * `/download/<file>` → R2 对象（bucket: ccb-downloads）。
 *
 * electron-builder 产出的安装包约 110MiB，超出 Workers 静态资产单文件 25MiB 上限，
 * 因此不入 ./public，改存 R2 由 Worker 流式转发（与中转站 codeb 同一套做法），
 * 顺带获得断点续传（Range/206）与大文件不占 Worker 内存的好处。
 *
 * 下载 URL 刻意不带版本号（ccb-setup.exe / ccb-portable.exe），升版本只需覆盖同名 R2 对象，
 * 官网与控制台从 /api/latest 拿到的地址恒定不变，已发出的链接不会失效。
 */
/* 下载改为 302 跳转到 R2 自定义域名（CDN 边缘缓存直接分发），Worker 不再流式转发大文件。
 * 已发出的 /download/* 链接保持不变，跳转后由 dl.btluo.com 提供 Range/断点续传。 */
async function handleDownload(request, env, pathname, method) {
	if (!env.DOWNLOADS) return new Response('Not Found', { status: 404 });

	const key = pathname.slice('/download/'.length);
	/* 键仅允许字母/数字/点/下划线/连字符/斜杠，且禁止 .. 路径穿越 */
	if (!key || !/^[\w./-]+$/.test(key) || key.split('/').includes('..')) {
		return new Response('Not Found', { status: 404 });
	}

	/* 只放行安装包与 electron-updater 元数据（latest.yml / *.blockmap），避免这个前缀被当通用跳转服务 */
	const lowerKey = key.toLowerCase();
	const isExe = lowerKey.endsWith('.exe');
	const isYml = lowerKey.endsWith('.yml');
	const isBlockmap = lowerKey.endsWith('.blockmap');
	if (!isExe && !isYml && !isBlockmap) return new Response('Not Found', { status: 404 });

	/* 维持「对象不存在 → 404」语义（head 是廉价操作，不下载内容） */
	const head = await env.DOWNLOADS.head(key);
	if (!head) return new Response('Not Found', { status: 404 });

	const base = (env.DOWNLOAD_PUBLIC_BASE || 'https://dl.btluo.com').replace(/\/+$/, '');
	const location = `${base}/${key.split('/').map(encodeURIComponent).join('/')}`;
	const headers = new Headers({ location });
	headers.set('cache-control', isExe ? 'public, max-age=3600' : 'no-cache');
	return new Response(null, { status: 302, headers });
}

/* ===================== 入口 ===================== */

export default {
	async fetch(request, env) {
		const url = new URL(request.url);
		const { pathname } = url;
		const method = request.method.toUpperCase();

		try {
			/* 安装包下载（R2 流式转发，支持 Range/断点续传） */
			if (pathname.startsWith('/download/') && (method === 'GET' || method === 'HEAD')) {
				return handleDownload(request, env, pathname, method);
			}

			/* 公共 */
			if (pathname === '/api/config' && method === 'GET') {
				return new Response(
					JSON.stringify({
						apiBaseUrl: env.API_BASE_URL || DEFAULT_CONFIG.apiBaseUrl,
						anthropicBaseUrl: env.ANTHROPIC_BASE_URL || DEFAULT_CONFIG.anthropicBaseUrl,
						turnstileSiteKey: env.TURNSTILE_SITE_KEY || null,
					}),
					{ headers: JSON_HEADERS }
				);
			}
			if (pathname === '/api/pricing' && method === 'GET') return handlePricing(env);
			if (pathname === '/api/health' && method === 'GET') {
				return new Response(JSON.stringify({ ok: true, service: 'ccb' }), {
					headers: JSON_HEADERS,
				});
			}
			if (pathname === '/api/latest' && method === 'GET') {
				return new Response(
					JSON.stringify({
						version: env.DESKTOP_VERSION || DEFAULT_LATEST.version,
						platform: DEFAULT_LATEST.platform,
						downloadUrl: env.DESKTOP_DOWNLOAD_URL || DEFAULT_LATEST.downloadUrl,
						portableUrl: env.DESKTOP_PORTABLE_URL || DEFAULT_LATEST.portableUrl,
						notes: DEFAULT_LATEST.notes,
					}),
					{ headers: JSON_HEADERS }
				);
			}

			/* 账号 */
			if (pathname === '/api/auth/register' && method === 'POST')
				return handleRegister(request, env);
			if (pathname === '/api/auth/login' && method === 'POST') return handleLogin(request, env);
			if (pathname === '/api/auth/logout' && method === 'POST') return handleLogout(request, env);

			/* 用户 */
			if (pathname === '/api/user/profile' && method === 'GET')
				return handleProfile(request, env);
			if (pathname === '/api/user/redeem' && method === 'POST')
				return handleRedeem(request, env);
			if (pathname === '/api/user/current-key' && method === 'GET')
				return handleCurrentKey(request, env, url);

			/* 模型 */
			if (pathname === '/api/models' && method === 'GET') return handleModels(env);

			/* 管理端：全部端点由 src/admin.js 内部派发 */
			if (pathname.startsWith('/api/admin/')) return handleAdmin(request, env, url);

			return new Response('Not Found', { status: 404 });
		} catch (e) {
			console.error('unhandled error:', e && (e.stack || e.message || e));
			return fail('服务内部错误，请稍后重试', 500);
		}
	},
};
