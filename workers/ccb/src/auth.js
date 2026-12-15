/**
 * 认证与安全工具：JWT(HS256) / PBKDF2 密码哈希 / 随机凭据生成 / 平台密钥加解密
 * 全部基于 Workers 原生 Web Crypto，无外部依赖。
 *
 * 平台密钥加解密格式与中转站 codeb 项目保持一致（共享同一 D1）：
 *   - 密码：pbkdf2$<iterations>$<salt_b64url>$<hash_b64url>（CCB 自有格式，仅 CCB 登录验证；
 *     CCB 用户 email 为 NULL，不经 codeb 网页登录）
 *   - 平台密钥：enc:v1:<iv_hex>:<ciphertext_hex>（codeb 同款 AES-256-GCM，密钥=SHA-256(KEY_ENCRYPTION_SECRET)）
 */

const enc = new TextEncoder();
const dec = new TextDecoder();

/* ===================== 基础编码 ===================== */

function b64urlEncode(bytes) {
	let bin = '';
	for (const b of new Uint8Array(bytes)) bin += String.fromCharCode(b);
	return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
	const b64 = str.replace(/-/g, '+').replace(/_/g, '/');
	const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
	const bytes = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
	return bytes;
}

function toHex(buf) {
	return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/* ===================== 常数时间比较 ===================== */

export function timingSafeEqual(a, b) {
	if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

/* ===================== SHA-256（平台密钥哈希，与 codeb 一致） ===================== */

export async function sha256Hex(text) {
	const hash = await crypto.subtle.digest('SHA-256', enc.encode(text));
	return toHex(hash);
}

/* ===================== 随机生成 ===================== */

export function randomHex(len = 32) {
	const bytes = new Uint8Array(len);
	crypto.getRandomValues(bytes);
	return toHex(bytes);
}

/* 兑换卡码：CCB-XXXXX-XXXXX-XXXXX，剔除易混淆字符 0/O/1/I */
const CARD_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateCardCode() {
	const pick = () => {
		const bytes = new Uint8Array(15);
		crypto.getRandomValues(bytes);
		return [...bytes].map((b) => CARD_ALPHABET[b % CARD_ALPHABET.length]).join('');
	};
	const s = pick();
	return `CCB-${s.slice(0, 5)}-${s.slice(5, 10)}-${s.slice(10, 15)}`;
}

/* 平台 API 密钥：写入各 AI 编程客户端，由中转站 /v1/* 认证计费 */
export function generateApiKey() {
	return 'sk-ccb-' + randomHex(16);
}

/* ===================== 密码哈希（PBKDF2-SHA256） =====================
 * 存储格式：pbkdf2$<iterations>$<salt_b64url>$<hash_b64url>
 */
const PBKDF2_ITERATIONS = 100000;

async function pbkdf2(password, salt, iterations) {
	const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, [
		'deriveBits',
	]);
	return crypto.subtle.deriveBits(
		{ name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
		key,
		256
	);
}

export async function hashPassword(password) {
	const salt = crypto.getRandomValues(new Uint8Array(16));
	const bits = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
	return `pbkdf2$${PBKDF2_ITERATIONS}$${b64urlEncode(salt)}$${b64urlEncode(bits)}`;
}

export async function verifyPassword(password, stored) {
	try {
		const text = String(stored);
		/* codeb 原生格式兼容：<salt_hex>:<hash_hex>（同为 PBKDF2-SHA256/100k/32 字节）。
		 * 共享 users 表里的中转站账号（如管理员）用此格式，兼容后同一账号可两边登录。 */
		if (/^[0-9a-f]{32}:[0-9a-f]{64}$/i.test(text)) {
			const [saltHex, hashHex] = text.split(':');
			const salt = new Uint8Array(saltHex.match(/.{2}/g).map((b) => parseInt(b, 16)));
			const bits = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
			return timingSafeEqual(toHex(bits), hashHex.toLowerCase());
		}
		const [scheme, iterStr, saltB64, hashB64] = text.split('$');
		if (scheme !== 'pbkdf2') return false;
		const iterations = parseInt(iterStr, 10);
		if (!Number.isFinite(iterations) || iterations < 1 || iterations > 1_000_000) return false;
		const bits = await pbkdf2(password, b64urlDecode(saltB64), iterations);
		return timingSafeEqual(b64urlEncode(bits), hashB64);
	} catch {
		return false;
	}
}

/* ===================== 平台密钥 AES-256-GCM 加解密（与 codeb keyEncryption.js 一致） =====================
 * 格式：enc:v1:<iv_hex>:<ciphertext_hex>；密钥材料 = SHA-256(env.KEY_ENCRYPTION_SECRET)
 */

let cachedEncKey = null;
let cachedEncSecretHash = null;

export async function initEncryptionKey(env) {
	const secret = env.KEY_ENCRYPTION_SECRET;
	if (!secret) return null; // 未配置则降级明文存储（与 codeb 行为对称）
	const secretHash = await sha256Hex(secret);
	if (cachedEncKey && cachedEncSecretHash === secretHash) return cachedEncKey;
	const keyMaterial = await crypto.subtle.digest('SHA-256', enc.encode(secret));
	cachedEncKey = await crypto.subtle.importKey(
		'raw',
		keyMaterial,
		{ name: 'AES-GCM' },
		false,
		['encrypt', 'decrypt']
	);
	cachedEncSecretHash = secretHash;
	return cachedEncKey;
}

const isEncrypted = (v) => typeof v === 'string' && v.startsWith('enc:v1:');

export async function encryptKeyValue(value, key) {
	if (!key || !value || typeof value !== 'string' || isEncrypted(value)) return value;
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(value));
	return `enc:v1:${toHex(iv)}:${toHex(ciphertext)}`;
}

export async function decryptKeyValue(stored, key) {
	if (!key || !stored || !isEncrypted(stored)) return stored;
	try {
		const parts = stored.split(':');
		if (parts.length !== 4) return null;
		const [, , ivHex, ctHex] = parts;
		if (!ivHex || !ctHex || ivHex.length % 2 || ctHex.length % 2) return null;
		const iv = new Uint8Array(ivHex.match(/.{2}/g).map((h) => parseInt(h, 16)));
		const ciphertext = new Uint8Array(ctHex.match(/.{2}/g).map((h) => parseInt(h, 16)));
		const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertext);
		return dec.decode(plaintext);
	} catch {
		return null;
	}
}

/* ===================== JWT（HS256） ===================== */

async function hmacKey(secret) {
	return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
		'sign',
		'verify',
	]);
}

export async function signJwt(payload, secret) {
	const header = b64urlEncode(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
	const body = b64urlEncode(
		enc.encode(JSON.stringify({ ...payload, iat: Math.floor(Date.now() / 1000) }))
	);
	const data = `${header}.${body}`;
	const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(data));
	return `${data}.${b64urlEncode(sig)}`;
}

/** 验签并校验 exp，返回 payload；失败返回 null */
export async function verifyJwt(token, secret) {
	try {
		const parts = String(token).split('.');
		if (parts.length !== 3) return null;
		const [header, body, sig] = parts;
		const valid = await crypto.subtle.verify(
			'HMAC',
			await hmacKey(secret),
			b64urlDecode(sig),
			enc.encode(`${header}.${body}`)
		);
		if (!valid) return null;
		const payload = JSON.parse(dec.decode(b64urlDecode(body)));
		if (typeof payload.exp === 'number' && payload.exp * 1000 < Date.now()) return null;
		return payload;
	} catch {
		return null;
	}
}
