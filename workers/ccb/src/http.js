/**
 * 公共 HTTP 响应工具
 *
 * 抽到独立文件供 src/index.js 与 src/admin.js 共用，避免两处各写一份常量导致响应头漂移。
 */

export const JSON_HEADERS = {
	'content-type': 'application/json; charset=utf-8',
	'cache-control': 'public, max-age=300',
};

/* 认证 / 用户 / 管理端接口不得缓存 */
export const PRIVATE_HEADERS = {
	'content-type': 'application/json; charset=utf-8',
	'cache-control': 'no-store',
};

export function json(data, status = 200, headers = PRIVATE_HEADERS) {
	return new Response(JSON.stringify(data), { status, headers });
}

export const fail = (error, status = 400) => json({ error }, status);

export async function readJsonBody(request) {
	try {
		const body = await request.json();
		return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
	} catch {
		return null;
	}
}