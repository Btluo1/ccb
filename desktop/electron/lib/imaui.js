'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const ENCRYPTION = 'safeStorage.v1';
const UI_TIMEOUT_MS = 150000;
let safeStorageAdapter = null;
let uiRunner = null;
let uiWindowSession = null;

function chatCompletionsUrl(apiBase) {
	const base = String(apiBase || '').trim().replace(/\/+$/, '');
	return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
}

function normalizeConfig(cfg) {
	const models = [...new Set((cfg.models || []).map((id) => String(id || '').trim()).filter(Boolean))];
	if (!models.length) throw new Error('请至少选择一个模型');
	if (models.some((id) => id.length > 50)) throw new Error('ima 自定义模型名称不能超过 50 个字符');
	const apiKey = String(cfg.apiKey || '').trim();
	if (!apiKey) throw new Error('缺少 API Key');
	const apiUri = chatCompletionsUrl(cfg.apiBase);
	let parsed;
	try { parsed = new URL(apiUri); } catch { throw new Error('API Base 格式无效'); }
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('API Base 仅支持 HTTP 或 HTTPS');
	return {
		apiKey, apiUri, models,
		defaultModel: models.includes(cfg.defaultModel) ? cfg.defaultModel : models[0],
	};
}

function safeError(error, secrets = []) {
	let text = String(error && error.message || error || '未知错误');
	for (const secret of secrets) {
		if (secret) text = text.split(String(secret)).join('[已隐藏]');
	}
	return text
		.replace(/([?&](?:api[_-]?key|token|key)=)[^&\s]+/gi, '$1[已隐藏]')
		.replace(/sk-[A-Za-z0-9_-]+/g, '[已隐藏]')
		.slice(0, 500);
}

/**
 * 定位 ima-uia.ps1 的真实文件路径。
 *
 * 打包后 __dirname 在 app.asar 归档内部，Electron 的 fs 读得到，但 powershell.exe
 * 是外部进程、读不了归档路径（v1.0.40 打包版 ima 一键配置因此必然报「返回格式无效」）。
 * asarUnpack 会把脚本释放到 app.asar.unpacked，必须走那个真实路径。
 */
function uiScriptPath() {
	const packed = path.join(__dirname, 'ima-uia.ps1');
	const marker = `${path.sep}app.asar${path.sep}`;
	const at = packed.indexOf(marker);
	if (at < 0) return packed;
	const unpacked = packed.slice(0, at) + `${path.sep}app.asar.unpacked${path.sep}` + packed.slice(at + marker.length);
	return fs.existsSync(unpacked) ? unpacked : packed;
}

function runPowerShell(request) {
	return new Promise((resolve, reject) => {
		const script = uiScriptPath();
		const child = spawn('powershell.exe', [
			'-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
			'-File', script,
		], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
		let stdout = '';
		let stderr = '';
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			child.kill();
			reject(new Error('ima 官方界面操作超时；如模型弹窗仍打开，请关闭后重试'));
		}, UI_TIMEOUT_MS);
		child.stdout.setEncoding('utf8');
		child.stderr.setEncoding('utf8');
		child.stdout.on('data', (chunk) => { stdout += chunk; });
		child.stderr.on('data', (chunk) => { stderr += chunk; });
		child.on('error', (error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			reject(error);
		});
		child.on('close', (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			let result;
			try { result = JSON.parse(stdout.trim()); } catch {
				reject(new Error(`ima UIA 返回格式无效${code ? `（退出码 ${code}）` : ''}`));
				return;
			}
			if (!result || result.ok !== true) {
				reject(new Error(safeError(result && result.error || stderr || 'ima 官方界面操作失败', [request.apiKey])));
				return;
			}
			resolve(result);
		});
		child.stdin.end(JSON.stringify(request), 'utf8');
	});
}

async function invokeUi(request, secrets = []) {
	const session = uiWindowSession;
	const wireRequest = session ? {
		...request,
		session: true,
		...(session.state ? { windowState: session.state } : {}),
	} : request;
	try {
		const result = uiRunner ? await uiRunner(wireRequest) : await runPowerShell(wireRequest);
		if (!result || result.ok !== true) throw new Error(result && result.error || 'ima 官方界面操作失败');
		if (session && result.windowState) session.state = result.windowState;
		if (request.operation === 'beginSession' && !session.state) throw new Error('ima 无感配置窗口初始化失败');
		return result;
	} catch (error) {
		throw new Error(safeError(error, [...secrets, request.apiKey]));
	}
}

function storage() {
	if (safeStorageAdapter) return safeStorageAdapter;
	try {
		const electron = require('electron');
		if (electron && electron.safeStorage) return electron.safeStorage;
	} catch {}
	return null;
}

function backupFile(client) {
	return client && client.imaBackupFile || path.join(os.homedir(), '.ccb', 'ima-backup.json');
}

function encryptSnapshot(snapshot) {
	const adapter = storage();
	if (!adapter || !adapter.isEncryptionAvailable()) throw new Error('Windows 安全存储不可用，无法安全备份 ima 配置与密钥');
	return JSON.stringify({
		version: 1,
		encryption: ENCRYPTION,
		data: adapter.encryptString(JSON.stringify(snapshot)).toString('base64'),
	});
}

function decryptSnapshot(text) {
	const envelope = JSON.parse(text);
	const adapter = storage();
	if (envelope.version !== 1 || envelope.encryption !== ENCRYPTION || !adapter || !adapter.isEncryptionAvailable()) {
		throw new Error('ima 配置备份无法解密或格式不受支持');
	}
	const snapshot = JSON.parse(adapter.decryptString(Buffer.from(envelope.data, 'base64')));
	if (!snapshot || snapshot.version !== 1 || typeof snapshot.active !== 'boolean'
		|| !snapshot.originalPreferred || typeof snapshot.originalPreferred.ask !== 'string'
		|| typeof snapshot.originalPreferred.copilot !== 'string'
		|| !Array.isArray(snapshot.ownedModels) || snapshot.ownedModels.some((id) => typeof id !== 'string')
		|| (snapshot.config !== null && (!snapshot.config || !Array.isArray(snapshot.config.models)
			|| typeof snapshot.config.apiKey !== 'string' || typeof snapshot.config.apiUri !== 'string'
			|| typeof snapshot.config.defaultModel !== 'string'))) {
		throw new Error('ima 配置备份内容无效，已停止写入');
	}
	return snapshot;
}

function writeTextAtomic(file, text) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
	fs.renameSync(tmp, file);
}

function saveSnapshot(client, snapshot) {
	writeTextAtomic(backupFile(client), encryptSnapshot(snapshot));
}

function loadSnapshot(client) {
	const file = backupFile(client);
	return fs.existsSync(file) ? decryptSnapshot(fs.readFileSync(file, 'utf8')) : null;
}

function validateInspection(result) {
	if (!result || !Array.isArray(result.models) || result.models.some((id) => typeof id !== 'string')
		|| !result.preferred || typeof result.preferred.ask !== 'string' || typeof result.preferred.copilot !== 'string') {
		throw new Error('ima 模型设置页返回内容不完整，已停止写入');
	}
	return result;
}

async function inspect(exe) {
	return validateInspection(await invokeUi({ operation: 'inspect', exePath: exe }));
}

function duplicates(names) {
	const seen = new Set();
	const repeated = new Set();
	for (const name of names) {
		if (seen.has(name)) repeated.add(name);
		seen.add(name);
	}
	return [...repeated];
}

function modelRequest(operation, exe, cfg, modelName, extra = {}) {
	return {
		operation, exePath: exe, modelName,
		apiUri: cfg.apiUri, apiKey: cfg.apiKey, ...extra,
	};
}

async function readManagedModels(exe, snapshot) {
	const result = {};
	for (const modelName of snapshot && snapshot.ownedModels || []) {
		const current = await invokeUi({ operation: 'inspectModel', exePath: exe, modelName });
		if (current.exists) result[modelName] = current;
	}
	return result;
}

async function restoreAttempt(exe, previous, attempt, log) {
	const errors = [];
	const secrets = [attempt.config.apiKey, previous && previous.config && previous.config.apiKey];
	const run = async (request) => {
		try { await invokeUi(request, secrets); } catch (error) { errors.push(error.message); }
	};
	if (previous && previous.active && previous.config) {
		for (const modelName of attempt.created) {
			await run(modelRequest('delete', exe, attempt.config, modelName, { expectedApiUri: attempt.config.apiUri }));
		}
		for (const modelName of new Set([...attempt.updated, ...attempt.deleted])) {
			await run(modelRequest('update', exe, previous.config, modelName, { allowMissing: true }));
		}
		if (attempt.preferredChanged) {
			for (const scene of ['ask', 'copilot']) {
				await run({ operation: 'setPreferred', exePath: exe, scene, modelName: previous.config.defaultModel });
			}
		}
	} else {
		for (const modelName of attempt.created) {
			await run(modelRequest('delete', exe, attempt.config, modelName, { expectedApiUri: attempt.config.apiUri }));
		}
		if (attempt.preferredChanged) {
			for (const scene of ['ask', 'copilot']) {
				if (attempt.originalPreferred[scene]) {
					await run({ operation: 'setPreferred', exePath: exe, scene, modelName: attempt.originalPreferred[scene] });
				}
			}
		}
	}
	if (errors.length) log(`ima 失败恢复未全部完成：${errors.join('；')}`);
	return errors;
}

async function applyImaSession(exe, rawCfg, log, client) {
	const cfg = normalizeConfig(rawCfg);
	const previous = loadSnapshot(client);
	if (previous && !previous.active) throw new Error('ima 存在未完成的首次配置，请先执行回滚后再试');
	if (previous && (!previous.config || !previous.ownedModels.length)) throw new Error('ima 配置备份状态不完整，已停止写入');
	const before = await inspect(exe);
	const repeated = duplicates(before.models);
	if (repeated.some((name) => cfg.models.includes(name) || previous && previous.ownedModels.includes(name))) {
		throw new Error('ima 中存在同名自定义模型，无法安全区分，请先在 ima 中整理后重试');
	}
	const originalPreferred = previous ? previous.originalPreferred : before.preferred;
	if (!originalPreferred.ask || !originalPreferred.copilot) throw new Error('ima 首选模型尚未加载完成，请稍后重试');
	const managedBefore = await readManagedModels(exe, previous);
	for (const [modelName, current] of Object.entries(managedBefore)) {
		if (current.apiUri !== previous.config.apiUri) {
			throw new Error(`CCB 管理的 ima 模型「${modelName}」已被修改，已停止写入；请先手动检查或回滚`);
		}
	}
	const existing = new Set(before.models);
	const skipped = cfg.models.filter((name) => existing.has(name) && !(previous && previous.ownedModels.includes(name)));
	if (skipped.includes(cfg.defaultModel)) {
		throw new Error('ima 已存在同名的默认模型且不属于 CCB，已停止写入；请先在 ima 中删除该条目或选择其他默认模型');
	}
	const ownedAfter = [];
	const rejected = [];
	const limited = [];
	let limitReached = false;
	const writeOrder = [cfg.defaultModel, ...cfg.models.filter((name) => name !== cfg.defaultModel)];
	if (!previous) saveSnapshot(client, { version: 1, active: false, originalPreferred, config: null, ownedModels: [] });
	const attempt = {
		config: cfg, originalPreferred,
		created: [], updated: [], deleted: [], preferredChanged: false,
	};
	try {
		for (const modelName of writeOrder) {
			if (skipped.includes(modelName)) continue;
			if (limitReached && !existing.has(modelName)) {
				limited.push(modelName);
				log(`ima 自定义模型数量已达到上限，跳过：${modelName}`);
				continue;
			}
			if (existing.has(modelName)) {
				const unchanged = previous && previous.config.apiUri === cfg.apiUri
					&& previous.config.apiKey === cfg.apiKey && previous.config.models.includes(modelName);
				if (!unchanged) {
					attempt.updated.push(modelName);
					const result = await invokeUi(modelRequest('update', exe, cfg, modelName, { expectedApiUri: previous.config.apiUri }), [cfg.apiKey, previous.config.apiKey]);
					if (result.status === 'missing') attempt.updated.splice(attempt.updated.indexOf(modelName), 1);
				}
				ownedAfter.push(modelName);
			} else {
				attempt.created.push(modelName);
				log(`正在无感配置 ima 模型：${modelName}`);
				try {
					let result;
					for (let tryIndex = 0; tryIndex < 2; tryIndex++) {
						try {
							result = await invokeUi(modelRequest('add', exe, cfg, modelName), [cfg.apiKey]);
							if (tryIndex > 0 && result.status === 'exists') result = { ok: true, status: 'added' };
						} catch (error) {
							const slowUpstream = /ima 官方保存失败：校验失败，API接口长时间未响应/.test(error.message);
							if (!slowUpstream && !/ima 官方保存未完成/.test(error.message)) {
								throw new Error(`模型「${modelName}」${error.message}`);
							}
							const saved = await invokeUi({ operation: 'inspectModel', exePath: exe, modelName, waitMs: 15000 }, [cfg.apiKey]);
							if (saved.exists) {
								if (saved.apiUri !== cfg.apiUri) throw new Error(`模型「${modelName}」保存后读回接口地址不一致`);
								result = { ok: true, status: 'added' };
							} else {
								if (tryIndex === 0 && slowUpstream) {
									log(`模型「${modelName}」上游校验未响应，读回确认未保存后仅重试一次`);
									continue;
								}
								throw new Error(`模型「${modelName}」${error.message}`);
							}
						}
						if (result) break;
					}
					if (result.status === 'exists') attempt.created.splice(attempt.created.indexOf(modelName), 1);
					existing.add(modelName);
					ownedAfter.push(modelName);
				} catch (error) {
					if (modelName === cfg.defaultModel || !/ima 官方保存失败：校验失败|ima 官方保存未完成|ima 官方保存失败：模型数量达到上限/.test(error.message)) throw error;
					const saved = await invokeUi({ operation: 'inspectModel', exePath: exe, modelName, waitMs: 15000 }, [cfg.apiKey]);
					if (saved.exists) {
						if (saved.apiUri !== cfg.apiUri) throw new Error(`模型「${modelName}」校验失败后读回接口地址不一致`);
						await invokeUi(modelRequest('delete', exe, cfg, modelName, { expectedApiUri: cfg.apiUri }), [cfg.apiKey]);
					}
					if (/ima 官方保存失败：模型数量达到上限/.test(error.message)) {
						limitReached = true;
						limited.push(modelName);
						log(`ima 自定义模型数量已达到上限，跳过：${modelName}`);
					} else {
						rejected.push(modelName);
						log(`模型「${modelName}」未完成 ima 官方校验，已跳过；其余模型继续配置`);
					}
				}
			}
		}
		for (const modelName of previous && previous.ownedModels || []) {
			if (cfg.models.includes(modelName)) continue;
			attempt.deleted.push(modelName);
			const result = await invokeUi(modelRequest('delete', exe, previous.config, modelName, { expectedApiUri: previous.config.apiUri }), [previous.config.apiKey]);
			if (result.status === 'missing') attempt.deleted.splice(attempt.deleted.indexOf(modelName), 1);
			existing.delete(modelName);
		}
		for (const scene of ['ask', 'copilot']) {
			attempt.preferredChanged = true;
			await invokeUi({ operation: 'setPreferred', exePath: exe, scene, modelName: cfg.defaultModel });
		}
		const after = await inspect(exe);
		for (const modelName of [...rejected, ...limited]) {
			if (after.models.includes(modelName)) throw new Error(`写后校验失败：未写入的模型「${modelName}」仍出现在列表中`);
		}
		for (const modelName of ownedAfter) {
			if (!after.models.includes(modelName)) throw new Error(`写后校验失败：ima 中未找到模型「${modelName}」`);
			const saved = await invokeUi({ operation: 'inspectModel', exePath: exe, modelName });
			if (!saved.exists || saved.apiUri !== cfg.apiUri) throw new Error(`写后校验失败：模型「${modelName}」的接口地址不一致`);
		}
		if (after.preferred.ask !== cfg.defaultModel || after.preferred.copilot !== cfg.defaultModel) {
			throw new Error('写后校验失败：问问ima或我的copilot的首选模型未生效');
		}
		saveSnapshot(client, {
			version: 1, active: true, originalPreferred,
			config: { ...cfg, models: [...ownedAfter] }, ownedModels: [...ownedAfter], appliedAt: new Date().toISOString(),
		});
	} catch (error) {
		const recoveryErrors = await restoreAttempt(exe, previous, attempt, log);
		if (previous) saveSnapshot(client, previous);
		else if (recoveryErrors.length) {
			saveSnapshot(client, {
				version: 1, active: true, originalPreferred,
				config: cfg, ownedModels: [...attempt.created], appliedAt: new Date().toISOString(),
			});
		} else {
			try { fs.rmSync(backupFile(client), { force: true }); } catch {}
		}
		throw new Error(`${safeError(error, [cfg.apiKey, previous && previous.config && previous.config.apiKey])}${recoveryErrors.length ? '；失败恢复未全部完成，请使用回滚并检查 ima 模型设置' : '；已恢复本次写入前的状态'}`);
	}
	log(`已通过 ima 官方模型设置写入 ${ownedAfter.length} 个 CCB 模型`);
	log(`已将「问问ima」和「我的copilot」的首选模型设为 ${cfg.defaultModel}`);
	const warnings = [];
	if (rejected.length) warnings.push(`ima 官方校验未通过，已跳过 ${rejected.length} 个模型：${rejected.join('、')}；其余 ${ownedAfter.length} 个 CCB 模型已写入`);
	if (limited.length) warnings.push(`ima 自定义模型数量已达到上限，未写入 ${limited.length} 个模型：${limited.join('、')}`);
	if (skipped.length) warnings.push(`ima 已有 ${skipped.length} 个同名自定义模型，已保留且未覆盖；如要使用 CCB，请先在 ima 中删除对应同名条目后重试`);
	for (const warning of warnings) log(warning);
	const warning = warnings.join('；');
	return { ok: true, models: ownedAfter.length, defaultModel: cfg.defaultModel, keepRunning: true, ...(warning ? { warning } : {}) };
}

async function rollbackImaSession(exe, log, client) {
	const snapshot = loadSnapshot(client);
	if (!snapshot || !snapshot.active) {
		log('没有找到需要回滚的 ima 配置备份。');
		return { ok: true, keepRunning: true };
	}
	if (!snapshot.config) throw new Error('ima 配置备份状态不完整，已停止回滚');
	const before = await inspect(exe);
	const managed = await readManagedModels(exe, snapshot);
	for (const [modelName, current] of Object.entries(managed)) {
		if (current.apiUri !== snapshot.config.apiUri) {
			throw new Error(`CCB 管理的 ima 模型「${modelName}」已被修改，已停止回滚以避免覆盖用户修改`);
		}
	}
	const secrets = [snapshot.config.apiKey];
	const preferredRestores = [];
	try {
		for (const scene of ['ask', 'copilot']) {
			if (before.preferred[scene] === snapshot.config.defaultModel && snapshot.originalPreferred[scene]
				&& snapshot.originalPreferred[scene] !== snapshot.config.defaultModel) {
				preferredRestores.push(scene);
				await invokeUi({ operation: 'setPreferred', exePath: exe, scene, modelName: snapshot.originalPreferred[scene] }, secrets);
			}
		}
	} catch (error) {
		const recovery = [];
		for (const scene of preferredRestores) {
			try { await invokeUi({ operation: 'setPreferred', exePath: exe, scene, modelName: snapshot.config.defaultModel }, secrets); }
			catch (restoreError) { recovery.push(restoreError.message); }
		}
		throw new Error(`${safeError(error, secrets)}${recovery.length ? `；首选模型恢复失败：${recovery.join('；')}` : '；已恢复 CCB 首选模型，未删除任何模型'}`);
	}
	for (const modelName of snapshot.ownedModels) {
		if (!managed[modelName]) continue;
		await invokeUi(modelRequest('delete', exe, snapshot.config, modelName, { expectedApiUri: snapshot.config.apiUri }), secrets);
	}
	const after = await inspect(exe);
	if (snapshot.ownedModels.some((name) => after.models.includes(name))) throw new Error('ima 回滚校验失败：仍有 CCB 管理的模型未删除');
	fs.rmSync(backupFile(client), { force: true });
	log('已仅删除 CCB 管理的 ima 模型，其他自定义模型均保留。');
	log('已恢复配置前的「问问ima」和「我的copilot」首选模型；用户后来手动切换的选择不会被覆盖。');
	return { ok: true, keepRunning: true };
}

async function withRunningClient(client, detected, log, fn) {
	if (uiRunner) {
		const exe = client.exeNames && client.exeNames[0] || 'ima.copilot.exe';
		return fn(exe);
	}
	const { findLaunchExe, launchClient, isClientRunning } = require('./launcher');
	const exe = findLaunchExe(client, detected);
	if (!exe) throw new Error('未找到 ima 程序位置，请点击「详情」手动选择安装目录');
	if (uiWindowSession) throw new Error('已有 ima 配置或回滚正在进行，请等待完成后再试');
	const running = isClientRunning(client);
	if (running === null) throw new Error('暂时无法确认 ima 进程状态，请稍后重试；未关闭或重启 ima');
	if (!running) {
		log('正在启动 ima，并等待官方模型设置页就绪…');
		const launched = await launchClient(client.id, detected);
		if (!launched || launched.status === 'failed') throw new Error(launched && launched.message || 'ima 启动失败');
	} else {
		log('复用正在运行的 ima，无感写入官方模型设置，不关闭用户进程。');
	}
	const session = { state: null };
	uiWindowSession = session;
	let failure = null;
	try {
		await invokeUi({ operation: 'beginSession', exePath: exe });
		return await fn(exe);
	} catch (error) {
		failure = error;
		throw error;
	} finally {
		try {
			await invokeUi({ operation: 'endSession', exePath: exe });
		} catch (error) {
			if (failure) log(`ima 窗口状态恢复失败：${error.message}`);
			else throw new Error(`ima 窗口状态恢复失败：${error.message}`);
		} finally {
			uiWindowSession = null;
		}
	}
}

async function writeIma(cfg, log, client, detected) {
	return withRunningClient(client, detected, log, (exe) => applyImaSession(exe, cfg, log, client));
}

async function rollbackIma(log, client, detected) {
	return withRunningClient(client, detected, log, (exe) => rollbackImaSession(exe, log, client));
}

function setImaSafeStorage(adapter) {
	safeStorageAdapter = adapter || null;
}

function setImaUiRunner(runner) {
	uiRunner = typeof runner === 'function' ? runner : null;
}

module.exports = {
	writeIma, rollbackIma, applyImaSession, rollbackImaSession,
	normalizeConfig, chatCompletionsUrl, loadSnapshot, saveSnapshot,
	setImaSafeStorage, setImaUiRunner,
};
