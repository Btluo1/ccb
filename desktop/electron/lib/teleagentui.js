'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const protobuf = require('protobufjs');
const { Cdp, waitFor } = require('./traeui');
const { PipeTransport } = require('./marvisui');
const { stopClient } = require('./launcher');

const PROVIDER_ID = 'custom-ccb';
const PROVIDER_NAME = 'CCB';
const HOME_KEY = 'opencowork-config';
const CONTEXT_LIMIT = 204800;
const OUTPUT_LIMIT = 65535;
const RPC_SERVICE = 'ais.v1.ProviderConfigService';
const RPC_TIMEOUT_MS = 35000;
let safeStorageAdapter = null;
let sessionFactory = null;

const PROTO = `
syntax = "proto3";
package ais.v1;
enum ProviderAuthType {
  PROVIDER_AUTH_TYPE_UNSPECIFIED = 0;
  PROVIDER_AUTH_TYPE_NONE = 1;
  PROVIDER_AUTH_TYPE_BEARER = 2;
  PROVIDER_AUTH_TYPE_AKSK = 3;
  PROVIDER_AUTH_TYPE_OAUTH = 4;
}
message GetGlobalConfigJsonRequest {}
message GetGlobalConfigJsonResponse { string config_json = 1; }
message PatchGlobalConfigJsonRequest { string patch_json = 1; }
message PatchGlobalConfigJsonResponse {}
message ProviderModelView {
  string id = 1;
  string name = 2;
  string family = 3;
  bool reasoning = 4;
  bool attachment = 5;
  optional uint64 context_limit = 6;
  optional uint64 output_limit = 7;
  bool blacklisted = 8;
  optional uint64 safe_context_limit = 9;
  string options_json = 10;
  string cost_json = 11;
}
message ProviderView {
  string id = 1;
  string name = 2;
  bool custom = 3;
  bool disabled = 4;
  ProviderAuthType auth_type = 5;
  bool credential_configured = 6;
  repeated ProviderAuthType available_auth_types = 7;
  string base_url = 8;
  repeated ProviderModelView models = 9;
  string revision = 10;
  repeated string env = 11;
  map<string, string> links = 12;
  string key = 13;
  string catalog_state = 14;
  string options_json = 15;
}
message CreateProviderModel {
  string model_id = 1;
  string name = 2;
  optional uint64 context_limit = 3;
  optional uint64 output_limit = 4;
}
message CreateProviderRequest {
  string provider_id = 1;
  string name = 2;
  string base_url = 3;
  ProviderAuthType auth_type = 4;
  string api_key = 5;
  repeated CreateProviderModel models = 6;
}
message CreateProviderResponse { ProviderView provider = 1; }
message ListProvidersRequest {}
message ListProvidersResponse { repeated ProviderView providers = 1; }
message GetProviderRequest { string provider_id = 1; }
message GetProviderResponse { ProviderView provider = 1; }
message UpdateProviderRequest {
  string provider_id = 1;
  optional string name = 2;
  optional string base_url = 3;
  optional ProviderAuthType auth_type = 4;
  string expected_revision = 5;
  optional string url_mode = 6;
}
message UpdateProviderResponse { ProviderView provider = 1; }
message UpsertModelRequest {
  string provider_id = 1;
  string model_id = 2;
  optional string name = 3;
  optional uint64 context_limit = 4;
  optional uint64 output_limit = 5;
  string expected_revision = 6;
}
message UpsertModelResponse { ProviderView provider = 1; }
message DeleteModelRequest {
  string provider_id = 1;
  string model_id = 2;
  string expected_revision = 3;
}
message DeleteModelResponse { ProviderView provider = 1; }
message SetProviderCredentialRequest {
  string provider_id = 1;
  string key = 2;
  string app_key = 3;
  string app_sign = 4;
  string expected_revision = 5;
}
message SetProviderCredentialResponse { ProviderView provider = 1; }
message ClearProviderCredentialRequest {
  string provider_id = 1;
  string expected_revision = 2;
}
message ClearProviderCredentialResponse { ProviderView provider = 1; }
message SetProviderEnabledRequest {
  string provider_id = 1;
  bool enabled = 2;
  string expected_revision = 3;
}
message SetProviderEnabledResponse { ProviderView provider = 1; }
message DeleteProviderRequest {
  string provider_id = 1;
  string expected_revision = 2;
}
message DeleteProviderResponse {}
message TestProviderModelRequest { string request_json = 1; }
message TestProviderModelResponse { string response_json = 1; }
`;

const RPC_TYPES = {
	GetGlobalConfigJson: ['GetGlobalConfigJsonRequest', 'GetGlobalConfigJsonResponse'],
	PatchGlobalConfigJson: ['PatchGlobalConfigJsonRequest', 'PatchGlobalConfigJsonResponse'],
	CreateProvider: ['CreateProviderRequest', 'CreateProviderResponse'],
	ListProviders: ['ListProvidersRequest', 'ListProvidersResponse'],
	GetProvider: ['GetProviderRequest', 'GetProviderResponse'],
	UpdateProvider: ['UpdateProviderRequest', 'UpdateProviderResponse'],
	UpsertModel: ['UpsertModelRequest', 'UpsertModelResponse'],
	DeleteModel: ['DeleteModelRequest', 'DeleteModelResponse'],
	SetProviderCredential: ['SetProviderCredentialRequest', 'SetProviderCredentialResponse'],
	ClearProviderCredential: ['ClearProviderCredentialRequest', 'ClearProviderCredentialResponse'],
	SetProviderEnabled: ['SetProviderEnabledRequest', 'SetProviderEnabledResponse'],
	DeleteProvider: ['DeleteProviderRequest', 'DeleteProviderResponse'],
	TestProviderModel: ['TestProviderModelRequest', 'TestProviderModelResponse'],
};

const root = protobuf.parse(PROTO).root;

function rpcType(method, response) {
	const names = RPC_TYPES[method];
	if (!names) throw new Error(`不支持的 TeleAgent AIS 方法：${method}`);
	return root.lookupType(`ais.v1.${names[response ? 1 : 0]}`);
}

function encodeRpcRequest(method, value) {
	const type = rpcType(method, false);
	const message = type.create(value || {});
	return Buffer.from(type.encode(message).finish());
}

function decodeRpcMessage(method, response, payload) {
	const type = rpcType(method, response);
	return type.toObject(type.decode(Buffer.from(payload || [])), {
		longs: Number, enums: Number, defaults: true,
	});
}

function encodeRpcResponse(method, value) {
	const type = rpcType(method, true);
	return Buffer.from(type.encode(type.create(value || {})).finish());
}

function safeError(error, secrets = []) {
	let text = String(error && error.message || error || '未知错误');
	for (const secret of secrets) {
		if (typeof secret === 'string' && secret) text = text.split(secret).join('[已隐藏]');
	}
	return text
		.replace(/([?&](?:token|key|api_key)=)[^&\s]+/gi, '$1[已隐藏]')
		.replace(/(api[_-]?key["'\s:=]+)[^,"'\s}]+/gi, '$1[已隐藏]')
		.replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/gi, 'Bearer [已隐藏]')
		.replace(/sk-[A-Za-z0-9_-]+/g, '[已隐藏]')
		.slice(0, 300);
}

function buildRpcScript(method, payload) {
	return `(async function () {
		try {
			var api = window.electronAPI;
			if (!api || !api.aisTransport) throw new Error('TeleAgent 本机 AIS 桥接尚未就绪');
			var binary = atob(${JSON.stringify(payload.toString('base64'))});
			var input = new Uint8Array(binary.length);
			for (var i = 0; i < binary.length; i++) input[i] = binary.charCodeAt(i);
			var callId = globalThis.crypto && globalThis.crypto.randomUUID
				? globalThis.crypto.randomUUID() : 'call-' + Date.now() + '-' + Math.random().toString(16).slice(2);
			var deadlineTimer;
			var deadline = new Promise(function (_, reject) {
				deadlineTimer = setTimeout(function () {
					try { if (api.aisTransport.unaryCancel) api.aisTransport.unaryCancel(callId).catch(function () {}); } catch (ignored) {}
					reject(new Error('TeleAgent AIS 请求超时'));
				}, ${RPC_TIMEOUT_MS + 2000});
			});
			var response;
			try {
				response = await Promise.race([api.aisTransport.unary({
					service: ${JSON.stringify(RPC_SERVICE)}, method: ${JSON.stringify(method)}, requestId: undefined,
					payload: input, timeoutMs: ${RPC_TIMEOUT_MS}, idempotencyKey: undefined, forwardHeaders: {}
				}, callId), deadline]);
			} finally {
				clearTimeout(deadlineTimer);
			}
			if (!response || !response.ok) {
				return JSON.stringify({ ok: false, error: response && response.error && response.error.message || 'TeleAgent AIS 请求失败' });
			}
			if (!response.payload || !ArrayBuffer.isView(response.payload)) {
				return JSON.stringify({ ok: false, error: 'TeleAgent AIS 返回了无效数据' });
			}
			var bytes = new Uint8Array(response.payload.buffer, response.payload.byteOffset, response.payload.byteLength);
			var parts = [];
			for (var offset = 0; offset < bytes.length; offset += 32768) {
				parts.push(String.fromCharCode.apply(null, bytes.subarray(offset, offset + 32768)));
			}
			return JSON.stringify({ ok: true, payload: btoa(parts.join('')) });
		} catch (e) {
			return JSON.stringify({ ok: false, error: String(e && e.message || e).slice(0, 300) });
		}
	})()`;
}

async function callRpc(session, method, request) {
	const payload = encodeRpcRequest(method, request);
	const raw = await session.cdp.evaluateLong(buildRpcScript(method, payload), RPC_TIMEOUT_MS + 10000);
	let result;
	try { result = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { result = null; }
	if (!result || result.ok !== true || typeof result.payload !== 'string') {
		const shape = raw == null ? String(raw) : typeof raw === 'string'
			? `string(${raw.length})` : `object(${Object.keys(raw).slice(0, 8).join(',')})`;
		const resultShape = result && typeof result === 'object' ? `;result(${Object.keys(result).slice(0, 8).join(',')})` : '';
		const error = new Error(safeError(result && result.error || `TeleAgent AIS 返回格式不受支持：${shape}${resultShape}`));
		error.code = 'invalid-ais-response';
		throw error;
	}
	return decodeRpcMessage(method, true, Buffer.from(result.payload, 'base64'));
}

function normalizeConfig(cfg) {
	const models = [...new Set((cfg.models || []).map((id) => String(id || '').trim()).filter(Boolean))];
	if (!models.length) throw new Error('请至少选择一个模型');
	if (models.length > 50) throw new Error('TeleAgent 每个供应商最多支持 50 个模型');
	const apiKey = String(cfg.apiKey || '').trim();
	if (!apiKey) throw new Error('缺少 API Key');
	const baseUrl = String(cfg.apiBase || '').trim().replace(/\/+$/, '');
	let parsed;
	try { parsed = new URL(baseUrl); } catch { throw new Error('API Base 格式无效'); }
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('API Base 仅支持 HTTP 或 HTTPS');
	return {
		apiKey, baseUrl, models,
		defaultModel: models.includes(cfg.defaultModel) ? cfg.defaultModel : models[0],
	};
}

function createModelPayload(modelId) {
	return { modelId, name: modelId, contextLimit: CONTEXT_LIMIT, outputLimit: OUTPUT_LIMIT };
}

function textCapabilities() {
	const input = { text: true, audio: false, image: false, video: false, pdf: false };
	const output = { text: true, audio: false, image: false, video: false, pdf: false };
	return { capabilities: { attachment: false, input, output } };
}

function backupFile(client) {
	return client && client.teleagentBackupFile || path.join(os.homedir(), '.ccb', 'teleagent-backup.json');
}

function stateFile(client) {
	return client && client.teleagentStateFile || path.join(os.homedir(), '.ccb', 'teleagent-state.json');
}

function storage() {
	if (safeStorageAdapter) return safeStorageAdapter;
	try {
		const electron = require('electron');
		if (electron && electron.safeStorage) return electron.safeStorage;
	} catch {}
	return null;
}

function encryptSnapshot(snapshot) {
	const adapter = storage();
	if (!adapter || !adapter.isEncryptionAvailable()) throw new Error('Windows 安全存储不可用，无法安全备份 TeleAgent 配置与密钥');
	return JSON.stringify({
		version: 1,
		encryption: 'safeStorage.v1',
		data: adapter.encryptString(JSON.stringify(snapshot)).toString('base64'),
	});
}

function decryptSnapshot(text) {
	const envelope = JSON.parse(text);
	const adapter = storage();
	if (envelope.version !== 1 || envelope.encryption !== 'safeStorage.v1' || !adapter || !adapter.isEncryptionAvailable()) {
		throw new Error('TeleAgent 配置备份无法解密或格式不受支持');
	}
	const snapshot = JSON.parse(adapter.decryptString(Buffer.from(envelope.data, 'base64')));
	if (!snapshot || snapshot.providerId !== PROVIDER_ID || typeof snapshot.providerExisted !== 'boolean') {
		throw new Error('TeleAgent 配置备份内容无效');
	}
	return snapshot;
}

function writeJsonAtomic(file, value) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
	fs.renameSync(tmp, file);
}

function defaultState() {
	return { version: 1, providerId: PROVIDER_ID, active: false, modelIds: [], revision: '' };
}

function loadState(client) {
	const file = stateFile(client);
	if (!fs.existsSync(file)) return null;
	const state = JSON.parse(fs.readFileSync(file, 'utf8'));
	if (!state || state.version !== 1 || state.providerId !== PROVIDER_ID
		|| typeof state.active !== 'boolean' || !Array.isArray(state.modelIds)
		|| state.modelIds.some((id) => typeof id !== 'string') || typeof state.revision !== 'string') {
		throw new Error('TeleAgent 配置状态文件无效，已停止写入');
	}
	return state;
}

function loadBackup(client) {
	const file = backupFile(client);
	if (!fs.existsSync(file)) return null;
	return decryptSnapshot(fs.readFileSync(file, 'utf8'));
}

function prepareBackup(client, snapshot, state) {
	const file = backupFile(client);
	if (fs.existsSync(file)) return;
	if (state && state.active) throw new Error('TeleAgent 首次配置备份缺失，已停止写入以保护原配置');
	const encrypted = encryptSnapshot(snapshot);
	if (!state) writeJsonAtomic(stateFile(client), defaultState());
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, encrypted, { encoding: 'utf8', mode: 0o600 });
	fs.renameSync(tmp, file);
}

function buildReadOwnerScript() {
	return `(async function () {
		try {
			var api = window.electronAPI;
			if (!api || !api.owner || !api.owner.getState) throw new Error('TeleAgent 账号状态桥接尚未就绪');
			var result = await api.owner.getState();
			return JSON.stringify({ ok: true, state: result && typeof result.state === 'string' ? result.state : '' });
		} catch (e) { return JSON.stringify({ ok: false, error: String(e && e.message || e).slice(0, 200) }); }
	})()`;
}

function buildReadHomeScript() {
	return `(async function () {
		try {
			var api = window.electronAPI;
			if (!api || !api.persistStore) throw new Error('TeleAgent 界面存储尚未就绪');
			var raw = await api.persistStore.getItem(${JSON.stringify(HOME_KEY)});
			return JSON.stringify({ ok: true, raw: raw == null ? null : String(raw) });
		} catch (e) { return JSON.stringify({ ok: false, error: String(e && e.message || e).slice(0, 200) }); }
	})()`;
}

function buildWriteHomeScript(selection) {
	return `(async function () {
		try {
			var api = window.electronAPI;
			var raw = await api.persistStore.getItem(${JSON.stringify(HOME_KEY)});
			var doc = raw ? JSON.parse(raw) : { state: {}, version: 3 };
			if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('界面模型配置格式无效');
			if (!doc.state || typeof doc.state !== 'object' || Array.isArray(doc.state)) doc.state = {};
			doc.state.homeSelectedModel = ${JSON.stringify(selection)};
			if (doc.version === undefined) doc.version = 3;
			await api.persistStore.setItem(${JSON.stringify(HOME_KEY)}, JSON.stringify(doc));
			return JSON.stringify({ ok: true });
		} catch (e) { return JSON.stringify({ ok: false, error: String(e && e.message || e).slice(0, 200) }); }
	})()`;
}

async function evaluateJson(session, script, timeoutMs = RPC_TIMEOUT_MS + 10000) {
	const raw = await session.cdp.evaluateLong(script, timeoutMs);
	let result;
	try { result = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { result = null; }
	if (!result || result.ok !== true) throw new Error(safeError(result && result.error || 'TeleAgent 页面桥接返回格式无效'));
	return result;
}

async function readOwnerState(session) {
	const result = await evaluateJson(session, buildReadOwnerScript());
	return result.state;
}

async function waitForOwner(session, timeoutMs, onReattach) {
	const deadline = Date.now() + timeoutMs;
	let lastError = null;
	for (;;) {
		try {
			const state = await readOwnerState(session);
			if (state === 'OWNER_ACTIVE') return;
			lastError = new Error(state === 'OWNER_PENDING_AUTH'
				? '请先登录 TeleAgent 并完成账号激活，然后再执行一键配置'
				: state ? `TeleAgent 账号尚未激活（${state}）` : 'TeleAgent 账号状态不可用');
		} catch (error) {
			lastError = error;
			if (onReattach) {
				try { await onReattach(); } catch (reattachError) { lastError = reattachError; }
			}
		}
		if (Date.now() >= deadline) throw new Error(safeError(lastError || 'TeleAgent 账号尚未就绪'));
		await new Promise((resolve) => setTimeout(resolve, 700));
	}
}

function parseHome(raw) {
	if (raw == null || raw === '') return { selection: null };
	let doc;
	try { doc = JSON.parse(raw); } catch { throw new Error('TeleAgent 界面模型配置无法解析，已停止写入'); }
	if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !doc.state || typeof doc.state !== 'object') {
		throw new Error('TeleAgent 界面模型配置格式无效，已停止写入');
	}
	const selected = doc.state.homeSelectedModel;
	if (selected == null) return { selection: null };
	if (typeof selected.providerID !== 'string' || typeof selected.modelID !== 'string') {
		throw new Error('TeleAgent 当前模型选择格式无效，已停止写入');
	}
	return { selection: { providerID: selected.providerID, modelID: selected.modelID } };
}

async function readHome(session) {
	const result = await evaluateJson(session, buildReadHomeScript());
	return { raw: result.raw, ...parseHome(result.raw) };
}

async function writeHome(session, selection) {
	await evaluateJson(session, buildWriteHomeScript(selection));
	const current = await readHome(session);
	if (selection == null ? current.selection !== null
		: !current.selection || current.selection.providerID !== selection.providerID || current.selection.modelID !== selection.modelID) {
		throw new Error('TeleAgent 默认模型写入后校验失败');
	}
}

async function readCredential(session) {
	const script = `(async function () {
		try {
			var api = window.electronAPI;
			if (!api || !api.providerCredential) throw new Error('TeleAgent 凭据桥接尚未就绪');
			var result = await api.providerCredential.read(${JSON.stringify(PROVIDER_ID)});
			return JSON.stringify({ ok: true, configured: !!(result && result.success && typeof result.key === 'string' && result.key), key: result && result.success && typeof result.key === 'string' ? result.key : null });
		} catch (e) { return JSON.stringify({ ok: false, error: String(e && e.message || e).slice(0, 200) }); }
	})()`;
	const result = await evaluateJson(session, script);
	return result.configured ? result.key : null;
}

function providerFromGlobal(globalConfig) {
	if (!globalConfig || typeof globalConfig !== 'object' || Array.isArray(globalConfig)) {
		throw new Error('TeleAgent OpenCode 全局配置格式无效');
	}
	const providers = globalConfig.provider;
	if (providers != null && (typeof providers !== 'object' || Array.isArray(providers))) {
		throw new Error('TeleAgent OpenCode 供应商配置格式无效');
	}
	const value = providers && providers[PROVIDER_ID];
	if (value != null && (typeof value !== 'object' || Array.isArray(value))) {
		throw new Error('TeleAgent CCB 供应商配置格式无效');
	}
	return value || null;
}

async function readGlobalConfig(session) {
	const response = await callRpc(session, 'GetGlobalConfigJson', {});
	if (!response.configJson) return {};
	try { return JSON.parse(response.configJson); } catch { throw new Error('TeleAgent OpenCode 全局配置无法解析'); }
}

async function getProvider(session) {
	const response = await callRpc(session, 'GetProvider', { providerId: PROVIDER_ID });
	return response.provider || null;
}

async function findProvider(session) {
	const response = await callRpc(session, 'ListProviders', {});
	return (response.providers || []).find((item) => item.id === PROVIDER_ID) || null;
}

async function readSnapshot(session) {
	const list = await callRpc(session, 'ListProviders', {});
	const provider = (list.providers || []).find((item) => item.id === PROVIDER_ID) || null;
	const globalConfig = await readGlobalConfig(session);
	const providerConfig = providerFromGlobal(globalConfig);
	if (!!provider !== !!providerConfig) throw new Error('TeleAgent 供应商视图与 OpenCode 配置不一致，已停止写入');
	if (provider && (!provider.custom || provider.name !== PROVIDER_NAME)) {
		throw new Error(`TeleAgent 已存在同名标识 ${PROVIDER_ID}，但不属于 CCB，已停止写入`);
	}
	let credential = null;
	if (provider && provider.credentialConfigured) {
		credential = await readCredential(session);
		if (!credential) throw new Error('TeleAgent 未能读取已有 CCB 凭据，已停止写入以确保可精确恢复');
	}
	const home = await readHome(session);
	return {
		version: 1,
		providerId: PROVIDER_ID,
		providerExisted: !!provider,
		provider,
		providerConfig,
		credential,
		homeSelectedModel: home.selection,
	};
}

function publicSnapshot(snapshot) {
	return {
		version: 1,
		providerId: PROVIDER_ID,
		providerExisted: snapshot.providerExisted,
		providerConfig: snapshot.providerConfig,
		credential: snapshot.credential,
		homeSelectedModel: snapshot.homeSelectedModel,
	};
}

async function restoreHomeIfCcb(session, original) {
	const current = await readHome(session);
	if (!current.selection || current.selection.providerID !== PROVIDER_ID) return;
	await writeHome(session, original || null);
}

async function restoreSnapshot(session, snapshot) {
	const current = await findProvider(session);
	if (current) {
		if (!current.custom || current.name !== PROVIDER_NAME) throw new Error('TeleAgent CCB 供应商标识发生冲突，无法恢复');
		await callRpc(session, 'DeleteProvider', { providerId: PROVIDER_ID, expectedRevision: current.revision });
	}
	if (snapshot.providerExisted) {
		if (!snapshot.providerConfig) throw new Error('TeleAgent 原始供应商备份不完整');
		await callRpc(session, 'PatchGlobalConfigJson', { patchJson: JSON.stringify({
			provider: { [PROVIDER_ID]: snapshot.providerConfig },
		}) });
		if (snapshot.credential) {
			const restored = await getProvider(session);
			if (!restored) throw new Error('TeleAgent 原始供应商恢复后校验失败');
			await callRpc(session, 'SetProviderCredential', {
				providerId: PROVIDER_ID, key: snapshot.credential, expectedRevision: restored.revision,
			});
		}
	}
	await restoreHomeIfCcb(session, snapshot.homeSelectedModel);
}

async function patchModels(session, modelIds) {
	const globalConfig = await readGlobalConfig(session);
	const provider = providerFromGlobal(globalConfig);
	if (!provider) throw new Error('TeleAgent CCB 供应商写入后不存在');
	const models = { ...(provider.models || {}) };
	for (const modelId of modelIds) models[modelId] = { ...(models[modelId] || {}), ...textCapabilities() };
	const patch = { models };
	if (Array.isArray(provider.blacklist)) {
		const wanted = new Set(modelIds);
		patch.blacklist = provider.blacklist.filter((id) => !wanted.has(id));
	}
	await callRpc(session, 'PatchGlobalConfigJson', { patchJson: JSON.stringify({
		provider: { [PROVIDER_ID]: patch },
	}) });
}

function providerBaseUrl(provider) {
	if (provider.baseUrl) return provider.baseUrl.replace(/\/+$/, '');
	try {
		const options = JSON.parse(provider.optionsJson || '{}');
		return String(options.baseURL || '').replace(/\/+$/, '');
	} catch {
		return '';
	}
}

async function verifyApplied(session, cfg) {
	const provider = await getProvider(session);
	if (!provider || !provider.custom || provider.name !== PROVIDER_NAME || provider.disabled
		|| provider.authType !== 2 || !provider.credentialConfigured || providerBaseUrl(provider) !== cfg.baseUrl) {
		throw new Error('TeleAgent 供应商写入后校验失败');
	}
	for (const modelId of cfg.models) {
		const model = (provider.models || []).find((item) => item.id === modelId);
		if (!model || model.blacklisted || Number(model.contextLimit) !== CONTEXT_LIMIT || Number(model.outputLimit) !== OUTPUT_LIMIT) {
			throw new Error(`TeleAgent 模型 ${modelId} 写入后校验失败`);
		}
	}
	const home = await readHome(session);
	if (!home.selection || home.selection.providerID !== PROVIDER_ID || home.selection.modelID !== cfg.defaultModel) {
		throw new Error('TeleAgent 默认模型写入后校验失败');
	}
	return provider;
}

async function applyTeleAgentSession(session, rawCfg, log, client) {
	const cfg = normalizeConfig(rawCfg);
	const before = await readSnapshot(session);
	const existingBackup = loadBackup(client);
	const state = loadState(client);
	if (existingBackup && !state) throw new Error('TeleAgent 配置状态文件缺失，已停止写入；请先检查备份后再操作');
	prepareBackup(client, publicSnapshot(before), state);
	try {
		let provider = before.provider;
		if (!provider) {
			const response = await callRpc(session, 'CreateProvider', {
				providerId: PROVIDER_ID, name: PROVIDER_NAME, baseUrl: cfg.baseUrl,
				authType: 2, apiKey: cfg.apiKey, models: cfg.models.map(createModelPayload),
			});
			provider = response.provider;
		} else {
			let response = await callRpc(session, 'UpdateProvider', {
				providerId: PROVIDER_ID, name: PROVIDER_NAME, baseUrl: cfg.baseUrl,
				authType: 2, expectedRevision: provider.revision,
			});
			provider = response.provider;
			response = await callRpc(session, 'SetProviderCredential', {
				providerId: PROVIDER_ID, key: cfg.apiKey, expectedRevision: provider.revision,
			});
			provider = response.provider;
			if (provider.disabled) {
				response = await callRpc(session, 'SetProviderEnabled', {
					providerId: PROVIDER_ID, enabled: true, expectedRevision: provider.revision,
				});
				provider = response.provider;
			}
			for (const modelId of cfg.models) {
				response = await callRpc(session, 'UpsertModel', {
					providerId: PROVIDER_ID, ...createModelPayload(modelId), expectedRevision: provider.revision,
				});
				provider = response.provider;
			}
		}
		if (!provider) throw new Error('TeleAgent 未返回 CCB 供应商配置');
		const previousManaged = new Set(state && state.active ? state.modelIds : []);
		const wanted = new Set(cfg.models);
		const stale = (before.provider && before.provider.models || [])
			.map((model) => model.id).filter((id) => previousManaged.has(id) && !wanted.has(id));
		for (const modelId of stale) {
			if (!(provider.models || []).some((model) => model.id === modelId)) continue;
			const response = await callRpc(session, 'DeleteModel', {
				providerId: PROVIDER_ID, modelId, expectedRevision: provider.revision,
			});
			provider = response.provider;
		}
		await patchModels(session, cfg.models);
		await writeHome(session, { providerID: PROVIDER_ID, modelID: cfg.defaultModel });
		const verified = await verifyApplied(session, cfg);
		writeJsonAtomic(stateFile(client), {
			version: 1, providerId: PROVIDER_ID, active: true,
			modelIds: cfg.models, revision: verified.revision,
		});
		log(`已通过 TeleAgent 官方 AIS 写入 ${cfg.models.length} 个 CCB 模型，默认模型：${cfg.defaultModel}`);
		log('已保留其他供应商、用户后加的模型、Agent 和界面设置；未执行付费连接测试');
		return { ok: true, models: cfg.models.length, defaultModel: cfg.defaultModel };
	} catch (error) {
		let recovery = '';
		try { await restoreSnapshot(session, before); recovery = '；本轮改动已恢复'; }
		catch (rollbackError) { recovery = '；自动恢复失败：' + safeError(rollbackError, [cfg.apiKey, before.credential]); }
		throw new Error('TeleAgent 配置写入失败：' + safeError(error, [cfg.apiKey, before.credential]) + recovery);
	}
}

async function rollbackTeleAgentSession(session, log, client) {
	const snapshot = loadBackup(client);
	if (!snapshot) throw new Error('没有找到 TeleAgent 配置备份，尚未执行过一键配置');
	const state = loadState(client);
	if (!state) throw new Error('TeleAgent 配置状态文件缺失，已停止回滚');
	const current = await readSnapshot(session);
	if (state.active && current.provider && state.revision && current.provider.revision !== state.revision) {
		throw new Error('TeleAgent 中的 CCB 配置在上次写入后已被修改，已停止回滚以保护后续修改');
	}
	const managedIds = new Set(state.active ? state.modelIds : []);
	const originalIds = new Set(Object.keys(snapshot.providerConfig && snapshot.providerConfig.models || {}));
	const userAdded = (current.provider && current.provider.models || [])
		.map((model) => model.id).filter((id) => !managedIds.has(id) && !originalIds.has(id));
	if (userAdded.length) {
		throw new Error(`TeleAgent 的 CCB 供应商中存在用户后加的模型（${userAdded.join('、')}），已停止回滚以免误删`);
	}
	await restoreSnapshot(session, snapshot);
	const restored = await findProvider(session);
	if (snapshot.providerExisted && !restored) throw new Error('TeleAgent 原供应商回滚后校验失败');
	if (!snapshot.providerExisted && restored) throw new Error('TeleAgent CCB 供应商回滚后仍存在');
	writeJsonAtomic(stateFile(client), defaultState());
	log(snapshot.providerExisted ? '已恢复首次配置前的 CCB 供应商、模型和凭据' : '已删除由 CCB 创建的供应商及凭据');
	log('其他供应商、Agent 和界面设置保持不动；用户已切换到其他模型时不覆盖其选择');
	return { ok: true };
}

async function waitForProviders(session, timeoutMs, onReattach) {
	const deadline = Date.now() + timeoutMs;
	let lastError = null;
	for (;;) {
		try { await callRpc(session, 'ListProviders', {}); return; }
		catch (error) {
			if (error && error.code === 'invalid-ais-response') throw error;
			lastError = error;
			if (onReattach) {
				try { await onReattach(); } catch (reattachError) { lastError = reattachError; }
			}
		}
		if (Date.now() >= deadline) {
			throw new Error('TeleAgent 未登录或本机 AIS 尚未就绪，请登录并等待客户端启动完成：' + safeError(lastError));
		}
		await new Promise((resolve) => setTimeout(resolve, 700));
	}
}

async function createPipeSession(exePath, options = {}) {
	if (!fs.existsSync(exePath)) throw new Error('未找到 TeleAgent 程序位置');
	const child = spawn(exePath, ['--remote-debugging-pipe'], {
		detached: true,
		stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
		cwd: path.dirname(exePath),
		env: process.env,
		windowsHide: false,
	});
	child.unref();
	const transport = new PipeTransport(child);
	const cdp = new Cdp(transport);
	const session = { cdp, close: () => transport.close() };
	const attach = async () => {
		transport.sessionId = '';
		const deadline = Date.now() + 90000;
		let target = null;
		while (Date.now() < deadline && !target) {
			try {
				const response = await cdp.send('Target.getTargets', {}, 5000);
				const infos = response.result && response.result.targetInfos || [];
				target = infos.find((item) => item.type === 'page' && /file:.*(?:dist[\\/])?index\.html/i.test(item.url || ''))
					|| infos.find((item) => item.type === 'page' && !/^devtools:/i.test(item.url || ''));
			} catch {}
			if (!target) await new Promise((resolve) => setTimeout(resolve, 500));
		}
		if (!target) throw new Error('TeleAgent 主窗口启动超时');
		const attached = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true }, 10000);
		transport.sessionId = attached.result && attached.result.sessionId;
		if (!transport.sessionId) throw new Error('无法连接 TeleAgent 主页面');
		await cdp.send('Runtime.enable', {});
		await cdp.send('Page.enable', {});
		await waitFor(cdp, '!!(window.electronAPI && window.electronAPI.aisTransport && window.electronAPI.owner && window.electronAPI.persistStore && window.electronAPI.providerCredential)', 90000, 'TeleAgent 主界面');
	};
	try {
		await attach();
		if (!options.skipProviderWait) {
			await waitForOwner(session, 90000, attach);
			await waitForProviders(session, 90000, attach);
		}
		return session;
	} catch (error) {
		transport.close();
		throw error;
	}
}

async function withSession(client, detected, log, fn) {
	if (sessionFactory) return fn(await sessionFactory(client, detected));
	const { findLaunchExe } = require('./launcher');
	const exe = findLaunchExe(client, detected);
	if (!exe) throw new Error('未找到程序位置，请点击「详情」手动选择路径');
	const stopped = await stopClient(client);
	if (stopped.unknown) throw new Error('暂时无法确认 TeleAgent 进程状态，未关闭客户端，请稍后重试');
	if (!stopped.stopped) throw new Error('请先完全退出 TeleAgent 后重试');
	log(stopped.wasRunning ? '已关闭正在运行的 TeleAgent，准备通过官方 AIS 安全写入' : '正在启动 TeleAgent 并等待本机 AIS');
	return fn(await createPipeSession(exe));
}

async function writeTeleAgent(cfg, log, client, detected) {
	let session;
	let result;
	try {
		result = await withSession(client, detected, log, async (created) => {
			session = created;
			return applyTeleAgentSession(created, cfg, log, client);
		});
	} finally {
		if (session) session.close();
	}
	if (!sessionFactory) {
		const { launchClient } = require('./launcher');
		const launched = await launchClient('teleagent', detected, {});
		if (launched.status === 'failed') {
			return { ...result, keepRunning: false, warning: `TeleAgent 配置已写入，但自动启动失败：${launched.message}` };
		}
	}
	return { ...result, keepRunning: true };
}

async function rollbackTeleAgent(log, client, detected) {
	let session;
	let result;
	try {
		result = await withSession(client, detected, log, async (created) => {
			session = created;
			return rollbackTeleAgentSession(created, log, client);
		});
	} finally {
		if (session) session.close();
	}
	if (!sessionFactory) {
		const { launchClient } = require('./launcher');
		const launched = await launchClient('teleagent', detected, {});
		if (launched.status === 'failed') {
			return { ...result, keepRunning: false, warning: `TeleAgent 配置已回滚，但自动启动失败：${launched.message}` };
		}
	}
	return { ...result, keepRunning: true };
}

function setTeleAgentSafeStorage(adapter) {
	safeStorageAdapter = adapter || null;
}

function setTeleAgentSessionFactory(factory) {
	sessionFactory = factory || null;
}

module.exports = {
	writeTeleAgent, rollbackTeleAgent, applyTeleAgentSession, rollbackTeleAgentSession,
	readSnapshot, restoreSnapshot, normalizeConfig, createModelPayload, textCapabilities,
	buildRpcScript, callRpc, encodeRpcRequest, decodeRpcMessage, encodeRpcResponse,
	buildReadOwnerScript, readOwnerState, waitForOwner,
	createPipeSession, setTeleAgentSafeStorage, setTeleAgentSessionFactory,
	PROVIDER_ID, PROVIDER_NAME, HOME_KEY, CONTEXT_LIMIT, OUTPUT_LIMIT,
};
