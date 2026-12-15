import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { describe, it, expect, afterEach, beforeEach } from 'vitest';

const require = createRequire(import.meta.url);
const bridge = require('../electron/lib/qwenworkbridge');
const asar = require('@electron/asar');

const MAIN_FILE = path.join('out', 'main', 'main.js');
const RENDERER_FILE = path.join('out', 'renderer', 'assets', 'mermaid-GHXKKRXX-BmjJklh1.js');
const dirs = [];
function tempDir() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-qwenwork-'));
	dirs.push(dir);
	return dir;
}

function sha256(buffer) {
	return crypto.createHash('sha256').update(buffer).digest('hex');
}

function makeArchive(content, blockSize = 64, rendererContent) {
	function info(data, offset) {
		const blocks = [];
		for (let position = 0; position < data.length; position += blockSize) {
			blocks.push(sha256(data.subarray(position, Math.min(position + blockSize, data.length))));
		}
		return {
			size: data.length,
			offset: String(offset),
			integrity: { algorithm: 'SHA256', hash: sha256(data), blockSize, blocks },
		};
	}
	const header = {
		files: {
			out: {
				files: {
					main: { files: { 'main.js': info(content, 0) } },
					renderer: {
						files: {
							assets: { files: { 'mermaid-GHXKKRXX-BmjJklh1.js': info(rendererContent, content.length) } },
						},
					},
				},
			},
		},
	};
	const json = Buffer.from(JSON.stringify(header), 'utf8');
	const headerSize = 8 + json.length + ((4 - (json.length % 4)) % 4);
	const size = Buffer.alloc(8);
	size.writeUInt32LE(4, 0);
	size.writeUInt32LE(headerSize, 4);
	const headerBuffer = Buffer.alloc(headerSize);
	headerBuffer.writeUInt32LE(headerSize - 4, 0);
	headerBuffer.writeUInt32LE(json.length, 4);
	json.copy(headerBuffer, 8);
	return Buffer.concat([size, headerBuffer, content, rendererContent]);
}

function fixture(prefixLength = 128, variantIndex = 0) {
	const dir = tempDir();
	const file = path.join(dir, 'app.asar');
	const content = Buffer.concat([
		Buffer.alloc(prefixLength, 7),
		...bridge.QWENWORK_PATCHES.flatMap((p) => [p.from, Buffer.from('\n// separator\n')]),
		Buffer.alloc(31, 9),
	]);
	const patch = bridge.QWENWORK_RENDERER_PATCHES[variantIndex];
	const rendererContent = Buffer.concat([
		Buffer.alloc(23, 3),
		patch.from,
		Buffer.from('\n// renderer separator\n'),
		patch.witness,
		Buffer.from('\n// renderer separator\n'),
	]);
	const original = makeArchive(content, 64, rendererContent);
	fs.writeFileSync(file, original);
	return { file, original, content, rendererContent, patch };
}

/* 压缩器换了一套变量名（已知变体全部落空），只能靠 witness 形状现场推导锚点 */
function genericFixture() {
	const dir = tempDir();
	const file = path.join(dir, 'app.asar');
	const content = Buffer.concat([
		Buffer.alloc(128, 7),
		...bridge.QWENWORK_PATCHES.flatMap((p) => [p.from, Buffer.from('\n// separator\n')]),
		Buffer.alloc(31, 9),
	]);
	const rendererContent = Buffer.concat([
		Buffer.alloc(23, 3),
		Buffer.from('b=q.useMemo(()=>[],[z,k])', 'utf8'),
		Buffer.from('\n// renderer separator\n'),
		Buffer.from('w=q.useMemo(()=>k?.models??[],[k])', 'utf8'),
	]);
	const original = makeArchive(content, 64, rendererContent);
	fs.writeFileSync(file, original);
	return { file, original, rendererContent };
}

function readEntry(file, targetPath) {
	asar.uncacheAll();
	const header = asar.getRawHeader(file);
	let info = header.header;
	for (const segment of targetPath.split(path.sep)) info = info.files[segment];
	return { info, content: asar.extractFile(file, targetPath) };
}

function expectValidIntegrity(file, targetPath = MAIN_FILE) {
	const { info, content } = readEntry(file, targetPath);
	const { integrity } = info;
	expect(integrity.algorithm).toBe('SHA256');
	expect(integrity.hash).toBe(sha256(content));
	expect(integrity.blocks).toHaveLength(Math.ceil(content.length / integrity.blockSize));
	for (let offset = 0; offset < content.length; offset += integrity.blockSize) {
		expect(integrity.blocks[offset / integrity.blockSize]).toBe(
			sha256(content.subarray(offset, Math.min(offset + integrity.blockSize, content.length))),
		);
	}
	return { info, content };
}

let previousState;
beforeEach(() => {
	previousState = process.env.CCB_QWENWORK_BRIDGE_STATE;
	process.env.CCB_QWENWORK_BRIDGE_STATE = path.join(tempDir(), 'bridge-state.json');
});

afterEach(() => {
	if (previousState === undefined) delete process.env.CCB_QWENWORK_BRIDGE_STATE;
	else process.env.CCB_QWENWORK_BRIDGE_STATE = previousState;
	asar.uncacheAll();
	while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

describe('千问办公等长 BYOK 桥接', () => {
	it('应用、幂等与回滚均保持文件长度、完整性哈希和原始字节', () => {
		const { file, original, content, rendererContent } = fixture();
		const before = expectValidIntegrity(file);
		expectValidIntegrity(file, RENDERER_FILE);
		expect(bridge.patchQwenWorkAsar(file)).toBe(true);
		expect(fs.statSync(file).size).toBe(original.length);
		const patched = bridge.scanAsar(file);
		for (const hit of patched) {
			expect(hit.from).toHaveLength(0);
			expect(hit.to).toHaveLength(1);
		}
		const after = expectValidIntegrity(file);
		const afterRenderer = expectValidIntegrity(file, RENDERER_FILE);
		expect(after.content.equals(content)).toBe(false);
		expect(afterRenderer.content.equals(rendererContent)).toBe(false);
		expect(afterRenderer.content.includes(bridge.QWENWORK_RENDERER_PATCHES[0].to)).toBe(true);
		expect(after.info.integrity.hash).not.toBe(before.info.integrity.hash);
		expect(after.info.integrity.blocks).not.toEqual(before.info.integrity.blocks);
		expect(bridge.patchQwenWorkAsar(file)).toBe(false);
		expect(bridge.rollbackQwenWorkAsar(file)).toBe(true);
		expectValidIntegrity(file);
		expectValidIntegrity(file, RENDERER_FILE);
		expect(fs.readFileSync(file).equals(original)).toBe(true);
		expect(bridge.rollbackQwenWorkAsar(file)).toBe(false);
	});

	it('跨扫描块边界的锚点只命中一次', () => {
		const { file } = fixture(8 * 1024 * 1024 - 20);
		const hits = bridge.scanAsar(file);
		expect(hits[0].from).toHaveLength(1);
		expect(bridge.patchQwenWorkAsar(file)).toBe(true);
		expect(bridge.scanAsar(file)[0].to).toHaveLength(1);
		expectValidIntegrity(file);
	});

	it('缺少任一锚点时拒绝写入且文件不变', () => {
		const { file, original } = fixture();
		const withoutGuard = Buffer.from(original);
		const guard = bridge.QWENWORK_PATCHES[2].from;
		withoutGuard.fill(0, withoutGuard.indexOf(guard), withoutGuard.indexOf(guard) + guard.length);
		fs.writeFileSync(file, withoutGuard);
		expect(() => bridge.patchQwenWorkAsar(file)).toThrow(/主会话 BYOK 路由/);
		expect(fs.readFileSync(file).equals(withoutGuard)).toBe(true);
	});

	it('渲染桥接锚点缺失时恢复已写入的主进程锚点', () => {
		const { file, original } = fixture();
		const damaged = Buffer.from(original);
		const anchor = bridge.QWENWORK_RENDERER_PATCHES[0].from;
		const offset = damaged.indexOf(anchor);
		expect(offset).toBeGreaterThanOrEqual(0);
		damaged.fill(0, offset, offset + anchor.length);
		fs.writeFileSync(file, damaged);
		expect(() => bridge.patchQwenWorkAsar(file)).toThrow(/自定义模型选择器数据源/);
		expect(fs.readFileSync(file).equals(damaged)).toBe(true);
	});

	it('main.js 原哈希不匹配时拒绝写入且不再改动文件', () => {
		const { file } = fixture();
		const raw = fs.readFileSync(file);
		const header = asar.getRawHeader(file);
		const info = header.header.files.out.files.main.files['main.js'];
		const contentOffset = 8 + header.headerSize + Number(info.offset);
		raw[contentOffset + info.size - 1] ^= 1;
		fs.writeFileSync(file, raw);
		const damaged = fs.readFileSync(file);
		expect(() => bridge.patchQwenWorkAsar(file)).toThrow(/完整性校验失败/);
		expect(fs.readFileSync(file).equals(damaged)).toBe(true);
	});

	it('从 updater.cfg 选择当前版本而不是旧版本', () => {
		const root = tempDir();
		const current = path.join(root, '2.3.4-test', 'resources', 'app.asar');
		const old = path.join(root, '2.1.0-test', 'resources', 'app.asar');
		fs.mkdirSync(path.dirname(current), { recursive: true });
		fs.mkdirSync(path.dirname(old), { recursive: true });
		fs.writeFileSync(current, 'current');
		fs.writeFileSync(old, 'old');
		fs.writeFileSync(path.join(root, 'updater.cfg'), JSON.stringify({ currentVersion: '2.3.4-test' }));
		const files = bridge.findQwenWorkAsars({ details: { exePath: path.join(root, 'Launcher.exe') } });
		expect(files).toEqual([current]);
	});

	it.each(['versionedExePath', 'customResolvedExe'])('detected.details.%s 定位自定义安装目录', (field) => {
		const root = tempDir();
		const install = path.join(root, 'portable', '2.3.4-test');
		const current = path.join(install, 'resources', 'app.asar');
		const exe = path.join(install, 'QwenWorkCN.exe');
		fs.mkdirSync(path.dirname(current), { recursive: true });
		fs.writeFileSync(current, 'current');
		fs.writeFileSync(exe, 'isolated executable fixture');
		const files = bridge.findQwenWorkAsars(
			{ exeNames: ['absent-qwenwork.exe'] },
			{ details: { [field]: exe, exePath: path.join(root, 'absent', 'Launcher.exe') } },
		);
		expect(files).toEqual([current]);
	});

	it('2.6.2 渲染锚点：应用、幂等与回滚均还原原始字节', () => {
		const { file, original, patch } = fixture(128, 2);
		expect(bridge.patchQwenWorkAsar(file)).toBe(true);
		expect(bridge.patchQwenWorkAsar(file)).toBe(false);
		const { content } = expectValidIntegrity(file, RENDERER_FILE);
		expect(content.includes(patch.to)).toBe(true);
		expect(bridge.rollbackQwenWorkAsar(file)).toBe(true);
		expect(fs.readFileSync(file).equals(original)).toBe(true);
	});

	it('未知压缩变量名：按 witness 推导锚点，幂等且按记录还原原始字节', () => {
		const { file, original, rendererContent } = genericFixture();
		expect(bridge.patchQwenWorkAsar(file)).toBe(true);
		expect(bridge.patchQwenWorkAsar(file)).toBe(false);
		const { content } = expectValidIntegrity(file, RENDERER_FILE);
		expect(content.includes(Buffer.from('b=k?.customModels??[]', 'utf8'))).toBe(true);
		expect(content.equals(rendererContent)).toBe(false);
		expect(fs.existsSync(process.env.CCB_QWENWORK_BRIDGE_STATE)).toBe(true);
		expect(bridge.rollbackQwenWorkAsar(file)).toBe(true);
		expect(fs.readFileSync(file).equals(original)).toBe(true);
		expect(bridge.rollbackQwenWorkAsar(file)).toBe(false);
	});

	it('通用补丁缺少回滚记录时拒绝还原且文件不变', () => {
		const { file } = genericFixture();
		expect(bridge.patchQwenWorkAsar(file)).toBe(true);
		fs.rmSync(process.env.CCB_QWENWORK_BRIDGE_STATE, { force: true });
		const patched = fs.readFileSync(file);
		expect(() => bridge.rollbackQwenWorkAsar(file)).toThrow(/回滚记录/);
		expect(fs.readFileSync(file).equals(patched)).toBe(true);
	});

	it('witness 出现多次时放弃通用推导', () => {
		const { file } = genericFixture();
		const raw = asar.getRawHeader(file);
		const info = raw.header.files.out.files.renderer.files.assets.files['mermaid-GHXKKRXX-BmjJklh1.js'];
		const contentOffset = 8 + raw.headerSize + Number(info.offset);
		const buffer = fs.readFileSync(file);
		buffer.write('w=q.useMemo(()=>k?.models??[],[k])', contentOffset + 5, 'latin1');
		fs.writeFileSync(file, buffer);
		const damaged = fs.readFileSync(file);
		expect(() => bridge.patchQwenWorkAsar(file)).toThrow(/自定义模型选择器数据源/);
		expect(fs.readFileSync(file).equals(damaged)).toBe(true);
	});
});
