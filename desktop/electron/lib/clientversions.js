'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { rawFs } = require('./rawfs');

function parseVersion(value) {
	const m = String(value == null ? '' : value).trim()
		.match(/^v?(\d+(?:\.\d+){0,3})(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
	return m ? { nums: m[1].split('.').map(Number), pre: m[2] || '' } : null;
}

function compareVersions(a, b) {
	const va = parseVersion(a);
	const vb = parseVersion(b);
	if (!va || !vb) return null;
	for (let i = 0; i < Math.max(va.nums.length, vb.nums.length); i++) {
		const d = (va.nums[i] || 0) - (vb.nums[i] || 0);
		if (d) return d > 0 ? 1 : -1;
	}
	if (va.pre === vb.pre) return 0;
	if (!va.pre) return 1;
	if (!vb.pre) return -1;
	const aa = va.pre.split('.');
	const bb = vb.pre.split('.');
	for (let i = 0; i < Math.max(aa.length, bb.length); i++) {
		if (aa[i] === undefined) return -1;
		if (bb[i] === undefined) return 1;
		if (aa[i] === bb[i]) continue;
		const an = /^\d+$/.test(aa[i]);
		const bn = /^\d+$/.test(bb[i]);
		if (an && bn) return Number(aa[i]) > Number(bb[i]) ? 1 : -1;
		if (an !== bn) return an ? -1 : 1;
		return aa[i] > bb[i] ? 1 : -1;
	}
	return 0;
}

function scalar(text, key) {
	const m = String(text || '').match(new RegExp(`^${key}\\s*:\\s*(.*?)\\s*$`, 'mi'));
	if (!m) return '';
	return m[1].trim().replace(/^(?:"(.*)"|'(.*)')$/, (_all, double, single) => double ?? single ?? '');
}

function parseUpdateConfig(text) {
	return {
		provider: scalar(text, 'provider').toLowerCase(),
		url: scalar(text, 'url'),
		channel: scalar(text, 'channel') || 'latest',
		owner: scalar(text, 'owner'),
		repo: scalar(text, 'repo'),
	};
}

function parseLatestVersion(text) {
	return scalar(text, 'version');
}

function isLocalHost(hostname) {
	const host = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
	return host === 'localhost' || host === '::1' || /^127\./.test(host);
}

function updateMetadataUrl(config) {
	if (!config) return null;
	if (config.provider === 'github') {
		if (!/^[A-Za-z0-9_.-]+$/.test(config.owner) || !/^[A-Za-z0-9_.-]+$/.test(config.repo)) {
			throw new Error('GitHub 更新源配置无效');
		}
		if (!/^[A-Za-z0-9_-]+$/.test(config.channel)) throw new Error('更新通道名称无效');
		return `https://github.com/${config.owner}/${config.repo}/releases/latest/download/${config.channel}.yml`;
	}
	if (config.provider !== 'generic' || !config.url) return null;
	let url;
	try {
		url = new URL(config.url);
	} catch {
		throw new Error('更新源地址无效');
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('更新源协议不受支持');
	if (isLocalHost(url.hostname)) {
		const error = new Error('更新源指向本机，未作为官方最新版依据');
		error.code = 'LOCAL_UPDATE_SOURCE';
		throw error;
	}
	if (url.protocol !== 'https:') {
		const error = new Error('更新源未使用 HTTPS，未作为最新版依据');
		error.code = 'INSECURE_UPDATE_SOURCE';
		throw error;
	}
	if (url.username || url.password) throw new Error('更新源不应包含凭据');
	if (!/^[A-Za-z0-9_-]+$/.test(config.channel)) throw new Error('更新通道名称无效');
	url.pathname = `${url.pathname.replace(/\/+$/, '')}/${config.channel}.yml`;
	url.search = '';
	url.hash = '';
	return url.toString();
}

function exeCandidates(client) {
	const d = (client && client.details) || {};
	return [...new Set([
		d.versionedExePath,
		d.customResolvedExe,
		d.exePath,
		...((d.apps || []).map((a) => a.exe)),
		d.appx && d.appx.exe,
	].filter(Boolean))];
}

function updaterCurrent(client) {
	for (const exe of exeCandidates(client)) {
		const dir = path.dirname(exe);
		for (const root of [path.dirname(dir), dir]) {
			try {
				const cfg = JSON.parse(fs.readFileSync(path.join(root, 'updater.cfg'), 'utf8'));
				const current = String(cfg.currentVersion || '').trim();
				if (!current || !parseVersion(current)) continue;
				const versionedExe = path.join(root, current, path.basename(exe));
				return { current, source: 'updater.cfg', exe: fs.existsSync(versionedExe) ? versionedExe : exe };
			} catch {}
		}
	}
	return null;
}

function exeDisplayVersion(productVersion, fileVersion) {
	const product = parseVersion(productVersion);
	const file = parseVersion(fileVersion);
	if (product && file && product.pre === file.pre && product.nums.length === file.nums.length
		&& product.nums.at(-1) === 0 && file.nums.at(-1) !== 0
		&& product.nums.slice(0, -1).every((n, i) => n === file.nums[i])) {
		return String(fileVersion).trim();
	}
	return product ? String(productVersion).trim() : file ? String(fileVersion).trim() : '';
}

function readExeVersions(paths) {
	const unique = [...new Set((paths || []).filter(Boolean))];
	const out = new Map();
	if (!unique.length || process.platform !== 'win32') return out;
	const encoded = Buffer.from(JSON.stringify(unique), 'utf8').toString('base64');
	const script = `$paths = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')) | ConvertFrom-Json; $items = @($paths | ForEach-Object { $p = [string]$_; try { $v = (Get-Item -LiteralPath $p -ErrorAction Stop).VersionInfo; [PSCustomObject]@{ path = $p; productVersion = [string]$v.ProductVersion; fileVersion = [string]$v.FileVersion } } catch { [PSCustomObject]@{ path = $p; productVersion = ''; fileVersion = '' } } }); [PSCustomObject]@{ items = $items } | ConvertTo-Json -Compress -Depth 3`;
	try {
		const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
			encoding: 'utf8', timeout: 15000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
		});
		if (r.status !== 0 || !r.stdout || !r.stdout.trim()) return out;
		const parsed = JSON.parse(r.stdout.trim());
		const rows = Array.isArray(parsed.items) ? parsed.items : (parsed.items ? [parsed.items] : []);
		for (const row of rows) {
			const current = exeDisplayVersion(row.productVersion, row.fileVersion);
			if (row.path && current) out.set(row.path, current);
		}
	} catch {}
	return out;
}

function readAppPackageVersion(exe) {
	const dir = path.dirname(exe);
	const archives = [
		path.join(dir, 'resources', 'app.asar'),
		path.join(dir, '..', 'app.asar'),
	];
	const raw = rawFs();
	for (const archive of archives) {
		let fd;
		try {
			fd = raw.openSync(archive, 'r');
			const prefix = Buffer.alloc(8);
			if (raw.readSync(fd, prefix, 0, 8, 0) !== 8) continue;
			const headerSize = prefix.readUInt32LE(4);
			if (headerSize < 12 || headerSize > 64 * 1024 * 1024) continue;
			const headerBuffer = Buffer.alloc(headerSize);
			if (raw.readSync(fd, headerBuffer, 0, headerSize, 8) !== headerSize) continue;
			const jsonSize = headerBuffer.readUInt32LE(4);
			if (jsonSize + 8 > headerBuffer.length) continue;
			const header = JSON.parse(headerBuffer.subarray(8, 8 + jsonSize).toString('utf8'));
			const info = header && header.files && header.files['package.json'];
			if (!info || !Number.isSafeInteger(info.size) || info.size <= 0 || info.size > 1024 * 1024
				|| !/^\d+$/.test(String(info.offset))) continue;
			const content = Buffer.alloc(info.size);
			const offset = 8 + headerSize + Number(info.offset);
			if (raw.readSync(fd, content, 0, info.size, offset) !== info.size) continue;
			const version = JSON.parse(content.toString('utf8')).version;
			if (parseVersion(version)) return String(version).trim();
		} catch {
			/* 非 ASAR 安装或旧版目录继续走 exe/updater 版本。 */
		} finally {
			if (fd !== undefined) try { raw.closeSync(fd); } catch {}
		}
	}
	return '';
}

function currentVersion(client, versions) {
	const d = (client && client.details) || {};
	if (d.appx && parseVersion(d.appx.version)) {
		return { current: String(d.appx.version).trim(), source: 'appx' };
	}
	if (client && client.id === 'qoder-intl') {
		for (const exe of exeCandidates(client)) {
			const current = readAppPackageVersion(exe);
			if (current) return { current, source: 'app.asar' };
		}
	}
	const updater = updaterCurrent(client);
	if (updater) return { current: updater.current, source: updater.source };
	for (const exe of exeCandidates(client)) {
		const current = versions.get(exe);
		if (current) return { current, source: 'exe' };
	}
	return { current: '', source: '' };
}

function withCurrentVersions(clients, readVersions = readExeVersions) {
	const installed = (clients || []).filter((c) => c.installed);
	const paths = installed.flatMap((c) => {
		const updater = updaterCurrent(c);
		return [...exeCandidates(c), ...(updater ? [updater.exe] : [])];
	});
	const versions = readVersions([...new Set(paths)]);
	return (clients || []).map((client) => {
		if (!client.installed) {
			return { ...client, versionInfo: { current: '', latest: '', status: 'not-installed', message: '未安装' } };
		}
		const current = currentVersion(client, versions);
		return {
			...client,
			versionInfo: {
				...current,
				latest: '',
				status: 'unchecked',
				message: current.current ? '尚未检查在线最新版本' : '未识别本机版本，尚未检查在线最新版本',
			},
		};
	});
}

function findUpdateConfig(client) {
	for (const exe of exeCandidates(client)) {
		const root = path.dirname(exe);
		const files = [path.join(root, 'resources', 'app-update.yml')];
		/* 启动器 + 版本目录布局（EasyClaw 等）：真实配置在 versions/<版本>/ 下 */
		for (const name of versionDirsDesc(path.join(root, 'versions'))) {
			files.push(path.join(root, 'versions', name, 'resources', 'app-update.yml'));
		}
		for (const file of files) {
			try {
				return { ...parseUpdateConfig(fs.readFileSync(file, 'utf8')), file };
			} catch {}
		}
	}
	return null;
}

/* ---- 官方更新源（按客户端 id）----
 * 这些客户端不走 electron-updater 的 latest.yml：要么根本没有 app-update.yml
 * （Qoder CN IDE / WorkBuddy / AutoClaw2 / Cline / Codex），要么写的是自定义或本机
 * 地址（Trae 系 / ZCode）。CCB 直连各自的官方只读版本接口取最新版，避免把
 * 「读不到 latest.yml」误报成无法确认。 */
const VERSION_SOURCES = {
	'qoder-cn': { type: 'lingma', app: 'qodercn' },
	'codebuddy-cn': { type: 'genie', platform: 'ide-win32-x64-user' },
	'wb-intl': { type: 'genie', platform: 'workbuddy-win32-x64-user' },
	'wb-cn': { type: 'genie', platform: 'workbuddy-win32-x64-user', updateUrl: 'https://www.codebuddy.cn' },
	'autoclaw2': { type: 'yaml', url: 'https://autoglm.aminer.cn/zwork/updates/production/official/win32-x64/latest.yml' },
	'cline': { type: 'json', url: 'https://github.com/cline/cline/releases/download/desktop-latest/latest.json', field: 'version' },
	'codex': { type: 'json', url: 'https://persistent.oaistatic.com/codex-app-prod/windows-release.json', field: 'packageVersion' },
	'zcode': { type: 'html', url: 'https://zcode.z.ai', pattern: /\/releases\/(\d+\.\d+\.\d+)\/windows-x64\//g },
	'trae-intl': { type: 'tron', appDataDir: 'Trae' },
	'trae-cn': { type: 'tron', appDataDir: 'Trae CN' },
};

const TRON_HOST = /^[a-z0-9.-]+\.(trae\.ai|trae\.com\.cn)$/i;

function localError(message) {
	return Object.assign(new Error(message), { local: true });
}

function readJsonFile(file) {
	try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function versionDirsDesc(root) {
	let names;
	try { names = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; }
	return names.filter((name) => parseVersion(name)).sort((a, b) => compareVersions(b, a) || 0);
}

function genieConfig(client, source) {
	for (const exe of exeCandidates(client)) {
		const root = path.dirname(exe);
		const files = [path.join(root, 'resources', 'app', 'product.json')];
		for (const name of versionDirsDesc(path.join(root, 'versions'))) {
			files.push(path.join(root, 'versions', name, 'resources', 'app.asar.unpacked', 'cli', 'product.json'));
			files.push(path.join(root, 'versions', name, 'resources', 'app', 'product.json'));
		}
		for (const file of files) {
			const json = readJsonFile(file);
			if (!json) continue;
			const version = String(json.genieUpdateVersion || json.genieVersion || '').trim();
			const updateUrl = String(json.updateUrl || source.updateUrl || '').trim();
			if (!parseVersion(version) || !updateUrl) continue;
			return { updateUrl: updateUrl.replace(/\/+$/, ''), version };
		}
	}
	return null;
}

function lingmaConfig(client) {
	for (const exe of exeCandidates(client)) {
		for (const rel of [path.join('resources', 'app', 'product.json'), path.join('resources', 'product.json')]) {
			const json = readJsonFile(path.join(path.dirname(exe), rel));
			if (!json) continue;
			const updateUrl = String(json.updateUrl || '').trim();
			const productVersion = String(json.productVersion || '').trim();
			if (!updateUrl || !parseVersion(productVersion)) continue;
			return {
				updateUrl: updateUrl.replace(/\/+$/, ''),
				productVersion,
				quality: String(json.quality || 'stable').trim(),
				target: String(json.target || '').trim(),
				exe,
			};
		}
	}
	return null;
}

/* Qoder CN IDE 的更新接口按安装形态分通道，通道名必须与客户端自身更新服务一致：
 * exe 同目录没有 unins000.exe 视为压缩包安装（-archive），product.json 的 target
 * 为 user 才是 -user，否则走系统版通道。 */
function lingmaPlatform(exe, target) {
	const platform = `win32-${process.arch}`;
	if (!fs.existsSync(path.join(path.dirname(exe), 'unins000.exe'))) return `${platform}-archive`;
	return target === 'user' ? `${platform}-user` : platform;
}

function lastCheckUpdateUrl(file) {
	let fd;
	try {
		fd = fs.openSync(file, 'r');
		const size = fs.fstatSync(fd).size;
		const length = Math.min(size, 4 * 1024 * 1024);
		if (!length) return '';
		const buf = Buffer.alloc(length);
		if (fs.readSync(fd, buf, 0, length, size - length) !== length) return '';
		const matches = buf.toString('utf8').match(/https?:\/\/[^\s"'<>)\\]*\/icube\/api\/v1\/package\/check_update[^\s"'<>)\\]*/g);
		if (!matches) return '';
		const url = new URL(matches[matches.length - 1]);
		if (url.protocol !== 'https:' || !TRON_HOST.test(url.hostname)) return '';
		return url.toString();
	} catch {
		return '';
	} finally {
		if (fd !== undefined) try { fs.closeSync(fd); } catch {}
	}
}

/* Trae 系（含 TRAE SOLO）用自研 tron 更新器：客户端每次自检都会把完整的
 * check_update 请求写进 main.log，直接复用它最稳（平台参数、构建号都由客户端给出）。 */
function tronCheckUrl(appDataDir) {
	const logs = path.join(process.env.APPDATA || '', appDataDir, 'logs');
	let sessions;
	try {
		sessions = fs.readdirSync(logs, { withFileTypes: true })
			.filter((e) => e.isDirectory() && /^\d{8}T\d{6}/.test(e.name))
			.map((e) => e.name).sort().reverse();
	} catch {
		return '';
	}
	for (const session of sessions.slice(0, 5)) {
		const url = lastCheckUpdateUrl(path.join(logs, session, 'main.log'));
		if (url) return url;
	}
	return '';
}

async function resolveSource(client, source, options) {
	const request = (url, accept) => options.fetchImpl(url, {
		headers: { accept },
		signal: AbortSignal.timeout(options.timeout),
	});
	const parseJson = (text) => {
		try { return JSON.parse(text); } catch { throw new Error('更新元数据不是有效 JSON'); }
	};

	if (source.type === 'yaml' || source.type === 'json' || source.type === 'html') {
		const response = await request(source.url, source.type === 'json' ? 'application/json' : 'text/plain, */*;q=0.1');
		if (!response.ok) throw new Error(`更新源返回 HTTP ${response.status}`);
		const text = await response.text();
		const host = new URL(source.url).host;
		if (source.type === 'yaml') return { latest: parseLatestVersion(text), host };
		if (source.type === 'json') return { latest: String((parseJson(text) || {})[source.field] || '').trim(), host };
		let best = '';
		for (const m of text.matchAll(source.pattern)) {
			if (parseVersion(m[1]) && (!best || compareVersions(m[1], best) > 0)) best = m[1];
		}
		return { latest: best, host };
	}

	if (source.type === 'genie') {
		const cfg = genieConfig(client, source);
		if (!cfg) throw localError('未找到客户端内置的更新配置');
		const url = `${cfg.updateUrl}/v2/update?platform=${encodeURIComponent(source.platform)}&version=${encodeURIComponent(cfg.version)}`;
		const response = await request(url, 'application/json');
		const host = new URL(url).host;
		if (response.status === 204) return { upToDate: true, host, note: '官方更新接口确认已是最新' };
		if (!response.ok) throw new Error(`更新源返回 HTTP ${response.status}`);
		const json = parseJson(await response.text()) || {};
		return { latest: String(json.version || json.productVersion || '').trim(), host };
	}

	if (source.type === 'lingma') {
		const cfg = lingmaConfig(client);
		if (!cfg) throw localError('未找到客户端内置的更新配置');
		const platform = lingmaPlatform(cfg.exe, cfg.target);
		const url = `${cfg.updateUrl}/api/${source.app}/update/${platform}/${encodeURIComponent(cfg.quality)}/${encodeURIComponent(cfg.productVersion)}`;
		const response = await request(url, 'application/json');
		const host = new URL(url).host;
		if (response.status === 204) return { upToDate: true, host, note: '官方更新接口确认已是最新' };
		if (response.status === 404) return { unpublished: true, host, status: response.status };
		if (!response.ok) throw new Error(`更新源返回 HTTP ${response.status}`);
		const json = parseJson(await response.text()) || {};
		return { latest: String(json.productVersion || '').trim(), host };
	}

	if (source.type === 'tron') {
		const url = tronCheckUrl(source.appDataDir);
		if (!url) throw localError('未找到客户端的官方更新检查记录');
		const response = await request(url, 'application/json');
		if (!response.ok) throw new Error(`更新源返回 HTTP ${response.status}`);
		const json = parseJson(await response.text()) || {};
		if (json.err_code !== 0) throw new Error(`官方更新接口返回错误 ${json.err_code}`);
		const host = new URL(url).host;
		const data = json.data || {};
		if (!data.needUpdate) return { upToDate: true, host, note: '官方更新接口确认已是最新' };
		return { latest: String(data.appVersion || '').trim(), host };
	}

	throw localError('未找到可识别的客户端在线更新源');
}

async function githubReleaseTag(config, options) {
	const response = await options.fetchImpl(`https://github.com/${config.owner}/${config.repo}/releases/latest`, {
		headers: { accept: 'text/html' },
		signal: AbortSignal.timeout(options.timeout),
	});
	if (!response.ok) throw new Error(`GitHub 发布页返回 HTTP ${response.status}`);
	const m = String(response.url || '').match(/\/releases\/tag\/([^/?#]+)/);
	return m ? decodeURIComponent(m[1]) : '';
}

/* 本机版本常带构建号（4.2.0.11320），更新源只给三段产品版本（4.2.0）：前缀相同即同一版本，
 * 否则会把「已是最新」误判成「高于更新源」。 */
function statusFor(latest, current) {
	const comparison = compareVersions(latest, current);
	if (comparison !== -1) return comparison;
	const vl = parseVersion(latest);
	const vc = parseVersion(current);
	if (vl && vc && !vl.pre && !vc.pre && vl.nums.length < vc.nums.length
		&& vc.nums.slice(0, vl.nums.length).every((n, i) => n === vl.nums[i])) return 0;
	return comparison;
}

function finish(client, base, latest, host, note = '') {
	const comparison = base.current ? statusFor(latest, base.current) : null;
	const status = comparison === null ? 'unknown' : comparison > 0 ? 'update-available' : comparison === 0 ? 'latest' : 'ahead';
	const message = !base.current ? '已获取最新版本，但未识别本机版本，无法比较'
		: status === 'unknown' ? '版本号格式无法比较'
			: status === 'ahead' ? '本机版本高于更新源，可能是预览版或更新源尚未同步' : note;
	return {
		...client,
		versionInfo: { ...base, latest, latestSource: host, status, message, checkedAt: new Date().toISOString() },
	};
}

function upToDate(client, base, host, note) {
	return {
		...client,
		versionInfo: {
			...base,
			latest: base.current,
			latestSource: host,
			status: base.current ? 'latest' : 'unknown',
			message: base.current ? note : '官方更新接口确认无需更新，但未识别本机版本',
			checkedAt: new Date().toISOString(),
		},
	};
}

function shortError(error) {
	const name = String((error && error.name) || '');
	if (name === 'TimeoutError' || name === 'AbortError') return '查询超时';
	return String((error && error.message) || error || '网络错误').split('\n')[0].slice(0, 160);
}

async function checkOne(client, options) {
	const base = { ...client.versionInfo };
	if (!client.installed) return { ...client, versionInfo: { ...base, status: 'not-installed', message: '未安装' } };
	const source = VERSION_SOURCES[client.id];
	if (source) {
		try {
			const resolved = await resolveSource(client, source, options);
			if (resolved.upToDate) return upToDate(client, base, resolved.host, resolved.note);
				if (resolved.unpublished) return { ...client, versionInfo: { ...base, status: 'unknown', message: `官方更新源未发布版本元数据（HTTP ${resolved.status}）` } };
			if (!parseVersion(resolved.latest)) throw new Error('更新元数据中未找到有效版本号');
			return finish(client, base, resolved.latest, resolved.host);
		} catch (error) {
			if (error && error.local) {
				return { ...client, versionInfo: { ...base, status: 'unknown', message: shortError(error) } };
			}
			return { ...client, versionInfo: { ...base, status: 'error', message: `最新版本查询失败：${shortError(error)}` } };
		}
	}
	if (base.source === 'appx') {
		return { ...client, versionInfo: { ...base, status: 'unknown', message: '应用包客户端暂无可核实的在线版本源' } };
	}
	const config = findUpdateConfig(client);
	if (!config) {
		return { ...client, versionInfo: { ...base, status: 'unknown', message: '未找到可识别的客户端在线更新源' } };
	}
	let metadataUrl;
	try {
		metadataUrl = updateMetadataUrl(config);
	} catch (error) {
		return {
			...client,
			versionInfo: {
				...base,
				status: error.code === 'LOCAL_UPDATE_SOURCE' || error.code === 'INSECURE_UPDATE_SOURCE' ? 'unknown' : 'error',
				message: shortError(error),
			},
		};
	}
	if (!metadataUrl) {
		return { ...client, versionInfo: { ...base, status: 'unknown', message: `暂不支持 ${config.provider || '未知'} 类型的在线更新源` } };
	}
	try {
		const response = await options.fetchImpl(metadataUrl, {
			headers: { accept: 'text/plain, application/x-yaml;q=0.9, */*;q=0.1' },
			signal: AbortSignal.timeout(options.timeout),
		});
		if (response.status === 404) {
			if (config.provider === 'github') {
				const tag = await githubReleaseTag(config, options);
				if (parseVersion(tag)) return finish(client, base, tag, 'github.com');
				return { ...client, versionInfo: { ...base, status: 'unknown', message: 'GitHub 发布页未提供可比较的版本标签' } };
			}
			return { ...client, versionInfo: { ...base, status: 'unknown', message: '官方更新源未发布版本元数据（HTTP 404）' } };
		}
		if (!response.ok) throw new Error(`更新源返回 HTTP ${response.status}`);
		const latest = parseLatestVersion(await response.text());
		if (!parseVersion(latest)) throw new Error('更新元数据中未找到有效版本号');
		return finish(client, base, latest, new URL(metadataUrl).host);
	} catch (error) {
		return { ...client, versionInfo: { ...base, status: 'error', message: `最新版本查询失败：${shortError(error)}` } };
	}
}

async function checkClientVersions(clients, opts = {}) {
	const localized = withCurrentVersions(clients, opts.readVersions || readExeVersions);
	const options = { fetchImpl: opts.fetchImpl || global.fetch, timeout: opts.timeout || 10000 };
	if (typeof options.fetchImpl !== 'function') {
		return localized.map((client) => client.installed
			? { ...client, versionInfo: { ...client.versionInfo, status: 'error', message: '当前环境不支持在线版本查询' } }
			: client);
	}
	return Promise.all(localized.map((client) => checkOne(client, options)));
}

module.exports = {
	parseVersion,
	compareVersions,
	parseUpdateConfig,
	parseLatestVersion,
	updateMetadataUrl,
	exeDisplayVersion,
	readExeVersions,
	readAppPackageVersion,
	withCurrentVersions,
	checkClientVersions,
};
