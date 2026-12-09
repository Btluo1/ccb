'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { findExeEverywhere } = require('./clients');

const LOADER_FROM = 'this.#t=e.provider,this.#e=e.cacheRepository??new ModelCatalogCacheRepository,this.#n=()=>[],this.#r=e.now??Date.now';
const LOADER_TO = 'this.#t=e.provider,this.#e=new ModelCatalogCacheRepository,this.#n=e.loadCustomModels??(()=>[]),this.#r=Date.now';

const QWENWORK_PATCHES = [
	{
		name: '自定义模型目录加载器',
		from: Buffer.from(LOADER_FROM, 'utf8'),
		to: Buffer.from(LOADER_TO.padEnd(LOADER_FROM.length, ' '), 'utf8'),
	},
	{
		name: 'BYOK 权限解析',
		from: Buffer.from('const DISABLE_CUSTOM_BYOK=!0', 'utf8'),
		to: Buffer.from('const DISABLE_CUSTOM_BYOK=!1', 'utf8'),
	},
	{
		name: '主会话 BYOK 路由',
		from: Buffer.from('kind==="custom")throw new Error(CUSTOM_BYOK_DISABLED_MESSAGE)', 'utf8'),
		to: Buffer.from('kind==="routed")throw new Error(CUSTOM_BYOK_DISABLED_MESSAGE)', 'utf8'),
	},
];

const QWENWORK_RENDERER_PATCHES = [
	{
		name: '自定义模型选择器数据源',
		from: Buffer.from('b=m.useMemo(()=>[],[v,h])', 'utf8'),
		to: Buffer.from('b=h?.customModels??[]'.padEnd('b=m.useMemo(()=>[],[v,h])'.length, ' '), 'utf8'),
	},
];

const QWENWORK_TARGETS = [
	{ path: 'out/main/main.js', patches: QWENWORK_PATCHES },
	{ path: 'out/renderer/assets/mermaid-GHXKKRXX-BmjJklh1.js', patches: QWENWORK_RENDERER_PATCHES },
];

for (const p of [...QWENWORK_PATCHES, ...QWENWORK_RENDERER_PATCHES]) {
	if (p.from.length !== p.to.length) throw new Error(`千问办公补丁长度不一致：${p.name}`);
}

// Electron 的 fs 会把 app.asar 本体误当归档内路径，原始读写期间必须局部关闭 ASAR 兼容。
function withRawFs(callback) {
	const previous = process.noAsar;
	process.noAsar = true;
	try {
		return callback();
	} finally {
		process.noAsar = previous;
	}
}

function readExact(fd, buffer, position) {
	let done = 0;
	while (done < buffer.length) {
		const bytes = fs.readSync(fd, buffer, done, buffer.length - done, position + done);
		if (!bytes) throw new Error('千问办公 app.asar 读取不完整，未修改文件');
		done += bytes;
	}
}

function writeExact(fd, buffer, position) {
	let done = 0;
	while (done < buffer.length) {
		const bytes = fs.writeSync(fd, buffer, done, buffer.length - done, position + done);
		if (!bytes) throw new Error('千问办公 app.asar 写入不完整');
		done += bytes;
	}
}

function sha256(buffer) {
	return crypto.createHash('sha256').update(buffer).digest('hex');
}

function calculateIntegrity(content, blockSize) {
	const blocks = [];
	for (let offset = 0; offset < content.length; offset += blockSize) {
		blocks.push(sha256(content.subarray(offset, Math.min(offset + blockSize, content.length))));
	}
	return { hash: sha256(content), blocks };
}

function sameIntegrity(actual, expected) {
	return actual.hash === expected.hash
		&& actual.blocks.length === expected.blocks.length
		&& actual.blocks.every((hash, index) => hash === expected.blocks[index]);
}

function readAsarTarget(file, targetPath) {
	const stat = fs.statSync(file);
	const fd = fs.openSync(file, 'r');
	try {
		if (stat.size < 16) throw new Error('千问办公 app.asar 头部无效，未修改文件');
		const prefix = Buffer.alloc(16);
		readExact(fd, prefix, 0);
		const headerSize = prefix.readUInt32LE(4);
		const jsonSize = prefix.readUInt32LE(12);
		if (prefix.readUInt32LE(0) !== 4 || headerSize < 12 || 8 + headerSize > stat.size || jsonSize > headerSize - 8) {
			throw new Error('千问办公 app.asar 头部无效，未修改文件');
		}
		const jsonBuffer = Buffer.alloc(jsonSize);
		readExact(fd, jsonBuffer, 16);
		const json = jsonBuffer.toString('utf8');
		let header;
		try {
			header = JSON.parse(json);
		} catch {
			throw new Error('千问办公 app.asar 头部 JSON 无效，未修改文件');
		}
		let info = header;
		for (const segment of targetPath.split('/')) info = info && info.files && info.files[segment];
		if (!info || info.unpacked || info.link || !Number.isSafeInteger(info.size) || info.size <= 0) {
			throw new Error(`千问办公 app.asar 缺少有效的 ${targetPath}，未修改文件`);
		}
		const contentOffset = Number(info.offset);
		const integrity = info.integrity;
		if (!Number.isSafeInteger(contentOffset) || contentOffset < 0
			|| !integrity || integrity.algorithm !== 'SHA256'
			|| !/^[0-9a-f]{64}$/.test(integrity.hash || '')
			|| !Number.isSafeInteger(integrity.blockSize) || integrity.blockSize <= 0
			|| !Array.isArray(integrity.blocks)
			|| integrity.blocks.length !== Math.ceil(info.size / integrity.blockSize)
			|| integrity.blocks.some((hash) => !/^[0-9a-f]{64}$/.test(hash))) {
			throw new Error(`千问办公 app.asar 的 ${targetPath} 完整性元数据不受支持，未修改文件`);
		}
		const dataOffset = 8 + headerSize;
		const absoluteContentOffset = dataOffset + contentOffset;
		if (absoluteContentOffset + info.size > stat.size) {
			throw new Error(`千问办公 app.asar 的 ${targetPath} 内容越界，未修改文件`);
		}
		const serializedInfo = JSON.stringify(info);
		const serializedIntegrity = JSON.stringify(integrity);
		const infoIndex = json.indexOf(serializedInfo);
		const integrityIndex = serializedInfo.indexOf(serializedIntegrity);
		if (infoIndex < 0 || integrityIndex < 0 || json.indexOf(serializedInfo, infoIndex + 1) >= 0) {
			throw new Error('千问办公 app.asar 头部格式不兼容，未修改文件');
		}
		return {
			size: info.size,
			contentOffset: absoluteContentOffset,
			blockSize: integrity.blockSize,
			integrity,
			integrityOffset: 16 + Buffer.byteLength(json.slice(0, infoIndex + integrityIndex), 'utf8'),
			originalIntegrity: Buffer.from(serializedIntegrity, 'utf8'),
		};
	} finally {
		fs.closeSync(fd);
	}
}

function scanAsarFile(file, range, patches) {
	const fd = fs.openSync(file, 'r');
	const hits = patches.map(() => ({ from: [], to: [] }));
	const seen = patches.map(() => ({ from: new Set(), to: new Set() }));
	const maxNeedle = Math.max(...patches.flatMap((p) => [p.from.length, p.to.length]));
	const chunk = Buffer.allocUnsafe(8 * 1024 * 1024);
	const start = range ? range.offset : 0;
	const end = range ? start + range.size : fs.fstatSync(fd).size;
	let position = start;
	let tail = Buffer.alloc(0);
	try {
		for (;;) {
			if (position >= end) break;
			const bytes = fs.readSync(fd, chunk, 0, Math.min(chunk.length, end - position), position);
			if (!bytes) break;
			const data = Buffer.concat([tail, chunk.subarray(0, bytes)]);
			const base = position - tail.length;
			for (let i = 0; i < patches.length; i++) {
				const p = patches[i];
				for (const direction of ['from', 'to']) {
					const needle = p[direction];
					let at = 0;
					for (;;) {
						const index = data.indexOf(needle, at);
						if (index < 0) break;
						const offset = base + index;
						if (!seen[i][direction].has(offset)) {
							seen[i][direction].add(offset);
							hits[i][direction].push(offset);
						}
						at = index + 1;
					}
				}
			}
			position += bytes;
			tail = data.subarray(Math.max(0, data.length - maxNeedle + 1));
		}
	} finally {
		fs.closeSync(fd);
	}
	for (const hit of hits) {
		hit.from.sort((a, b) => a - b);
		hit.to.sort((a, b) => a - b);
	}
	return hits;
}

function transformAsarFile(file, reverse, log, targetSpec) {
	const target = readAsarTarget(file, targetSpec.path);
	const hits = scanAsarFile(file, { offset: target.contentOffset, size: target.size }, targetSpec.patches);
	const operations = [];
	const missing = [];
	for (let i = 0; i < targetSpec.patches.length; i++) {
		const p = targetSpec.patches[i];
		const sourceDirection = reverse ? 'to' : 'from';
		const targetDirection = reverse ? 'from' : 'to';
		const source = hits[i][sourceDirection];
		const patched = hits[i][targetDirection];
		if (source.length === 1 && patched.length === 0) {
			operations.push({ patch: p, sourceDirection, targetDirection, offset: source[0] });
		} else if (source.length === 0 && patched.length === 1) {
			continue;
		} else if (source.length === 0 && patched.length === 0) {
			missing.push(p.name);
		} else {
			throw new Error(`千问办公版本不兼容（${p.name} 锚点重复），未修改文件`);
		}
	}
	if (missing.length) {
		throw new Error(`千问办公版本不兼容（缺少${missing.join('、')}锚点），未修改文件`);
	}

	const fd = fs.openSync(file, 'r+');
	try {
		const content = Buffer.alloc(target.size);
		readExact(fd, content, target.contentOffset);
		const currentIntegrity = calculateIntegrity(content, target.blockSize);
		if (!sameIntegrity(currentIntegrity, target.integrity)) {
			throw new Error(`千问办公 app.asar 的 ${targetSpec.path} 完整性校验失败，未修改文件`);
		}
		const currentHeader = Buffer.alloc(target.originalIntegrity.length);
		readExact(fd, currentHeader, target.integrityOffset);
		if (!currentHeader.equals(target.originalIntegrity)) {
			throw new Error('千问办公 app.asar 头部发生变化，未修改文件');
		}
		if (!operations.length) return false;

		for (const op of operations) {
			const expected = op.patch[op.sourceDirection];
			const replacement = op.patch[op.targetDirection];
			const relativeOffset = op.offset - target.contentOffset;
			if (!content.subarray(relativeOffset, relativeOffset + expected.length).equals(expected)) {
				throw new Error(`千问办公补丁校验失败（${op.patch.name}），未修改文件`);
			}
			replacement.copy(content, relativeOffset);
		}
		const next = calculateIntegrity(content, target.blockSize);
		const nextIntegrity = Buffer.from(JSON.stringify({
			...target.integrity,
			hash: next.hash,
			blocks: next.blocks,
		}), 'utf8');
		if (nextIntegrity.length !== target.originalIntegrity.length) {
			throw new Error('千问办公 app.asar 完整性元数据长度变化，未修改文件');
		}

		try {
			for (const op of operations) {
				writeExact(fd, op.patch[op.targetDirection], op.offset);
			}
			writeExact(fd, nextIntegrity, target.integrityOffset);
		} catch (error) {
			const restoreErrors = [];
			try {
				writeExact(fd, target.originalIntegrity, target.integrityOffset);
			} catch (e) {
				restoreErrors.push(e.message);
			}
			for (const op of operations) {
				try {
					writeExact(fd, op.patch[op.sourceDirection], op.offset);
				} catch (e) {
					restoreErrors.push(e.message);
				}
			}
			if (restoreErrors.length) {
				throw new Error(`${error.message}；自动恢复失败：${restoreErrors.join('；')}`);
			}
			throw error;
		}
		for (const op of operations) log(`${reverse ? '已还原' : '已启用'}${op.patch.name}`);
	} finally {
		fs.closeSync(fd);
	}
	return true;
}

function scanAsar(file, range, patches = QWENWORK_PATCHES) {
	return withRawFs(() => scanAsarFile(file, range, patches));
}

function transformAsar(file, reverse, log) {
	return withRawFs(() => {
		const changedTargets = [];
		try {
			let changed = false;
			for (const target of QWENWORK_TARGETS) {
				if (transformAsarFile(file, reverse, log, target)) {
					changed = true;
					changedTargets.push(target);
				}
			}
			return changed;
		} catch (error) {
			const restoreErrors = [];
			for (const target of changedTargets.reverse()) {
				try {
					transformAsarFile(file, !reverse, () => {}, target);
				} catch (e) {
					restoreErrors.push(`${target.path}: ${e.message}`);
				}
			}
			if (restoreErrors.length) {
				throw new Error(`${error.message}；跨文件恢复失败：${restoreErrors.join('；')}`);
			}
			throw error;
		}
	});
}

function patchQwenWorkAsar(file, log = () => {}) {
	return transformAsar(file, false, log);
}

function rollbackQwenWorkAsar(file, log = () => {}) {
	return transformAsar(file, true, log);
}

function qwenWorkAsarsFromExe(exe) {
	if (!exe) return [];
	const dir = path.dirname(exe);
	const roots = [dir, path.dirname(dir)];
	const out = [];
	for (const root of roots) {
		try {
			const updater = JSON.parse(fs.readFileSync(path.join(root, 'updater.cfg'), 'utf8'));
			if (updater.currentVersion) {
				const file = path.join(root, updater.currentVersion, 'resources', 'app.asar');
				if (fs.existsSync(file)) out.push(file);
			}
		} catch {}
	}
	const direct = path.join(dir, 'resources', 'app.asar');
	if (!out.length && fs.existsSync(direct)) out.push(direct);
	return out;
}

function findQwenWorkAsars(client, detected) {
	const details = (detected && detected.details) || (client && client.details) || {};
	const exes = [
		details.versionedExePath,
		details.customResolvedExe,
		details.exePath,
		...((details.apps || []).map((a) => a.exe)),
	].filter(Boolean);
	let files = [...new Set(exes.flatMap(qwenWorkAsarsFromExe))];
	if (!files.length) {
		const found = findExeEverywhere((client && client.exeNames) || []);
		if (found) files = qwenWorkAsarsFromExe(found);
	}
	return files;
}

function ensureQwenWorkBridge(client, log, detected) {
	if (process.env.CCB_QWENWORK_BRIDGE === 'off') {
		log('CCB_QWENWORK_BRIDGE=off：跳过千问办公主进程桥接。');
		return;
	}
	const files = findQwenWorkAsars(client, detected);
	if (!files.length) throw new Error('未找到千问办公当前版本的 resources/app.asar，请手动选择安装目录后重试');
	for (const file of files) {
		const changed = patchQwenWorkAsar(file, log);
		log(changed ? `千问办公 BYOK 桥接已写入 ${file}` : '千问办公 BYOK 桥接已存在，无需重写。');
	}
}

function removeQwenWorkBridge(client, log, detected) {
	let changed = false;
	for (const file of findQwenWorkAsars(client, detected)) {
		try {
			if (rollbackQwenWorkAsar(file, log)) changed = true;
		} catch (e) {
			log(`千问办公桥接回滚失败（${file}）：${e.message}`);
		}
	}
	return changed;
}

module.exports = {
	QWENWORK_PATCHES,
	QWENWORK_RENDERER_PATCHES,
	scanAsar,
	patchQwenWorkAsar,
	rollbackQwenWorkAsar,
	findQwenWorkAsars,
	ensureQwenWorkBridge,
	removeQwenWorkBridge,
};
