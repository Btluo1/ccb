// @vitest-environment jsdom
/* 渲染层「模型列表自动刷新」回归测试：
 *   - v1.0.13 及之前 loadModelsSilently() 第一行是 `if (state.models.length) return;`，
 *     只要本地存过模型就永不请求 → 服务端新增模型永远进不了界面，
 *     老用户会一直停在首次配置时的旧目录（如 21 个）
 *   - 修复后：每次启动静默刷新并覆盖本地缓存；仅在请求失败时回退到本地缓存
 * 运行：npx vitest run test/renderer-models-refresh.test.js
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { describe, it, expect } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(here, '..', 'renderer', 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(here, '..', 'renderer', 'app.js'), 'utf8');
const workerJs = fs.readFileSync(path.join(here, '..', '..', 'src', 'index.js'), 'utf8');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeout = 5000) {
	const end = Date.now() + timeout;
	for (;;) {
		let v = null;
		try {
			v = fn();
		} catch {
			v = null;
		}
		if (v) return v;
		if (Date.now() > end) throw new Error('waitFor 超时');
		await sleep(30);
	}
}

/** cached = 本地持久化（旧）模型列表；server = 服务端返回；fail = 让 models() 抛错 */
async function mount({ cached, server, fail }) {
	const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'http://localhost/' });
	const { window } = dom;
	const saved = [];
	window.ccb = {
		appInfo: async () => ({ version: '0.0.0-test', platform: 'win32' }),
		auth: {
			status: async () => ({ loggedIn: true }),
			login: async () => ({}),
			register: async () => ({}),
			logout: async () => ({}),
		},
		api: {
			profile: async () => ({ user: { username: 'tester', credits: 10 } }),
			models: async () => {
				if (fail) throw new Error('Network connection lost.');
				return { models: server };
			},
			currentKey: async () => ({ key: { apiKey: 'sk-ccb-testkey' }, baseUrl: 'https://code.btluo.com/v1' }),
			redeem: async () => ({}),
		},
		detectClients: async () => [],
		applyConfig: async () => ({ ok: true, log: [] }),
		launchClient: async () => ({ status: 'launched', message: '已启动' }),
		rollbackConfig: async () => ({ ok: true, log: [] }),
		pickClientPath: async () => null,
		setCustomPath: async () => ({ ok: false }),
		clearCustomPath: async () => ({ ok: true }),
		verifyKey: async () => ({ ok: true, models: [] }),
		getState: async () => ({ apiBaseUrl: 'https://code.btluo.com/v1', models: cached }),
		saveState: (p) => {
			saved.push(p);
			return {};
		},
		update: {
			onState: () => {},
			state: async () => ({ status: 'idle', current: '0.0.0-test' }),
			check: async () => ({ ok: true, hasUpdate: false, current: '0.0.0-test' }),
			download: async () => ({ ok: true }),
			install: async () => ({ ok: true }),
		},
		cursorProxy: {
			status: async () => ({ running: false, port: 9182, caInstalled: true, stats: {} }),
			start: async () => ({ ok: true, port: 9182 }),
			stop: async () => ({ ok: true }),
			installCa: async () => ({ ok: true }),
			uninstallCa: async () => ({ ok: true }),
		},
		openExternal: async () => {},
	};
	window.eval(appJs);
	await waitFor(() => window.document.querySelector('#viewMain').hidden === false);
	dom.saved = saved;
	return dom;
}

const cnt = (dom) => dom.window.document.querySelector('#modelCnt2').textContent;
const chips = (dom) => Array.from(dom.window.document.querySelectorAll('#modelChips .chip')).map((el) => el.textContent);

describe('模型列表自动刷新', () => {
	it('在线刷新覆盖旧缓存，同类型只留最新型号并过滤不可用模型', async () => {
		const dom = await mount({
			cached: [{ id: 'glm-5.2' }],
			server: [
				{ id: 'codeb-auto' },
				{ id: 'glm-5.2' },
				{ id: 'glm-5.3' },
				{ id: 'claude-opus-5-5' },
				{ id: 'qwen4-max' },
				{ id: 'MiniMax-M4' },
				{ id: 'kling-image-v4', modality: 'image' },
				{ id: 'grok-4.7', available: false },
			],
		});
		await waitFor(() => cnt(dom) === '6');
		expect(cnt(dom)).toBe('6');
		expect(chips(dom)).toEqual(['codeb-auto', 'glm-5.3', 'claude-opus-5-5', 'qwen4-max', 'MiniMax-M4', 'kling-image-v4']);
		expect(chips(dom)).not.toContain('glm-5.2');
		expect(chips(dom)).not.toContain('grok-4.7');
		/* 刷新结果写回本地（含模态），下次启动前也是最新的 */
		expect(dom.saved.length).toBeGreaterThan(0);
		expect(dom.saved[dom.saved.length - 1].models.map((m) => m.id)).toEqual(['codeb-auto', 'glm-5.3', 'claude-opus-5-5', 'qwen4-max', 'MiniMax-M4', 'kling-image-v4']);
		expect(dom.saved[dom.saved.length - 1].models.find((m) => m.id === 'kling-image-v4').modality).toBe('image');
		dom.window.close();
	});

	it('服务端不可达时保留本地缓存（同类型仍只留最新）', async () => {
		const dom = await mount({
			cached: [{ id: 'glm-5.2' }, { id: 'codeb-auto' }, { id: 'glm-5.3' }],
			server: null,
			fail: true,
		});
		await sleep(120);
		expect(cnt(dom)).toBe('2');
		expect(chips(dom)).toEqual(['glm-5.3', 'codeb-auto']);
		dom.window.close();
	});

	it('排除清单在渲染层生效：老系列与动作端点不进目录', async () => {
		const dom = await mount({
			cached: [],
			server: [
				{ id: 'glm-5.4' },
				{ id: 'llama-3.1-70b' },
				{ id: 'mj_imagine', modality: 'image' },
				{ id: 'gpt-image-2.6-flare', modality: 'image' },
			],
		});
		await waitFor(() => cnt(dom) === '1');
		expect(chips(dom)).toEqual(['glm-5.4']);
		dom.window.close();
	});

	it('价目表渲染全部类型：文本按 token 价，非文本按 Codeb 计费单位', async () => {
		const dom = await mount({
			cached: [],
			server: [
				{ id: 'glm-5.4', modality: 'text', name: 'GLM 5.4', vendor: '智谱 AI', officialInput: 1.11, officialOutput: 3.89, input: 0.55, output: 1.925 },
				{ id: 'MiniMax-H3', modality: 'video', name: 'MiniMax H3', unit: 'second', unitPrice: 0.0924 },
				{ id: 'kling-image-v4', modality: 'image', name: 'Kling Image V4', unit: 'token', unitPrice: 0.000002, unitPriceOutput: 0.0000045 },
				{ id: 'doubao-seed-2-1-pro-260915', modality: 'text', name: '豆包 Seed 2.1 Pro', input: 1.6335, output: 8.1675 },
			],
		});
		await waitFor(() => cnt(dom) === '4');
		const rows = Array.from(dom.window.document.querySelectorAll('#pricingRows tr')).map((tr) => tr.textContent);
		expect(dom.window.document.querySelector('#pricingCnt').textContent).toBe('4');
		expect(rows[0]).toContain('GLM 5.4');
		expect(rows[0]).toContain('$1.11 / $3.89');
		expect(rows[0]).toContain('$0.55 / $1.925');
		expect(rows[1]).toContain('视频');
		expect(rows[1]).toContain('$0.0924 / 秒');
		expect(rows[2]).toContain('图像');
		expect(rows[2]).toContain('$2 / $4.5 / 百万 token');
		/* 没有官方价的文本模型：官方价显示 —，中转价照常显示 */
		expect(rows[3]).toContain('—');
		expect(rows[3]).toContain('$1.6335 / $8.1675');
		dom.window.close();
	});

	it('桌面端与服务端使用同一份模型选择规则', () => {
		const rule = (source) => {
			const match = source
				.replace(/\r\n/g, '\n')
				.match(/\/\* === CCB 模型选择规则开始[\s\S]*?\*\/\n([\s\S]*?)\/\* === CCB 模型选择规则结束 === \*\//);
			expect(match).toBeTruthy();
			return match[1];
		};
		expect(rule(appJs)).toBe(rule(workerJs));
		expect(rule(appJs)).toContain('function selectLatestModels');
		expect(rule(appJs)).toContain('function selectCatalogModels');
		expect(rule(appJs)).toContain("'mj_'");
	});
});
