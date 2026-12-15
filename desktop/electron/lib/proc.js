/**
 * 进程检测：判断目标客户端是否正在运行
 *
 * 用途：Trae / Cursor / Qoder 的配置存在 SQLite 数据库中，必须在客户端完全退出后
 * 才能安全写入——运行中的客户端会持有数据库，并在退出时用内存状态回写，导致我们的
 * 修改被覆盖，并发写还有损坏风险。写入前先检查，运行中则拒绝并提示用户先退出。
 */

const { spawnSync } = require('child_process');

function normalize(name) {
	return /\.exe$/i.test(name) ? name : name + '.exe';
}

/**
 * 从 tasklist 的 CSV 输出里取出真实进程名（已去重）。
 *
 * 用 CSV（`/FO CSV`）而不是表格输出：表格输出靠「非空白字符 + .exe」切分，
 * 而进程名里可能带空格（Trae CN.exe / TRAE SOLO CN.exe / CodeBuddy CN.exe），
 * 那样会一个都匹配不到 —— 曾因此让「运行中拒绝写入」的守卫完全失效，
 * 导致写入被运行中的客户端回写覆盖。CSV 的进程名带引号，可安全解析。
 */
function parseTasklistNames(stdout) {
	const found = new Set();
	for (const line of String(stdout || '').split(/\r?\n/)) {
		// CSV 行形如："Trae CN.exe","1234","Console","1","123,456 K"
		const m = /^\s*"([^"]+\.exe)"/i.exec(line);
		if (m) found.add(m[1]);
	}
	return [...found];
}

/**
 * 返回正在运行的进程名（取自 tasklist 实际输出，已去重）。
 *
 * 注意：Windows 的 IMAGENAME 过滤不区分大小写，而 clients.js 里同一客户端的多个
 * 候选名可能互为大小写变体（如 `Trae CN.exe` / `TRAE CN.exe`），会被同一个进程同时命中。
 * 因此这里解析 tasklist 输出中的真实进程名并去重，避免把 1 个进程报成 3 个。
 */
/** 查单个映像名，返回 tasklist 原始输出；查询本身失败（超时 / 非 0 / 抛错）返回 null */
function queryTasklist(name) {
	try {
		const r = spawnSync('tasklist', ['/FI', `IMAGENAME eq ${name}`, '/FO', 'CSV', '/NH'], {
			encoding: 'utf8',
			/* 超时 8s→4s：主进程同步调用，超时即 UI 冻结；tasklist 正常 <500ms */
			timeout: 4000,
			windowsHide: true,
		});
		if (r.error || r.status !== 0 || !r.stdout) return null;
		return r.stdout;
	} catch {
		return null;
	}
}

/**
 * 进程状态三态：running（确认在跑）/ stopped（确认没跑）/ unknown（查询失败）。
 *
 * unknown 必须由调用方拒绝写入：把「查不到」当成「没在跑」，会在客户端仍持有
 * SQLite 时直接写库，客户端退出时用内存状态回写覆盖我们的修改，并发写还有损坏风险。
 * @param {(name: string) => string|null} [query] 仅测试注入用
 */
function runningState(exeNames, query = queryTasklist) {
	const found = new Set();
	let unknown = false;
	for (const raw of exeNames || []) {
		const out = query(normalize(raw));
		if (out === null) {
			unknown = true;
			continue;
		}
		for (const n of parseTasklistNames(out)) found.add(n);
	}
	if (found.size) return { status: 'running', names: [...found] };
	return { status: unknown ? 'unknown' : 'stopped', names: [] };
}

/** 单个可执行文件是否在运行（查询失败按「未确认在跑」处理，不误报在跑） */
function isRunning(exeName) {
	return runningState([exeName]).status === 'running';
}

module.exports = { isRunning, runningState, parseTasklistNames };
