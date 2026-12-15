/**
 * CCB 管理后台端点（/api/admin/*）
 *
 * 鉴权（两种互不混用）：
 *   - 默认（所有端点）：`Authorization: Bearer <JWT>`，要求 users.is_admin = 1
 *     且该用户存在于 CCB 自有表 ccb_users（把中转站超管与邮箱用户隔离在外）
 *   - 例外两处：`POST/GET /api/admin/cards` 额外接受 `X-Admin-Key`（兼容既有运维脚本与测试）；
 *     `POST /api/admin/bootstrap` **仅**接受 X-Admin-Key（用于产生第一个管理员）
 *   X-Admin-Key 是静态长期全权凭证，故不进入其余端点（尤其是能看密钥明文的 reveal）。
 *
 * 数据口径：
 *   - 「CCB 用户」= 存在于 ccb_users 表（不能用 email IS NULL 判断：中转站超管同样 email 为 NULL）
 *   - 「CCB 密钥」= platform_api_keys.label = 'ccb'
 *   - 「CCB 兑换卡」= redeem_codes.code LIKE 'CCB-%'
 *   - 消费统计口径与中转站个人中心一致，均为北京时间：日期 date('now','+8 hours')，
 *     月份 date('now','+8 hours','start of month')（列为 YYYY-MM-DD，不是 YYYY-MM）
 *
 * D1 约束（据官方 limits）：单条查询绑定参数 ≤100、LIKE 模式 ≤50 字节、并发连接 ≤6。
 *   故批量操作按 90 分块、搜索词截断到 50 字节、聚合统一走 batch() 单次往返。
 */

import {
	verifyJwt,
	timingSafeEqual,
	hashPassword,
	generateCardCode,
	initEncryptionKey,
	decryptKeyValue,
} from './auth.js';
import { json, fail, readJsonBody } from './http.js';

const CCB_LABEL = 'ccb';
const CARD_PREFIX = 'CCB-';
const PAGE_SIZE_MAX = 100;
const PAGE_SIZE_DEFAULT = 20;
const SEARCH_MAX_BYTES = 50;
const CHUNK = 90;
const EXPORT_MAX = 20000;
const CREDITS_MAX = 100000;
const REVEAL_PER_HOUR = 30;

/* ===================== 基础工具 ===================== */

function bearer(request) {
	const h = request.headers.get('Authorization') || '';
	return h.startsWith('Bearer ') ? h.slice(7).trim() : null;
}

function adminKeyOk(request, env) {
	const key = request.headers.get('X-Admin-Key');
	return !!(env.ADMIN_KEY && key && timingSafeEqual(key, env.ADMIN_KEY));
}

/** 转义 LIKE 通配符（配合 ESCAPE '\' 使用） */
const escapeLike = (s) => String(s).replace(/[\\%_]/g, (m) => '\\' + m);

/** 按字节截断（D1 的 LIKE 模式上限为 50 字节） */
function truncateBytes(s, maxBytes) {
	const enc = new TextEncoder();
	let out = '';
	for (const ch of s) {
		if (enc.encode(out + ch).length > maxBytes) break;
		out += ch;
	}
	return out;
}

function searchTerm(raw) {
	const s = typeof raw === 'string' ? raw.trim() : '';
	return s ? truncateBytes(s, SEARCH_MAX_BYTES) : '';
}

function paging(url, defaultSize = PAGE_SIZE_DEFAULT) {
	const page = Math.max(1, Math.floor(Number(url.searchParams.get('page') || 1)) || 1);
	const raw = Math.floor(Number(url.searchParams.get('pageSize') || defaultSize)) || defaultSize;
	const pageSize = Math.min(Math.max(raw, 1), PAGE_SIZE_MAX);
	return { page, pageSize, offset: (page - 1) * pageSize };
}

/** 正整数 id 数组（去重、限长） */
function idList(raw, max = 500) {
	if (!Array.isArray(raw)) return [];
	const out = [];
	for (const v of raw) {
		const n = Math.floor(Number(v));
		if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
		if (out.length >= max) break;
	}
	return out;
}

/** 目标用户必须是 CCB 用户，否则视为不存在（不泄露中转站账号的存在性） */
async function ccbUser(env, userId) {
	return await env.DB.prepare(
		'SELECT u.id, u.username, u.is_admin, u.credits, u.created_at, c.banned_at, c.ban_reason FROM users u JOIN ccb_users c ON c.user_id = u.id WHERE u.id = ?'
	)
		.bind(userId)
		.first();
}

/** 清掉某用户的中转站侧两级 KV 缓存（key 名与 codeb database.js 一致，60s TTL） */
async function invalidateUserCache(env, userId) {
	if (!env.CACHE) return;
	try {
		const rows = await env.DB.prepare(
			"SELECT key_hash FROM platform_api_keys WHERE user_id = ? AND status = 'active'"
		)
			.bind(userId)
			.all();
		await Promise.all([
			env.CACHE.delete('user:' + userId),
			...(rows.results || [])
				.filter((r) => r.key_hash)
				.map((r) => env.CACHE.delete('pak:' + r.key_hash)),
		]);
	} catch {
		/* 缓存失效失败不影响主流程（60s TTL 自然过期） */
	}
}

/* ===================== 鉴权 ===================== */

async function adminAuth(request, env) {
	const token = bearer(request);
	const unauth = { ok: false, status: 401, error: '未登录或登录已过期' };
	if (!token || !env.AUTH_SECRET) return unauth;
	const payload = await verifyJwt(token, env.AUTH_SECRET);
	if (!payload || typeof payload.uid !== 'number') return unauth;

	const row = await env.DB.prepare(
		`SELECT u.id, u.username, u.is_admin, u.token_version, c.user_id AS ccb_member
		   FROM users u LEFT JOIN ccb_users c ON c.user_id = u.id
		  WHERE u.id = ?`
	)
		.bind(payload.uid)
		.first();
	if (!row || row.token_version !== payload.tv) return unauth;
	/* 非 CCB 渠道账号（中转站超管/邮箱用户）一律不得进入 CCB 管理端 */
	if (!row.ccb_member) return { ok: false, status: 403, error: '该账号不属于 CCB 渠道' };
	if (row.is_admin !== 1) return { ok: false, status: 403, error: '需要管理员权限' };
	return { ok: true, user: { id: row.id, username: row.username } };
}

/* ===================== 概览 ===================== */

const SQL_MONTH = "date('now','+8 hours','start of month')";
const SQL_TODAY = "date('now','+8 hours')";

async function handleOverview(env) {
	const [users, usageToday, usageMonth, active, keys, cards, trend] = await env.DB.batch([
		env.DB.prepare(
			`SELECT COUNT(*) AS total,
			        COALESCE(SUM(u.credits), 0) AS credits,
			        COALESCE(SUM(CASE WHEN date(u.created_at,'+8 hours') = ${SQL_TODAY} THEN 1 ELSE 0 END), 0) AS newToday,
			        COALESCE(SUM(CASE WHEN date(u.created_at,'+8 hours') >= date('now','+8 hours','-6 days') THEN 1 ELSE 0 END), 0) AS new7d,
			        COALESCE(SUM(CASE WHEN c.banned_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS banned
			   FROM users u JOIN ccb_users c ON c.user_id = u.id`
		),
		env.DB.prepare(
			`SELECT COALESCE(SUM(d.cost), 0) AS cost FROM proxy_usage_daily d
			   JOIN ccb_users c ON c.user_id = d.user_id WHERE d.day = ${SQL_TODAY}`
		),
		env.DB.prepare(
			`SELECT COALESCE(SUM(m.cost), 0) AS cost FROM proxy_usage_monthly m
			   JOIN ccb_users c ON c.user_id = m.user_id WHERE m.month = ${SQL_MONTH}`
		),
		env.DB.prepare(
			`SELECT COUNT(DISTINCT d.user_id) AS n FROM proxy_usage_daily d
			   JOIN ccb_users c ON c.user_id = d.user_id WHERE d.day >= date('now','+8 hours','-6 days')`
		),
		env.DB.prepare(
			`SELECT COALESCE(SUM(CASE WHEN k.status = 'active' THEN 1 ELSE 0 END), 0) AS active,
			        COALESCE(SUM(CASE WHEN k.status <> 'active' THEN 1 ELSE 0 END), 0) AS inactive
			   FROM platform_api_keys k JOIN ccb_users c ON c.user_id = k.user_id WHERE k.label = ?`
		).bind(CCB_LABEL),
		env.DB.prepare(
			`SELECT COALESCE(SUM(CASE WHEN status = 'unused' THEN 1 ELSE 0 END), 0) AS unused,
			        COALESCE(SUM(CASE WHEN status = 'used' THEN 1 ELSE 0 END), 0) AS used,
			        COALESCE(SUM(CASE WHEN status = 'unused' THEN credits ELSE 0 END), 0) AS unusedValue,
			        COALESCE(SUM(CASE WHEN status = 'used' THEN credits ELSE 0 END), 0) AS usedValue
			   FROM redeem_codes WHERE code LIKE ?`
		).bind(CARD_PREFIX + '%'),
		env.DB.prepare(
			`SELECT d.day AS day, COALESCE(SUM(d.cost), 0) AS cost FROM proxy_usage_daily d
			   JOIN ccb_users c ON c.user_id = d.user_id
			  WHERE d.day >= date('now','+8 hours','-13 days')
			  GROUP BY d.day ORDER BY d.day`
		),
	]);

	const u = users.results[0] || {};
	return json({
		users: {
			total: Number(u.total) || 0,
			credits: Number(u.credits) || 0,
			newToday: Number(u.newToday) || 0,
			new7d: Number(u.new7d) || 0,
			banned: Number(u.banned) || 0,
			active7d: Number(active.results[0]?.n) || 0,
		},
		usage: {
			today: Number(usageToday.results[0]?.cost) || 0,
			month: Number(usageMonth.results[0]?.cost) || 0,
		},
		keys: {
			active: Number(keys.results[0]?.active) || 0,
			inactive: Number(keys.results[0]?.inactive) || 0,
		},
		cards: {
			unused: Number(cards.results[0]?.unused) || 0,
			used: Number(cards.results[0]?.used) || 0,
			unusedValue: Number(cards.results[0]?.unusedValue) || 0,
			usedValue: Number(cards.results[0]?.usedValue) || 0,
		},
		trend: (trend.results || []).map((r) => ({ day: r.day, cost: Number(r.cost) || 0 })),
	});
}

/* ===================== 用户 ===================== */

const USER_LIST_SELECT = `SELECT u.id, u.username, u.credits, u.is_admin, u.created_at,
	        c.banned_at, c.ban_reason,
	        (SELECT COUNT(*) FROM platform_api_keys k WHERE k.user_id = u.id AND k.label = 'ccb') AS keyCount,
	        COALESCE((SELECT d.cost FROM proxy_usage_daily d WHERE d.user_id = u.id AND d.day = ${SQL_TODAY}), 0) AS todayCost,
	        COALESCE((SELECT m.cost FROM proxy_usage_monthly m WHERE m.user_id = u.id AND m.month = ${SQL_MONTH}), 0) AS monthCost
	   FROM users u JOIN ccb_users c ON c.user_id = u.id`;

function userRow(u) {
	return {
		id: u.id,
		username: u.username,
		credits: Number(u.credits) || 0,
		isAdmin: u.is_admin === 1,
		banned: !!u.banned_at,
		banReason: u.ban_reason || null,
		createdAt: u.created_at,
		keyCount: Number(u.keyCount) || 0,
		todayCost: Number(u.todayCost) || 0,
		monthCost: Number(u.monthCost) || 0,
	};
}

async function handleListUsers(env, url) {
	const { page, pageSize, offset } = paging(url);
	const q = searchTerm(url.searchParams.get('search'));
	const bannedFilter = url.searchParams.get('banned');

	const where = [];
	const binds = [];
	if (q) {
		where.push("u.username LIKE ? ESCAPE '\\'");
		binds.push('%' + escapeLike(q) + '%');
	}
	if (bannedFilter === '1') where.push('c.banned_at IS NOT NULL');
	else if (bannedFilter === '0') where.push('c.banned_at IS NULL');
	const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';

	const [rows, total] = await env.DB.batch([
		env.DB.prepare(`${USER_LIST_SELECT}${whereSql} ORDER BY u.id DESC LIMIT ? OFFSET ?`).bind(
			...binds,
			pageSize,
			offset
		),
		env.DB.prepare(
			`SELECT COUNT(*) AS n FROM users u JOIN ccb_users c ON c.user_id = u.id${whereSql}`
		).bind(...binds),
	]);

	return json({
		items: (rows.results || []).map(userRow),
		total: Number(total.results[0]?.n) || 0,
		page,
		pageSize,
	});
}

async function handleUserDetail(env, userId) {
	const user = await ccbUser(env, userId);
	if (!user) return fail('用户不存在', 404);

	const [keys, logs, usage30, total] = await env.DB.batch([
		env.DB.prepare(
			`SELECT id, status, key_hash, created_at, last_used_at, expires_at, quota_limit
			   FROM platform_api_keys WHERE user_id = ? AND label = ? ORDER BY id DESC LIMIT 50`
		).bind(userId, CCB_LABEL),
		env.DB.prepare(
			`SELECT action, detail, credits_cost, created_at FROM usage_logs
			  WHERE user_id = ? ORDER BY id DESC LIMIT 50`
		).bind(userId),
		env.DB.prepare(
			`SELECT day, cost FROM proxy_usage_daily WHERE user_id = ?
			  AND day >= date('now','+8 hours','-29 days') ORDER BY day DESC`
		).bind(userId),
		env.DB.prepare(
			`SELECT COALESCE(SUM(cost), 0) AS n FROM proxy_usage_monthly WHERE user_id = ?`
		).bind(userId),
	]);

	return json({
		user: userRow({ ...user, keyCount: keys.results?.length || 0 }),
		keys: (keys.results || []).map(maskKeyRow),
		logs: logs.results || [],
		usage30: (usage30.results || []).map((r) => ({ day: r.day, cost: Number(r.cost) || 0 })),
		totalCost: Number(total.results[0]?.n) || 0,
	});
}

async function handleAdjustCredits(request, env, actor) {
	const body = await readJsonBody(request);
	const userId = Math.floor(Number(body?.userId));
	const amount = Number(body?.amount);
	const reason = typeof body?.reason === 'string' ? body.reason.trim().slice(0, 200) : '';
	if (!Number.isInteger(userId) || userId <= 0) return fail('参数无效');
	if (!Number.isFinite(amount) || amount === 0) return fail('金额需为非 0 数字');
	if (Math.abs(amount) > CREDITS_MAX) return fail(`单次调整金额不能超过 ${CREDITS_MAX}`);
	const rounded = Math.round(amount * 100) / 100;

	const target = await ccbUser(env, userId);
	if (!target) return fail('用户不存在', 404);

	/* 扣款不允许把余额做成负数（条件 UPDATE 天然防并发超额扣减） */
	if (rounded < 0) {
		const r = await env.DB.prepare(
			'UPDATE users SET credits = credits + ? WHERE id = ? AND credits + ? >= 0'
		)
			.bind(rounded, userId, rounded)
			.run();
		if (!r.meta || r.meta.changes !== 1) return fail('余额不足，无法扣减至负数', 400);
	} else {
		await env.DB.prepare('UPDATE users SET credits = credits + ? WHERE id = ?').bind(rounded, userId).run();
	}

	/* 审计：usage_logs 无 actor 列，把操作者写进 detail；credits_cost 符号与中转站一致（入账为负） */
	await env.DB.prepare(
		'INSERT INTO usage_logs (user_id, action, detail, credits_cost) VALUES (?, ?, ?, ?)'
	)
		.bind(
			userId,
			rounded > 0 ? 'ccb_admin_recharge' : 'ccb_admin_deduct',
			`管理员 ${actor.username} 调整余额 ${rounded > 0 ? '+' : ''}${rounded}${reason ? `（${reason}）` : ''}`,
			-rounded
		)
		.run();

	await invalidateUserCache(env, userId);
	const fresh = await env.DB.prepare('SELECT credits FROM users WHERE id = ?').bind(userId).first();
	return json({ ok: true, balance: Number(fresh?.credits) || 0 });
}

async function handleResetPassword(request, env, actor) {
	const body = await readJsonBody(request);
	const userId = Math.floor(Number(body?.userId));
	const password = typeof body?.password === 'string' ? body.password : '';
	if (!Number.isInteger(userId) || userId <= 0) return fail('参数无效');
	if (password.length < 6 || password.length > 128) return fail('密码至少 6 位');

	const target = await ccbUser(env, userId);
	if (!target) return fail('用户不存在', 404);

	await env.DB.prepare(
		'UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?'
	)
		.bind(await hashPassword(password), userId)
		.run();
	await env.DB.prepare(
		'INSERT INTO usage_logs (user_id, action, detail, credits_cost) VALUES (?, ?, ?, 0)'
	)
		.bind(userId, 'ccb_admin_password', `管理员 ${actor.username} 重置了该用户的密码`)
		.run();
	await invalidateUserCache(env, userId);
	return json({ ok: true });
}

async function handleSetAdmin(request, env, actor) {
	const body = await readJsonBody(request);
	const userId = Math.floor(Number(body?.userId));
	const want = !!body?.isAdmin;
	if (!Number.isInteger(userId) || userId <= 0) return fail('参数无效');
	if (userId === actor.id) return fail('不能修改自己的管理员权限', 409);

	const target = await ccbUser(env, userId);
	if (!target) return fail('用户不存在', 404);

	if (want) {
		await env.DB.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').bind(userId).run();
	} else {
		/* 原子条件：不能降掉最后一名 CCB 管理员（并发互降也不会同时成功） */
		const r = await env.DB.prepare(
			`UPDATE users SET is_admin = 0 WHERE id = ?
			   AND (SELECT COUNT(*) FROM users u2 JOIN ccb_users c2 ON c2.user_id = u2.id WHERE u2.is_admin = 1) > 1`
		)
			.bind(userId)
			.run();
		if (!r.meta || r.meta.changes !== 1) return fail('不能撤销最后一名管理员', 409);
	}

	await env.DB.prepare(
		'INSERT INTO usage_logs (user_id, action, detail, credits_cost) VALUES (?, ?, ?, 0)'
	)
		.bind(userId, want ? 'ccb_admin_grant' : 'ccb_admin_revoke', `管理员 ${actor.username} ${want ? '授予' : '撤销'}了管理员权限`)
		.run();
	await invalidateUserCache(env, userId);
	return json({ ok: true });
}

/** 封禁 / 解封：封禁时同时吊销该用户全部密钥（中转站 /v1 只认密钥状态，不认 CCB 封禁表） */
async function handleBan(request, env, actor) {
	const body = await readJsonBody(request);
	const userId = Math.floor(Number(body?.userId));
	const banned = !!body?.banned;
	const reason = typeof body?.reason === 'string' ? body.reason.trim().slice(0, 200) : '';
	if (!Number.isInteger(userId) || userId <= 0) return fail('参数无效');
	if (userId === actor.id) return fail('不能封禁自己', 409);

	const target = await ccbUser(env, userId);
	if (!target) return fail('用户不存在', 404);

	if (banned) {
		await env.DB.prepare(
			"UPDATE ccb_users SET banned_at = datetime('now'), banned_by = ?, ban_reason = ? WHERE user_id = ?"
		)
			.bind(actor.id, reason || null, userId)
			.run();
		/* 先取 hash 再改状态，否则删不到 pak: 缓存（撤销后最长 60s 仍可用） */
		const keys = await env.DB.prepare(
			"SELECT key_hash FROM platform_api_keys WHERE user_id = ? AND label = ? AND status = 'active'"
		)
			.bind(userId, CCB_LABEL)
			.all();
		const hashes = (keys.results || []).map((r) => r.key_hash).filter(Boolean);
		await env.DB.prepare(
			`UPDATE users SET token_version = token_version + 1 WHERE id = ?`
		)
			.bind(userId)
			.run();
		for (let i = 0; i < hashes.length; i += CHUNK) {
			const part = hashes.slice(i, i + CHUNK);
			await env.DB.prepare(
				`UPDATE platform_api_keys SET status = 'revoked' WHERE key_hash IN (${part.map(() => '?').join(',')})`
			)
				.bind(...part)
				.run();
		}
		if (env.CACHE && hashes.length) {
			await Promise.all(hashes.map((h) => env.CACHE.delete('pak:' + h)));
		}
		if (env.CACHE) await env.CACHE.delete('user:' + userId);
	} else {
		await env.DB.prepare(
			'UPDATE ccb_users SET banned_at = NULL, banned_by = NULL, ban_reason = NULL WHERE user_id = ?'
		)
			.bind(userId)
			.run();
	}

	await env.DB.prepare(
		'INSERT INTO usage_logs (user_id, action, detail, credits_cost) VALUES (?, ?, ?, 0)'
	)
		.bind(
			userId,
			banned ? 'ccb_admin_ban' : 'ccb_admin_unban',
			`管理员 ${actor.username} ${banned ? '停用' : '恢复'}了该账号${reason ? `（${reason}）` : ''}`
		)
		.run();
	return json({ ok: true });
}

/* ===================== 平台密钥 ===================== */

/** 「sk-ccb-」+ key_hash 前 8 位：不给明文，仅够定位与对账 */
function maskKeyRow(k) {
	const h = typeof k.key_hash === 'string' ? k.key_hash : '';
	return {
		id: k.id,
		userId: k.user_id,
		username: k.username || null,
		status: k.status,
		keyPrefix: 'sk-ccb-',
		hash8: h ? h.slice(0, 8) : null,
		createdAt: k.created_at,
		lastUsedAt: k.last_used_at || null,
		expiresAt: k.expires_at || null,
		quotaLimit: k.quota_limit == null ? null : Number(k.quota_limit),
	};
}

async function handleListKeys(env, url) {
	const { page, pageSize, offset } = paging(url);
	const q = searchTerm(url.searchParams.get('search'));
	const status = url.searchParams.get('status');

	const where = ['k.label = ?'];
	const binds = [CCB_LABEL];
	if (status === 'active' || status === 'revoked') {
		where.push('k.status = ?');
		binds.push(status);
	}
	if (q) {
		where.push("u.username LIKE ? ESCAPE '\\'");
		binds.push('%' + escapeLike(q) + '%');
	}
	const whereSql = ' WHERE ' + where.join(' AND ');

	const [rows, total] = await env.DB.batch([
		env.DB.prepare(
			`SELECT k.id, k.user_id, k.status, k.key_hash, k.created_at, k.last_used_at, k.expires_at, k.quota_limit,
			        u.username
			   FROM platform_api_keys k
			   JOIN users u ON u.id = k.user_id
			   JOIN ccb_users c ON c.user_id = k.user_id
			   ${whereSql} ORDER BY k.id DESC LIMIT ? OFFSET ?`
		).bind(...binds, pageSize, offset),
		env.DB.prepare(
			`SELECT COUNT(*) AS n FROM platform_api_keys k
			   JOIN users u ON u.id = k.user_id
			   JOIN ccb_users c ON c.user_id = k.user_id ${whereSql}`
		).bind(...binds),
	]);

	return json({
		items: (rows.results || []).map(maskKeyRow),
		total: Number(total.results[0]?.n) || 0,
		page,
		pageSize,
	});
}

/** 单条解密：仅在点击后返回一次明文，写审计并按管理员节流 */
async function handleRevealKey(request, env, actor) {
	const body = await readJsonBody(request);
	const id = Math.floor(Number(body?.id));
	const reason = typeof body?.reason === 'string' ? body.reason.trim().slice(0, 200) : '';
	if (!Number.isInteger(id) || id <= 0) return fail('参数无效');

	if (env.CACHE) {
		const bucket = Math.floor(Date.now() / 3600000);
		const k = `revealkey:${actor.id}:${bucket}`;
		const used = Number((await env.CACHE.get(k)) || 0);
		if (used >= REVEAL_PER_HOUR) return fail('查看密钥过于频繁，请稍后再试', 429);
		await env.CACHE.put(k, String(used + 1), { expirationTtl: 3600 });
	}

	const row = await env.DB.prepare(
		`SELECT k.id, k.user_id, k.key_value FROM platform_api_keys k
		   JOIN ccb_users c ON c.user_id = k.user_id
		  WHERE k.id = ? AND k.label = ?`
	)
		.bind(id, CCB_LABEL)
		.first();
	if (!row) return fail('密钥不存在', 404);

	const apiKey = await decryptKeyValue(row.key_value, await initEncryptionKey(env));
	if (!apiKey) return fail('密钥无法解密（加密密钥可能已变更），请重置该密钥', 500);

	await env.DB.prepare(
		'INSERT INTO usage_logs (user_id, action, detail, credits_cost) VALUES (?, ?, ?, 0)'
	)
		.bind(row.user_id, 'ccb_admin_reveal', `管理员 ${actor.username} 查看了密钥 #${id}${reason ? `（${reason}）` : ''}`)
		.run();

	return json({ ok: true, apiKey });
}

async function handleRevokeKeys(request, env, actor) {
	const body = await readJsonBody(request);
	const ids = idList(body?.ids);
	const reason = typeof body?.reason === 'string' ? body.reason.trim().slice(0, 200) : '';
	if (!ids.length) return fail('请选择要吊销的密钥');

	/* 先取出 key_hash，再改状态——否则清不到 pak: 缓存。
	 * D1 单条查询绑定参数上限 100，故按 88 分块查询（+1 个 label 参数留余量） */
	const rows = [];
	for (let i = 0; i < ids.length; i += CHUNK - 2) {
		const part = ids.slice(i, i + CHUNK - 2);
		const found = await env.DB.prepare(
			`SELECT k.id, k.user_id, k.key_hash FROM platform_api_keys k
			   JOIN ccb_users c ON c.user_id = k.user_id
			  WHERE k.id IN (${part.map(() => '?').join(',')}) AND k.label = ? AND k.status = 'active'`
		)
			.bind(...part, CCB_LABEL)
			.all();
		for (const r of found.results || []) {
			if (r.key_hash) rows.push(r);
		}
	}
	if (!rows.length) return json({ ok: true, revoked: 0 });

	for (let i = 0; i < rows.length; i += CHUNK) {
		const part = rows.slice(i, i + CHUNK);
		await env.DB.prepare(
			`UPDATE platform_api_keys SET status = 'revoked' WHERE id IN (${part.map(() => '?').join(',')})`
		)
			.bind(...part.map((r) => r.id))
			.run();
	}

	if (env.CACHE) {
		await Promise.all(rows.map((r) => env.CACHE.delete('pak:' + r.key_hash)));
		for (const uid of [...new Set(rows.map((r) => r.user_id))]) {
			await env.CACHE.delete('user:' + uid);
		}
	}

	const detail = `管理员 ${actor.username} 吊销了 ${rows.length} 个密钥${reason ? `（${reason}）` : ''}`;
	await env.DB.batch(
		[...new Set(rows.map((r) => r.user_id))].map((uid) =>
			env.DB.prepare(
				'INSERT INTO usage_logs (user_id, action, detail, credits_cost) VALUES (?, ?, ?, 0)'
			).bind(uid, 'ccb_admin_revoke_key', detail)
		)
	);

	return json({ ok: true, revoked: rows.length });
}

/* ===================== 兑换卡 ===================== */

async function createCards(request, env, createdBy) {
	const body = await readJsonBody(request);
	if (!body) return fail('请求体无效');

	const count = Math.floor(Number(body.count ?? 1));
	const credits = Number(body.credits);
	if (!Number.isInteger(count) || count < 1 || count > 100) return fail('count 需为 1-100');
	if (!Number.isFinite(credits) || credits <= 0 || credits > 10000) {
		return fail('credits 需为大于 0 且不超过 10000 的金额');
	}

	const cards = Array.from({ length: count }, () => ({
		code: generateCardCode(),
		credits: Math.round(credits * 100) / 100,
	}));
	/* created_by=0 表示 CCB 系统/运维密钥生成；管理员登录生成时记录其 id
	 * （中转站表无 batch 列，以 CCB- 前缀区分来源） */
	await env.DB.batch(
		cards.map((c) =>
			env.DB.prepare('INSERT INTO redeem_codes (code, credits, created_by) VALUES (?, ?, ?)').bind(
				c.code,
				c.credits,
				createdBy
			)
		)
	);
	return json({ cards });
}

async function listCards(env, url) {
	const { page, pageSize, offset } = paging(url);
	const q = searchTerm(url.searchParams.get('search'));
	const status = url.searchParams.get('status');

	const where = ['r.code LIKE ?'];
	const binds = [CARD_PREFIX + '%'];
	if (status === 'unused' || status === 'used') {
		where.push('r.status = ?');
		binds.push(status);
	}
	if (q) {
		where.push("r.code LIKE ? ESCAPE '\\'");
		binds.push('%' + escapeLike(q.toUpperCase()) + '%');
	}
	const whereSql = ' WHERE ' + where.join(' AND ');

	const [rows, total] = await env.DB.batch([
		env.DB.prepare(
			`SELECT r.id, r.code, r.credits, r.status, r.used_by, r.created_at, r.used_at,
			        u.username AS usedUsername
			   FROM redeem_codes r LEFT JOIN users u ON u.id = r.used_by
			   ${whereSql} ORDER BY r.id DESC LIMIT ? OFFSET ?`
		).bind(...binds, pageSize, offset),
		env.DB.prepare(`SELECT COUNT(*) AS n FROM redeem_codes r ${whereSql}`).bind(...binds),
	]);

	return json({
		items: rows.results || [],
		total: Number(total.results[0]?.n) || 0,
		page,
		pageSize,
	});
}

async function deleteCard(env, actor, id) {
	const r = await env.DB.prepare(
		"DELETE FROM redeem_codes WHERE id = ? AND status = 'unused' AND code LIKE ?"
	)
		.bind(id, CARD_PREFIX + '%')
		.run();
	if (!r.meta || r.meta.changes !== 1) return fail('只能删除未使用的 CCB 兑换卡', 400);
	/* 兑换卡不属于某个用户，审计记在操作者名下 */
	await env.DB.prepare(
		'INSERT INTO usage_logs (user_id, action, detail, credits_cost) VALUES (?, ?, ?, 0)'
	)
		.bind(actor.id, 'ccb_admin_del_card', `管理员 ${actor.username} 删除了兑换卡 #${id}`)
		.run();
	return json({ ok: true });
}

/* CSV：BOM + CRLF + RFC 5987 文件名；对 = + - @ 开头的字段加前置单引号防公式注入 */
function csvCell(v) {
	const s = v == null ? '' : String(v);
	const guarded = /^[=+\-@]/.test(s) ? "'" + s : s;
	return /[",\r\n]/.test(guarded) ? '"' + guarded.replace(/"/g, '""') + '"' : guarded;
}

function toCsv(rows, columns) {
	const lines = [columns.join(',')];
	for (const r of rows) lines.push(columns.map((c) => csvCell(r[c])).join(','));
	return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

async function exportCards(env, url) {
	const status = url.searchParams.get('status');
	const where = ['r.code LIKE ?'];
	const binds = [CARD_PREFIX + '%'];
	if (status === 'unused' || status === 'used') {
		where.push('r.status = ?');
		binds.push(status);
	}
	const limit = Math.min(
		Math.max(Math.floor(Number(url.searchParams.get('limit') || EXPORT_MAX)) || EXPORT_MAX, 1),
		EXPORT_MAX
	);

	const rows = await env.DB.prepare(
		`SELECT r.code, r.credits, r.status, r.created_at, r.used_at, u.username AS usedUsername
		   FROM redeem_codes r LEFT JOIN users u ON u.id = r.used_by
		  WHERE ${where.join(' AND ')} ORDER BY r.id DESC LIMIT ?`
	)
		.bind(...binds, limit)
		.all();

	const csv = toCsv(rows.results || [], [
		'code',
		'credits',
		'status',
		'created_at',
		'used_at',
		'usedUsername',
	]);
	const stamp = new Date().toISOString().slice(0, 10);
	return new Response(csv, {
		headers: {
			'content-type': 'text/csv; charset=utf-8',
			'cache-control': 'no-store',
			'content-disposition': `attachment; filename="ccb-cards-${stamp}.csv"; filename*=UTF-8''${encodeURIComponent(
				`ccb-cards-${stamp}.csv`
			)}`,
		},
	});
}

/* ===================== 上游渠道（只读） ===================== */

async function handleUpstream(env) {
	const [keyHealth, channels, monthly] = await env.DB.batch([
		env.DB.prepare(
			`SELECT provider, status, COUNT(*) AS n FROM api_keys GROUP BY provider, status`
		),
		env.DB.prepare(
			`SELECT id, provider, display_name, api_format, base_url, priority, status
			   FROM provider_endpoints ORDER BY priority DESC, id`
		),
		env.DB.prepare(
			`SELECT COUNT(DISTINCT user_id) AS userCount, COALESCE(SUM(cost), 0) AS totalCost
			   FROM proxy_usage_monthly WHERE month = ${SQL_MONTH}`
		),
	]);

	const health = {};
	for (const r of keyHealth.results || []) {
		health[r.provider] = health[r.provider] || {};
		health[r.provider][r.status] = Number(r.n) || 0;
	}

	const origin = (env.RELAY_ORIGIN || 'https://code.btluo.com').replace(/\/+$/, '');
	return json({
		jumpUrl: origin + '/app/#admin',
		keyHealth: health,
		channels: (channels.results || []).map((c) => ({
			id: c.id,
			provider: c.provider,
			displayName: c.display_name,
			apiFormat: c.api_format,
			baseUrl: c.base_url,
			priority: Number(c.priority) || 0,
			status: c.status,
		})),
		/* 注意：这里是全站口径（中转站后台同款），并非仅 CCB */
		monthly: {
			userCount: Number(monthly.results[0]?.userCount) || 0,
			totalCost: Number(monthly.results[0]?.totalCost) || 0,
		},
	});
}

/* ===================== 模型监控 ===================== */

/**
 * Analytics Engine 聚合：按模型统计调用次数 / 成功率 / 平均延迟 / 花费 / 最后调用。
 *
 * 数据由中转站 codeb 的 /v1/* 代理链路写入（dataset: proxy_calls，全站口径），
 * CCB Worker 与 codeb 同一 Cloudflare 账号，配置相同 secrets 后即可用 SQL API 查询：
 *   CF_ACCOUNT_ID / CF_ANALYTICS_TOKEN（Account Analytics: Read）。
 * 未配置时返回 null（端点仍可用，仅缺调用统计）；查询失败返回 { error }，不拖垮整个面板。
 *
 * SQL 方言注意（Analytics Engine SQL API）：
 *   - COUNT() 必须无参；不支持 COUNT_IF / QUANTILE（用 SUM(if()) 代替前者）
 */
async function queryModelUsage(env, days) {
	if (!env.CF_ACCOUNT_ID || !env.CF_ANALYTICS_TOKEN) return null;
	/* 方言注意：INTERVAL 必须写成 INTERVAL '7' DAY（单位在引号外），写 '7 DAY' 会 422 */
	const sql =
		"SELECT blob5 AS model, COUNT() AS calls, SUM(if(blob6 = 'success', 1, 0)) AS ok_calls, " +
		'AVG(double5) AS avg_ms, SUM(double4) AS cost, MAX(timestamp) AS last_used_at ' +
		`FROM proxy_calls WHERE timestamp > NOW() - INTERVAL '${days}' DAY GROUP BY blob5`;
	try {
		const res = await fetch(
			`https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}/analytics_engine/sql`,
			{
				method: 'POST',
				headers: { Authorization: `Bearer ${env.CF_ANALYTICS_TOKEN}`, 'Content-Type': 'text/plain' },
				body: sql,
				signal: AbortSignal.timeout(15_000),
			}
		);
		if (!res.ok) {
			const text = await res.text().catch(() => '');
			return { error: `Analytics 查询失败（HTTP ${res.status}）${text.slice(0, 160)}` };
		}
		const payload = await res.json();
		const rows = payload?.result?.data || payload?.data || [];
		const usage = {};
		for (const r of Array.isArray(rows) ? rows : []) {
			usage[r.model] = {
				calls: Number(r.calls) || 0,
				okCalls: Number(r.ok_calls) || 0,
				avgMs: r.avg_ms != null ? Number(r.avg_ms) : null,
				cost: Number(r.cost) || 0,
				lastUsedAt: r.last_used_at || null,
			};
		}
		return { usage };
	} catch (e) {
		return { error: e.message || String(e) };
	}
}

/**
 * GET /api/admin/models?range=7d|24h —— 模型监控面板数据。
 *
 * 三路数据合并为一个模型清单：
 *   1. 目录：中转站 /api/models（available 为静态渠道标记，更新有延迟，仅作参考）
 *   2. 状态：health_checks 最新快照（中转站每小时自检，dead=无支撑渠道调用大概率 503，weak=仅剩 1 条渠道）
 *   3. 调用：Analytics Engine 聚合（真实调用次数/成功率/平均延迟/花费，全站口径）
 */
async function handleModelsMonitor(env, url) {
	const days = url.searchParams.get('range') === '24h' ? 1 : 7;
	const origin = (env.RELAY_ORIGIN || 'https://code.btluo.com').replace(/\/+$/, '');

	const [catalogRes, healthRow, usage] = await Promise.all([
		fetch(origin + '/api/models?locale=zh-CN', { signal: AbortSignal.timeout(10_000) })
			.then((r) => (r.ok ? r.json() : null))
			.catch(() => null),
		env.DB.prepare(
			`SELECT created_at, e2e_ok, e2e_detail, dead_models, weak_models
			   FROM health_checks ORDER BY id DESC LIMIT 1`
		).first(),
		queryModelUsage(env, days),
	]);

	const catalog = (Array.isArray(catalogRes?.models) ? catalogRes.models : [])
		.map((m) => ({ id: String(m?.id || ''), available: m?.available !== false }))
		.filter((m) => m.id);

	let dead = [];
	let weak = [];
	const health = healthRow
		? {
				checkedAt: healthRow.created_at,
				e2eOk: !!healthRow.e2e_ok,
				e2eDetail: healthRow.e2e_detail || '',
				dead,
				weak,
		  }
		: null;
	if (healthRow) {
		try { dead = JSON.parse(healthRow.dead_models || '[]'); } catch {}
		try { weak = (JSON.parse(healthRow.weak_models || '[]') || []).map((w) => w.model); } catch {}
		health.dead = dead;
		health.weak = weak;
	}

	const usageMap = usage?.usage || {};
	const seen = new Set();
	const models = [];
	const pushModel = (id) => {
		if (!id || seen.has(id)) return;
		seen.add(id);
		const u = usageMap[id] || null;
		models.push({
			id,
			status: dead.includes(id) ? 'dead' : weak.includes(id) ? 'weak' : 'ok',
			available: catalog.some((c) => c.id === id && c.available),
			calls: u?.calls || 0,
			okCalls: u?.okCalls || 0,
			successRate: u && u.calls ? Math.round((u.okCalls / u.calls) * 1000) / 10 : null,
			avgMs: u?.avgMs ?? null,
			cost: u?.cost || 0,
			lastUsedAt: u?.lastUsedAt || null,
		});
	};
	/* 目录模型在前（保持目录顺序），近 7 天实际被调用过但不在目录里的模型追加在后，
	 * 最后补巡检报出的 dead/weak（目录拉取失败时它们也得出现在面板里，否则面板一片空白） */
	for (const c of catalog) pushModel(c.id);
	for (const id of Object.keys(usageMap)) pushModel(id);
	for (const id of [...dead, ...weak]) pushModel(id);

	/* 排序：不可用 > 弱化 > 正常；同状态按调用次数降序（监控场景最该盯的排最前） */
	const rank = { dead: 0, weak: 1, ok: 2 };
	models.sort((a, b) => rank[a.status] - rank[b.status] || b.calls - a.calls);

	const totals = {
		models: models.length,
		dead: models.filter((m) => m.status === 'dead').length,
		weak: models.filter((m) => m.status === 'weak').length,
		calls: models.reduce((s, m) => s + m.calls, 0),
	};

	return json({
		range: days === 1 ? '24h' : '7d',
		health,
		/* null=未配置 CF_ACCOUNT_ID/CF_ANALYTICS_TOKEN（面板显示提示）；{error}=查询失败 */
		analytics: usage,
		models,
		totals,
	});
}

/* ===================== 首个管理员引导 ===================== */

async function handleBootstrap(request, env) {
	if (!adminKeyOk(request, env)) return fail('无权限', 403);
	const body = await readJsonBody(request);
	const username = typeof body?.username === 'string' ? body.username.trim() : '';
	if (!username) return fail('请提供用户名');

	/* 仅在还没有 CCB 管理员时可用，否则它就是一个永久后门 */
	const existing = await env.DB.prepare(
		`SELECT COUNT(*) AS n FROM users u JOIN ccb_users c ON c.user_id = u.id WHERE u.is_admin = 1`
	).first();
	if (Number(existing?.n) > 0) return fail('已存在管理员，请用管理员账号登录后操作', 403);

	const target = await env.DB.prepare(
		'SELECT u.id, u.username FROM users u JOIN ccb_users c ON c.user_id = u.id WHERE u.username = ?'
	)
		.bind(username)
		.first();
	if (!target) return fail('该用户不是 CCB 用户', 404);

	await env.DB.prepare('UPDATE users SET is_admin = 1 WHERE id = ?').bind(target.id).run();
	await env.DB.prepare(
		'INSERT INTO usage_logs (user_id, action, detail, credits_cost) VALUES (?, ?, ?, 0)'
	)
		.bind(target.id, 'ccb_admin_bootstrap', `通过 ADMIN_KEY 引导为管理员`)
		.run();
	await invalidateUserCache(env, target.id);
	return json({ ok: true, username: target.username });
}

/* ===================== 派发 ===================== */

export async function handleAdmin(request, env, url) {
	const method = request.method.toUpperCase();
	const path = url.pathname;

	try {
		/* 引导：仅共享密钥 */
		if (path === '/api/admin/bootstrap' && method === 'POST') return await handleBootstrap(request, env);

		/* 兑换卡：兼容 X-Admin-Key（既有运维脚本/测试）；无凭证时沿用旧的 403 契约 */
		if (path === '/api/admin/cards') {
			if (method !== 'POST' && method !== 'GET') return fail('方法不支持', 405);
			if (adminKeyOk(request, env)) {
				return method === 'POST' ? await createCards(request, env, 0) : await listCards(env, url);
			}
			const auth = await adminAuth(request, env);
			if (!auth.ok) return fail('无权限', 403);
			return method === 'POST'
				? await createCards(request, env, auth.user.id)
				: await listCards(env, url);
		}

		const auth = await adminAuth(request, env);
		if (!auth.ok) return fail(auth.error, auth.status);
		const actor = auth.user;

		const userDetail = /^\/api\/admin\/users\/(\d+)$/.exec(path);
		const cardId = /^\/api\/admin\/cards\/(\d+)$/.exec(path);

		/* 概览 */
		if (path === '/api/admin/me' && method === 'GET') {
			return json({ user: { id: actor.id, username: actor.username, isAdmin: true }, viaKey: false });
		}
		if (path === '/api/admin/overview' && method === 'GET') return await handleOverview(env);
		if (path === '/api/admin/upstream' && method === 'GET') return await handleUpstream(env);
		if (path === '/api/admin/models' && method === 'GET') return await handleModelsMonitor(env, url);

		/* 用户 */
		if (path === '/api/admin/users' && method === 'GET') return await handleListUsers(env, url);
		if (path === '/api/admin/users/credits' && method === 'POST')
			return await handleAdjustCredits(request, env, actor);
		if (path === '/api/admin/users/password' && method === 'POST')
			return await handleResetPassword(request, env, actor);
		if (path === '/api/admin/users/admin' && method === 'POST')
			return await handleSetAdmin(request, env, actor);
		if (path === '/api/admin/users/ban' && method === 'POST') return await handleBan(request, env, actor);
		if (userDetail && method === 'GET') return await handleUserDetail(env, Number(userDetail[1]));

		/* 平台密钥 */
		if (path === '/api/admin/keys' && method === 'GET') return await handleListKeys(env, url);
		if (path === '/api/admin/keys/reveal' && method === 'POST')
			return await handleRevealKey(request, env, actor);
		if (path === '/api/admin/keys/revoke' && method === 'POST')
			return await handleRevokeKeys(request, env, actor);

		/* 兑换卡（补充操作；列表与生成已在鉴权前处理） */
		if (path === '/api/admin/cards/export' && method === 'GET') return await exportCards(env, url);
		if (cardId && method === 'DELETE') return await deleteCard(env, actor, Number(cardId[1]));

		return fail('接口不存在', 404);
	} catch (e) {
		console.error('admin error:', e && (e.stack || e.message || e));
		return fail('服务内部错误，请稍后重试', 500);
	}
}