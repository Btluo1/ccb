'use strict';

/**
 * DeepSeek Harness（官方桌面版 0.3.0-rc.2）本地模型写入器
 *
 * 客户端形态：Electron 外壳（DeepSeek Harness.exe），harness 数据根是 $DSH_HOME（默认 ~/.dsh），
 * 桌面端只跑 profiles/desktop 这一个 profile。配置完全是本地文件：
 *
 *   ~/.dsh/profiles/desktop/cordis.patch.yml  —— profile 的 Cordis patch（设置页自己写的那一层）
 *   ~/.dsh/.credentials.yaml                  —— 凭据存储（refs: 环境变量名 → 密钥）
 *
 * 关键取证结论（官方 app.asar 内的 dsh-app-boot / dsh-llm-pi-ai / dsh-credentials-local）：
 *   - patch 文件必须解析成 YAML 序列；空文件或只有注释会让启动失败（Expected a patch list）。
 *   - patch 语义：`{ insert: [条目] }` 追加到根条目列表（patch 自己带 id 表示插进那个 group）；
 *     其余 patch 必须带非空 id，config 整体替换而非深合并；未知 id 只告警跳过。
 *   - 加路由不能重写适配器条目的 `providers` 字典（会替换掉此前各层的整个字典），改为追加一个
 *     提供方条目 `@deepseek-ai/dsh-llm-pi-ai/provider`：config.provider 是路由键，其余字段是
 *     路由 profile。路由键不是 pi-ai 内置提供方时必须声明 api / baseURL / models。
 *   - 密钥不写进 patch：条目用 apiKeyEnv 指名一个凭据引用，密钥存 .credentials.yaml 的 refs。
 *   - 请求走 OpenAI SDK（baseURL + /chat/completions，Bearer 密钥）。
 *
 * 写入前客户端必须完全退出（托盘常驻；配置只在启动时组合一次）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const yaml = require('js-yaml');

const ROUTE = 'ccb';
const ROW_ID = 'llm-pi-ai-ccb';
const ROW_PLUGIN = '@deepseek-ai/dsh-llm-pi-ai/provider';
const DEFAULT_MODEL_ID = 'agent-default-model';
const CREDENTIAL_REF = 'CCB_API_KEY';
const DISPLAY_NAME = 'CCB';
const PROTOCOL = 'openai-completions';
const CONTEXT_WINDOW = 128000;
const MAX_TOKENS = 8192;
const PROFILE = 'desktop';
const PATCH_FILE = 'cordis.patch.yml';
const CREDENTIALS_FILE = '.credentials.yaml';
const BLOCK_START = '# >>> CCB 一键配置 >>>';
const BLOCK_END = '# <<< CCB 一键配置 <<<';
/** dsh-credentials 的 API Key 合法性：可打印 ASCII，不含空格（放不进 HTTP 头） */
const LEGAL_API_KEY = /^[\x21-\x7E]+$/;

/** patch 里允许 `!!js` 表达式（DSH 自己就用它写 root），解析时当成占位对象而不是报错 */
const PATCH_SCHEMA = yaml.CORE_SCHEMA.extend([
	new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: (data) => ({ __ccbJsExpression: data }) }),
]);

function isObject(value) {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

function normalizedModels(cfg) {
	return [...new Set((cfg.models || []).map((id) => String(id || '').trim()).filter(Boolean))];
}

function normalizedBaseUrl(value) {
	return String(value || '').trim()
		.replace(/\/+$/, '')
		.replace(/\/(?:chat\/completions|responses)$/i, '')
		.replace(/\/+$/, '');
}

function pickDefaultModel(cfg, models) {
	return cfg.defaultModel && models.includes(cfg.defaultModel) ? cfg.defaultModel : models[0];
}

/** 数据根目录：client.dshHome（测试覆盖）→ $DSH_HOME → 检测到的 homeDir → ~/.dsh */
function resolveHome(client, detected, home = os.homedir()) {
	if (client && client.dshHome) return client.dshHome;
	const env = process.env.DSH_HOME;
	if (env && env.trim()) return env.trim();
	const details = (detected && detected.details) || {};
	if (details.homeDir) return details.homeDir;
	return path.join(home, (client && client.homeDir) || '.dsh');
}

function readBytes(file) {
	return fs.existsSync(file) ? fs.readFileSync(file) : null;
}

function temporaryFile(file) {
	return `${file}.ccb-tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function atomicWrite(file, content) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temporary = temporaryFile(file);
	try {
		fs.writeFileSync(temporary, content, { flag: 'wx' });
		fs.renameSync(temporary, file);
	} catch (error) {
		try { fs.rmSync(temporary, { force: true }); } catch {}
		throw error;
	}
}

function backupOnce(file, log) {
	const backup = `${file}.bak`;
	if (!fs.existsSync(file) || fs.existsSync(backup)) return;
	fs.copyFileSync(file, backup);
	log(`已备份 ${path.basename(file)} → ${path.basename(backup)}`);
}

function restoreBytes(file, original) {
	if (original) atomicWrite(file, original);
	else fs.rmSync(file, { force: true });
}

/* ---------- 文本层：按行改写，保留用户的注释与 `!!js` ---------- */

function splitText(text) {
	const eol = text.includes('\r\n') ? '\r\n' : '\n';
	return { lines: text.split(/\r?\n/), eol };
}

function joinLines(lines, eol) {
	return lines.join(eol);
}

function lineIndent(line) {
	return line.length - line.trimStart().length;
}

function isBlankOrComment(line) {
	const trimmed = line.trim();
	return trimmed === '' || trimmed.startsWith('#');
}

/** 摘掉上一轮写入的 CCB 配置块（连同结束标记行） */
function stripBlock(lines) {
	const start = lines.findIndex((line) => line.trim() === BLOCK_START);
	if (start === -1) return { lines, found: false };
	const end = lines.findIndex((line, index) => index > start && line.trim() === BLOCK_END);
	if (end === -1) throw new Error(`${PATCH_FILE} 里的 CCB 配置块缺少结束标记，未修改任何数据`);
	return { lines: [...lines.slice(0, start), ...lines.slice(end + 1)], found: true };
}

function parsePatch(text) {
	try {
		return yaml.load(text, { schema: PATCH_SCHEMA });
	} catch (error) {
		throw new Error(`${PATCH_FILE} 不是有效的 YAML patch（${error.reason || error.message}），未修改任何数据`);
	}
}

function parseCredentials(text) {
	let data;
	try {
		data = yaml.load(text, { schema: yaml.CORE_SCHEMA });
	} catch (error) {
		throw new Error(`${CREDENTIALS_FILE} 不是有效 YAML（${error.reason || error.message}），未修改任何数据`);
	}
	if (data === undefined || data === null) return {};
	if (!isObject(data)) throw new Error(`${CREDENTIALS_FILE} 的根不是映射，未修改任何数据`);
	return data;
}

function hasEntryId(node, id) {
	if (Array.isArray(node)) return node.some((item) => hasEntryId(item, id));
	if (isObject(node)) return node.id === id || Object.values(node).some((value) => hasEntryId(value, id));
	return false;
}

/** 文件末尾只留一个换行：重复执行时不会每轮多攒一个空行 */
function normalizedTail(lines) {
	const next = lines.slice();
	while (next.length && next[next.length - 1].trim() === '') next.pop();
	next.push('');
	return next;
}

/** 空列表模板里的 `[]` 所在行 */
function findEmptyListLine(lines) {
	return lines.findIndex((line) => {
		if (!line.trim().startsWith('[')) return false;
		return line.replace(/#.*$/, '').trim() === '[]';
	});
}

/* ---------- 配置形态 ---------- */

function rowEntry(models, baseUrl) {
	return {
		id: ROW_ID,
		name: ROW_PLUGIN,
		config: {
			provider: ROUTE,
			displayName: DISPLAY_NAME,
			apiKeyEnv: CREDENTIAL_REF,
			api: PROTOCOL,
			baseURL: baseUrl,
			/* 网关不是 api.openai.com：别发 store 字段，输出上限用 max_tokens（pi-ai 默认发 max_completion_tokens） */
			compat: { supportsStore: false, maxTokensField: 'max_tokens' },
			models: models.map((id) => ({ id, contextWindow: CONTEXT_WINDOW, maxTokens: MAX_TOKENS, input: ['text'] })),
		},
	};
}

function buildPatches(models, baseUrl, defaultModel) {
	return [
		{ insert: [rowEntry(models, baseUrl)] },
		{ id: DEFAULT_MODEL_ID, config: { provider: ROUTE, model: defaultModel } },
	];
}

function blockLines(models, baseUrl, defaultModel) {
	const body = yaml.dump(buildPatches(models, baseUrl, defaultModel), { schema: yaml.CORE_SCHEMA, lineWidth: -1, noRefs: true })
		.split('\n');
	if (body[body.length - 1] === '') body.pop();
	return [BLOCK_START, ...body, BLOCK_END];
}

function buildPatchText(original, models, baseUrl, defaultModel) {
	const baseText = original === null ? '' : original.toString('utf8');
	const { lines, eol } = splitText(baseText);
	const stripped = stripBlock(lines);
	const base = parsePatch(joinLines(stripped.lines, eol));
	if (base !== undefined && base !== null && !Array.isArray(base)) {
		throw new Error(`${PATCH_FILE} 的根不是 patch 列表，未修改任何数据`);
	}
	if (Array.isArray(base) && hasEntryId(base, ROW_ID)) {
		throw new Error(`${PATCH_FILE} 里已有 id 为 ${ROW_ID} 的条目（不在 CCB 配置块内），未修改任何数据`);
	}

	const block = blockLines(models, baseUrl, defaultModel);
	const tail = normalizedTail(stripped.lines);
	let next;
	if (Array.isArray(base) && base.length > 0) {
		next = [...tail, '', ...block, ''];
	} else if (Array.isArray(base)) {
		const index = findEmptyListLine(stripped.lines);
		if (index === -1) throw new Error(`${PATCH_FILE} 是空列表但找不到 [] 所在行，未修改任何数据`);
		next = [...stripped.lines.slice(0, index), ...block, ...stripped.lines.slice(index + 1)];
		if (next[next.length - 1] !== '') next.push('');
	} else if (stripped.found) {
		/* 上一轮写入把模板里的 [] 吃掉了：注释原样保留，直接接回配置块 */
		next = [...tail, ...block, ''];
	} else {
		throw new Error(`${PATCH_FILE} 是空文件或只有注释，DeepSeek Harness 启动会失败（Expected a patch list），未修改任何数据`);
	}
	return joinLines(next, eol);
}

function findInsertedRow(patches) {
	for (const patch of patches) {
		if (!patch || !Array.isArray(patch.insert)) continue;
		const hit = patch.insert.find((entry) => entry && entry.id === ROW_ID);
		if (hit) return hit;
	}
	return null;
}

function verifyPatchText(text, models, baseUrl, defaultModel) {
	const data = parsePatch(text);
	if (!Array.isArray(data)) throw new Error(`${PATCH_FILE} 写入后不是 patch 列表`);
	const row = findInsertedRow(data);
	if (!row || JSON.stringify(row) !== JSON.stringify(rowEntry(models, baseUrl))) {
		throw new Error(`${PATCH_FILE} 写入后校验失败（提供方条目）`);
	}
	const model = data.filter((patch) => patch && patch.id === DEFAULT_MODEL_ID).pop();
	if (!model || JSON.stringify(model.config) !== JSON.stringify({ provider: ROUTE, model: defaultModel })) {
		throw new Error(`${PATCH_FILE} 写入后校验失败（默认模型）`);
	}
}

/** 回滚摘掉配置块后，注释-only 的文件要补回 `[]`，否则客户端起不来 */
function ensurePatchList(lines) {
	let data;
	try {
		data = parsePatch(joinLines(lines, '\n'));
	} catch {
		return lines;
	}
	if (data !== undefined && data !== null) return lines;
	const next = lines.slice();
	while (next.length && next[next.length - 1].trim() === '') next.pop();
	next.push('[]', '');
	return next;
}

/* ---------- 凭据（文本层，只动 refs 里的 CCB_API_KEY） ---------- */

function scalar(value) {
	return yaml.dump(value, { schema: yaml.CORE_SCHEMA, lineWidth: -1, noRefs: true }).replace(/\n$/, '');
}

function findBlockEnd(lines, headerIndex) {
	for (let index = headerIndex + 1; index < lines.length; index += 1) {
		if (isBlankOrComment(lines[index])) continue;
		if (lineIndent(lines[index]) === 0) return index;
	}
	return lines.length;
}

function childIndent(lines, headerIndex, blockEnd) {
	for (let index = headerIndex + 1; index < blockEnd; index += 1) {
		if (isBlankOrComment(lines[index])) continue;
		return ' '.repeat(lineIndent(lines[index]));
	}
	return '  ';
}

function findKeyLine(lines, from, blockEnd, indent) {
	for (let index = from; index < blockEnd; index += 1) {
		if (isBlankOrComment(lines[index])) continue;
		if (lineIndent(lines[index]) !== indent.length) continue;
		if (/^["']?CCB_API_KEY["']?\s*:/.test(lines[index].trimStart())) return index;
	}
	return -1;
}

function findEntryEnd(lines, keyIndex, blockEnd) {
	const indent = lineIndent(lines[keyIndex]);
	let end = keyIndex + 1;
	for (let index = keyIndex + 1; index < blockEnd; index += 1) {
		if (isBlankOrComment(lines[index])) continue;
		if (lineIndent(lines[index]) <= indent) break;
		end = index + 1;
	}
	return end;
}

function buildCredentialsText(original, apiKey) {
	const value = scalar(apiKey);
	if (original === null) return `version: 1\nrefs:\n  ${CREDENTIAL_REF}: ${value}\n`;

	const baseText = original.toString('utf8');
	const data = parseCredentials(baseText);
	const { lines, eol } = splitText(baseText);

	if (Object.keys(data).length === 0) {
		/* 空文档 / 只有注释：DSH 视为空存储，补一个 version 1 文档 */
		const next = lines.slice();
		if (next.length && next[next.length - 1] !== '') next.push('');
		next.push('version: 1', 'refs:', `  ${CREDENTIAL_REF}: ${value}`, '');
		return joinLines(next, eol);
	}
	if (!('version' in data)) {
		throw new Error(`${CREDENTIALS_FILE} 还是预发布版的扁平布局（没有 version），未修改任何数据；请先启动一次 DeepSeek Harness 让它升级`);
	}
	if (data.version !== 1) {
		throw new Error(`${CREDENTIALS_FILE} 声明的 version 是 ${JSON.stringify(data.version)}，本写入器只认 version 1，未修改任何数据`);
	}
	if (data.refs !== undefined && data.refs !== null && !isObject(data.refs)) {
		throw new Error(`${CREDENTIALS_FILE} 的 refs 不是映射，未修改任何数据`);
	}
	if (data.refs === undefined) {
		const next = lines.slice();
		if (next.length && next[next.length - 1] !== '') next.push('');
		next.push('refs:', `  ${CREDENTIAL_REF}: ${value}`, '');
		return joinLines(next, eol);
	}

	const refsIndex = lines.findIndex((line) => /^refs\s*:/.test(line));
	if (refsIndex === -1) throw new Error(`${CREDENTIALS_FILE} 里的 refs 段无法定位（键被引号包住或写法特殊），未修改任何数据`);
	const rest = lines[refsIndex].slice(lines[refsIndex].indexOf(':') + 1).replace(/#.*$/, '').trim();
	if (rest) throw new Error(`${CREDENTIALS_FILE} 的 refs 写成了行内值，未修改任何数据`);

	const blockEnd = findBlockEnd(lines, refsIndex);
	const indent = childIndent(lines, refsIndex, blockEnd);
	const keyIndex = findKeyLine(lines, refsIndex + 1, blockEnd, indent);
	if (keyIndex === -1) {
		return joinLines([...lines.slice(0, refsIndex + 1), `${indent}${CREDENTIAL_REF}: ${value}`, ...lines.slice(refsIndex + 1)], eol);
	}
	const entryEnd = findEntryEnd(lines, keyIndex, blockEnd);
	const keyIndent = ' '.repeat(lineIndent(lines[keyIndex]));
	return joinLines([...lines.slice(0, keyIndex), `${keyIndent}${CREDENTIAL_REF}: ${value}`, ...lines.slice(entryEnd)], eol);
}

function verifyCredentialsText(text, apiKey) {
	const data = parseCredentials(text);
	if (!isObject(data.refs) || data.refs[CREDENTIAL_REF] !== apiKey) {
		throw new Error(`${CREDENTIALS_FILE} 写入后校验失败`);
	}
}

function removeCredentialRef(lines) {
	const refsIndex = lines.findIndex((line) => /^refs\s*:/.test(line));
	if (refsIndex === -1) return null;
	const blockEnd = findBlockEnd(lines, refsIndex);
	const indent = childIndent(lines, refsIndex, blockEnd);
	const keyIndex = findKeyLine(lines, refsIndex + 1, blockEnd, indent);
	if (keyIndex === -1) return null;
	return [...lines.slice(0, keyIndex), ...lines.slice(findEntryEnd(lines, keyIndex, blockEnd))];
}

/** home patch 在 profile patch 之后生效：它若也声明了同一条路由或默认模型，CCB 的写入会被盖掉 */
function shadowWarning(homeDir) {
	const file = path.join(homeDir, PATCH_FILE);
	if (!fs.existsSync(file)) return null;
	let text;
	try {
		text = fs.readFileSync(file, 'utf8');
	} catch {
		return null;
	}
	const shadows = text.includes(ROW_ID)
		|| new RegExp(`^\\s*provider:\\s*["']?${ROUTE}["']?\\s*$`, 'm').test(text)
		|| /^\s*id:\s*["']?agent-default-model["']?\s*$/m.test(text);
	return shadows
		? `${file} 里也有 ${ROUTE} 路由或默认模型条目：home patch 在 profile patch 之后生效，CCB 写入的配置可能被它覆盖。`
		: null;
}

async function writeDsh(cfg, log, client, detected) {
	const models = normalizedModels(cfg);
	if (!models.length) throw new Error('请至少选择一个模型');
	const apiKey = String(cfg.apiKey || '').trim();
	if (!apiKey) throw new Error('缺少 API Key');
	if (!LEGAL_API_KEY.test(apiKey)) throw new Error('API Key 含有非法字符（只能是可打印 ASCII，不含空格）');
	const baseUrl = normalizedBaseUrl(cfg.apiBase);
	if (!baseUrl) throw new Error('缺少服务地址');

	const homeDir = resolveHome(client, detected);
	const profileDir = path.join(homeDir, 'profiles', PROFILE);
	if (!fs.existsSync(profileDir)) {
		throw new Error(`未找到 DeepSeek Harness 的 profile 目录（${profileDir}），请先启动一次 DeepSeek Harness 完成初始化`);
	}
	const patchFile = path.join(profileDir, PATCH_FILE);
	const credentialsFile = path.join(homeDir, CREDENTIALS_FILE);
	const originalPatch = readBytes(patchFile);
	const originalCredentials = readBytes(credentialsFile);
	const defaultModel = pickDefaultModel(cfg, models);

	const nextPatch = buildPatchText(originalPatch, models, baseUrl, defaultModel);
	const nextCredentials = buildCredentialsText(originalCredentials, apiKey);

	backupOnce(patchFile, log);
	backupOnce(credentialsFile, log);
	try {
		atomicWrite(patchFile, nextPatch);
		atomicWrite(credentialsFile, nextCredentials);
		verifyPatchText(fs.readFileSync(patchFile, 'utf8'), models, baseUrl, defaultModel);
		verifyCredentialsText(fs.readFileSync(credentialsFile, 'utf8'), apiKey);
	} catch (error) {
		try {
			restoreBytes(patchFile, originalPatch);
			restoreBytes(credentialsFile, originalCredentials);
		} catch (restoreError) {
			throw new Error(`${error.message}；恢复本轮写入前配置失败：${restoreError.message}`);
		}
		throw new Error(`${error.message}，本轮改动已恢复`);
	}

	log(`已写入 ${patchFile}（路由 ${ROUTE}，${models.length} 个模型，默认 ${defaultModel}）`);
	log(`已写入 ${credentialsFile}（凭据引用 ${CREDENTIAL_REF}）`);
	const warning = shadowWarning(homeDir);
	if (warning) log(warning);
	return { ok: true, configFile: patchFile, credentialsFile, warning: warning || undefined };
}

async function rollbackDsh(log, client, detected) {
	const homeDir = resolveHome(client, detected);
	const patchFile = path.join(homeDir, 'profiles', PROFILE, PATCH_FILE);
	const credentialsFile = path.join(homeDir, CREDENTIALS_FILE);
	let touched = false;

	const patchBackup = `${patchFile}.bak`;
	if (fs.existsSync(patchBackup)) {
		fs.copyFileSync(patchBackup, patchFile);
		log(`已恢复 ${path.basename(patchFile)}`);
		touched = true;
	} else if (fs.existsSync(patchFile)) {
		const { lines, eol } = splitText(fs.readFileSync(patchFile, 'utf8'));
		const stripped = stripBlock(lines);
		if (stripped.found) {
			atomicWrite(patchFile, joinLines(ensurePatchList(normalizedTail(stripped.lines)), eol));
			log(`已移除 ${path.basename(patchFile)} 里的 CCB 配置块，其余配置保持不变。`);
			touched = true;
		}
	}

	const credentialsBackup = `${credentialsFile}.bak`;
	if (fs.existsSync(credentialsBackup)) {
		fs.copyFileSync(credentialsBackup, credentialsFile);
		log(`已恢复 ${path.basename(credentialsFile)}`);
		touched = true;
	} else if (fs.existsSync(credentialsFile)) {
		const { lines, eol } = splitText(fs.readFileSync(credentialsFile, 'utf8'));
		const next = removeCredentialRef(lines);
		if (next) {
			atomicWrite(credentialsFile, joinLines(next, eol));
			log(`已移除 ${path.basename(credentialsFile)} 里的 ${CREDENTIAL_REF}，其余凭据保持不变。`);
			touched = true;
		}
	}

	if (!touched) log('没有找到需要回滚的 DeepSeek Harness 配置。');
	return { ok: true };
}

module.exports = {
	writeDsh,
	rollbackDsh,
	resolveHome,
	normalizedBaseUrl,
	ROUTE,
	ROW_ID,
	CREDENTIAL_REF,
	PATCH_FILE,
	CREDENTIALS_FILE,
};
