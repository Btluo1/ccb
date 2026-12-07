'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const PROVIDER = 'ccb';
const MODEL_PREFIX = `${PROVIDER}/`;

function isObject(value) {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizedModels(cfg) {
	return [...new Set((cfg.models || []).map((id) => String(id || '').trim()).filter(Boolean))];
}

function defaultModel(cfg, models) {
	const selected = String(cfg.defaultModel || '').trim();
	return models.includes(selected) ? selected : models[0];
}

function normalizedBaseUrl(value) {
	return String(value || '').trim().replace(/\/+$/, '').replace(/\/(?:chat\/completions|responses)$/i, '').replace(/\/+$/, '');
}

function isCcbProvider(provider) {
	if (!isObject(provider)) return false;
	if (provider.ccbManaged === true) return true;
	let host = '';
	try { host = new URL(normalizedBaseUrl(provider.baseUrl)).hostname.toLowerCase(); } catch {}
	return host === 'code.btluo.com' && String(provider.apiKey || '').startsWith('sk-ccb-');
}

function resolveConfigFile(client, detected) {
	if (client && client.easyclawConfigFile) return client.easyclawConfigFile;
	const candidates = [path.join(os.homedir(), client?.homeDir || '.easyclaw', 'easyclaw.json')];
	const details = detected?.details || {};
	const exe = details.versionedExePath
		|| details.customResolvedExe
		|| details.exePath
		|| (details.apps || []).find((app) => app?.exe)?.exe;
	if (exe) candidates.push(path.join(path.dirname(exe), 'resources', 'cfmind', 'data', 'config', 'easyclaw.json'));
	return candidates.find((file) => fs.existsSync(file)) || candidates[0];
}

function parseConfig(text) {
	let config;
	try { config = JSON.parse(text); } catch { throw new Error('EasyClaw 配置不是有效 JSON，未修改任何数据'); }
	if (!isObject(config)) throw new Error('EasyClaw 配置格式不受支持，未修改任何数据');
	if (config.models !== undefined && !isObject(config.models)
		|| config.models?.providers !== undefined && !isObject(config.models.providers)
		|| config.agents !== undefined && !isObject(config.agents)
		|| config.agents?.defaults !== undefined && !isObject(config.agents.defaults)
		|| config.agents?.defaults?.models !== undefined && !isObject(config.agents.defaults.models)
		|| config.agents?.defaults?.model !== undefined && !isObject(config.agents.defaults.model)) {
		throw new Error('EasyClaw 模型或 Agent 配置格式不受支持，未修改任何数据');
	}
	return config;
}

function readConfig(file) {
	return parseConfig(fs.readFileSync(file, 'utf8'));
}

function temporaryFile(file) {
	return `${file}.ccb-tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function atomicWrite(file, content) {
	const temporary = temporaryFile(file);
	try {
		fs.writeFileSync(temporary, content, { encoding: 'utf8', flag: 'wx' });
		fs.renameSync(temporary, file);
	} catch (error) {
		try { fs.rmSync(temporary, { force: true }); } catch {}
		throw error;
	}
}

function backupOnce(file, log) {
	const backup = `${file}.ccb.bak`;
	if (fs.existsSync(backup)) return;
	const temporary = temporaryFile(backup);
	try {
		fs.copyFileSync(file, temporary, fs.constants.COPYFILE_EXCL);
		fs.renameSync(temporary, backup);
		log('已备份 EasyClaw 原始配置');
	} catch (error) {
		try { fs.rmSync(temporary, { force: true }); } catch {}
		throw error;
	}
}

function buildProvider(existing, cfg, models) {
	const previous = new Map((Array.isArray(existing.models) ? existing.models : [])
		.filter((model) => isObject(model) && typeof model.id === 'string')
		.map((model) => [model.id, model]));
	return {
		...existing,
		baseUrl: normalizedBaseUrl(cfg.apiBase),
		apiKey: cfg.apiKey,
		models: models.map((id) => {
			const old = previous.get(id) || {};
			return {
				api: 'openai-completions',
				reasoning: false,
				input: ['text'],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200000,
				maxTokens: 50000,
				compat: { supportsDeveloperRole: false, supportsStore: false },
				...old,
				id,
				name: old.name || id,
				api: 'openai-completions',
			};
		}),
	};
}

function buildConfig(original, cfg, models, selected) {
	if (Object.hasOwn(original.models?.providers || {}, PROVIDER)
		&& !isCcbProvider(original.models.providers[PROVIDER])) {
		throw new Error('EasyClaw 已存在非 CCB 管理的 ccb 供应商，请先手动重命名或移除');
	}
	const next = structuredClone(original);
	const modelsConfig = { ...(next.models || {}) };
	const providers = { ...(modelsConfig.providers || {}) };
	providers[PROVIDER] = buildProvider(providers[PROVIDER] || {}, cfg, models);
	modelsConfig.providers = providers;
	next.models = modelsConfig;

	const agents = { ...(next.agents || {}) };
	const defaults = { ...(agents.defaults || {}) };
	const registrations = { ...(defaults.models || {}) };
	const retained = new Set(models.map((id) => `${MODEL_PREFIX}${id}`));
	for (const key of Object.keys(registrations)) {
		if (key.startsWith(MODEL_PREFIX) && !retained.has(key)) delete registrations[key];
	}
	for (const id of models) {
		const key = `${MODEL_PREFIX}${id}`;
		const old = registrations[key];
		if (old !== undefined && !isObject(old)) throw new Error(`EasyClaw 模型注册 ${key} 格式不受支持，未修改任何数据`);
		registrations[key] = { ...(old || {}), alias: old?.alias || id };
	}
	defaults.models = registrations;
	defaults.model = { ...(defaults.model || {}), primary: `${MODEL_PREFIX}${selected}`, selectionMode: 'explicit' };
	agents.defaults = defaults;
	next.agents = agents;
	return next;
}

function verifyConfig(file, original, cfg, models, selected) {
	const saved = readConfig(file);
	const provider = saved.models?.providers?.[PROVIDER];
	if (!provider || provider.baseUrl !== normalizedBaseUrl(cfg.apiBase) || provider.apiKey !== cfg.apiKey
		|| JSON.stringify(provider.models?.map((model) => model.id)) !== JSON.stringify(models)
		|| provider.models.some((model) => model.api !== 'openai-completions')) {
		throw new Error('EasyClaw 写入后供应商校验失败，本轮改动已恢复');
	}
	const defaults = saved.agents?.defaults;
	if (defaults?.model?.primary !== `${MODEL_PREFIX}${selected}` || defaults.model.selectionMode !== 'explicit'
		|| models.some((id) => !isObject(defaults.models?.[`${MODEL_PREFIX}${id}`]))) {
		throw new Error('EasyClaw 写入后模型注册校验失败，本轮改动已恢复');
	}
	if (JSON.stringify(saved.models?.providers?.easyclaw) !== JSON.stringify(original.models?.providers?.easyclaw)) {
		throw new Error('EasyClaw 原有供应商校验失败，本轮改动已恢复');
	}
}

function restoreBytes(file, original) {
	let current;
	try { current = fs.readFileSync(file); } catch (error) {
		if (error.code !== 'ENOENT') throw error;
	}
	if (!current || !current.equals(original)) atomicWrite(file, original);
}

async function writeEasyClaw(cfg, log, client, detected) {
	const models = normalizedModels(cfg);
	const selected = defaultModel(cfg, models);
	if (!selected) throw new Error('请至少选择一个模型');
	if (!normalizedBaseUrl(cfg.apiBase)) throw new Error('缺少服务地址');
	if (!cfg.apiKey) throw new Error('缺少 API Key');
	const file = resolveConfigFile(client, detected);
	if (!fs.existsSync(file)) throw new Error('未找到 EasyClaw 核心配置，请先启动并完成一次初始化');
	const originalBytes = fs.readFileSync(file);
	const original = parseConfig(originalBytes.toString('utf8'));
	const next = buildConfig(original, cfg, models, selected);
	backupOnce(file, log);
	try {
		atomicWrite(file, `${JSON.stringify(next, null, 2)}\n`);
		verifyConfig(file, original, cfg, models, selected);
	} catch (error) {
		try { restoreBytes(file, originalBytes); } catch (restoreError) {
			throw new Error(`${error.message}；恢复本轮写入前配置失败：${restoreError.message}`);
		}
		throw error;
	}
	log(`已写入 CCB 供应商和 ${models.length} 个模型，默认模型为 ${selected}；原有供应商与 Agent 设置保持不变`);
	return { ok: true, defaultModel: selected, configFile: file };
}

function removeEmptyContainers(next, original) {
	if (!original.agents?.defaults?.models && isObject(next.agents?.defaults?.models)
		&& !Object.keys(next.agents.defaults.models).length) delete next.agents.defaults.models;
	if (!original.agents?.defaults?.model && isObject(next.agents?.defaults?.model)
		&& !Object.keys(next.agents.defaults.model).length) delete next.agents.defaults.model;
	if (!original.agents?.defaults && isObject(next.agents?.defaults)
		&& !Object.keys(next.agents.defaults).length) delete next.agents.defaults;
	if (!original.agents && isObject(next.agents) && !Object.keys(next.agents).length) delete next.agents;
	if (!original.models?.providers && isObject(next.models?.providers)
		&& !Object.keys(next.models.providers).length) delete next.models.providers;
	if (!original.models && isObject(next.models) && !Object.keys(next.models).length) delete next.models;
}

async function rollbackEasyClaw(log, client, detected) {
	const file = resolveConfigFile(client, detected);
	const backup = `${file}.ccb.bak`;
	if (!fs.existsSync(backup)) {
		log('没有找到需要回滚的 EasyClaw 配置备份。');
		return { ok: true };
	}
	if (!fs.existsSync(file)) throw new Error('未找到 EasyClaw 当前核心配置');
	const currentBytes = fs.readFileSync(file);
	const current = parseConfig(currentBytes.toString('utf8'));
	const original = readConfig(backup);
	if (!isCcbProvider(current.models?.providers?.[PROVIDER])) {
		log('EasyClaw 中没有需要回滚的 CCB 配置。');
		return { ok: true };
	}

	const next = structuredClone(current);
	const providers = { ...(next.models?.providers || {}) };
	const originalProviders = original.models?.providers || {};
	if (Object.hasOwn(originalProviders, PROVIDER)) providers[PROVIDER] = structuredClone(originalProviders[PROVIDER]);
	else delete providers[PROVIDER];
	if (next.models) next.models.providers = providers;

	const defaults = next.agents?.defaults;
	if (defaults) {
		const registrations = { ...(defaults.models || {}) };
		const originalRegistrations = original.agents?.defaults?.models || {};
		const keys = new Set([...Object.keys(registrations), ...Object.keys(originalRegistrations)]);
		for (const key of keys) {
			if (!key.startsWith(MODEL_PREFIX)) continue;
			if (Object.hasOwn(originalRegistrations, key)) registrations[key] = structuredClone(originalRegistrations[key]);
			else delete registrations[key];
		}
		defaults.models = registrations;
		if (defaults.model?.primary?.startsWith(MODEL_PREFIX)) {
			const originalModel = original.agents?.defaults?.model;
			if (originalModel?.primary === undefined) delete defaults.model.primary;
			else defaults.model.primary = originalModel.primary;
			if (originalModel?.selectionMode === undefined) delete defaults.model.selectionMode;
			else defaults.model.selectionMode = originalModel.selectionMode;
		}
	}
	removeEmptyContainers(next, original);
	try {
		atomicWrite(file, `${JSON.stringify(next, null, 2)}\n`);
	} catch (error) {
		try { restoreBytes(file, currentBytes); } catch {}
		throw error;
	}
	log('已回滚 EasyClaw 的 CCB 供应商、模型注册和默认模型；其他现有配置保持不变。');
	return { ok: true };
}

module.exports = {
	writeEasyClaw,
	rollbackEasyClaw,
	buildProvider,
	buildConfig,
	isCcbProvider,
	normalizedBaseUrl,
	resolveConfigFile,
};
