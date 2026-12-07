'use strict';

const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { APPDATA } = require('./clients');

const CUSTOM_PROVIDER_KEYS = Array.from({ length: 30 }, (_, index) => `custom_${index}`);
const CUSTOM_PROVIDER_PATTERN = /^custom_(?:[0-9]|[12][0-9])$/;

function isObject(value) {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizedModels(cfg) {
	return [...new Set((cfg.models || []).map((id) => String(id || '').trim()).filter(Boolean))];
}

function defaultModel(cfg, models) {
	return models.includes(cfg.defaultModel) ? cfg.defaultModel : models[0];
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
	if (marked.length > 1) throw new Error('检测到多个 CCB 供应商，请先在 LobsterAI 中清理重复项');
	if (marked.length === 1) return marked[0];
	const matches = CUSTOM_PROVIDER_KEYS.filter((key) => isCcbProvider(key, providers[key]));
	if (matches.length > 1) throw new Error('检测到多个 CCB 供应商，请先在 LobsterAI 中清理重复项');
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
	if (client && client.lobsteraiDbFile) return client.lobsteraiDbFile;
	const appDir = client && client.appDirs && client.appDirs[0] || 'LobsterAI';
	return path.join(APPDATA, appDir, 'lobsterai.sqlite');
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
		log('已备份 LobsterAI 配置数据库');
		return backup;
	} catch (error) {
		for (const suffix of ['', '-wal', '-shm']) fs.rmSync(temporary + suffix, { force: true });
		throw error;
	}
}

function readConfig(db) {
	const row = db.prepare("SELECT value FROM kv WHERE key = 'app_config'").get();
	if (!row) throw new Error('未找到 LobsterAI 应用配置，请先启动并完成一次初始化');
	let config;
	try {
		config = JSON.parse(row.value);
	} catch {
		throw new Error('LobsterAI 应用配置解析失败，未修改任何数据');
	}
	if (!isObject(config)) throw new Error('LobsterAI 应用配置格式不受支持，未修改任何数据');
	if (config.providers !== undefined && !isObject(config.providers)) {
		throw new Error('LobsterAI 供应商配置格式不受支持，未修改任何数据');
	}
	if (config.model !== undefined && !isObject(config.model)) {
		throw new Error('LobsterAI 默认模型配置格式不受支持，未修改任何数据');
	}
	return config;
}

function readMainAgent(db) {
	return db.prepare("SELECT model, model_selection_mode, thinking_level FROM agents WHERE id = 'main'").get();
}

function readMainPresetPreferences(db) {
	const preferences = new Map();
	for (const row of db.prepare("SELECT key, value FROM kv WHERE key LIKE 'chat_model_presets:%'").all()) {
		let value;
		try { value = JSON.parse(row.value); } catch { continue; }
		if (isObject(value) && Object.hasOwn(value, 'main')) preferences.set(row.key, value);
	}
	return preferences;
}

function updatePresetPreference(db, key, value, now) {
	const result = db.prepare('UPDATE kv SET value = ?, updated_at = ? WHERE key = ?')
		.run(JSON.stringify(value), now, key);
	if (result.changes !== 1) throw new Error('LobsterAI 主 Agent 模型预设更新失败，本轮改动已恢复');
}

function clearMainPresetPreferences(db, now) {
	const original = readMainPresetPreferences(db);
	for (const [key, value] of original) {
		const next = { ...value };
		delete next.main;
		updatePresetPreference(db, key, next, now);
	}
	return original;
}

function updateConfig(db, config, now) {
	db.prepare(`INSERT INTO kv (key, value, updated_at) VALUES ('app_config', ?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
		.run(JSON.stringify(config), now);
}

function updateMainAgent(db, model, now) {
	const result = db.prepare("UPDATE agents SET model = ?, model_selection_mode = 'explicit', thinking_level = '', updated_at = ? WHERE id = 'main'")
		.run(model, now);
	if (result.changes !== 1) throw new Error('未找到 LobsterAI 主 Agent，请先启动并完成一次初始化');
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

async function writeLobsterAi(cfg, log, client) {
	const models = normalizedModels(cfg);
	const selected = defaultModel(cfg, models);
	if (!selected) throw new Error('请至少选择一个模型');
	const baseUrl = normalizedBaseUrl(cfg.apiBase);
	if (!baseUrl) throw new Error('缺少服务地址');
	const file = resolveDbFile(client);
	if (!fs.existsSync(file)) throw new Error('未找到 LobsterAI 配置数据库，请先启动并完成一次初始化');
	backupOnce(file, log);
	const db = openDatabase(file);
	try {
		const result = transaction(db, () => {
			const config = readConfig(db);
			const providers = { ...(config.providers || {}) };
			const providerKey = findProviderKey(providers);
			if (!providerKey) throw new Error('LobsterAI 的 30 个自定义供应商位置均已占用，请先删除一个不需要的自定义供应商');
			if (!readMainAgent(db)) throw new Error('未找到 LobsterAI 主 Agent，请先启动并完成一次初始化');
			providers[providerKey] = buildProvider(providers[providerKey] || {}, { ...cfg, models, apiBase: baseUrl });
			config.providers = providers;
			config.model = { ...(config.model || {}), defaultModel: selected, defaultModelProvider: providerKey };
			const now = Date.now();
			const modelRef = `${providerKey}/${selected}`;
			updateConfig(db, config, now);
			updateMainAgent(db, modelRef, now);
			const clearedPresetPreferences = clearMainPresetPreferences(db, now);
			const saved = readConfig(db);
			const savedAgent = readMainAgent(db);
			const savedPresetPreferences = readMainPresetPreferences(db);
			if (!saved.providers[providerKey]?.enabled
				|| saved.providers[providerKey].baseUrl !== baseUrl
				|| saved.model.defaultModel !== selected
				|| saved.model.defaultModelProvider !== providerKey
				|| savedAgent?.model !== modelRef
				|| [...clearedPresetPreferences.keys()].some((key) => savedPresetPreferences.has(key))) {
				throw new Error('LobsterAI 写入后校验失败，本轮改动已恢复');
			}
			return { providerKey, modelRef };
		});
		log(`已写入 CCB 供应商和 ${models.length} 个模型，主 Agent 默认模型为 ${selected}`);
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

function restoreMainPresetPreferences(db, original, now) {
	const currentWithMain = readMainPresetPreferences(db);
	for (const [key, originalValue] of original) {
		if (currentWithMain.has(key)) continue;
		const row = db.prepare('SELECT value FROM kv WHERE key = ?').get(key);
		if (!row) continue;
		let currentValue;
		try { currentValue = JSON.parse(row.value); } catch { continue; }
		if (!isObject(currentValue)) continue;
		updatePresetPreference(db, key, { ...currentValue, main: originalValue.main }, now);
	}
}

async function rollbackLobsterAi(log, client) {
	const file = resolveDbFile(client);
	const backup = file + '.ccb.bak';
	if (!fs.existsSync(backup)) {
		log('没有找到需要回滚的 LobsterAI 配置备份。');
		return { ok: true };
	}
	if (!fs.existsSync(file)) throw new Error('未找到 LobsterAI 当前配置数据库');
	const originalDb = openDatabase(backup, true);
	let originalConfig;
	let originalAgent;
	let originalPresetPreferences;
	try {
		originalConfig = readConfig(originalDb);
		originalAgent = readMainAgent(originalDb);
		originalPresetPreferences = readMainPresetPreferences(originalDb);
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
			const currentAgent = readMainAgent(db);
			const ownsDefault = [...keys].some((key) => model.defaultModelProvider === key);
			const ownsAgent = [...keys].some((key) => String(currentAgent?.model || '').startsWith(`${key}/`));
			if (ownsDefault) restoreDefaultFields(model, originalConfig.model);
			if (!Object.keys(providers).length && !originalConfig.providers) delete current.providers;
			else current.providers = providers;
			current.model = model;
			const now = Date.now();
			if (ownsDefault || keys.size) updateConfig(db, current, now);
			if (ownsAgent && originalAgent) {
				db.prepare('UPDATE agents SET model = ?, model_selection_mode = ?, thinking_level = ?, updated_at = ? WHERE id = ?')
					.run(originalAgent.model, originalAgent.model_selection_mode, originalAgent.thinking_level, now, 'main');
				restoreMainPresetPreferences(db, originalPresetPreferences, now);
			}
			return { ownsDefault, ownsAgent, count: keys.size };
		});
		if (!changed.count && !changed.ownsDefault && !changed.ownsAgent) log('LobsterAI 中没有需要回滚的 CCB 配置。');
		else log('已回滚 LobsterAI 的 CCB 供应商、默认模型和主 Agent 选择；其他现有数据保持不变。');
		return { ok: true };
	} finally {
		db.close();
	}
}

module.exports = {
	writeLobsterAi,
	rollbackLobsterAi,
	buildProvider,
	findProviderKey,
	normalizedBaseUrl,
	resolveDbFile,
};
