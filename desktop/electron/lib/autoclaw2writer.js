'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createHash, randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { APPDATA } = require('./clients');
const { buildScriptArgs } = require('./script-dispatch');

const PROTOCOL = 'openai-completions';
const ROUTE_PROVIDER = 'custom-compatible';
const CONTEXT_WINDOW = 128000;
const MAX_TOKENS = 32768;
let safeStorageAdapter = null;

function setSafeStorage(adapter) {
	safeStorageAdapter = adapter || null;
}

function runProfileHelper(userData, operations) {
	const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-autoclaw2-crypto-'));
	return (async () => {
		fs.copyFileSync(path.join(userData, 'Local State'), path.join(profile, 'Local State'));
		const script = path.join(__dirname, 'kimi-secret-helper.js');
		const electron = require('electron');
		const packaged = !!(electron.app && electron.app.isPackaged);
		const args = buildScriptArgs(packaged, script, profile);
		const env = { ...process.env };
		delete env.ELECTRON_RUN_AS_NODE;
		return await new Promise((resolve, reject) => {
			let settled = false;
			let requestSent = false;
			let response = null;
			const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true });
			const done = (error, value) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				if (error) reject(error);
				else resolve(value);
			};
			const timer = setTimeout(() => {
				try { child.kill(); } catch {}
				done(new Error('AutoClaw2 安全存储助手超时'));
			}, 20000);
			child.on('message', (message) => {
				if (message && message.ready && !requestSent) {
					requestSent = true;
					child.send({ operations }, (error) => {
						if (error) {
							try { child.kill(); } catch {}
							done(error);
						}
					});
				} else if (message && typeof message.ok === 'boolean') {
					response = message;
				}
			});
			child.on('error', (error) => done(error));
			child.on('close', (code) => {
				if (!response) return done(new Error(`AutoClaw2 安全存储助手退出码 ${code}`));
				if (!response.ok) return done(new Error(response.error || 'AutoClaw2 安全存储助手执行失败'));
				if (code !== 0) return done(new Error(`AutoClaw2 安全存储助手退出码 ${code}`));
				done(null, response.results);
			});
		});
	})().finally(() => {
		try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
	});
}

async function decryptCredentials(paths, encrypted) {
	if (safeStorageAdapter) {
		if (!safeStorageAdapter.isEncryptionAvailable()) throw new Error('AutoClaw2 安全存储当前不可用');
		return safeStorageAdapter.decryptString(encrypted);
	}
	const results = await runProfileHelper(paths.userData, [{ op: 'decrypt', data: encrypted.toString('base64') }]);
	if (!Array.isArray(results) || results.length !== 1 || !results[0] || typeof results[0].value !== 'string') {
		throw new Error('AutoClaw2 安全存储助手返回数量不匹配');
	}
	return results[0].value;
}

async function encryptCredentials(paths, plaintext) {
	if (safeStorageAdapter) {
		if (!safeStorageAdapter.isEncryptionAvailable()) throw new Error('AutoClaw2 安全存储当前不可用');
		return safeStorageAdapter.encryptString(plaintext);
	}
	const results = await runProfileHelper(paths.userData, [{ op: 'encrypt', data: plaintext }]);
	if (!Array.isArray(results) || results.length !== 1 || !results[0] || typeof results[0].value !== 'string') {
		throw new Error('AutoClaw2 安全存储助手返回数量不匹配');
	}
	return Buffer.from(results[0].value, 'base64');
}

function resolvePaths(client) {
	const appDir = client && client.appDirs && client.appDirs[0] || 'AutoClaw-official';
	const userData = path.join(APPDATA, appDir);
	const pointerFile = path.join(userData, 'device', 'active-product-account.json');
	if (!fs.existsSync(pointerFile)) throw new Error('未找到 AutoClaw2 活动账户，请先登录并启动一次客户端');
	let pointer;
	try {
		pointer = JSON.parse(fs.readFileSync(pointerFile, 'utf8'));
	} catch {
		throw new Error('AutoClaw2 活动账户指针无法解析');
	}
	if (pointer.schemaVersion !== 1 || !/^[0-9a-f]{64}$/.test(pointer.accountKey || '')) {
		throw new Error('AutoClaw2 活动账户指针格式不受支持');
	}
	const runtimeDir = path.join(userData, 'accounts', pointer.accountKey, 'runtime');
	const paths = {
		userData,
		dbFile: path.join(runtimeDir, 'runtime.sqlite'),
		credentialsFile: path.join(runtimeDir, 'credentials.enc'),
	};
	if (!fs.existsSync(paths.dbFile)) throw new Error('未找到 AutoClaw2 模型数据库，请先启动一次客户端');
	if (!fs.existsSync(path.join(userData, 'Local State'))) throw new Error('未找到 AutoClaw2 安全存储配置');
	return paths;
}

function openDatabase(file) {
	const db = new DatabaseSync(file);
	db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
	return db;
}

function readState(paths) {
	const db = openDatabase(paths.dbFile);
	try {
		const principals = db.prepare('SELECT principal_id FROM identity_personal_principals ORDER BY created_at').all();
		if (principals.length !== 1) throw new Error('无法确定 AutoClaw2 当前账户身份');
		const ownerId = principals[0].principal_id;
		const rows = db.prepare(`SELECT connection_id, owner_id, provider, model, kind, protocol, base_url,
			route_revision, test_status, active, connection_revision, credential_version,
			pending_provider, pending_model, pending_connection_revision, pending_credential_version,
			pending_base_url, pending_protocol, pending_route_revision, pending_supports_images,
			test_attempt_id, test_intent, diagnostic_code, supports_images, supports_reasoning,
			context_window, max_tokens, reasoning_levels_json, created_at, updated_at
			FROM model_connections WHERE owner_id = ?`).all(ownerId);
		return { ownerId, rows };
	} finally {
		db.close();
	}
}

function copyIfExists(source, target) {
	if (fs.existsSync(source)) fs.copyFileSync(source, target);
}

function backupOnce(paths, log) {
	const dbBackup = paths.dbFile + '.ccb.bak';
	if (!fs.existsSync(dbBackup)) {
		fs.copyFileSync(paths.dbFile, dbBackup);
		for (const suffix of ['-wal', '-shm']) {
			copyIfExists(paths.dbFile + suffix, dbBackup + suffix);
			if (!fs.existsSync(paths.dbFile + suffix)) fs.rmSync(dbBackup + suffix, { force: true });
		}
		log('已备份 AutoClaw2 模型数据库');
	}
	const credentialBackup = paths.credentialsFile + '.ccb.bak';
	const absentMarker = paths.credentialsFile + '.ccb.bak.absent';
	if (!fs.existsSync(credentialBackup) && !fs.existsSync(absentMarker)) {
		if (fs.existsSync(paths.credentialsFile)) {
			fs.copyFileSync(paths.credentialsFile, credentialBackup);
		} else {
			fs.writeFileSync(absentMarker, '');
		}
		log('已备份 AutoClaw2 加密凭据');
	}
}

function snapshotCurrent(paths) {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-autoclaw2-restore-'));
	copyIfExists(paths.dbFile, path.join(directory, 'runtime.sqlite'));
	for (const suffix of ['-wal', '-shm']) {
		copyIfExists(paths.dbFile + suffix, path.join(directory, 'runtime.sqlite' + suffix));
	}
	return {
		directory,
		credentials: fs.existsSync(paths.credentialsFile) ? fs.readFileSync(paths.credentialsFile) : null,
	};
}

function restoreSnapshot(paths, snapshot) {
	for (const suffix of ['', '-wal', '-shm']) {
		fs.rmSync(paths.dbFile + suffix, { force: true });
		copyIfExists(path.join(snapshot.directory, 'runtime.sqlite' + suffix), paths.dbFile + suffix);
	}
	if (snapshot.credentials === null) fs.rmSync(paths.credentialsFile, { force: true });
	else fs.writeFileSync(paths.credentialsFile, snapshot.credentials);
}

function restoreDatabase(file) {
	const backup = file + '.ccb.bak';
	if (!fs.existsSync(backup)) throw new Error('未找到 AutoClaw2 数据库备份');
	for (const suffix of ['', '-wal', '-shm']) {
		fs.rmSync(file + suffix, { force: true });
		copyIfExists(backup + suffix, file + suffix);
	}
}

function writeBinaryAtomic(file, data) {
	const temporary = file + '.ccb-tmp';
	fs.writeFileSync(temporary, data, { mode: 0o600 });
	try {
		fs.renameSync(temporary, file);
	} catch (error) {
		fs.rmSync(temporary, { force: true });
		throw error;
	}
}

function stableUuid(value) {
	const hash = createHash('sha256').update(value).digest();
	hash[6] = (hash[6] & 0x0f) | 0x40;
	hash[8] = (hash[8] & 0x3f) | 0x80;
	const hex = hash.subarray(0, 16).toString('hex');
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function connectionIdFor(ownerId, model) {
	return stableUuid(`ccb:autoclaw2:connection:${ownerId}:${model}`);
}

function routeRevision(model, baseUrl, credentialVersion) {
	const digest = createHash('sha256').update(JSON.stringify([
		ROUTE_PROVIDER, model, baseUrl, PROTOCOL, credentialVersion,
	])).digest('hex');
	return `${ROUTE_PROVIDER}:${digest}`;
}

function credentialKey(ownerId, connectionId, version) {
	return JSON.stringify([ownerId, connectionId, version]);
}

function normalizedModels(cfg) {
	return [...new Set((cfg.models || []).map((model) => String(model || '').trim()).filter(Boolean))];
}

function planChanges(state, credentials, cfg) {
	const models = normalizedModels(cfg);
	if (!models.length) throw new Error('请至少选择一个模型');
	const defaultModel = models.includes(cfg.defaultModel) ? cfg.defaultModel : models[0];
	const baseUrl = String(cfg.apiBase || '').trim().replace(/\/+$/, '');
	if (!baseUrl) throw new Error('缺少 API Base');
	const byId = new Map(state.rows.map((row) => [row.connection_id, row]));
	const plannedCredentials = { ...credentials };
	const changes = [];
	const cleanup = [];
	for (const model of models) {
		const connectionId = connectionIdFor(state.ownerId, model);
		const existing = byId.get(connectionId) || null;
		if (existing && (existing.provider !== 'custom' || existing.kind !== 'byok' || existing.model !== model)) {
			throw new Error(`AutoClaw2 连接标识冲突：${model}`);
		}
		const oldKey = existing && existing.credential_version
			? credentialKey(state.ownerId, connectionId, existing.credential_version)
			: null;
		const credentialChanged = !existing || !existing.credential_version || credentials[oldKey] !== cfg.apiKey;
		const credentialVersion = credentialChanged ? randomUUID() : existing.credential_version;
		const nextRouteRevision = routeRevision(model, baseUrl, credentialVersion);
		const routeChanged = !existing || credentialChanged || existing.base_url !== baseUrl
			|| existing.protocol !== PROTOCOL || existing.route_revision !== nextRouteRevision
			|| !existing.connection_revision || existing.supports_images !== 0
			|| existing.supports_reasoning !== 0 || existing.context_window !== CONTEXT_WINDOW
			|| existing.max_tokens !== MAX_TOKENS || existing.reasoning_levels_json !== null;
		const connectionRevision = routeChanged ? randomUUID() : existing.connection_revision;
		const commandId = routeChanged ? randomUUID() : null;
		if (credentialChanged) {
			plannedCredentials[credentialKey(state.ownerId, connectionId, credentialVersion)] = cfg.apiKey;
			if (existing && existing.credential_version) cleanup.push({ connectionId, version: existing.credential_version });
		}
		if (existing && existing.pending_credential_version) {
			cleanup.push({ connectionId, version: existing.pending_credential_version });
		}
		const changed = !existing || routeChanged || existing.test_status !== 'succeeded'
			|| existing.pending_provider !== null || existing.pending_model !== null
			|| existing.pending_connection_revision !== null || existing.pending_credential_version !== null
			|| existing.pending_base_url !== null || existing.pending_protocol !== null
			|| existing.pending_route_revision !== null || existing.pending_supports_images !== null
			|| existing.test_attempt_id !== null || existing.test_intent !== null || existing.diagnostic_code !== null;
		changes.push({
			connectionId, model, existing, credentialVersion, connectionRevision, commandId,
			routeRevision: nextRouteRevision, changed, routeChanged, defaultModel,
		});
	}
	const modelSet = new Set(models);
	const removals = state.rows.filter((row) => row.provider === 'custom' && row.kind === 'byok'
		&& row.connection_id === connectionIdFor(state.ownerId, row.model) && !modelSet.has(row.model));
	for (const row of removals) {
		if (row.credential_version) cleanup.push({ connectionId: row.connection_id, version: row.credential_version });
		if (row.pending_credential_version) cleanup.push({ connectionId: row.connection_id, version: row.pending_credential_version });
	}
	return { models, defaultModel, baseUrl, changes, removals, cleanup, plannedCredentials };
}

function applyPlan(paths, state, plan) {
	const db = openDatabase(paths.dbFile);
	try {
		db.exec('BEGIN IMMEDIATE');
		const insert = db.prepare(`INSERT INTO model_connections (
			owner_id, connection_id, provider, model, connection_revision, credential_version,
			base_url, protocol, route_revision, test_status, active, kind, supports_images,
			context_window, max_tokens, supports_reasoning, reasoning_levels_json, created_at, updated_at
		) VALUES (?, ?, 'custom', ?, ?, ?, ?, ?, ?, 'succeeded', 0, 'byok', 0, ?, ?, 0, NULL, ?, ?)`);
		const update = db.prepare(`UPDATE model_connections SET provider = 'custom', model = ?, kind = 'byok',
			protocol = ?, base_url = ?, route_revision = ?, test_status = 'succeeded', connection_revision = ?,
			credential_version = ?, pending_provider = NULL, pending_model = NULL,
			pending_connection_revision = NULL, pending_credential_version = NULL, pending_base_url = NULL,
			pending_protocol = NULL, pending_route_revision = NULL, pending_supports_images = NULL,
			test_attempt_id = NULL, test_intent = NULL, diagnostic_code = NULL, supports_images = 0,
			supports_reasoning = 0, context_window = ?, max_tokens = ?, reasoning_levels_json = NULL, updated_at = ?
			WHERE owner_id = ? AND connection_id = ?`);
		const insertCommand = db.prepare(`INSERT INTO model_connection_commands (
			command_id, owner_id, connection_id, provider, model, connection_revision, credential_version,
			base_url, protocol, route_revision, ack_json, created_at
		) VALUES (?, ?, ?, 'custom', ?, ?, ?, ?, ?, ?, ?, ?)`);
		const enqueueCleanup = db.prepare(`INSERT INTO model_connection_credential_cleanup
			(owner_id, connection_id, credential_version, force_delete, created_at) VALUES (?, ?, ?, 0, ?)
			ON CONFLICT(owner_id, connection_id, credential_version) DO UPDATE SET
			force_delete = MAX(force_delete, excluded.force_delete)`);
		const now = new Date().toISOString();
		for (const change of plan.changes) {
			if (!change.existing) {
				insert.run(state.ownerId, change.connectionId, change.model, change.connectionRevision,
					change.credentialVersion, plan.baseUrl, PROTOCOL, change.routeRevision,
					CONTEXT_WINDOW, MAX_TOKENS, now, now);
			} else if (change.changed) {
				update.run(change.model, PROTOCOL, plan.baseUrl, change.routeRevision, change.connectionRevision,
					change.credentialVersion, CONTEXT_WINDOW, MAX_TOKENS, now, state.ownerId, change.connectionId);
			}
			if (change.routeChanged) {
				insertCommand.run(change.commandId, state.ownerId, change.connectionId, change.model,
					change.connectionRevision, change.credentialVersion, plan.baseUrl, PROTOCOL, change.routeRevision,
					JSON.stringify({ accepted: true, commandId: change.commandId }), now);
			}
		}
		for (const row of plan.removals) {
			db.prepare('DELETE FROM model_connections WHERE owner_id = ? AND connection_id = ?')
				.run(state.ownerId, row.connection_id);
		}
		for (const item of plan.cleanup) {
			if (item.version) enqueueCleanup.run(state.ownerId, item.connectionId, item.version, now);
		}
		const defaultChange = plan.changes.find((change) => change.model === plan.defaultModel);
		const active = db.prepare('SELECT connection_id FROM model_connections WHERE owner_id = ? AND active = 1')
			.get(state.ownerId);
		if (!active || active.connection_id !== defaultChange.connectionId) {
			db.prepare('UPDATE model_connections SET active = 0, updated_at = ? WHERE owner_id = ? AND active <> 0')
				.run(now, state.ownerId);
			const activated = db.prepare(`UPDATE model_connections SET active = 1, updated_at = ?
				WHERE owner_id = ? AND connection_id = ? AND test_status = 'succeeded'
				AND pending_credential_version IS NULL`).run(now, state.ownerId, defaultChange.connectionId);
			if (activated.changes !== 1) throw new Error('AutoClaw2 默认模型激活失败');
		}
		db.exec('COMMIT');
	} catch (error) {
		try { db.exec('ROLLBACK'); } catch {}
		throw error;
	} finally {
		db.close();
	}
}

async function writeAutoClaw2(cfg, log, client) {
	const paths = resolvePaths(client);
	const state = readState(paths);
	const snapshot = snapshotCurrent(paths);
	try {
		backupOnce(paths, log);
		const originalEncrypted = fs.existsSync(paths.credentialsFile) ? fs.readFileSync(paths.credentialsFile) : null;
		const originalPlaintext = originalEncrypted ? await decryptCredentials(paths, originalEncrypted) : '{}';
		let credentials;
		try {
			credentials = JSON.parse(originalPlaintext);
		} catch {
			throw new Error('AutoClaw2 加密凭据内容无法解析');
		}
		if (!credentials || Array.isArray(credentials) || typeof credentials !== 'object') {
			throw new Error('AutoClaw2 加密凭据格式不受支持');
		}
		const plan = planChanges(state, credentials, cfg);
		const nextPlaintext = JSON.stringify(plan.plannedCredentials);
		if (nextPlaintext !== originalPlaintext) {
			const encrypted = await encryptCredentials(paths, nextPlaintext);
			writeBinaryAtomic(paths.credentialsFile, encrypted);
		}
		applyPlan(paths, state, plan);
		log(`已写入 ${plan.models.length} 个 CCB 模型，默认模型：${plan.defaultModel}。`);
		log('已保留官方模型和用户已有自定义连接；未执行真实连接测试或付费对话。');
		return { ok: true };
	} catch (error) {
		try { restoreSnapshot(paths, snapshot); } catch {}
		throw error;
	} finally {
		fs.rmSync(snapshot.directory, { recursive: true, force: true });
	}
}

async function rollbackAutoClaw2(log, client) {
	const paths = resolvePaths(client);
	restoreDatabase(paths.dbFile);
	const credentialBackup = paths.credentialsFile + '.ccb.bak';
	const absentMarker = paths.credentialsFile + '.ccb.bak.absent';
	if (fs.existsSync(credentialBackup)) {
		fs.copyFileSync(credentialBackup, paths.credentialsFile);
	} else if (fs.existsSync(absentMarker)) {
		fs.rmSync(paths.credentialsFile, { force: true });
	} else {
		throw new Error('未找到 AutoClaw2 凭据备份');
	}
	log('已恢复 AutoClaw2 模型数据库和加密凭据');
	return { ok: true };
}

module.exports = {
	writeAutoClaw2,
	rollbackAutoClaw2,
	setSafeStorage,
	connectionIdFor,
	routeRevision,
	credentialKey,
};
