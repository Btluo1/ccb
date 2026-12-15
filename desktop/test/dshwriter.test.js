import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const {
	writeDsh,
	rollbackDsh,
	resolveHome,
	normalizedBaseUrl,
	ROUTE,
	ROW_ID,
	CREDENTIAL_REF,
} = require('../electron/lib/dshwriter');

const KEY = 'sk-ccb-dsh-test-key';
const CFG = {
	apiKey: KEY,
	apiBase: 'https://code.btluo.com/v1/chat/completions',
	models: ['glm-5.3', 'kimi-k2'],
	defaultModel: 'kimi-k2',
};

/* 与本机真实 ~/.dsh/profiles/desktop/cordis.patch.yml 同构（含 `!!js` 表达式） */
const LIVE_PATCH = `# Your patch layer for this dsh profile, applied after every bundle layer:
# a top-level YAML array of loader patch entries (id-targeted config
# overrides, disables, and insert lists; \`!!js\` expressions allowed).
- { id: computer-use-cua-driver-native, disabled: false }
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: deepseek-account
    model: deepseek-flash
    reasoningEffort: high
- id: session-persistence-jsonl
  name: '@deepseek-ai/dsh-session-persistence-jsonl'
  config:
    root: !!js dshHomePath('sessions')
- id: ui-settings
  name: "@deepseek-ai/dsh-client-ui-settings"
  config:
    enabled: true
`;

/* 全新 profile 的模板：注释 + 空列表 */
const TEMPLATE_PATCH = `# Your patch layer for this dsh profile, applied after every bundle layer:
# a top-level YAML array of loader patch entries (id-targeted config
# overrides, disables, and insert lists; \`!!js\` expressions allowed).
[]
`;

/* 与本机真实 ~/.dsh/.credentials.yaml 同构（只有 records，没有 refs） */
const LIVE_CREDENTIALS = `version: 1
records:
  client-connection/browser-session:
    kind: grant
    payload:
      version: 1
      secret: fixture-secret-a
  deepseek-account-platform/default:
    kind: grant
    payload:
      version: 1
      token: fixture-token-b
`;

const PATCH_SCHEMA = yaml.CORE_SCHEMA.extend([
	new yaml.Type('tag:yaml.org,2002:js', { kind: 'scalar', construct: (data) => ({ __js: data }) }),
]);

let dir;
let home;
let client;
let logs;
const log = (line) => logs.push(line);

const profileDir = () => path.join(home, 'profiles', 'desktop');
const patchFile = () => path.join(profileDir(), 'cordis.patch.yml');
const credentialsFile = () => path.join(home, '.credentials.yaml');
const readPatch = () => yaml.load(fs.readFileSync(patchFile(), 'utf8'), { schema: PATCH_SCHEMA });
const readCredentials = () => yaml.load(fs.readFileSync(credentialsFile(), 'utf8'), { schema: yaml.CORE_SCHEMA });

function seed(patch, credentials) {
	fs.mkdirSync(profileDir(), { recursive: true });
	if (patch !== null) fs.writeFileSync(patchFile(), patch);
	if (credentials !== null) fs.writeFileSync(credentialsFile(), credentials);
}

function insertedRow(patches) {
	for (const patch of patches) {
		const hit = patch && Array.isArray(patch.insert) && patch.insert.find((entry) => entry && entry.id === ROW_ID);
		if (hit) return hit;
	}
	return null;
}

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-dsh-'));
	home = path.join(dir, '.dsh');
	client = { dshHome: home };
	logs = [];
});

afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

describe('dshwriter 写入', () => {
	it('在真实结构的 patch 与凭据上写入路由、密钥与默认模型，其余内容原样保留', async () => {
		seed(LIVE_PATCH, LIVE_CREDENTIALS);

		const result = await writeDsh(CFG, log, client);

		expect(result.ok).toBe(true);
		expect(result.configFile).toBe(patchFile());

		const text = fs.readFileSync(patchFile(), 'utf8');
		expect(text.startsWith(LIVE_PATCH)).toBe(true);
		expect(text).toContain('!!js dshHomePath(\'sessions\')');

		const patches = readPatch();
		expect(Array.isArray(patches)).toBe(true);
		const row = insertedRow(patches);
		expect(row.name).toBe('@deepseek-ai/dsh-llm-pi-ai/provider');
		expect(row.config.provider).toBe(ROUTE);
		expect(row.config.apiKeyEnv).toBe(CREDENTIAL_REF);
		expect(row.config.api).toBe('openai-completions');
		expect(row.config.baseURL).toBe('https://code.btluo.com/v1');
		expect(row.config.compat).toEqual({ supportsStore: false, maxTokensField: 'max_tokens' });
		expect(row.config.models.map((model) => model.id)).toEqual(['glm-5.3', 'kimi-k2']);

		const defaults = patches.filter((patch) => patch.id === 'agent-default-model');
		expect(defaults).toHaveLength(2);
		expect(defaults[defaults.length - 1].config).toEqual({ provider: ROUTE, model: 'kimi-k2' });

		const credentials = readCredentials();
		expect(credentials.version).toBe(1);
		expect(credentials.refs[CREDENTIAL_REF]).toBe(KEY);
		expect(Object.keys(credentials.records)).toEqual([
			'client-connection/browser-session',
			'deepseek-account-platform/default',
		]);
		expect(fs.readFileSync(`${patchFile()}.bak`, 'utf8')).toBe(LIVE_PATCH);
		expect(fs.readFileSync(`${credentialsFile()}.bak`, 'utf8')).toBe(LIVE_CREDENTIALS);
	});

	it('重复执行只保留一份配置块，文件内容不再变化', async () => {
		seed(LIVE_PATCH, LIVE_CREDENTIALS);

		await writeDsh(CFG, log, client);
		const first = fs.readFileSync(patchFile(), 'utf8');
		const firstCredentials = fs.readFileSync(credentialsFile(), 'utf8');
		await writeDsh(CFG, log, client);

		expect(fs.readFileSync(patchFile(), 'utf8')).toBe(first);
		expect(fs.readFileSync(credentialsFile(), 'utf8')).toBe(firstCredentials);
		expect(fs.readFileSync(patchFile(), 'utf8').match(/CCB 一键配置/g)).toHaveLength(2);
		expect(insertedRow(readPatch())).not.toBeNull();
	});

	it('全新 profile 模板（注释 + []）写入时替换掉 []，回滚后补回 []', async () => {
		seed(TEMPLATE_PATCH, null);

		await writeDsh(CFG, log, client);

		const patches = readPatch();
		expect(insertedRow(patches)).not.toBeNull();
		expect(fs.readFileSync(patchFile(), 'utf8')).toContain('# Your patch layer');
		expect(readCredentials()).toEqual({ version: 1, refs: { [CREDENTIAL_REF]: KEY } });

		fs.rmSync(`${patchFile()}.bak`, { force: true });
		fs.rmSync(`${credentialsFile()}.bak`, { force: true });
		await rollbackDsh(log, client);

		expect(fs.readFileSync(patchFile(), 'utf8')).toBe(TEMPLATE_PATCH);
		expect(readCredentials().refs).toBeNull();
	});

	it('凭据文件不存在时创建 version 1 文档', async () => {
		seed(TEMPLATE_PATCH, null);

		await writeDsh(CFG, log, client);

		const credentials = readCredentials();
		expect(credentials.version).toBe(1);
		expect(credentials.refs[CREDENTIAL_REF]).toBe(KEY);
	});

	it('已有 refs 段时只替换 CCB_API_KEY 这一项', async () => {
		seed(TEMPLATE_PATCH, 'version: 1\nrefs:\n  OTHER_KEY: keep-me\nrecords:\n  a/b:\n    kind: grant\n');

		await writeDsh(CFG, log, client);

		expect(readCredentials().refs).toEqual({ OTHER_KEY: 'keep-me', [CREDENTIAL_REF]: KEY });
	});

	it('home patch 遮蔽同一条路由时给出告警', async () => {
		seed(TEMPLATE_PATCH, LIVE_CREDENTIALS);
		fs.writeFileSync(path.join(home, 'cordis.patch.yml'), `- id: agent-default-model\n  config:\n    provider: ${ROUTE}\n    model: other\n`);

		const result = await writeDsh(CFG, log, client);

		expect(result.warning).toContain('cordis.patch.yml');
		expect(logs.some((line) => line.includes('可能被它覆盖'))).toBe(true);
	});
});

describe('dshwriter 拒绝写入的场景', () => {
	it('profile 目录不存在时直接失败，不创建任何文件', async () => {
		await expect(writeDsh(CFG, log, client)).rejects.toThrow('未找到 DeepSeek Harness 的 profile 目录');
		expect(fs.existsSync(home)).toBe(false);
	});

	it('patch 文件只有注释时拒绝（客户端启动会失败）', async () => {
		seed('# 只有注释\n', LIVE_CREDENTIALS);

		await expect(writeDsh(CFG, log, client)).rejects.toThrow('Expected a patch list');
		expect(fs.readFileSync(patchFile(), 'utf8')).toBe('# 只有注释\n');
	});

	it('patch 里已有同 id 条目（不在 CCB 配置块内）时拒绝', async () => {
		const patch = `${LIVE_PATCH}- id: ${ROW_ID}\n  name: '@deepseek-ai/dsh-llm-pi-ai/provider'\n  config:\n    provider: other\n`;
		seed(patch, LIVE_CREDENTIALS);

		await expect(writeDsh(CFG, log, client)).rejects.toThrow(ROW_ID);
		expect(fs.readFileSync(patchFile(), 'utf8')).toBe(patch);
	});

	it('凭据文件是预发布扁平布局（没有 version）时拒绝', async () => {
		seed(TEMPLATE_PATCH, 'CCB_API_KEY: old-value\n');

		await expect(writeDsh(CFG, log, client)).rejects.toThrow('扁平布局');
		expect(fs.readFileSync(credentialsFile(), 'utf8')).toBe('CCB_API_KEY: old-value\n');
	});

	it('API Key 含非法字符时拒绝', async () => {
		seed(TEMPLATE_PATCH, LIVE_CREDENTIALS);

		await expect(writeDsh({ ...CFG, apiKey: 'sk-带中文' }, log, client)).rejects.toThrow('非法字符');
		expect(fs.readFileSync(patchFile(), 'utf8')).toBe(TEMPLATE_PATCH);
	});
});

describe('dshwriter 回滚', () => {
	it('有备份时整份还原', async () => {
		seed(LIVE_PATCH, LIVE_CREDENTIALS);
		await writeDsh(CFG, log, client);

		await rollbackDsh(log, client);

		expect(fs.readFileSync(patchFile(), 'utf8')).toBe(LIVE_PATCH);
		expect(fs.readFileSync(credentialsFile(), 'utf8')).toBe(LIVE_CREDENTIALS);
	});

	it('没有备份时只摘掉 CCB 配置块与凭据引用，其余保持不变', async () => {
		seed(LIVE_PATCH, LIVE_CREDENTIALS);
		await writeDsh(CFG, log, client);
		fs.rmSync(`${patchFile()}.bak`, { force: true });
		fs.rmSync(`${credentialsFile()}.bak`, { force: true });

		await rollbackDsh(log, client);

		expect(fs.readFileSync(patchFile(), 'utf8')).toBe(LIVE_PATCH);
		const credentials = readCredentials();
		expect(credentials.refs).toBeNull();
		expect(Object.keys(credentials.records)).toHaveLength(2);
	});

	it('没有可回滚内容时只记日志', async () => {
		seed(LIVE_PATCH, LIVE_CREDENTIALS);

		await rollbackDsh(log, client);

		expect(fs.readFileSync(patchFile(), 'utf8')).toBe(LIVE_PATCH);
		expect(logs.some((line) => line.includes('没有找到需要回滚'))).toBe(true);
	});
});

describe('dshwriter 辅助函数', () => {
	it('服务地址去掉 /chat/completions 与结尾斜杠', () => {
		expect(normalizedBaseUrl('https://code.btluo.com/v1/chat/completions')).toBe('https://code.btluo.com/v1');
		expect(normalizedBaseUrl('https://code.btluo.com/v1/')).toBe('https://code.btluo.com/v1');
		expect(normalizedBaseUrl(' https://code.btluo.com/v1/responses ')).toBe('https://code.btluo.com/v1');
	});

	it('数据根优先取 client.dshHome，其次 $DSH_HOME，最后检测到的 homeDir', () => {
		const saved = process.env.DSH_HOME;
		try {
			process.env.DSH_HOME = '/tmp/from-env';
			expect(resolveHome({ dshHome: '/tmp/override' }, null)).toBe('/tmp/override');
			expect(resolveHome({}, null)).toBe('/tmp/from-env');
			delete process.env.DSH_HOME;
			expect(resolveHome({ homeDir: '.dsh' }, { details: { homeDir: '/tmp/detected' } })).toBe('/tmp/detected');
			expect(resolveHome({ homeDir: '.dsh' }, null, '/home/user')).toBe(path.join('/home/user', '.dsh'));
		} finally {
			if (saved === undefined) delete process.env.DSH_HOME;
			else process.env.DSH_HOME = saved;
		}
	});
});
