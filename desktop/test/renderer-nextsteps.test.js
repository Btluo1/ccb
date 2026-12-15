// @vitest-environment jsdom
/* 渲染层「后续步骤」提示测试：加载真实 index.html + app.js（stub window.ccb），
 * 点一键配置后断言按客户端差异给出的醒目提示：
 *   - Trae 系写入失败（客户端未登录）→ 红底步骤块：先登录 → 回来重跑一键配置
 *   - WorkBuddy 写入成功但界面默认模型没设上 → 黄底步骤块：登录 / 手动选 CCB 模型
 *   - ZCode 打开即用（无 warning）→ 不出步骤块
 * 运行：npx vitest run test/renderer-nextsteps.test.js（jsdom 在根 node_modules）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { describe, it, expect } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(here, '..', 'renderer', 'index.html'), 'utf8');
const appJs = fs.readFileSync(path.join(here, '..', 'renderer', 'app.js'), 'utf8');

const CLIENTS = {
	'trae-cn': {
		id: 'trae-cn', name: 'TRAE CN', variant: '', vendor: '字节跳动',
		writer: 'traeui', provider: 'openai', installed: true, evidence: [], details: {},
	},
	'wb-cn': {
		id: 'wb-cn', name: 'WorkBuddy', variant: '中国版', vendor: '腾讯',
		writer: 'workbuddy', provider: 'codebuddy', installed: true, evidence: [], details: {},
	},
	'qwenwork-cn': {
		id: 'qwenwork-cn', name: '千问办公', variant: '中国版', vendor: '阿里巴巴',
		writer: 'qwenwork', provider: 'openai', installed: true, evidence: [], details: {},
	},
	kimi: {
		id: 'kimi', name: 'Kimi', variant: '桌面版', vendor: '月之暗面',
		writer: 'kimi', provider: 'openai', installed: true, evidence: [], details: {},
	},
	'claude-code': {
		id: 'claude-code', name: 'Claude Code', variant: '桌面版', vendor: 'Anthropic',
		writer: 'claudecode', provider: 'anthropic', installed: true, evidence: [], details: {},
	},
	marvis: {
		id: 'marvis', name: 'Marvis', variant: '桌面版', vendor: '腾讯',
		writer: 'marvis', provider: 'openai', installed: true, evidence: [], details: {},
	},
	teleagent: {
		id: 'teleagent', name: 'TeleAgent', variant: '桌面版', vendor: '中国电信',
		writer: 'teleagent', provider: 'openai', installed: true, evidence: [], details: {},
	},
	ima: {
		id: 'ima', name: 'ima', variant: '桌面版', vendor: '腾讯',
		writer: 'ima', provider: 'openai', installed: true, evidence: [], details: {},
	},
	lobsterai: {
		id: 'lobsterai', name: 'LobsterAI', variant: '桌面版', vendor: '网易有道',
		writer: 'lobsterai', provider: 'openai', installed: true, evidence: [], details: {},
	},
	aionclaw: {
		id: 'aionclaw', name: 'AionClaw', variant: '桌面版', vendor: '杭州趣猿',
		writer: 'aionclaw', provider: 'openai', installed: true, evidence: [], details: {},
	},
	zcode: {
		id: 'zcode', name: 'ZCode', variant: '', vendor: '智谱',
		writer: 'zcode', provider: 'openai', installed: true, evidence: [], details: {},
	},
	jimeng: {
		id: 'jimeng', name: '即梦', variant: '桌面版', vendor: '字节跳动',
		writer: 'jimeng', provider: 'openai', installed: true, evidence: [], details: {},
	},
	loomy: {
		id: 'loomy', name: 'Loomy', variant: '桌面版', vendor: '讯飞',
		writer: 'loomy', provider: 'openai', installed: true, evidence: [], details: {},
	},
};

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

function makeCcb(client, applyResult, applied = [], launches = [], models = null) {
	return {
		appInfo: async () => ({ version: '0.0.0-test', platform: 'win32' }),
		auth: {
			status: async () => ({ loggedIn: true }),
			login: async () => ({}),
			register: async () => ({}),
			logout: async () => ({}),
		},
		api: {
			profile: async () => ({ user: { username: 'tester', credits: 10 } }),
			models: async () => ({ models: models || [{ id: 'codeb-auto' }, { id: 'glm-5.3' }] }),
			currentKey: async (provider) => ({ key: { apiKey: 'sk-ccb-testkey' }, ...(provider === 'anthropic' ? {} : { baseUrl: 'https://code.btluo.com/v1' }) }),
			redeem: async () => ({}),
		},
		detectClients: async () => [client],
		checkClientVersions: async () => [client],
		applyConfig: async (id, config) => { applied.push({ id, config }); return applyResult; },
		launchClient: async () => { launches.push(client.id); return { status: 'launched', message: '已启动' }; },
		pickClientPath: async () => null,
		setCustomPath: async () => ({ ok: false }),
		clearCustomPath: async () => ({ ok: true }),
		verifyKey: async () => ({ ok: true, models: ['codeb-auto'] }),
		rollbackConfig: async () => ({ ok: true, log: [] }),
		getState: async () => ({ apiBaseUrl: 'https://code.btluo.com/v1', models: [{ id: 'codeb-auto' }] }),
		saveState: () => ({}),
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
}

/** 起一个真实渲染层（已登录、检测到一个客户端），返回 { dom, window, summary } */
async function mount(clientId, applyResult, detectedClients, models) {
	const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'http://localhost/' });
	const { window } = dom;
	dom.applied = [];
	dom.launches = [];
	window.HTMLElement.prototype.scrollIntoView = function () {};
	window.ccb = makeCcb(CLIENTS[clientId], applyResult, dom.applied, dom.launches, models);
	if (detectedClients) window.ccb.detectClients = async () => detectedClients;
	window.eval(appJs);
	await waitFor(() => window.document.querySelector('#viewMain').hidden === false);
	return dom;
}

async function applyAll(dom) {
	const { window } = dom;
	window.document.querySelector('#applyAllBtn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
	await waitFor(() => window.document.querySelector('#allSummary').style.display !== 'none');
	return window.document.querySelector('#allSummary');
}

const textOf = (el) => (el ? el.textContent.replace(/\s+/g, ' ').trim() : '(missing)');

describe('一键配置完成后的后续步骤提示', () => {
	it('Trae 系未登录写入失败：提示先登录再重跑一键配置', async () => {
		const dom = await mount('trae-cn', {
			ok: false,
			log: ['开始写入自定义模型…'],
			error: 'TRAE CN 未登录，请先登录后重新配置',
		});
		const summary = await applyAll(dom);
		const box = await waitFor(() => summary.querySelector('.as-steps.fail'));
		const text = textOf(box);
		expect(text).toContain('先在客户端登录');
		expect(text).toContain('Trae 账号');
		expect(text).toContain('一键配置并启动');
		dom.window.close();
	});

	it('Trae 系非未登录失败（如主界面超时）：显示真实原因与重试指引，不再误导已登录的用户去登录', async () => {
		const dom = await mount('trae-cn', {
			ok: false,
			log: ['正在以调试模式启动 TRAE CN…', '看到「登录」按钮，先等 TRAE CN 恢复登录会话…'],
			error: 'TRAE CN 主界面等待超时：模型选择器一直没出现，请确认客户端窗口已打开后重试',
		});
		const summary = await applyAll(dom);
		const box = await waitFor(() => summary.querySelector('.as-steps.fail'));
		const text = textOf(box);
		expect(text).toContain('配置未完成');
		expect(text).toContain('主界面等待超时');
		expect(text).not.toContain('先在客户端登录');
		dom.window.close();
	});

	it('Trae 系已登录写入成功：明确说明不用再手动切模型', async () => {
		const dom = await mount('trae-cn', { ok: true, log: ['已写入全部模型与默认模型'] });
		const summary = await applyAll(dom);
		const box = await waitFor(() => summary.querySelector('.as-steps.ok'));
		expect(textOf(box)).toContain('不需要再手动切换');
		dom.window.close();
	});

	it('千问办公桥接失败：错误与后续步骤均优先提示升级最新版', async () => {
		const error = '千问办公主进程桥接失败：千问办公 app.asar 缺少有效的 out/renderer/assets/mermaid-GHXKKRXX-BmjJklh1.js，未修改文件；请将千问办公升级到最新版后重试；本次配置已回滚';
		const dom = await mount('qwenwork-cn', { ok: false, log: ['桥接预检失败'], error });
		const summary = await applyAll(dom);
		const line = await waitFor(() => summary.querySelector('.as-line.fail'));
		expect(textOf(line)).toContain('请将千问办公升级到最新版后重试');
		expect(textOf(line)).toContain('本次配置已回滚');
		const box = await waitFor(() => summary.querySelector('.as-steps.fail'));
		const text = textOf(box);
		expect(text).toContain('检查更新并升级到最新版');
		expect(text).toContain('升级后重启千问办公');
		expect(text).toContain('一键配置并启动');
		expect(text).toContain('本次配置已回滚');
		expect(text).not.toContain('稍等片刻');
		expect(text).not.toContain('还差一步：先在客户端登录');
		dom.window.close();
	});

	it('千问办公版本不兼容（客户端比 CCB 新）：提示升级 CCB 而不是客户端', async () => {
		const error = '千问办公主进程桥接失败：千问办公版本不兼容（缺少自定义模型选择器数据源锚点），未修改文件；当前 CCB 还不支持这个版本的千问办公，请升级 CCB 后重试；本次配置已回滚';
		const dom = await mount('qwenwork-cn', { ok: false, log: ['桥接预检失败'], error });
		const summary = await applyAll(dom);
		const box = await waitFor(() => summary.querySelector('.as-steps.fail'));
		const text = textOf(box);
		expect(text).toContain('升级 CCB 到最新版');
		expect(text).toContain('千问办公不用动');
		expect(text).toContain('一键配置并启动');
		expect(text).not.toContain('检查更新并升级到最新版');
		dom.window.close();
	});

	it('WorkBuddy 未登录：模型已写入但默认模型没设上，给出登录/手选两条路', async () => {
		const dom = await mount('wb-cn', {
			ok: true,
			log: ['已写入 models.json'],
			warning: '读不到 WorkBuddy 的账号信息，请先在 WorkBuddy 里登录，再点一次一键配置',
		});
		const summary = await applyAll(dom);
		const box = await waitFor(() => summary.querySelector('.as-steps.warn'));
		const text = textOf(box);
		expect(text).toContain('WorkBuddy 账号');
		expect(text).toContain('登录');
		expect(text).toContain('模型选择器里选一次带 CCB 的模型');
		expect(text).toContain('读不到 WorkBuddy 的账号信息');
		dom.window.close();
	});

	it('Kimi 桌面版从卡片、默认选择和手动配置教程中移除', async () => {
		const dom = await mount('kimi', { ok: true, log: [] }, [CLIENTS.kimi, CLIENTS.zcode]);
		const { window } = dom;
		const doc = window.document;
		expect(doc.querySelector('.client-card[data-client="kimi"]')).toBe(null);
		const zcodeCard = doc.querySelector('.client-card[data-client="zcode"]');
		expect(zcodeCard).not.toBe(null);
		expect(zcodeCard.querySelector('input[type="checkbox"]').checked).toBe(true);

		doc.querySelector('#manualBtn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
		await waitFor(() => doc.querySelector('#manualModal').hidden === false);
		await waitFor(() => !doc.querySelector('#manualKeyRow .sum-item:nth-child(2) button').disabled);
		const options = Array.from(doc.querySelectorAll('#manualClient option'));
		expect(options.some((option) => option.value === 'kimi')).toBe(false);
		expect(options.some((option) => option.value === 'zcode')).toBe(true);
		dom.window.close();
	});

	it('客户端卡片使用六列紧凑布局并保留完整名称提示', async () => {
		const css = fs.readFileSync(path.join(here, '..', 'renderer', 'style.css'), 'utf8');
		expect(css).toMatch(/\.client-grid\s*\{[^}]*repeat\(6, minmax\(0, 1fr\)\)/);
		expect(css).toMatch(/\.cicon\s*\{[^}]*width: 24px; height: 24px/);
		const dom = await mount('zcode', { ok: true, log: [] });
		const name = dom.window.document.querySelector('.client-card[data-client="zcode"] .cc-name');
		expect(name.getAttribute('title')).toBe('ZCode');
		dom.window.close();
	});

	it('客户端版本扫描展示当前版本、最新版本和升级状态', async () => {
		const dom = await mount('qwenwork-cn', { ok: true, log: [] });
		const { window } = dom;
		const doc = window.document;
		window.ccb.checkClientVersions = async () => [{
			...CLIENTS['qwenwork-cn'],
			versionInfo: {
				current: '2.3.4-26113001', latest: '2.4.0', latestSource: 'updates.example.test',
				status: 'update-available', message: '',
			},
		}];
		doc.querySelector('#versionScanBtn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
		await waitFor(() => doc.querySelector('#versionScanBtn').disabled === false);
		doc.querySelector('.detail-btn[data-detail="qwenwork-cn"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
		const block = await waitFor(() => doc.querySelector('.versionblock.update'));
		const text = textOf(block);
		expect(text).toContain('当前版本：2.3.4-26113001');
		expect(text).toContain('最新版本：2.4.0');
		expect(text).toContain('需要升级');
		expect(text).toContain('updates.example.test');
		expect(textOf(doc.querySelector('#versionScanBtn'))).toBe('检测客户端版本');
		await sleep(50);
		dom.window.close();
	});

	it('Claude Code 使用 Anthropic 根地址与专属教程，完成后提示 Code 标签页和旧对话切换', async () => {
		const dom = await mount('claude-code', { ok: true, log: ['已写入 Claude 用户级策略'] });
		const { window } = dom;
		const doc = window.document;
		doc.querySelector('#manualBtn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
		await waitFor(() => textOf(doc.querySelector('#manualBody')).includes('Configure Third-Party Inference'));
		expect(textOf(doc.querySelector('#manualKeyRow'))).toContain('https://code.btluo.com');
		expect(textOf(doc.querySelector('#manualKeyRow'))).not.toContain('https://code.btluo.com/v1');
		expect(textOf(doc.querySelector('#manualBody'))).toContain('Static API key');
		expect(textOf(doc.querySelector('#manualBody'))).toContain('Bearer');
		expect(doc.querySelector('#manualBody pre').textContent).toContain('["codeb-auto","glm-5.3"]');
		doc.querySelector('#manualClose').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

		const summary = await applyAll(dom);
		const box = await waitFor(() => summary.querySelector('.as-steps.ok'));
		expect(textOf(box)).toContain('Code 标签页');
		expect(textOf(box)).toContain('已有对话');
		expect(textOf(box)).toContain('用户托管策略');
		expect(dom.applied).toHaveLength(1);
		expect(dom.applied[0].config.apiBase).toBe('https://code.btluo.com');
		expect(dom.applied[0].config.anthropicBase).toBe('https://code.btluo.com');
		doc.querySelector('.detail-btn[data-detail="claude-code"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
		await waitFor(() => !!doc.querySelector('#rollbackBtn'));
		doc.querySelector('#rollbackBtn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
		await waitFor(() => summary.style.display === 'none');
		expect(summary.textContent).toBe('');
		dom.window.close();
	});

	it('Marvis 配置后保留当前进程和首页模型，不做第二次启动', async () => {
		const dom = await mount('marvis', { ok: true, keepRunning: true, log: ['已写入模型'] });
		const summary = await applyAll(dom);
		const box = await waitFor(() => summary.querySelector('.as-steps.ok'));
		expect(dom.launches).toEqual([]);
		expect(textOf(box)).toContain('下一次新建对话');
		expect(textOf(box)).toContain('重启后');
		expect(textOf(summary)).not.toContain('打开即可使用');
		dom.window.close();
	});

	it('Marvis 默认模型未确认时显示真实 warning，不宣称可直接使用', async () => {
		const dom = await mount('marvis', { ok: true, keepRunning: true, log: ['已写入模型'], warning: '模型已保存，但首页默认模型未能确认：选择器未就绪' });
		const summary = await applyAll(dom);
		const box = await waitFor(() => summary.querySelector('.as-steps.warn'));
		expect(dom.launches).toEqual([]);
		expect(textOf(box)).toContain('选择器未就绪');
		expect(textOf(summary)).not.toContain('打开即可使用');
		dom.window.close();
	});

	it('Marvis 手动教程给出完整 chat completions 地址和重启限制', async () => {
		const dom = await mount('marvis', { ok: true, keepRunning: true, log: [] });
		const { window } = dom;
		const doc = window.document;
		doc.querySelector('#manualBtn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
		await waitFor(() => doc.querySelector('#manualModal').hidden === false);
		const text = textOf(doc.querySelector('#manualBody'));
		expect(text).toContain('/v1/chat/completions');
		expect(text).toContain('重启后');
		expect(doc.querySelector('#manualKeyRow').textContent).toContain('https://code.btluo.com/v1');
		doc.querySelector('#manualClose').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
		await sleep(50);
		dom.window.close();
	});

	it('TeleAgent 待登录时显示账号激活指引，不误称为账号云端模型', async () => {
		const dom = await mount('teleagent', {
			ok: false,
			log: [],
			error: '请先登录 TeleAgent 并完成账号激活，然后再执行一键配置',
		});
		const summary = await applyAll(dom);
		const box = await waitFor(() => summary.querySelector('.as-steps.fail'));
		const text = textOf(box);
		expect(text).toContain('TeleAgent 账号');
		expect(text).toContain('官方配置服务要求账号已激活');
		expect(text).toContain('写入前停止');
		expect(text).not.toContain('自定义模型保存在客户端账号里');
		dom.window.close();
	});

	it('LobsterAI 教程指定 Chat Completions，成功后说明主 Agent 与既有选择的边界', async () => {
		const dom = await mount('lobsterai', { ok: true, log: ['已写入 CCB 供应商'] });
		const { window } = dom;
		const doc = window.document;
		doc.querySelector('#manualBtn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
		await waitFor(() => textOf(doc.querySelector('#manualBody')).includes('Chat Completions'));
		expect(textOf(doc.querySelector('#manualBody'))).toContain('添加自定义供应商');
		expect(textOf(doc.querySelector('#manualBody'))).toContain('不要追加 /chat/completions');
		doc.querySelector('#manualClose').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
		const summary = await applyAll(dom);
		const box = await waitFor(() => summary.querySelector('.as-steps.ok'));
		expect(textOf(box)).toContain('主 Agent');
		expect(textOf(box)).toContain('已有对话和其他 Agent');
		doc.querySelector('#manualClose').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
		await sleep(50);
		dom.window.close();
	});

	it('AionClaw 教程指定个人模型与 Chat Completions，成功后说明默认继承和独立选择边界', async () => {
		const dom = await mount('aionclaw', { ok: true, log: ['已写入 CCB 供应商'] });
		const { window } = dom;
		const doc = window.document;
		doc.querySelector('#manualBtn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
		await waitFor(() => textOf(doc.querySelector('#manualBody')).includes('Chat Completions'));
		expect(textOf(doc.querySelector('#manualBody'))).toContain('个人模型');
		expect(textOf(doc.querySelector('#manualBody'))).toContain('不要追加 /chat/completions');
		doc.querySelector('#manualClose').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
		const summary = await applyAll(dom);
		const box = await waitFor(() => summary.querySelector('.as-steps.ok'));
		expect(textOf(box)).toContain('全局默认模型');
		expect(textOf(box)).toContain('未单独设置模型的 Agent');
		expect(textOf(box)).toContain('已有对话的独立模型覆盖');
		await sleep(50);
		dom.window.close();
	});

	it('ima 教程使用完整聊天地址，成功后说明两个首选模型且不重复启动', async () => {
		const dom = await mount('ima', { ok: true, keepRunning: true, log: ['已通过官方模型设置写入 CCB 模型'] });
		const { window } = dom;
		const doc = window.document;
		doc.querySelector('#manualBtn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
		await waitFor(() => textOf(doc.querySelector('#manualBody')).includes('问问ima'));
		expect(doc.querySelector('#manualKeyRow').textContent).toContain('https://code.btluo.com/v1/chat/completions');
		expect(textOf(doc.querySelector('#manualBody'))).toContain('完整的 OpenAI Chat Completions 地址');
		expect(textOf(doc.querySelector('#manualBody'))).toContain('我的copilot');
		doc.querySelector('#manualClose').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
		const summary = await applyAll(dom);
		const box = await waitFor(() => summary.querySelector('.as-steps.ok'));
		expect(textOf(box)).toContain('两个首选模型均已设置');
		expect(textOf(box)).toContain('知识库和既有会话保持不变');
		expect(textOf(summary)).not.toContain('打开即可使用');
		expect(dom.launches).toEqual([]);
		expect(dom.applied[0].config.apiBase).toBe('https://code.btluo.com/v1');
		dom.window.close();
	});

	it('ima 同名用户模型被保留时显示真实 warning，不提示已经自动生效', async () => {
		const dom = await mount('ima', {
			ok: true, keepRunning: true, log: [],
			warning: 'ima 已有 1 个同名自定义模型，已保留且未覆盖',
		});
		const summary = await applyAll(dom);
		const box = await waitFor(() => summary.querySelector('.as-steps.warn'));
		expect(textOf(box)).toContain('部分模型未完成配置，其余模型已生效');
		expect(textOf(box)).toContain('已保留且未覆盖');
		expect(textOf(summary)).not.toContain('打开即可使用');
		expect(textOf(summary)).not.toContain('可稍后在「详情」中重试');
		dom.window.close();
	});

	it('ima 校验失败模型会明确显示为已跳过，不误显示同名条目处理提示', async () => {
		const dom = await mount('ima', {
			ok: true, keepRunning: true, log: [],
			warning: 'ima 官方校验未通过，已跳过 1 个模型：claude-fable-5.1；其余 1 个 CCB 模型已写入',
		});
		const summary = await applyAll(dom);
		const box = await waitFor(() => summary.querySelector('.as-steps.warn'));
		expect(textOf(box)).toContain('已跳过 1 个模型：claude-fable-5.1');
		expect(textOf(box)).toContain('其余 1 个 CCB 模型已写入');
		expect(textOf(box)).not.toContain('如需接管被保留的同名条目');
		dom.window.close();
	});

	it('ima 未登录时提示登录 ima 账号后重跑一键配置', async () => {
		const dom = await mount('ima', { ok: false, log: [], error: 'ima 未登录，请先登录后重试' });
		const summary = await applyAll(dom);
		const box = await waitFor(() => summary.querySelector('.as-steps.fail'));
		expect(textOf(box)).toContain('ima 账号');
		expect(textOf(box)).toContain('先在客户端登录');
		expect(textOf(box)).toContain('一键配置并启动');
		dom.window.close();
	});

	it('ZCode 打开即用：不出后续步骤块', async () => {
		const dom = await mount('zcode', { ok: true, log: ['已将 ZCode 当前模型设为 ccb/codeb-auto'] });
		const summary = await applyAll(dom);
		await sleep(150);
		expect(summary.querySelector('.as-steps')).toBe(null);
		expect(textOf(summary)).toContain('打开即可使用');
		dom.window.close();
	});

	it('即梦：只写精选清单里的模型——教程片段与一键配置都只带清单内的模型，成功后提示登录并在每个对话选一次 ccb- 模型', async () => {
		const dom = await mount('jimeng', {
			ok: true,
			log: ['已写入 models.local.json（共 2 个模型，其中 CCB 2 个）'],
			warning: '即梦的默认模型固定为官方模型，CCB 模型需在每个对话的模型选择器里手动选一次（带 ccb- 前缀）。',
		}, undefined, [{ id: 'glm-5.3' }, { id: 'gpt-6.3-astra' }, { id: 'grok-4.7' }]);
		const { window } = dom;
		const doc = window.document;
		doc.querySelector('#manualBtn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
		await waitFor(() => doc.querySelector('#manualModal').hidden === false);
		await waitFor(() => !doc.querySelector('#manualKeyRow .sum-item:nth-child(2) button').disabled);
		const manual = textOf(doc.querySelector('#manualBody'));
		expect(manual).toContain('models.local.json');
		expect(manual).toContain('dreamina-pc-agent.exe');
		expect(manual).toContain('不要写');
		expect(manual).toContain('每个新对话都要重新选一次');
		expect(manual).toContain('精选的模型');
		const snippet = doc.querySelector('#manualBody pre').textContent;
		expect(snippet).toContain('"kind": "openai"');
		expect(snippet).toContain('"base_url": "https://code.btluo.com/v1"');
		expect(snippet).toContain('"api_key": "sk-ccb-testkey"');
		expect(snippet).toContain('"ccb-gpt-6.3-astra"');
		expect(snippet).not.toContain('glm-5.3');
		expect(snippet).not.toContain('transport');
		doc.querySelector('#manualClose').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

		const summary = await applyAll(dom);
		/* 一键配置也只把精选清单里的模型交给写入器 */
		expect(dom.applied).toHaveLength(1);
		expect(dom.applied[0].config.models).toEqual(['gpt-6.3-astra', 'grok-4.7']);
		const box = await waitFor(() => summary.querySelector('.as-steps.warn'));
		const text = textOf(box);
		expect(text).toContain('已登录');
		expect(text).toContain('ccb-gpt-6.3-astra');
		expect(text).toContain('每个新对话都要重新选一次');
		expect(text).toContain('没有可写通道');
		expect(textOf(summary)).toContain('模型选择器里选一次 ccb- 前缀的模型');
		dom.window.close();
	});

	it('即梦：目录里没有精选模型时，教程不给片段、详情面板说明原因', async () => {
		const dom = await mount('jimeng', { ok: true, log: [] });
		const { window } = dom;
		const doc = window.document;
		doc.querySelector('#manualBtn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
		await waitFor(() => doc.querySelector('#manualModal').hidden === false);
		/* 等懒获取的密钥回来再关窗口，否则 openManual 会在窗口关闭后继续 renderManual */
		await waitFor(() => !doc.querySelector('#manualKeyRow .sum-item:nth-child(2) button').disabled);
		const manual = textOf(doc.querySelector('#manualBody'));
		expect(manual).toContain('精选的模型');
		expect(manual).toContain('gpt-6.3-astra');
		expect(doc.querySelector('#manualBody pre')).toBe(null);
		doc.querySelector('#manualClose').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
		dom.window.close();
	});

	it('Loomy：教程走官方「添加服务商」通道，成功后说明新对话用 CCB、已有对话保留原模型', async () => {
		const dom = await mount('loomy', { ok: true, log: ['已写入 config.json'] });
		const { window } = dom;
		const doc = window.document;
		doc.querySelector('#manualBtn').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
		await waitFor(() => doc.querySelector('#manualModal').hidden === false);
		await waitFor(() => !doc.querySelector('#manualKeyRow .sum-item:nth-child(2) button').disabled);
		const manual = textOf(doc.querySelector('#manualBody'));
		expect(manual).toContain('设置 → 通用 → 模型');
		expect(manual).toContain('添加服务商');
		expect(manual).toContain('OpenAI Chat Completions');
		expect(manual).toContain('https://code.btluo.com/v1');
		expect(manual).toContain('不要');
		expect(manual).toContain('provider-custom-ccb');
		const snippet = doc.querySelector('#manualBody pre').textContent;
		expect(snippet).toContain('glm-5.3');
		doc.querySelector('#manualClose').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

		const summary = await applyAll(dom);
		const box = await waitFor(() => summary.querySelector('.as-steps.ok'));
		const text = textOf(box);
		expect(text).toContain('新建对话');
		expect(text).toContain('已有对话保留');
		dom.window.close();
	});
});