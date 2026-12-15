'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { findExeEverywhere } = require('./clients');
const rawfs = require('./rawfs');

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

const RENDERER_PATCH_NAME = '自定义模型选择器数据源';

/* 渲染层锚点里的变量名由压缩器决定（2.3.4 是 m/v/h，2.5.2 是 f/x/h，2.6.2 是 h/x/f），chunk 文件名
 * 带内容哈希、每次发版都会变，所以这里登记已知锚点，运行时扫描 out/renderer/assets 定位目标文件。
 * 各变体写入的字节完全相同，回滚时无法从已打补丁的文件反推原始锚点，只能靠同一 hook 里
 * 不受补丁影响的 witness 串识别版本。 */
const QWENWORK_RENDERER_PATCHES = [
	{ from: 'b=m.useMemo(()=>[],[v,h])', to: 'b=h?.customModels??[]', witness: 'w=m.useMemo(()=>h?.models??[],[h])' },
	{ from: 'b=f.useMemo(()=>[],[x,h])', to: 'b=h?.customModels??[]', witness: 'w=f.useMemo(()=>h?.models??[],[h])' },
	{ from: 'b=h.useMemo(()=>[],[x,f])', to: 'b=f?.customModels??[]', witness: 'w=h.useMemo(()=>f?.models??[],[f])' },
].map(({ from, to, witness }) => ({
	name: RENDERER_PATCH_NAME,
	from: Buffer.from(from, 'utf8'),
	to: Buffer.from(to.padEnd(from.length, ' '), 'utf8'),
	witness: Buffer.from(witness, 'utf8'),
}));

const RENDERER_ASSETS_DIR = 'out/renderer/assets';

/* 已知变体全部落空时的兜底：按 witness 的形状现场推导锚点。witness（未被补丁触及）给出
 * useMemo 持有者与数据变量，据此在同一 chunk 里找 `b=<holder>.useMemo(()=>[],[*,<data>])`。
 * 推导出的原始字节无法从打完补丁的文件反推，因此写入时把原始字节记进状态文件供回滚使用。 */
const IDENT = '[A-Za-z_$][\\w$]*';
const GENERIC_WITNESS_RE = new RegExp(`(${IDENT})=(${IDENT})\\.useMemo\\(\\(\\)=>(${IDENT})\\?\\.models\\?\\?\\[\\],\\[\\3\\]\\)`, 'g');

const QWENWORK_TARGETS = [
	{ path: 'out/main/main.js', patches: QWENWORK_PATCHES },
	{ dir: RENDERER_ASSETS_DIR, patches: QWENWORK_RENDERER_PATCHES },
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

function readAsarHeader(file) {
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
		return { json, header, dataOffset: 8 + headerSize, size: stat.size };
	} finally {
		fs.closeSync(fd);
	}
}

function readAsarTarget(file, targetPath) {
	const asar = readAsarHeader(file);
	let info = asar.header;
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
	const absoluteContentOffset = asar.dataOffset + contentOffset;
	if (absoluteContentOffset + info.size > asar.size) {
		throw new Error(`千问办公 app.asar 的 ${targetPath} 内容越界，未修改文件`);
	}
	const serializedInfo = JSON.stringify(info);
	const serializedIntegrity = JSON.stringify(integrity);
	const infoIndex = asar.json.indexOf(serializedInfo);
	const integrityIndex = serializedInfo.indexOf(serializedIntegrity);
	if (infoIndex < 0 || integrityIndex < 0 || asar.json.indexOf(serializedInfo, infoIndex + 1) >= 0) {
		throw new Error('千问办公 app.asar 头部格式不兼容，未修改文件');
	}
	return {
		size: info.size,
		contentOffset: absoluteContentOffset,
		blockSize: integrity.blockSize,
		integrity,
		integrityOffset: 16 + Buffer.byteLength(asar.json.slice(0, infoIndex + integrityIndex), 'utf8'),
		originalIntegrity: Buffer.from(serializedIntegrity, 'utf8'),
	};
}

const SCAN_DIRECTIONS = ['from', 'to', 'witness'];

function scanRange(fd, range, patches, chunk) {
	const hits = patches.map(() => ({ from: [], to: [], witness: [] }));
	const seen = patches.map(() => ({ from: new Set(), to: new Set(), witness: new Set() }));
	const maxNeedle = Math.max(...patches.flatMap((p) => SCAN_DIRECTIONS.map((d) => (p[d] ? p[d].length : 0))));
	const start = range ? range.offset : 0;
	const end = range ? start + range.size : fs.fstatSync(fd).size;
	let position = start;
	let tail = Buffer.alloc(0);
	for (;;) {
		if (position >= end) break;
		const bytes = fs.readSync(fd, chunk, 0, Math.min(chunk.length, end - position), position);
		if (!bytes) break;
		const view = chunk.subarray(0, bytes);
		const data = tail.length ? Buffer.concat([tail, view]) : view;
		const base = position - tail.length;
		for (let i = 0; i < patches.length; i++) {
			const p = patches[i];
			for (const direction of SCAN_DIRECTIONS) {
				const needle = p[direction];
				if (!needle) continue;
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
		tail = Buffer.from(data.subarray(Math.max(0, data.length - maxNeedle + 1)));
	}
	for (const hit of hits) {
		for (const direction of SCAN_DIRECTIONS) hit[direction].sort((a, b) => a - b);
	}
	return hits;
}

function scanAsarFile(file, range, patches) {
	const fd = fs.openSync(file, 'r');
	try {
		return scanRange(fd, range, patches, Buffer.allocUnsafe(8 * 1024 * 1024));
	} finally {
		fs.closeSync(fd);
	}
}

function readRange(fd, range) {
	const buffer = Buffer.alloc(range.size);
	let done = 0;
	while (done < buffer.length) {
		const bytes = fs.readSync(fd, buffer, done, buffer.length - done, range.offset + done);
		if (!bytes) throw new Error('千问办公 app.asar 读取不完整，未修改文件');
		done += bytes;
	}
	return buffer;
}

function listRendererAssets(asar) {
	let node = asar.header;
	for (const segment of RENDERER_ASSETS_DIR.split('/')) node = node && node.files && node.files[segment];
	const assets = [];
	for (const [asset, info] of Object.entries((node && node.files) || {})) {
		if (!/\.js$/.test(asset) || !info || info.files || info.unpacked || info.link) continue;
		const offset = asar.dataOffset + Number(info.offset);
		const size = Number(info.size);
		if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || size <= 0 || offset + size > asar.size) continue;
		assets.push({ path: `${RENDERER_ASSETS_DIR}/${asset}`, offset, size });
	}
	return assets;
}

function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/* 已知变体全部落空时按 witness 形状现场推导锚点；整个 assets 下必须恰好一个 witness，
 * 且由它推导出的锚点（或已写入的补丁）在同一 chunk 里恰好出现一次，否则放弃。 */
function findGenericRendererTarget(file, asar) {
	const fd = fs.openSync(file, 'r');
	try {
		const witnesses = [];
		for (const asset of listRendererAssets(asar)) {
			const text = readRange(fd, asset).toString('utf8');
			GENERIC_WITNESS_RE.lastIndex = 0;
			let match;
			while ((match = GENERIC_WITNESS_RE.exec(text))) {
				witnesses.push({ asset, text, holder: match[2], data: match[3], witness: match[0] });
			}
		}
		if (witnesses.length !== 1) return null;
		const [found] = witnesses;
		const holder = escapeRegExp(found.holder);
		const data = escapeRegExp(found.data);
		const fromMatches = [...found.text.matchAll(new RegExp(`(${IDENT})=${holder}\\.useMemo\\(\\(\\)=>\\[\\],\\[${IDENT},${data}\\]\\)`, 'g'))];
		if (fromMatches.length > 1) return null;
		if (fromMatches.length === 0) {
			const patched = [...found.text.matchAll(new RegExp(`(${IDENT})=${data}\\?\\.customModels\\?\\?\\[\\]`, 'g'))];
			return patched.length === 1 ? { path: found.asset.path, name: RENDERER_PATCH_NAME, patches: [], generic: true, alreadyPatched: true } : null;
		}
		const from = fromMatches[0][0];
		const to = `${fromMatches[0][1]}=${found.data}?.customModels??[]`;
		if (to.length > from.length) return null;
		const padded = to.padEnd(from.length, ' ');
		return {
			path: found.asset.path,
			name: RENDERER_PATCH_NAME,
			offset: found.asset.offset + fromMatches[0].index,
			patches: [{
				name: RENDERER_PATCH_NAME,
				from: Buffer.from(from, 'utf8'),
				to: Buffer.from(padded, 'utf8'),
				witness: Buffer.from(found.witness, 'utf8'),
			}],
			generic: true,
			original: Buffer.from(from, 'utf8'),
			patched: Buffer.from(padded, 'utf8'),
		};
	} finally {
		fs.closeSync(fd);
	}
}

/* 渲染层 chunk 文件名带内容哈希，发版即变，只能靠锚点内容定位：
 * 整个 out/renderer/assets 下必须恰好一个文件命中某个已知变体（未打或已打），
 * 变体本身由该文件里的 witness 串决定。 */
function findRendererTarget(file) {
	const asar = readAsarHeader(file);
	const name = RENDERER_PATCH_NAME;
	const missing = () => new Error(`千问办公版本不兼容（缺少${name}锚点），未修改文件`);
	const duplicated = () => new Error(`千问办公版本不兼容（${name}锚点重复），未修改文件`);
	const matched = [];
	const fd = fs.openSync(file, 'r');
	try {
		const chunk = Buffer.allocUnsafe(4 * 1024 * 1024);
		for (const asset of listRendererAssets(asar)) {
			const hits = scanRange(fd, asset, QWENWORK_RENDERER_PATCHES, chunk);
			if (hits.some((hit) => hit.from.length + hit.to.length + hit.witness.length)) {
				matched.push({ path: asset.path, hits });
			}
		}
	} finally {
		fs.closeSync(fd);
	}
	if (!matched.length) {
		const generic = findGenericRendererTarget(file, asar);
		if (generic) return generic;
		throw missing();
	}
	if (matched.length > 1) throw duplicated();
	const [target] = matched;
	const witnessed = target.hits
		.map((hit, index) => (hit.witness.length ? index : -1))
		.filter((index) => index >= 0);
	if (!witnessed.length) throw missing();
	if (witnessed.length > 1) throw duplicated();
	const index = witnessed[0];
	const hit = target.hits[index];
	const foreign = target.hits.some((other, i) => i !== index && other.from.length);
	if (foreign || hit.from.length > 1 || hit.to.length > 1 || (hit.from.length === 1 && hit.to.length === 1)) {
		throw duplicated();
	}
	if (hit.from.length === 0 && hit.to.length === 0) throw missing();
	return { path: target.path, patches: [QWENWORK_RENDERER_PATCHES[index]] };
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

/* 通用兜底补丁的原始字节无法从文件反推，写入时记进状态文件，回滚按记录还原。 */
function bridgeStateFile() {
	return process.env.CCB_QWENWORK_BRIDGE_STATE || path.join(os.homedir(), '.ccb', 'qwenwork-bridge.json');
}

function stateKey(file, entryPath) {
	return `${String(file).toLowerCase()}\n${entryPath}`;
}

function readBridgeState() {
	try {
		const parsed = JSON.parse(fs.readFileSync(bridgeStateFile(), 'utf8'));
		const entries = parsed && Array.isArray(parsed.entries) ? parsed.entries : [];
		return {
			entries: entries.filter((entry) => entry && typeof entry.file === 'string' && typeof entry.path === 'string'
				&& typeof entry.original === 'string' && typeof entry.patched === 'string'),
		};
	} catch {
		return { entries: [] };
	}
}

function writeBridgeState(state) {
	const file = bridgeStateFile();
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify({ version: 1, entries: state.entries }, null, 2));
}

function applyGenericRendererPatch(file, reverse, log, spec) {
	const state = readBridgeState();
	const key = stateKey(file, spec.path);
	if (reverse) {
		if (spec.original) return false;
		const record = state.entries.find((entry) => stateKey(entry.file, entry.path) === key);
		if (!record) {
			throw new Error(`缺少该补丁的回滚记录（${bridgeStateFile()}），无法还原；请升级千问办公覆盖安装后重试`);
		}
		const restore = {
			path: spec.path,
			patches: [{
				name: spec.name,
				from: Buffer.from(record.original, 'base64'),
				to: Buffer.from(record.patched, 'base64'),
			}],
		};
		const changed = transformAsarFile(file, true, log, restore);
		state.entries = state.entries.filter((entry) => entry !== record);
		writeBridgeState(state);
		return changed;
	}
	if (spec.alreadyPatched) {
		if (!state.entries.some((entry) => stateKey(entry.file, entry.path) === key)) {
			log('提示：检测到已写入的桥接补丁但缺少回滚记录，回滚时可能无法还原。');
		}
		return false;
	}
	const changed = transformAsarFile(file, false, log, spec);
	if (changed) {
		state.entries = state.entries.filter((entry) => stateKey(entry.file, entry.path) !== key);
		state.entries.push({
			file,
			path: spec.path,
			offset: spec.offset,
			original: spec.original.toString('base64'),
			patched: spec.patched.toString('base64'),
		});
		writeBridgeState(state);
	}
	return changed;
}

function transformAsar(file, reverse, log) {
	return withRawFs(() => {
		const changedTargets = [];
		try {
			let changed = false;
			for (const target of QWENWORK_TARGETS) {
				const spec = target.dir ? findRendererTarget(file) : target;
				const apply = spec.generic ? applyGenericRendererPatch : transformAsarFile;
				if (apply(file, reverse, log, spec)) {
					changed = true;
					changedTargets.push(spec);
				}
			}
			return changed;
		} catch (error) {
			const restoreErrors = [];
			for (const target of changedTargets.reverse()) {
				try {
					const apply = target.generic ? applyGenericRendererPatch : transformAsarFile;
					apply(file, !reverse, () => {}, target);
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
				if (rawfs.existsSync(file)) out.push(file);
			}
		} catch {}
	}
	const direct = path.join(dir, 'resources', 'app.asar');
	if (!out.length && rawfs.existsSync(direct)) out.push(direct);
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
