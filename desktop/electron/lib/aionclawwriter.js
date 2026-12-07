'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { APPDATA } = require('./clients');

const CUSTOM_PROVIDER_KEYS = Array.from({ length: 10 }, (_, index) => `custom_${index}`);
const CUSTOM_PROVIDER_PATTERN = /^custom_[0-9]$/;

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

function isCcbProvider(key, provider) {
	if (!CUSTOM_PROVIDER_PATTERN.test(key) || !isObject(provider)) return false;
	if (provider.ccbManaged === true) return true;
	return provider.displayName === 'CCB'
		&& (String(provider.apiKey || '').startsWith('sk-ccb-') || normalizedBaseUrl(provider.baseUrl).includes('code.btluo.com'));
}

function findExistingProviderKey(providers) {
	const marked = CUSTOM_PROVIDER_KEYS.filter((key) => providers[key]?.ccbManaged === true);
	if (marked.length > 1) throw new Error('检测到多个 CCB 供应商，请先在 AionClaw 中清理重复项');
	if (marked.length === 1) return marked[0];
	const matches = CUSTOM_PROVIDER_KEYS.filter((key) => isCcbProvider(key, providers[key]));
	if (matches.length > 1) throw new Error('检测到多个 CCB 供应商，请先在 AionClaw 中清理重复项');
	return matches[0] || '';
}

function findProviderKey(providers) {
	return findExistingProviderKey(providers)
		|| CUSTOM_PROVIDER_KEYS.find((key) => !Object.hasOwn(providers, key))
		|| '';
}

function buildProvider(existing, cfg) {
	const models = normalizedModels(cfg);
	if (!models.length) throw new Error('请至少选择一个模型');
	const previous = new Map((Array.isArray(existing.models) ? existing.models : [])
		.filter((model) => isObject(model) && typeof model.id === 'string')
		.map((model) => [model.id, model]));
	return {
		...existing,
		enabled: true,
		displayName: 'CCB',
		apiKey: cfg.apiKey,
		baseUrl: normalizedBaseUrl(cfg.apiBase),
		apiFormat: 'openai',
		openaiApiMode: 'chat-completions',
		authType: 'apikey',
		ccbManaged: true,
		models: models.map((id) => ({
			...(previous.get(id) || {}),
			id,
			name: id,
			supportsImage: previous.get(id)?.supportsImage ?? false,
			supportsThinking: previous.get(id)?.supportsThinking ?? false,
		})),
	};
}

function resolveDbFile(client) {
	if (client && client.aionclawDbFile) return client.aionclawDbFile;
	const appDir = client && client.appDirs && client.appDirs[0] || 'AionClaw';
	return path.join(APPDATA, appDir, 'aionclaw.sqlite');
}

function openDatabase(file, readOnly = false) {
	const db = new DatabaseSync(file, { readOnly });
	if (!readOnly) db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
	return db;
}

function copyIfExists(source, target) {
	if (fs.existsSync(source)) fs.copyFileSync(source, target);
}

function backupOnce(file, log) {
	const backup = file + '.ccb.bak';
	if (fs.existsSync(backup)) return backup;
	const temporary = backup + '.tmp';
	try {
		for (const suffix of ['-wal', '-shm']) copyIfExists(file + suffix, temporary + suffix);
		fs.copyFileSync(file, temporary);
		for (const suffix of ['-wal', '-shm']) {
			fs.rmSync(backup + suffix, { force: true });
			if (fs.existsSync(temporary + suffix)) fs.renameSync(temporary + suffix, backup + suffix);
		}
		fs.renameSync(temporary, backup);
		log('已备份 AionClaw 配置数据库');
		return backup;
	} catch (error) {
		for (const suffix of ['', '-wal', '-shm']) fs.rmSync(temporary + suffix, { force: true });
		throw error;
	}
}

function readConfig(db) {
	const row = db.prepare("SELECT value FROM kv WHERE key = 'app_config'").get();
	if (!row) throw new Error('未找到 AionClaw 应用配置，请先启动并完成一次初始化');
	let config;
	try {
		config = JSON.parse(row.value);
	} catch {
		throw new Error('AionClaw 应用配置解析失败，未修改任何数据');
	}
	if (!isObject(config)) throw new Error('AionClaw 应用配置格式不受支持，未修改任何数据');
	if (config.providers !== undefined && !isObject(config.providers)) {
		throw new Error('AionClaw 供应商配置格式不受支持，未修改任何数据');
	}
	if (config.model !== undefined && !isObject(config.model)) {
		throw new Error('AionClaw 默认模型配置格式不受支持，未修改任何数据');
	}
	return config;
}

function updateConfig(db, config, now) {
	db.prepare(`INSERT INTO kv (key, value, updated_at) VALUES ('app_config', ?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
		.run(JSON.stringify(config), now);
}

function readAgentModels(db) {
	return new Map(db.prepare('SELECT id, model FROM agents').all().map((row) => [row.id, row.model]));
}

function transaction(db, operation) {
	let active = false;
	try {
		db.exec('BEGIN IMMEDIATE');
		active = true;
		const result = operation();
		db.exec('COMMIT');
		active = false;
		return result;
	} catch (error) {
		if (active) {
			try { db.exec('ROLLBACK'); } catch {}
		}
		throw error;
	}
}

async function writeAionClaw(cfg, log, client) {
	const models = normalizedModels(cfg);
	const selected = defaultModel(cfg, models);
	if (!selected) throw new Error('请至少选择一个模型');
	const baseUrl = normalizedBaseUrl(cfg.apiBase);
	if (!baseUrl) throw new Error('缺少服务地址');
	const file = resolveDbFile(client);
	if (!fs.existsSync(file)) throw new Error('未找到 AionClaw 配置数据库，请先启动并完成一次初始化');
	backupOnce(file, log);
	const db = openDatabase(file);
	try {
		const result = transaction(db, () => {
			const config = readConfig(db);
			const providers = { ...(config.providers || {}) };
			const providerKey = findProviderKey(providers);
			if (!providerKey) throw new Error('AionClaw 的 10 个自定义供应商位置均已占用，请先删除一个不需要的自定义供应商');
			providers[providerKey] = buildProvider(providers[providerKey] || {}, { ...cfg, models, apiBase: baseUrl });
			config.providers = providers;
			config.model = { ...(config.model || {}), defaultModel: selected, defaultModelProvider: providerKey };
			updateConfig(db, config, Date.now());
			const saved = readConfig(db);
			const savedProvider = saved.providers[providerKey];
			if (!savedProvider?.enabled
				|| savedProvider.baseUrl !== baseUrl
				|| savedProvider.apiKey !== cfg.apiKey
				|| savedProvider.apiFormat !== 'openai'
				|| savedProvider.openaiApiMode !== 'chat-completions'
				|| JSON.stringify(savedProvider.models.map((model) => model.id)) !== JSON.stringify(models)
				|| saved.model.defaultModel !== selected
				|| saved.model.defaultModelProvider !== providerKey) {
				throw new Error('AionClaw 写入后校验失败，本轮改动已恢复');
			}
			return { providerKey };
		});
		log(`已写入 CCB 供应商和 ${models.length} 个模型，全局默认模型为 ${selected}；未直接修改 Agent 或会话`);
		return { ok: true, defaultModel: selected, providerKey: result.providerKey };
	} finally {
		db.close();
	}
}

function restoreDefaultFields(model, originalModel) {
	for (const key of ['defaultModel', 'defaultModelProvider']) {
		if (originalModel && Object.hasOwn(originalModel, key)) model[key] = originalModel[key];
		else delete model[key];
	}
}

async function rollbackAionClaw(log, client) {
	const file = resolveDbFile(client);
	const backup = file + '.ccb.bak';
	if (!fs.existsSync(backup)) {
		log('没有找到需要回滚的 AionClaw 配置备份。');
		return { ok: true };
	}
	if (!fs.existsSync(file)) throw new Error('未找到 AionClaw 当前配置数据库');
	const originalDb = openDatabase(backup, true);
	let originalConfig;
	let originalAgents;
	try {
		originalConfig = readConfig(originalDb);
		originalAgents = readAgentModels(originalDb);
	} finally {
		originalDb.close();
	}
	const db = openDatabase(file);
	try {
		const changed = transaction(db, () => {
			const current = readConfig(db);
			const providers = { ...(current.providers || {}) };
			const managedKey = findExistingProviderKey(providers);
			const originalProviders = originalConfig.providers || {};
			const keys = new Set([managedKey, findExistingProviderKey(originalProviders)]);
			keys.delete('');
			for (const key of keys) {
				if (Object.hasOwn(originalProviders, key)) providers[key] = originalProviders[key];
				else delete providers[key];
			}
			const model = { ...(current.model || {}) };
			const ownsDefault = [...keys].some((key) => model.defaultModelProvider === key);
			if (ownsDefault) restoreDefaultFields(model, originalConfig.model);
			if (!Object.keys(providers).length && !originalConfig.providers) delete current.providers;
			else current.providers = providers;
			current.model = model;
			const now = Date.now();
			if (ownsDefault || keys.size) updateConfig(db, current, now);
			const currentAgents = readAgentModels(db);
			let restoredAgents = 0;
			for (const [id, originalModel] of originalAgents) {
				const currentModel = String(currentAgents.get(id) || '');
				if (!currentAgents.has(id) || ![...keys].some((key) => currentModel.startsWith(`${key}/`))) continue;
				const result = db.prepare('UPDATE agents SET model = ?, updated_at = ? WHERE id = ?')
					.run(originalModel, now, id);
				if (result.changes !== 1) throw new Error('AionClaw Agent 模型回滚失败，本轮改动已恢复');
				restoredAgents += 1;
			}
			return { ownsDefault, restoredAgents, count: keys.size };
		});
		if (!changed.count && !changed.ownsDefault && !changed.restoredAgents) log('AionClaw 中没有需要回滚的 CCB 配置。');
		else log('已回滚 AionClaw 的 CCB 供应商和默认模型；其他现有数据保持不变。');
		return { ok: true };
	} finally {
		db.close();
	}
}

module.exports = {
	writeAionClaw,
	rollbackAionClaw,
	buildProvider,
	findProviderKey,
	normalizedBaseUrl,
	resolveDbFile,
};
