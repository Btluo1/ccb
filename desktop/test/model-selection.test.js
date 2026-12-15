/* CCB 模型选择规则回归测试：服务端（src/index.js）与渲染层（renderer/app.js）各存一份实现，
 * 行为必须一致 —— 同类型只留最新型号，不同类型 / 不同体积档各留各的，
 * 再过一遍排除清单（老系列 / 重复变体 / 动作端点 / 单价单位填错）。
 * 运行：npx vitest run test/model-selection.test.js
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const sources = {
	服务端: fs.readFileSync(path.join(here, '..', '..', 'src', 'index.js'), 'utf8'),
	渲染层: fs.readFileSync(path.join(here, '..', 'renderer', 'app.js'), 'utf8'),
};

function loadRule(source) {
	const match = source
		.replace(/\r\n/g, '\n')
		.match(/\/\* === CCB 模型选择规则开始[\s\S]*?\*\/\n([\s\S]*?)\/\* === CCB 模型选择规则结束 === \*\//);
	if (!match) throw new Error('未找到模型选择规则');
	return new Function(`${match[1]}; return { parseModelId, selectLatestModels, selectCatalogModels, isExcludedModel };`)();
}

const pick = (rule, models) => rule.selectLatestModels(models).map((m) => m.id);
const catalog = (rule, models) => rule.selectCatalogModels(models).map((m) => m.id);

describe.each(Object.entries(sources))('%s模型选择规则', (_label, source) => {
	const rule = loadRule(source);

	it('同类型只留最新型号', () => {
		expect(pick(rule, [{ id: 'glm-5.3' }, { id: 'glm-5.4' }])).toEqual(['glm-5.4']);
		expect(pick(rule, [{ id: 'grok-4.6' }, { id: 'grok-4.7' }])).toEqual(['grok-4.7']);
	});

	it('不同类型各留各的', () => {
		expect(
			pick(rule, [
				{ id: 'MiniMax-M4', modality: 'text' },
				{ id: 'MiniMax-H3', modality: 'video' },
			])
		).toEqual(['MiniMax-M4', 'MiniMax-H3']);
		expect(
			pick(rule, [
				{ id: 'gemini-3.1-flash', modality: 'text' },
				{ id: 'gemini-3.1-flash-image', modality: 'image' },
			])
		).toEqual(['gemini-3.1-flash', 'gemini-3.1-flash-image']);
	});

	it('点号版本与横线版本按数值比较（5.1 < 5-2）', () => {
		expect(pick(rule, [{ id: 'claude-fable-5.1' }, { id: 'claude-fable-5-2' }])).toEqual(['claude-fable-5-2']);
		expect(pick(rule, [{ id: 'claude-fable-5-1' }, { id: 'claude-fable-5.1' }])).toEqual(['claude-fable-5-1', 'claude-fable-5.1']);
	});

	it('同代不同参数规模算不同类型', () => {
		expect(
			pick(rule, [{ id: 'llama-3.1-405b' }, { id: 'llama-3.1-70b' }, { id: 'llama-3.1-8b' }])
		).toEqual(['llama-3.1-405b', 'llama-3.1-70b', 'llama-3.1-8b']);
		expect(
			pick(rule, [{ id: 'qwen3.5-397b-a17b' }, { id: 'qwen3.5-122b-a10b' }])
		).toEqual(['qwen3.5-397b-a17b', 'qwen3.5-122b-a10b']);
	});

	it('v 前缀与无前缀归为同一类型', () => {
		expect(
			pick(rule, [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-flash' }, { id: 'deepseek-v4.1-flash' }])
		).toEqual(['deepseek-v4.1-flash']);
	});

	it('大版本号压过小版本号 + 日期戳', () => {
		expect(pick(rule, [{ id: 'qwen3.8-max' }, { id: 'qwen3.8-max-0902' }, { id: 'qwen4-max' }])).toEqual(['qwen4-max']);
	});

	it('版本号相同再比日期戳', () => {
		expect(
			pick(rule, [{ id: 'doubao-seed-2-1-pro-260628' }, { id: 'doubao-seed-2-1-pro-260915' }])
		).toEqual(['doubao-seed-2-1-pro-260915']);
		expect(pick(rule, [{ id: 'gpt-4o' }, { id: 'gpt-4o-2024-11-20' }])).toEqual(['gpt-4o-2024-11-20']);
	});

	it('语义版本压过旧日期快照', () => {
		expect(pick(rule, [{ id: 'qwen-plus-2025-12-01' }, { id: 'qwen3.7-plus' }])).toEqual(['qwen3.7-plus']);
	});

	it('缺模态按文本处理，同 id 不同模态互不覆盖', () => {
		expect(pick(rule, [{ id: 'gpt-6' }, { id: 'gpt-6.1' }])).toEqual(['gpt-6.1']);
		expect(
			pick(rule, [
				{ id: 'x-1', modality: 'text' },
				{ id: 'x-1', modality: 'image' },
			])
		).toEqual(['x-1', 'x-1']);
	});

	it('脏输入不抛错', () => {
		expect(pick(rule, [null, undefined, {}, { id: '' }, 'glm-5.3'])).toEqual([]);
		expect(rule.selectLatestModels(null)).toEqual([]);
		expect(rule.selectLatestModels(undefined)).toEqual([]);
		expect(rule.selectCatalogModels(null)).toEqual([]);
		expect(rule.selectCatalogModels([null, { id: '' }])).toEqual([]);
	});

	it('排除清单：老系列 / 重复变体 / 动作端点 / 单价异常条目不进目录', () => {
		expect(catalog(rule, [{ id: 'glm-5.4' }, { id: 'llama-3.1-405b' }, { id: 'gpt-4o-2024-11-20' }])).toEqual(['glm-5.4']);
		/* token 单位填错的那批只留同名的 -c 按次版 */
		expect(catalog(rule, [{ id: 'gpt-image-2.6-flare' }, { id: 'gpt-image-2.6-flare-c' }])).toEqual(['gpt-image-2.6-flare-c']);
		expect(catalog(rule, [{ id: 'mj_imagine' }, { id: 'mj_zoom' }, { id: 'kling-image-v4' }])).toEqual(['kling-image-v4']);
		expect(catalog(rule, [{ id: 'text-embedding-3-small' }, { id: 'qwen3-rerank' }, { id: 'kimi-k3' }])).toEqual(['kimi-k3']);
	});

	it('排除在取最新之后执行：被排除的系列不会退回到更老的型号', () => {
		expect(catalog(rule, [{ id: 'gpt-4o' }, { id: 'gpt-4o-2024-11-20' }])).toEqual([]);
		expect(catalog(rule, [{ id: 'llama-3.1-8b' }, { id: 'llama-3.1-70b' }])).toEqual([]);
	});

	it('排除清单大小写不敏感', () => {
		expect(catalog(rule, [{ id: 'MJ_Imagine' }, { id: 'GPT-IMAGE-2' }, { id: 'glm-5.4' }])).toEqual(['glm-5.4']);
	});

	it('目录选择对已是目录的列表幂等', () => {
		const input = [
			{ id: 'glm-5.3' },
			{ id: 'glm-5.4' },
			{ id: 'llama-3.1-70b' },
			{ id: 'MiniMax-H3', modality: 'video' },
			{ id: 'mj_imagine', modality: 'image' },
		];
		const once = rule.selectCatalogModels(input);
		expect(rule.selectCatalogModels(once)).toEqual(once);
	});
});
