const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createHash, randomUUID } = require('node:crypto');
const { APPDATA } = require('./clients');
const { buildScriptArgs } = require('./script-dispatch');

const SOURCE_ID = 'ccb';
const PROVIDER_PREFIX = 'byok-ccb-';
const CREDENTIAL_PREFIX = 'byok-key-ccb-';
let safeStorageAdapter = null;

function setSafeStorage(adapter) {
	safeStorageAdapter = adapter || null;
}

function adapter(crypto) {
	const value = crypto || safeStorageAdapter;
	if (value) return value;
	throw new Error('Kimi 安全存储助手尚未初始化');
}

function runKimiHelper(userData, operations) {
	const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-kimi-crypto-'));
	return (async () => {
		fs.copyFileSync(path.join(userData, 'Local State'), path.join(profile, 'Local State'));
		const script = path.join(__dirname, 'kimi-secret-helper.js');
		const electron = require('electron');
		const packaged = !!(electron.app && electron.app.isPackaged);
		const args = buildScriptArgs(packaged, script, profile);
		const env = { ...process.env };
		delete env.ELECTRON_RUN_AS_NODE;
		const output = await new Promise((resolve, reject) => {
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
				done(new Error('Kimi 安全存储助手超时'));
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
				if (!response) return done(new Error(`Kimi 安全存储助手退出码 ${code}`));
				if (!response.ok) return done(new Error(response.error || 'Kimi 安全存储助手执行失败'));
				if (code !== 0) return done(new Error(`Kimi 安全存储助手退出码 ${code}`));
				done(null, response.results);
			});
		});
		return output;
	})().finally(() => {
		try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
	});
}

async function createProductionCrypto(paths, store, apiKey) {
	const operations = [];
	const tokenDisk = readObject(paths.tokenFile);
	if (tokenDisk.encryption === 'safeStorage.v1' && typeof tokenDisk.data === 'string') {
		operations.push({ op: 'decrypt', data: tokenDisk.data });
	}
	for (const envelope of Object.values(store.secrets)) {
		if (isObject(envelope) && envelope.encryption === 'safeStorage.v1' && typeof envelope.data === 'string') {
			operations.push({ op: 'decrypt', data: envelope.data });
		}
	}
	const plainApiKey = apiKey === null || apiKey === undefined ? null : String(apiKey).trim();
	if (plainApiKey !== null) operations.push({ op: 'encrypt', data: plainApiKey });
	const results = await runKimiHelper(paths.userData, operations);
	if (!Array.isArray(results) || results.length !== operations.length) throw new Error('Kimi 安全存储助手返回数量不匹配');
	const decrypted = new Map();
	let encryptedApiKey = null;
	for (let i = 0; i < operations.length; i++) {
		const operation = operations[i];
		const result = results[i];
		if (!result || typeof result.value !== 'string') throw new Error('Kimi 安全存储助手返回结果无效');
		if (operation.op === 'decrypt') decrypted.set(operation.data, result.value);
		else {
			encryptedApiKey = result.value;
			decrypted.set(result.value, operation.data);
		}
	}
	return {
		isEncryptionAvailable: () => true,
		encryptString: (value) => {
			if (encryptedApiKey === null || String(value).trim() !== plainApiKey) throw new Error('Kimi 加密请求不匹配');
			return Buffer.from(encryptedApiKey, 'base64');
		},
		decryptString: (data) => {
			const key = Buffer.from(data).toString('base64');
			if (!decrypted.has(key)) throw new Error('Kimi 解密请求未预授权');
			return decrypted.get(key);
		},
	};
}

function isObject(value) {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readObject(file) {
	let value;
	try {
		value = JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch (e) {
		throw new Error(`${path.basename(file)} 解析失败，未修改任何文件：${e.message}`);
	}
	if (!isObject(value)) throw new Error(`${path.basename(file)} 不是有效的配置对象`);
	return value;
}

function writeText(file, text) {
	const tmp = `${file}.ccb-tmp`;
	fs.writeFileSync(tmp, text, 'utf8');
	try {
		fs.renameSync(tmp, file);
	} catch (e) {
		try { fs.rmSync(tmp, { force: true }); } catch {}
		fs.writeFileSync(file, text, 'utf8');
	}
}

function backupPath(file) {
	return `${file}.ccb.bak`;
}

function backupOnce(file, log) {
	const bak = backupPath(file);
	if (!fs.existsSync(file) || fs.existsSync(bak)) return;
	fs.copyFileSync(file, bak);
	log(`已备份 ${path.basename(file)}`);
}

function restoreBackup(file, log) {
	const bak = backupPath(file);
	if (!fs.existsSync(bak)) return false;
	fs.copyFileSync(bak, file);
	log(`已恢复 ${path.basename(file)}`);
	return true;
}

function resolvePaths(client) {
	const appDir = client && client.appDirs && client.appDirs[0] || 'kimi-desktop';
	const userData = path.join(APPDATA, appDir);
	const storageFile = path.join(userData, 'daimon-storage.json');
	if (!fs.existsSync(storageFile)) {
		throw new Error('未找到 Kimi 数据目录配置，请先启动一次 Kimi');
	}
	const storage = readObject(storageFile);
	if (typeof storage.shareDir !== 'string' || !storage.shareDir.trim() || !path.isAbsolute(storage.shareDir)) {
		throw new Error('Kimi 数据目录配置无效');
	}
	const root = path.join(storage.shareDir, 'daimon');
	return {
		userData,
		storageFile,
		tokenFile: path.join(userData, 'bridge-store', 'token-store.json'),
		storeFile: path.join(root, 'byok-providers.json'),
		configFile: path.join(root, 'config.json'),
	};
}

function seal(value, crypto) {
	const storage = adapter(crypto);
	if (typeof storage.isEncryptionAvailable === 'function' && !storage.isEncryptionAvailable()) {
		throw new Error('系统安全存储不可用，无法保护 Kimi API Key');
	}
	const data = storage.encryptString(value);
	return { encryption: 'safeStorage.v1', data: Buffer.from(data).toString('base64') };
}

function unseal(envelope, crypto) {
	if (!isObject(envelope) || envelope.encryption !== 'safeStorage.v1' || typeof envelope.data !== 'string') {
		throw new Error('Kimi 凭据格式无效');
	}
	try {
		return adapter(crypto).decryptString(Buffer.from(envelope.data, 'base64'));
	} catch {
		throw new Error('无法解密 Kimi 已有凭据，未修改任何文件');
	}
}

function jwtSubject(token) {
	try {
		const parts = token.split('.');
		if (parts.length < 2) return null;
		const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
		return typeof payload.sub === 'string' && payload.sub ? payload.sub : null;
	} catch {
		return null;
	}
}

function accountKey(tokenFile, crypto) {
	if (!fs.existsSync(tokenFile)) throw new Error('请先在 Kimi 中登录账号，再执行一键配置');
	const disk = readObject(tokenFile);
	let plain = disk;
	if (disk.encryption === 'safeStorage.v1') {
		try {
			plain = JSON.parse(unseal(disk, crypto));
		} catch (e) {
			if (e.message.includes('无法解密')) throw e;
			throw new Error('Kimi 登录凭据解析失败，请重新登录后再试');
		}
	}
	if (!isObject(plain)) throw new Error('Kimi 登录凭据无效');
	const tokens = isObject(plain.tokens) ? plain.tokens : plain;
	const accessToken = tokens.access_token;
	const userId = tokens.msh_user_id;
	if (typeof accessToken !== 'string' || !accessToken || typeof userId !== 'string' || !userId) {
		throw new Error('请先在 Kimi 中登录账号，再执行一键配置');
	}
	const subject = jwtSubject(accessToken);
	if (!subject || subject !== userId) throw new Error('Kimi 登录身份校验失败，请重新登录后再试');
	return createHash('sha256').update(userId).digest('hex');
}

function validateStore(store) {
	if (![2, 3].includes(store.v) || !isObject(store.accounts) || !isObject(store.ownedResources) || !isObject(store.secrets)) {
		throw new Error('Kimi BYOK 配置结构无效');
	}
	for (const key of ['providerIds', 'modelAliases', 'credentialRefs']) {
		if (!Array.isArray(store.ownedResources[key])) throw new Error('Kimi BYOK 所有权清单无效');
	}
	for (const account of Object.values(store.accounts)) {
		if (!isObject(account) || !Array.isArray(account.sources) || !isObject(account.active) ||
			!Array.isArray(account.active.providers) || !Array.isArray(account.active.models) ||
			(account.pending !== undefined && (!isObject(account.pending) || !Array.isArray(account.pending.providers) || !Array.isArray(account.pending.models)))) {
			throw new Error('Kimi BYOK 账户配置结构无效');
		}
	}
}

function normalizeBaseUrl(input) {
	const text = String(input || '').trim();
	let url;
	try { url = new URL(text); } catch { throw new Error('CCB 服务地址无效'); }
	const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\./.test(url.hostname);
	if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
		throw new Error('Kimi 仅接受 HTTPS 服务地址（本机回环地址可使用 HTTP）');
	}
	if (url.username || url.password || url.search || url.hash || /[\r\n\\]/.test(text)) {
		throw new Error('CCB 服务地址包含 Kimi 不支持的字段');
	}
	let pathname = url.pathname.replace(/\/+$/, '');
	if (/\/(?:responses|chat\/completions|messages)$/i.test(pathname)) {
		throw new Error('请填写 API 根地址，不要填写完整聊天端点');
	}
	return url.origin + pathname;
}

function flattenSources(sources, rev) {
	const providerIds = new Set();
	const aliases = new Set();
	const providers = [];
	const models = [];
	for (const source of sources) {
		if (source.quarantined) continue;
		for (const provider of source.desired.providers) {
			if (providerIds.has(provider.id)) throw new Error(`Kimi BYOK 供应商冲突：${provider.id}`);
			providerIds.add(provider.id);
			providers.push(structuredClone(provider));
		}
		for (const model of source.desired.models) {
			if (aliases.has(model.alias)) throw new Error(`Kimi BYOK 模型冲突：${model.alias}`);
			aliases.add(model.alias);
			models.push(structuredClone(model));
		}
	}
	return { rev, providers, models };
}

function ccbSource(cfg) {
	const baseUrl = normalizeBaseUrl(cfg.apiBase);
	const routeHash = createHash('sha256').update(`openai\0${baseUrl}`).digest('hex').slice(0, 16);
	const providerId = PROVIDER_PREFIX + routeHash;
	const credentialRef = CREDENTIAL_PREFIX + routeHash;
	const models = cfg.models.map((value) => String(value).trim());
	if (!models.length || models.some((id) => !id) || new Set(models).size !== models.length) {
		throw new Error('模型列表为空或包含重复、空白模型名');
	}
	const provider = {
		id: providerId,
		sourceId: SOURCE_ID,
		displayName: 'CCB',
		protocol: 'openai',
		baseUrl,
		credentialRef,
		credentialVersion: randomUUID(),
		publicHeaders: {},
	};
	return {
		source: {
			id: SOURCE_ID,
			kind: 'custom',
			displayName: 'CCB',
			revision: randomUUID(),
			discoveryMode: 'manual-models',
			desired: {
				providers: [provider],
				models: models.map((model) => ({
					alias: `${providerId}/${model}`,
					sourceId: SOURCE_ID,
					providerId,
					model,
					displayName: `CCB · ${model}`,
					maxContextSize: 128000,
					maxOutputSize: 32768,
					capabilities: ['tool_use'],
					capabilityDeclarations: { tool_use: true },
					provenance: 'manual',
				})),
			},
			routeBindings: {},
		},
		credentialRef,
		providerId,
		models,
	};
}

function buildStore(store, key, cfg, crypto) {
	const built = ccbSource(cfg);
	const previous = store.accounts[key];
	const sources = (previous ? previous.sources : []).filter((source) => source.id !== SOURCE_ID);
	sources.push(built.source);
	const active = previous ? structuredClone(previous.active) : { rev: randomUUID(), providers: [], models: [] };
	const pending = { ...flattenSources(sources, randomUUID()), applyState: 'written' };
	const blockedAliases = { ...(previous && previous.blockedAliases || {}) };
	for (const alias of Object.keys(blockedAliases)) {
		if (alias.startsWith(PROVIDER_PREFIX)) delete blockedAliases[alias];
	}
	const oldAliases = new Set();
	if (previous) {
		for (const snapshot of [previous.active, previous.pending, ...previous.sources.map((source) => source.desired)]) {
			for (const model of snapshot && snapshot.models || []) {
				if (model.sourceId === SOURCE_ID || model.alias.startsWith(PROVIDER_PREFIX)) oldAliases.add(model.alias);
			}
		}
	}
	const nextAliases = new Set(pending.models.filter((model) => model.sourceId === SOURCE_ID).map((model) => model.alias));
	for (const alias of oldAliases) if (!nextAliases.has(alias)) blockedAliases[alias] = 'delisted';
	for (const alias of nextAliases) blockedAliases[alias] = 'pending';
	const account = {
		revision: randomUUID(),
		sources,
		active,
		pending,
		blockedAliases,
	};
	const ownedResources = {
		providerIds: [...new Set([...store.ownedResources.providerIds, ...pending.providers.map((p) => p.id)])],
		modelAliases: [...new Set([...store.ownedResources.modelAliases, ...pending.models.map((m) => m.alias)])],
		credentialRefs: [...new Set([...store.ownedResources.credentialRefs, ...pending.providers.flatMap((p) => [p.credentialRef, ...(p.secretHeadersRef ? [p.secretHeadersRef] : [])])])],
	};
	const apiKey = String(cfg.apiKey || '').trim();
	if (!apiKey || /[\r\n]/.test(apiKey)) throw new Error('API Key 为空或包含换行');
	return {
		store: {
			...store,
			accounts: { ...store.accounts, [key]: account },
			ownedResources,
			secrets: { ...store.secrets, [built.credentialRef]: seal(apiKey, crypto) },
		},
		providerId: built.providerId,
		models: built.models,
	};
}

function omit(object, keys) {
	const blocked = new Set(keys);
	return Object.fromEntries(Object.entries(object).filter(([key]) => !blocked.has(key)));
}

function secretHeaders(provider, store, crypto) {
	if (!provider.secretHeadersRef) return {};
	let value;
	try { value = JSON.parse(unseal(store.secrets[provider.secretHeadersRef], crypto)); } catch (e) {
		if (e.message.includes('无法解密')) throw e;
		throw new Error('Kimi 私有请求头格式无效');
	}
	if (!isObject(value) || Object.values(value).some((item) => typeof item !== 'string')) {
		throw new Error('Kimi 私有请求头格式无效');
	}
	return value;
}

function projectConfig(config, store, snapshot, crypto) {
	const model = config.model === undefined ? {} : config.model;
	const credentials = config.credentials === undefined ? {} : config.credentials;
	if (!isObject(model) || !isObject(credentials)) throw new Error('Kimi config.json 的 model/credentials 结构无效');
	const oldProviders = model.providers === undefined ? {} : model.providers;
	const oldModels = model.models === undefined ? {} : model.models;
	if (!isObject(oldProviders) || !isObject(oldModels)) throw new Error('Kimi config.json 的模型配置结构无效');
	const providers = omit(oldProviders, store.ownedResources.providerIds);
	const models = omit(oldModels, store.ownedResources.modelAliases);
	const nextCredentials = omit(credentials, store.ownedResources.credentialRefs);
	for (const provider of snapshot.providers) {
		const apiKey = unseal(store.secrets[provider.credentialRef], crypto);
		if (!apiKey || /[\r\n]/.test(apiKey)) throw new Error('Kimi 已保存的 API Key 无效');
		nextCredentials[provider.credentialRef] = { apiKey };
		providers[provider.id] = {
			type: provider.protocol,
			baseUrl: provider.baseUrl,
			credential: provider.credentialRef,
			customHeaders: { ...provider.publicHeaders, ...secretHeaders(provider, store, crypto) },
		};
	}
	for (const entry of snapshot.models) {
		models[entry.alias] = {
			provider: entry.providerId,
			model: entry.model,
			maxContextSize: entry.maxContextSize,
			capabilities: [...entry.capabilities],
			...(entry.maxOutputSize !== undefined ? { maxOutputSize: entry.maxOutputSize } : {}),
			...(entry.supportEfforts && entry.supportEfforts.length ? { supportEfforts: [...entry.supportEfforts] } : {}),
			...(entry.defaultEffort !== undefined ? { defaultEffort: entry.defaultEffort } : {}),
			...(entry.reasoningKey !== undefined ? { reasoningKey: entry.reasoningKey } : {}),
		};
	}
	return {
		...omit(config, ['byokSnapshotRev']),
		credentials: nextCredentials,
		model: { ...model, providers, models },
		byokSnapshotRev: snapshot.rev,
	};
}

function writePair(paths, store, config) {
	const originals = {
		store: fs.readFileSync(paths.storeFile, 'utf8'),
		config: fs.readFileSync(paths.configFile, 'utf8'),
	};
	try {
		writeText(paths.configFile, JSON.stringify(config, null, 2));
		writeText(paths.storeFile, JSON.stringify(store, null, 2));
	} catch (e) {
		let restored = true;
		try {
			writeText(paths.configFile, originals.config);
			writeText(paths.storeFile, originals.store);
		} catch {
			restored = false;
		}
		throw new Error(`配置写入失败：${e.message}${restored ? '；已撤销本次部分写入' : '；自动撤销失败，请使用备份恢复'}`);
	}
}

async function writeKimi(cfg, log, client) {
	try {
		const paths = resolvePaths(client);
		if (!fs.existsSync(paths.storeFile) || !fs.existsSync(paths.configFile)) {
			throw new Error('未找到 Kimi BYOK 配置，请先启动一次 Kimi');
		}
		const originalStore = readObject(paths.storeFile);
		const originalConfig = readObject(paths.configFile);
		validateStore(originalStore);
		const crypto = safeStorageAdapter || await createProductionCrypto(paths, originalStore, cfg.apiKey);
		const key = accountKey(paths.tokenFile, crypto);
		const merged = buildStore(originalStore, key, cfg, crypto);
		const account = merged.store.accounts[key];
		const config = projectConfig(originalConfig, merged.store, account.pending, crypto);
		const selected = merged.models.includes(cfg.defaultModel) ? cfg.defaultModel : merged.models[0];
		config.model.current = `${merged.providerId}/${selected}`;
		backupOnce(paths.storeFile, log);
		backupOnce(paths.configFile, log);
		writePair(paths, merged.store, config);
		log(`已写入 Kimi 原生 BYOK 来源 CCB（${merged.models.length} 个模型），默认模型候选 ${selected}`);
		log('Kimi 启动后会验证并启用本次 BYOK 快照。当前版本的自定义模型界面受官方可用性条件限制，未开放时无法从模型选择器选择 CCB。');
		return {
			ok: true,
			warning: '当前 Kimi 版本未向所有账号和网络开放自定义模型界面；原生配置已写入，但入口未开放时不能选择 CCB，官方模型同步也可能恢复官方默认模型',
		};
	} catch (e) {
		return { ok: false, error: `Kimi 配置失败：${e.message}` };
	}
}

function filterSnapshot(snapshot) {
	if (!snapshot) return snapshot;
	const providers = snapshot.providers.filter((provider) => provider.sourceId !== SOURCE_ID && !provider.id.startsWith(PROVIDER_PREFIX));
	const providerIds = new Set(providers.map((provider) => provider.id));
	return {
		...snapshot,
		providers,
		models: snapshot.models.filter((model) => model.sourceId !== SOURCE_ID && !model.alias.startsWith(PROVIDER_PREFIX) && providerIds.has(model.providerId)),
	};
}

function resourceReferences(store) {
	const refs = { providers: new Set(), models: new Set(), credentials: new Set() };
	const snapshot = (value) => {
		if (!value) return;
		for (const provider of value.providers || []) {
			refs.providers.add(provider.id);
			refs.credentials.add(provider.credentialRef);
			if (provider.secretHeadersRef) refs.credentials.add(provider.secretHeadersRef);
		}
		for (const model of value.models || []) refs.models.add(model.alias);
	};
	for (const account of Object.values(store.accounts)) {
		snapshot(account.active);
		snapshot(account.pending);
		for (const source of account.sources) {
			snapshot(source.desired);
			snapshot(source.catalogBase);
			if (source.registryCredentialRef) refs.credentials.add(source.registryCredentialRef);
		}
	}
	return refs;
}

async function cleanupWithoutBackup(paths, key, log, crypto) {
	const store = readObject(paths.storeFile);
	const config = readObject(paths.configFile);
	validateStore(store);
	const account = store.accounts[key];
	if (!account) {
		log('没有找到需要回滚的 CCB 配置。');
		return { ok: true };
	}
	const sources = account.sources.filter((source) => source.id !== SOURCE_ID);
	const active = filterSnapshot(account.active);
	const pending = account.pending ? filterSnapshot(account.pending) : undefined;
	const blockedAliases = Object.fromEntries(Object.entries(account.blockedAliases || {}).filter(([alias]) => !alias.startsWith(PROVIDER_PREFIX)));
	const nextAccount = { ...account, revision: randomUUID(), sources, active, blockedAliases };
	if (pending) nextAccount.pending = pending;
	else delete nextAccount.pending;
	const nextStore = { ...store, accounts: { ...store.accounts, [key]: nextAccount } };
	const refs = resourceReferences(nextStore);
	nextStore.ownedResources = {
		providerIds: store.ownedResources.providerIds.filter((id) => !id.startsWith(PROVIDER_PREFIX) || refs.providers.has(id)),
		modelAliases: store.ownedResources.modelAliases.filter((alias) => !alias.startsWith(PROVIDER_PREFIX) || refs.models.has(alias)),
		credentialRefs: store.ownedResources.credentialRefs.filter((ref) => !ref.startsWith(CREDENTIAL_PREFIX) || refs.credentials.has(ref)),
	};
	nextStore.secrets = Object.fromEntries(Object.entries(store.secrets).filter(([ref]) => !ref.startsWith(CREDENTIAL_PREFIX) || nextStore.ownedResources.credentialRefs.includes(ref)));
	const nextConfig = projectConfig(config, { ...nextStore, ownedResources: store.ownedResources }, pending || active, crypto);
	if (typeof nextConfig.model.current === 'string' && nextConfig.model.current.startsWith(PROVIDER_PREFIX)) {
		delete nextConfig.model.current;
	}
	writePair(paths, nextStore, nextConfig);
	log('未找到首次备份，已精准移除 CCB 条目并保留其他 Kimi 配置。');
	return { ok: true };
}

async function rollbackKimi(log, client) {
	try {
		const paths = resolvePaths(client);
		let restored = 0;
		if (restoreBackup(paths.storeFile, log)) restored++;
		if (restoreBackup(paths.configFile, log)) restored++;
		if (restored) {
			log('回滚完成。请重新启动 Kimi。');
			return { ok: true };
		}
		const store = readObject(paths.storeFile);
		validateStore(store);
		const crypto = safeStorageAdapter || await createProductionCrypto(paths, store, '');
		return cleanupWithoutBackup(paths, accountKey(paths.tokenFile, crypto), log, crypto);
	} catch (e) {
		return { ok: false, error: `Kimi 回滚失败：${e.message}` };
	}
}

module.exports = { writeKimi, rollbackKimi, setSafeStorage };
