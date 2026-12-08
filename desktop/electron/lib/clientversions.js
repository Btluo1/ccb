'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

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
	for (const archive of archives) {
		let fd;
		try {
			fd = fs.openSync(archive, 'r');
			const prefix = Buffer.alloc(8);
			if (fs.readSync(fd, prefix, 0, 8, 0) !== 8) continue;
			const headerSize = prefix.readUInt32LE(4);
			if (headerSize < 12 || headerSize > 64 * 1024 * 1024) continue;
			const headerBuffer = Buffer.alloc(headerSize);
			if (fs.readSync(fd, headerBuffer, 0, headerSize, 8) !== headerSize) continue;
			const jsonSize = headerBuffer.readUInt32LE(4);
			if (jsonSize + 8 > headerBuffer.length) continue;
			const header = JSON.parse(headerBuffer.subarray(8, 8 + jsonSize).toString('utf8'));
			const info = header && header.files && header.files['package.json'];
			if (!info || !Number.isSafeInteger(info.size) || info.size <= 0 || info.size > 1024 * 1024
				|| !/^\d+$/.test(String(info.offset))) continue;
			const content = Buffer.alloc(info.size);
			const offset = 8 + headerSize + Number(info.offset);
			if (fs.readSync(fd, content, 0, info.size, offset) !== info.size) continue;
			const version = JSON.parse(content.toString('utf8')).version;
			if (parseVersion(version)) return String(version).trim();
		} catch {
			/* 非 ASAR 安装或旧版目录继续走 exe/updater 版本。 */
		} finally {
			if (fd !== undefined) try { fs.closeSync(fd); } catch {}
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
		const file = path.join(path.dirname(exe), 'resources', 'app-update.yml');
		try {
			return { ...parseUpdateConfig(fs.readFileSync(file, 'utf8')), file };
		} catch {}
	}
	return null;
}

function shortError(error) {
	const name = String((error && error.name) || '');
	if (name === 'TimeoutError' || name === 'AbortError') return '查询超时';
	return String((error && error.message) || error || '网络错误').split('\n')[0].slice(0, 160);
}

async function checkOne(client, options) {
	const base = { ...client.versionInfo };
	if (!client.installed) return { ...client, versionInfo: { ...base, status: 'not-installed', message: '未安装' } };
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
		if (!response.ok) throw new Error(`更新源返回 HTTP ${response.status}`);
		const latest = parseLatestVersion(await response.text());
		if (!parseVersion(latest)) throw new Error('更新元数据中未找到有效版本号');
		const comparison = base.current ? compareVersions(latest, base.current) : null;
		const status = comparison === null ? 'unknown' : comparison > 0 ? 'update-available' : comparison === 0 ? 'latest' : 'ahead';
		const message = !base.current ? '已获取最新版本，但未识别本机版本，无法比较'
			: status === 'unknown' ? '版本号格式无法比较'
				: status === 'ahead' ? '本机版本高于更新源，可能是预览版或更新源尚未同步' : '';
		return {
			...client,
			versionInfo: {
				...base,
				latest,
				latestSource: new URL(metadataUrl).host,
				status,
				message,
				checkedAt: new Date().toISOString(),
			},
		};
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
