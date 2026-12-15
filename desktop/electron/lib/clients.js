const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const rawfs = require('./rawfs');

const HOME = os.homedir();
const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const PROGRAMS = path.join(LOCALAPPDATA, 'Programs');

const EXE_SEARCH_ROOTS = [...new Set([
	PROGRAMS,
	LOCALAPPDATA,
	APPDATA,
	process.env.ProgramFiles || 'C:\\Program Files',
	process.env.ProgramW6432,
	process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
	process.env.ProgramData || 'C:\\ProgramData',
	path.join(HOME, 'scoop', 'apps'),
	path.join(HOME, 'Downloads'),
	path.join(HOME, 'Desktop'),
].filter(Boolean))];

const APP_PATH_ROOTS = [
	'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths',
	'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths',
	'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths',
	'HKCU\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths',
];

/**
 * 支持的客户端清单（32 项，全部为**桌面客户端**）
 *
 * 产品定位：一键配置面向桌面客户端，不含 CLI 工具（Codex CLI 不配置——它属于终端工具，
 * 但同名产品的 Codex 桌面版（MSIX 包 OpenAI.Codex，开始菜单显示为 ChatGPT）在清单内；
 * 也不写 traecli 的 YAML——那些是各自 CLI 的独占配置）。
 * 清单里的每一项都必须能做到一键写入，做不到的不进清单（见下方「已下架」）。
 *
 * 字段说明：
 *   appDirs    —— %APPDATA% 下的用户数据目录名（VS Code 分支 / Electron 应用的 userData）
 *   exeNames   —— 可执行文件名，用于进程守卫、注册表 App Paths 探测与启动
 *   launcherExe —— 多版本安装根目录的启动器文件名（优先于具体旧版本 exe 启动）
 *   homeDir    —— 用户主目录下的产品数据目录（~/.trae、~/.qoder 等），部分产品把配置放这里
 *   requireExe —— 共享数据目录不能作为安装依据，必须同时找到本代客户端 exe
 *   cli        —— 命令行程序名（where 探测）
 *   configDirs —— 需要逐目录检查 models.json 的配置目录（WorkBuddy / CodeBuddy 系）
 *   appx       —— MSIX 应用包（{ name, subdir, exe }）：安装路径不在 App Paths /
 *                 卸载表 / 开始菜单 .lnk 里，只能靠 Get-AppxPackage 查，启动走
 *                 shell:AppsFolder（见 launcher.js）
 *   writer     —— writers.js 中的写入器名
 *   trayApp    —— 常驻托盘的应用（关窗口不退进程）。关闭时必须直接 /F /T 结束整棵树，
 *                 不能走「先 taskkill 不带 /F」的优雅关闭（见 launcher.js 的说明）
 *
 * 关键实测结论（勿凭产品名臆测）：
 *   - Trae 官方自 3.4 版起把两个中国版客户端合并为一个「TRAE CN」：原 TraeCode CN
 *     （Trae CN IDE）与原 TraeWork CN（TRAE SOLO CN 智能体）都由 TRAE CN 承载
 *     （安装目录仍是 Programs\Trae CN、进程 Trae CN.exe、userData 仍是 %APPDATA%\Trae CN，
 *     SOLO 能力内置为客户端里的工作模式）；旧 TRAE SOLO CN 独立客户端已停更下线。
 *   - Trae 系模型列表场景均由服务端同步覆盖，本地文件写入无效，因此走 CDP 驱动
 *     官方「添加模型」界面（traeui.js），配置存 Trae 账号、重启不丢
 *   - 「Qoder IDE」是 VS Code 分支（~/.qoder、%APPDATA%\Qoder）；Qoder 独立桌面 App
 *     是另一个产品（userData 为 com.qoder.app.stable）
 *   - 「Qoder CN」桌面版与「Qoder CN IDE」共用同一个 qodercli 配置目录 ~/.qoder-cn
 *     （CN 版产品配置 cliConfigDirectoryName=".qoder-cn"），因此两者的自定义模型走同一份
 *     settings.json / .models 缓存；桌面版的模型列表来自内置 qodercli 的模型目录
 *
 *   - Kimi 桌面客户端：3.2.31 起使用原生 BYOK custom/manual-models 通道；
 *     旧版第三方网关 DNS 限制与 kimiproxy 方案不再作为配置路径。
 *     当前默认模型仍可能被 KimiWork 官方模型同步调整，启动后需以模型选择器为准。
 *
 * 已下架（无法一键写入，不列入支持清单）：
 *   - Codex CLI（@openai/codex 终端工具）：属于 CLI，不在「桌面客户端」定位内
 *     （它读的是同一份 ~/.codex/config.toml，一键配置写入后终端侧同样可用，
 *     但清单里只登记桌面版，见上方 codex 条目）。
 *   - TraeWork CN（旧 TRAE SOLO CN 独立客户端）：Trae 官方 3.4 更新后与 TraeCode CN
 *     合并为单一客户端「TRAE CN」（见 trae-cn 条目），产品已下线，不再是独立清单项；
 *     老客户端若还装在机器上也只是遗留安装，配置走 TRAE CN 即可（模型存 Trae 账号，
 *     与客户端形态无关）。
 *   - Kiro（IDE / 扩展）：逐 bundle 取证确认没有任何 BYOK 通道——扩展未注册语言模型提供方，
 *     不读 ANTHROPIC_BASE_URL 等环境变量，请求走私有协议 runtime.{region}.kiro.dev，
 *     普通 OpenAI/Anthropic 兼容中转无法对接。注意这与 **KiroCrew 桌面端**（独立的
 *     Electron 外壳 + 本机 Python 网关，走 codex harness 接入，见 kirocrew 条目）不是同一产品。
 *   - Qoder 独立桌面 App（国际版）曾因「BYOK 只能从内置 Qoder Runtime 目录里挑 Provider、
 *     byok_model_profiles 没有 endpoint_url / configuration_kind 字段」而下架；该结论自
 *     0.6.9 起失效（表结构与 CN 版一致，且 worker 支持 settings.json 的 providers 通道），
 *     2026-12-14 起重新列入清单（见 qoder-app-intl 条目）。
 */

/**
 * 品牌图标映射：客户端 id → 图标文件名（renderer/icons/<name>.png，64×64 透明 PNG）
 *
 * 图标来源为本机各客户端自带的品牌资源（应用图标/随包 logo），提取脚本见
 * scripts/extract-icons.ps1；同一产品的国际版/中国版共用一张（它们本来就是同一品牌）：
 *   - Trae 国际版与 TRAE CN 的 exe 图标完全一致 → 共用 trae
 *   - WorkBuddy CN 与 WorkBuddy AI 的 icon.png 完全一致 → 共用 workbuddy
 *   - Qoder IDE 国际版本机未安装 → 与 Qoder CN IDE 共用 qoder（同一品牌标记）
 *   - QoderWork 国际版本机未安装 → 与 CN 版共用
 *   - Qoder 桌面版（国际版 / CN 版）共用 qoder-app（Qoder 独立 App 的图标，与 IDE 版区分开）
 */
const BRAND_ICONS = {
	'trae-intl': 'trae',
	'trae-cn': 'trae',
	'qoder-intl': 'qoder',
	'qoder-cn': 'qoder',
	'qoder-app-intl': 'qoder-app',
	'qoder-app-cn': 'qoder-app',
	'qoderwork-intl': 'qoderwork',
	'qoderwork-cn': 'qoderwork',
	'qwenwork-cn': 'qwenwork',
	'codebuddy-cn': 'codebuddy',
	'wb-intl': 'workbuddy',
	'wb-cn': 'workbuddy',
	autoclaw: 'autoclaw',
	autoclaw2: 'autoclaw2',
	easyclaw: 'easyclaw',
	teleagent: 'teleagent',
	ima: 'ima',
	cline: 'cline',
	opencode: 'opencode',
	'claude-code': 'claude-code',
	marvis: 'marvis',
	lobsterai: 'lobsterai',
	aionclaw: 'aionclaw',
	zcode: 'zcode',
	cursor: 'cursor',
	codex: 'codex',
	jimeng: 'jimeng',
	loomy: 'loomy',
	perplexity: 'perplexity',
	kirocrew: 'kirocrew',
	devin: 'devin',
};

/**
 * Trae 系（Trae / TRAE CN，两端共用同一套模型模块 @byted-icube/ai-modules-chat）
 * 的写入方式与其它客户端不同：**不能写本地文件，只能驱动客户端自己的「添加模型」界面**。
 * 逐条取证：
 *   1. 该模块内 `K = "AI.agent.model.model_list_map"`，`storeModelListMap()` 把模型列表
 *      序列化写进 state.vscdb；`getModelListMapFromCache()` 只把它当**缓存**读。
 *   2. 列表的真实来源是服务端 RPC：`ModelService._refreshModelListByFunction()` →
 *      `model-list-service`，启动/刷新时整表重取并调 `setOriginModelListMapAndCache()`
 *      覆盖本地（`this._modelStorageService.storeModelListMap(o)`）。
 *   3. 实测（TraeWork CN）：写入 19 模型 × 9 场景 = 171 条 CCB 条目，当场查库确认在；
 *      启动客户端后该键 171 条 → 0，value 长度回到写入前的 170651 字符，**字节级还原**。
 *      此时密钥有效（本地中转 /v1/models 200、chat 成功并正确扣费），故与密钥无关。
 *   4. 自定义模型有官方通道，配置存 Trae 账号：模块内含「添加模型」UI 文案
 *      （add_model_tooltip_text「配置 API key 添加更多可用模型」/ custom_models
 *      「用户自定义添加的模型列表，使用用户的 API Key 资源」）与 RPC 方法
 *      AddCustomModel / UpdateCustomModel / TestModelConnect。
 * 结论：本地文件写入必被覆盖，因此改用 CDP 驱动官方界面（traeui.js），配置落到账号上，
 * 重启不丢。要求客户端已登录 Trae 账号。
 */
const TRAE_WRITER = 'traeui';

const CLIENTS = [
	{
		id: 'trae-intl', name: 'Trae', variant: '国际版', vendor: '字节跳动', site: 'trae.ai',
		glyph: 'T', accent: '#7c3aed', mode: 'auto', writer: TRAE_WRITER, provider: 'openai',
		appDirs: ['Trae'],
		exeNames: ['Trae.exe'],
		homeDir: '.trae',
	},
	{
		/* TRAE CN（3.4+）：Trae 官方把 TraeCode CN 与 TraeWork CN（TRAE SOLO CN）合并后的
		 * 单一中国版客户端，IDE 与 SOLO 两种工作模式内置其中；安装目录 / exe / userData /
		 * ~/.trae-cn 与合并前的 TraeCode CN 完全一致，老用户的自定义路径无需重选。
		 * 2026-10-10（appVersion 3.4.1 / tronBuildVersion 2.3.90452）实测：
		 * 主窗口是 solo-lite.html（SOLO 形态），CDP 目标里另有一个常驻浮窗且排第一位；
		 * 模型选择器回用「旧代」.core-model-select-* 前缀；traeui.js 已改为全目标池扫描
		 * + 加载指示器判据适配（详见 traeui.js 头部与 waitForWorkbench 注释）。
		 * 2026-12-12（3.4.33）复核：浮窗目标已从 floatingButton.html 改名 floatingChat.html，
		 * 另新增 workbench.html 目标；选择器、占位符与 RPC 链路不变，模块管理器属性名
		 * 随版本压缩，traeui.js 已改为按形状扫描（见其「RPC 直调」一节）。 */
		id: 'trae-cn', name: 'TRAE CN', variant: '', vendor: '字节跳动', site: 'trae.cn',
		glyph: 'T', accent: '#2563eb', mode: 'auto', writer: TRAE_WRITER, provider: 'openai',
		appDirs: ['Trae CN'],
		exeNames: ['Trae CN.exe', 'TRAE CN.exe'],
		homeDir: '.trae-cn',
	},
	{
		id: 'qoder-intl', name: 'Qoder IDE', variant: '国际版', vendor: '阿里巴巴', site: 'qoder.com',
		glyph: 'Q', accent: '#ea580c', mode: 'auto', writer: 'qoder', provider: 'openai',
		appDirs: ['Qoder', 'com.qoder.app.stable'],
		exeNames: ['Qoder.exe', 'Qoder Launcher.exe'],
		desktopLauncher: path.join('resources', 'launcher', 'Qoder Launcher.exe'),
		cli: 'qoder',
		homeDir: '.qoder',
	},
	{
		/* Qoder CN IDE 1.30+ 一键配置 v2（Plan B，2026-09-29）：
		 * 模型挂官方预定义 provider 'deepseek' 过 UI 校验，apiKey 用 CCB 平台密钥；
		 * 本地 MITM 代理（qoderproxy，127.0.0.1:9183）把携带 sk-ccb 密钥的推理请求
		 * 直接重定向到 CCB 中转站（Go 客户端按 provider 路由到 Qoder 网关，base_url 被丢弃，
		 * 故以密钥为识别特征）。IDE 必须经 CCB「启动 / 重启」按钮启动（注入 HTTPS_PROXY）。
		 * 启动前 reapplyQoderCn 重写 vscdb，对冲 IDE 退出时清空 customModels 的问题。 */
		id: 'qoder-cn', name: 'Qoder CN IDE', variant: '中国版', vendor: '阿里巴巴', site: 'qoder.com.cn',
		glyph: 'Q', accent: '#dc2626', mode: 'auto', writer: 'qoder', provider: 'openai',
		appDirs: ['QoderCN'],
		exeNames: ['Qoder CN IDE.exe'],
		homeDir: '.qoder-cn',
	},
	{
		id: 'qoder-app-cn', name: 'Qoder CN', variant: '桌面版', vendor: '阿里巴巴', site: 'qoder.com.cn',
		glyph: 'Q', accent: '#ef4444', mode: 'auto', writer: 'qoderappcn', provider: 'openai',
		appDirs: ['com.qodercn.app.stable'],
		exeNames: ['Qoder CN.exe'],
		homeDir: '.qoder-cn',
		/* ~/.qoder-cn 与 Qoder CN IDE 共用（IDE 亦写入该目录），仅凭它存在不足以判定桌面版
		 * 已安装——只装 IDE 的用户会误判为已安装，点一键配置后在 worker runtime 桥接处失败 */
		homeDirShared: true,
	},
	{
		/* Qoder 独立桌面 App（国际版）：userData 为 %APPDATA%\com.qoder.app.stable，配置目录
		 * ~/.qoder（asar 内 cliConfigDirectoryName:".qoder"）。2026-12-14 取证（0.6.9）：
		 * 它与 CN 版（com.qodercn.app.stable）加载同一份 worker runtime bundle
		 * （@qoder-ai/qoder-agent-sdk 与 qoder-cn-agent-sdk 只差字符串混淆密钥），
		 * 同样支持 settings.json 顶层 providers.ccb 的原生自定义供应商通道，
		 * 因此与 Qoder CN 桌面版共用写入器 qoderappcn（writers.js writeQoderAppCn）。
		 * ~/.qoder 与 Qoder IDE 国际版（qoder-intl）共用，故标 homeDirShared：
		 * 只装 IDE 的用户不得凭该目录判定桌面版已安装。
		 * 不声明 desktopLauncher：官方启动器 shim 在 %LOCALAPPDATA%\Qoder\Qoder Launcher
		 * （带 state.ini），安装目录内那份旁边没有 state.ini，直接用 Qoder.exe 启动。 */
		id: 'qoder-app-intl', name: 'Qoder', variant: '国际版', vendor: '阿里巴巴', site: 'qoder.com',
		glyph: 'Q', accent: '#ea580c', mode: 'auto', writer: 'qoderappcn', provider: 'openai',
		appDirs: ['com.qoder.app.stable'],
		exeNames: ['Qoder.exe', 'Qoder Launcher.exe'],
		homeDir: '.qoder',
		homeDirShared: true,
	},
	{
		/* QoderWork（对话式客户端，非 IDE）聊天走内置 @qoder-ai/qoder-agent-sdk 的
		 * Node worker（原生 gRPC → gateway.qoder.com），两道门禁拦自定义模型：
		 * get_model_policy 权益拒绝（worker→主进程 control_request）+ 网关权益拒绝。
		 * CCB 一键配置就地补丁 worker runtime：sk-ccb- 请求短路 gRPC 直连中转 +
		 * 跳过策略门禁（writers.js writeQoderWork → qoderbridge.js，2026-10-01 打通）。
		 * 国际版目录名系按 CN 版规律推断（appDirs=['QoderWork']），与 CN 版
		 * （'QoderWork CN'）不同名，不共用配置。 */
		id: 'qoderwork-intl', name: 'QoderWork', variant: '国际版', vendor: '阿里巴巴', site: 'qoder.com',
		glyph: 'QW', accent: '#c2410c', mode: 'auto', writer: 'qoderwork', provider: 'openai',
		appDirs: ['QoderWork'],
		exeNames: ['QoderWork.exe'],
		homeDir: '.qoderwork',
	},
	{
		/* 同上：聊天链路经 qoderbridge 补丁打通；安装实测路径 F:\360Downloads\QoderWork CN */
		id: 'qoderwork-cn', name: 'QoderWork', variant: '中国版', vendor: '阿里巴巴', site: 'qoder.com.cn',
		glyph: 'QW', accent: '#b91c1c', mode: 'auto', writer: 'qoderwork', provider: 'openai',
		appDirs: ['QoderWork CN'],
		exeNames: ['QoderWork CN.exe'],
		homeDir: '.qoderworkcn',
	},
	{
		id: 'qwenwork-cn', name: '千问办公', variant: '中国版', vendor: '阿里巴巴', site: 'qwen.com',
		glyph: '千', accent: '#7c3aed', mode: 'auto', writer: 'qwenwork', provider: 'openai',
		appDirs: ['QwenWorkCN'],
		exeNames: ['QwenWorkCN.exe'],
		launcherExe: 'Launcher.exe',
		homeDir: '.qwenworkcn',
	},
	{
		id: 'codebuddy-cn', name: 'CodeBuddy', variant: '中国版', vendor: '腾讯', site: 'copilot.tencent.com',
		glyph: 'CB', accent: '#0ea5e9', mode: 'auto', writer: 'codebuddy', provider: 'codebuddy',
		appDirs: ['CodeBuddy CN'],
		exeNames: ['CodeBuddy CN.exe'],
		homeDir: '.codebuddycn',
		configDirs: [path.join(HOME, '.codebuddy')],
	},
	{
		id: 'wb-intl', name: 'WorkBuddy AI', variant: '国际版', vendor: '腾讯', site: 'workbuddy.ai',
		glyph: 'W', accent: '#0284c7', mode: 'auto', writer: 'workbuddy', provider: 'codebuddy',
		trayApp: true,
		appDirs: ['WorkBuddy AI'],
		exeNames: ['WorkBuddyAI.exe', 'WorkBuddy AI.exe'],
		homeDir: '.workbuddy-ai',
		configDirs: [path.join(HOME, '.workbuddy-ai')],
	},
	{
		id: 'wb-cn', name: 'WorkBuddy', variant: '中国版', vendor: '腾讯', site: 'workbuddy.cn',
		glyph: 'W', accent: '#059669', mode: 'auto', writer: 'workbuddy', provider: 'codebuddy',
		trayApp: true,
		appDirs: ['WorkBuddy'],
		exeNames: ['WorkBuddy.exe'],
		homeDir: '.workbuddy',
		configDirs: [path.join(HOME, '.workbuddy')],
	},
	{
		/* OpenClaw 版使用 JSON 配置；官方 2.x 使用独立目录和 SQLite，不能混用写入器。 */
		id: 'autoclaw', name: 'AutoClaw', variant: 'OpenClaw 版', vendor: '智谱', site: 'zhipuai.cn',
		glyph: 'A', accent: '#7c3aed', mode: 'auto', writer: 'autoclaw', provider: 'openai',
		appDirs: ['AutoClaw'],
		exeNames: ['AutoClaw.exe'],
		homeDir: '.openclaw-autoclaw',
		requireExe: true,
	},
	{
		id: 'autoclaw2', name: 'AutoClaw', variant: '官方版 2.x', vendor: '智谱', site: 'zhipuai.cn',
		glyph: 'A', accent: '#f97316', mode: 'auto', writer: 'autoclaw2', provider: 'openai',
		appDirs: ['AutoClaw-official'],
		exeNames: ['AutoClaw2.exe'],
		requireExe: true,
	},
	{
		id: 'easyclaw', name: 'EasyClaw', variant: '桌面版', vendor: '灵豹智能', site: 'easyclaw.cn',
		glyph: 'E', accent: '#ff4d24', mode: 'auto', writer: 'easyclaw', provider: 'openai',
		trayApp: true,
		appDirs: [path.join('@cfmind', 'easyclaw')],
		exeNames: ['easyclaw.exe'],
		homeDir: '.easyclaw',
		requireExe: true,
	},
	{
		id: 'teleagent', name: 'TeleAgent', variant: '桌面版', vendor: '中国电信', site: 'teleai.com.cn',
		glyph: 'T', accent: '#2563eb', mode: 'auto', writer: 'teleagent', provider: 'openai',
		appDirs: ['TeleAgent'],
		exeNames: ['TeleAgent.exe'],
		exeRequiredSibling: path.join('resources', 'app.asar'),
		requireExe: true,
		teleagentBackupFile: path.join(HOME, '.ccb', 'teleagent-backup.json'),
		teleagentStateFile: path.join(HOME, '.ccb', 'teleagent-state.json'),
	},
	{
		id: 'ima', name: 'ima', variant: '桌面版', vendor: '腾讯', site: 'ima.qq.com',
		glyph: 'I', accent: '#6c5ce7', mode: 'auto', writer: 'ima', provider: 'openai',
		exeNames: ['ima.copilot.exe'],
		exeRequiredSibling: 'client_extension.dll',
		requireExe: true,
		imaBackupFile: path.join(HOME, '.ccb', 'ima-backup.json'),
	},
	{
		id: 'kimi', name: 'Kimi', variant: '桌面版', vendor: '月之暗面', site: 'kimi.com',
		glyph: 'K', accent: '#111827', mode: 'auto', writer: 'kimi', provider: 'openai',
		trayApp: true,
		appDirs: ['kimi-desktop'],
		exeNames: ['Kimi.exe'],
		requireExe: true,
	},
	{
		id: 'cline', name: 'Cline', variant: '桌面版', vendor: 'Cline', site: 'cline.bot',
		glyph: 'CL', accent: '#6c5ce7', mode: 'auto', writer: 'cline', provider: 'openai',
		exeNames: ['cline-app.exe'],
		homeDir: '.cline',
		homeDirShared: true,
		requireExe: true,
	},
	{
		id: 'opencode', name: 'OpenCode', variant: '桌面版', vendor: 'Anomaly Innovations', site: 'opencode.ai',
		glyph: 'OC', accent: '#64748b', mode: 'auto', writer: 'opencode', provider: 'openai',
		appDirs: ['ai.opencode.desktop'],
		exeNames: ['OpenCode.exe'],
		homeDir: '.config/opencode',
		homeDirShared: true,
		requireExe: true,
	},
	{
		/* Code 标签页由 Claude Desktop 承载；原生 CLI 也可能叫 claude.exe，
		 * 只有旁边带 Electron resources/app.asar 的才是桌面程序。 */
		id: 'claude-code', name: 'Claude Code', variant: '桌面版', vendor: 'Anthropic', site: 'claude.com',
		glyph: 'CC', accent: '#d97757', mode: 'auto', writer: 'claudecode', provider: 'anthropic',
		appDirs: ['Claude', 'Claude-3p'],
		exeNames: ['claude.exe'],
		exeRequiredSibling: path.join('resources', 'app.asar'),
		homeDir: '.claude',
		homeDirShared: true,
		requireExe: true,
		policyKey: 'HKCU\\SOFTWARE\\Policies\\Claude',
		managedPolicyKey: 'HKLM\\SOFTWARE\\Policies\\Claude',
		policyBackupFile: path.join(HOME, '.ccb', 'claude-code-policy-backup.json'),
		appx: {
			name: 'Claude', familyName: 'Claude_pzs8sxrjxfjjc', exe: 'claude.exe', readManifest: true,
			requiredSibling: path.join('resources', 'app.asar'),
		},
	},
	{
		id: 'marvis', name: 'Marvis', variant: '桌面版', vendor: '腾讯', site: 'marvis.qq.com',
		glyph: 'M', accent: '#111111', mode: 'auto', writer: 'marvis', provider: 'openai',
		appDirs: [path.join('Tencent', 'Marvis')],
		exeNames: ['Marvis.exe'],
		exeRequiredSibling: path.join('resources', 'app.asar'),
		requireExe: true,
		marvisBackupFile: path.join(HOME, '.ccb', 'marvis-models-backup.json'),
	},
	{
		id: 'lobsterai', name: 'LobsterAI', variant: '桌面版', vendor: '网易有道', site: 'lobsterai.youdao.com',
		glyph: 'L', accent: '#ff4d24', mode: 'auto', writer: 'lobsterai', provider: 'openai',
		trayApp: true,
		appDirs: ['LobsterAI'],
		exeNames: ['LobsterAI.exe'],
		exeRequiredSibling: path.join('resources', 'app.asar'),
		requireExe: true,
	},
	{
		id: 'aionclaw', name: 'AionClaw', variant: '桌面版', vendor: '杭州趣猿', site: 'www.aionclaw.com',
		glyph: 'A', accent: '#ef5b3f', mode: 'auto', writer: 'aionclaw', provider: 'openai',
		trayApp: true,
		appDirs: ['AionClaw'],
		exeNames: ['AionClaw.exe'],
		exeRequiredSibling: path.join('resources', 'app.asar'),
		requireExe: true,
	},
	{
		id: 'zcode', name: 'ZCode', variant: '', vendor: '智谱', site: 'z.ai',
		glyph: 'Z', accent: '#0891b2', mode: 'auto', writer: 'zcode', provider: 'openai',
		appDirs: ['ZCode'],
		exeNames: ['ZCode.exe'],
		homeDir: '.zcode',
	},
	{
		id: 'cursor', name: 'Cursor', variant: '', vendor: 'Anysphere', site: 'cursor.com',
		glyph: 'C', accent: '#475569', mode: 'auto', writer: 'cursor', provider: 'cursor',
		appDirs: ['Cursor', 'cursor'],
		exeNames: ['Cursor.exe'],
	},
	{
		/* Codex 桌面版 = MSIX 应用包 OpenAI.Codex（开始菜单里显示为 ChatGPT，
		 * 本机 DisplayName 也是 "ChatGPT"，故按包名识别而不是显示名）。
		 * 应用根 ~/.codex（包内主进程 resolveCodexHome() = CODEX_HOME ?? ~/.codex，
		 * 该目录下的 .codex-global-state.json 全是 electron-* 键、各 sqlite 也只有
		 * 桌面端会建），配置 = ~/.codex/config.toml 的 model_provider 指向
		 * [model_providers.ccb]（详见 writers.js writeCodex）。
		 * exeNames 用包内主进程名 ChatGPT.exe：仅用于进程守卫与"应用是否已启动"判定，
		 * 启动本身走 shell:AppsFolder 激活（WindowsApps 下的路径不保证可执行）。 */
		id: 'codex', name: 'Codex', variant: '桌面版', vendor: 'OpenAI', site: 'openai.com',
		glyph: 'CX', accent: '#0f172a', mode: 'auto', writer: 'codex', provider: 'openai',
		exeNames: ['ChatGPT.exe'],
		homeDir: '.codex',
		appx: { name: 'OpenAI.Codex', subdir: 'app', exe: 'ChatGPT.exe' },
	},
	{
		/* 即梦（Dreamina）桌面端：Electron 外壳 + 本机 Go agent（resources/agent/bundle）。
		 * 模型走 agent 配置里声明的「官方可编辑本地模型清单」——<运行目录>/models.local.json
		 * （默认 ~/.dreamina_agent；带 --user-data-dir 启动时是 <userData>/agent-home）。
		 * 写入 kind:"openai" 且**不带 transport** 的条目后，agent 发出的就是标准
		 * POST <base_url>/chat/completions + Authorization: Bearer（2026-12-14 离线 stub 实测，
		 * 详见 jimengwriter.js 头部）。默认模型写死在安装目录的 roles/main.json
		 * （"model": "proxy:default"，外壳每次启动都会改回绝对路径），没有可写通道，
		 * 模型选择又按对话持久化，所以每个新对话仍要在模型选择器里选一次 CCB 模型
		 * （写入器会带 warning）。客户端未登录时 agent 不启动，界面上也没有模型选择器。 */
		id: 'jimeng', name: '即梦', variant: '桌面版', vendor: '字节跳动', site: 'jimeng.jianying.com',
		glyph: '即', accent: '#111827', mode: 'auto', writer: 'jimeng', provider: 'openai',
		appDirs: ['dreamina-desktop'],
		exeNames: ['即梦 AI.exe'],
		homeDir: '.dreamina_agent',
		requireExe: true,
	},
	{
		/* Loomy（讯飞）桌面端 2.0.2：Electron 外壳，userData 被覆盖为 ~/.loomy（不是
		 * %APPDATA%，所以没有 appDirs），自定义模型完全走本地文件：
		 * ~/.loomy/config.json 的 modelProviders + defaults.modelSelection /
		 * lastChatModelSelection，以及 ~/.loomy/secrets/<credentialRef>.enc
		 * （Electron safeStorage 密文，用 Loomy 自己 userData 的 os_crypt 密钥，
		 * 详见 loomywriter.js 头部）。新对话取 lastChatModelSelection，已有对话保留
		 * 各自选择（模型选择按对话存在 SQLite 里）。关窗口不退进程 → trayApp。 */
		id: 'loomy', name: 'Loomy', variant: '桌面版', vendor: '讯飞', site: 'loomy.xunfei.cn',
		glyph: 'L', accent: '#2563eb', mode: 'auto', writer: 'loomy', provider: 'openai',
		exeNames: ['Loomy.exe'],
		exeRequiredSibling: path.join('resources', 'app.asar'),
		homeDir: '.loomy',
		requireExe: true,
		trayApp: true,
	},
	{
		/* Perplexity 桌面端：MSIX 应用包 PerplexityAI.PerplexityApp（Electron 外壳 + 本机
		 * Rust appserver.exe，detached 启动，外壳退出后仍可能存活）。自定义模型走官方
		 * 「Custom inference endpoint」通道：设置 → Advanced 里的 Base URL / API key /
		 * Model / Vision，由 appserver 落在 ~/.perplexity/profiles/<profile>/
		 * runtime-app-settings.json（详见 perplexitywriter.js 头部）。
		 * 该端点只在 Local mode 下生效，是否可用由客户端按订阅与本机 GPU 显存自行判定。 */
		id: 'perplexity', name: 'Perplexity', variant: '桌面版', vendor: 'Perplexity AI', site: 'perplexity.ai',
		glyph: 'P', accent: '#20808d', mode: 'auto', writer: 'perplexity', provider: 'openai',
		exeNames: ['Perplexity.exe'],
		homeDir: '.perplexity',
		appx: { name: 'PerplexityAI.PerplexityApp', subdir: 'app', exe: 'Perplexity.exe' },
	},
	{
		/* KiroCrew 桌面端：Electron 外壳（C:\Program Files\KiroCrew\KiroCrew.exe）+ 本机 Python
		 * 网关（resources/backend-dist/kirocrew-backend，配置 ~/.kiro/crew/config.json，
		 * 网关退出时会回写这份文件）。**没有**自定义模型 / 自定义端点通道：自带的 KAS 引擎
		 * 走 Kiro 官方服务且必须登录 Kiro 账号，协议也不是 OpenAI 兼容；它自己的 provider
		 * 密钥只能进 ~/.kiro/crew/.vault（明文写进 config.json 会被配置校验拒绝）。
		 * 唯一可用的官方通道是内置的 codex harness（agent.acp_backend = "codex"）：网关拉起
		 * codex-acp 适配器 + codex CLI，供应商与密钥完全由 ~/.codex/config.toml 决定，
		 * KiroCrew 只按会话下发模型 id（详见 kirocrewwriter.js 头部）。
		 * 前置条件：用户已自行安装 @agentclientprotocol/codex-acp。
		 * 关窗口只是收进托盘（closeAction = background），网关进程可能继续存活 → trayApp，
		 * 写入器自己还会结束残留网关。 */
		id: 'kirocrew', name: 'KiroCrew', variant: '桌面版', vendor: 'Kiro', site: 'kiro.dev',
		glyph: 'KC', accent: '#8e48ff', mode: 'auto', writer: 'kirocrew', provider: 'openai',
		exeNames: ['KiroCrew.exe'],
		exeRequiredSibling: path.join('resources', 'app.asar'),
		homeDir: path.join('.kiro', 'crew'),
		requireExe: true,
		trayApp: true,
	},
	{
		/* Devin 桌面端：Windsurf / Codeium 分支（VS Code 内核）+ 自带的 devin.exe CLI。
		 * **没有**自定义模型 / 自定义端点通道：模型全部来自 Devin 服务端下发的目录，CLI 配置
		 * %APPDATA%\devin\config.json 里只有 agent.model / pinned_models / proxy / sandbox，
		 * 没有 base_url 与 key；打包进去的 devin.exe 也不认 OpenAI 兼容后端（实测
		 * ACP_BACKEND=openai 直接报 Unknown backend type，其余环境变量都要先登录 Devin 账号）。
		 * 唯一可用的官方通道是它内置的 **ACP 客户端子系统**：本地注册表（用户数据目录下的
		 * acp/registry.json）里登记的 agent 由 Devin 用 cross-spawn 拉起，供应商与密钥完全由
		 * agent 自己的配置决定（详见 devinwriter.js 头部）。
		 * exeNames 里多带一个 devin-desktop.exe：它只存在于注册表 App Paths（指向 Devin.exe），
		 * 装在自定义盘符时靠它才探测得到；exeRequiredSibling 用来排除同名的内置 CLI devin.exe。
		 * 前置条件：用户已自行安装 @agentclientprotocol/codex-acp（没装时 Devin 会用 npx 现拉）。 */
		id: 'devin', name: 'Devin', variant: '桌面版', vendor: 'Cognition', site: 'devin.ai',
		glyph: 'DV', accent: '#4f46e5', mode: 'auto', writer: 'devin', provider: 'openai',
		appDirs: ['Devin'],
		exeNames: ['Devin.exe', 'devin-desktop.exe'],
		exeRequiredSibling: path.join('resources', 'app', 'product.json'),
		requireExe: true,
	},
	{
		/* DeepSeek Harness 官方桌面版（NSIS 安装到 %LOCALAPPDATA%\Programs\DeepSeek Harness，
		 * 签名：杭州深度求索人工智能）。Electron 外壳 + 自带 dsh 运行时，配置全部在 harness
		 * 数据根 $DSH_HOME（默认 ~/.dsh）下：profile patch 与凭据存储（详见 dshwriter.js 头部）。
		 * 关窗口只是收进托盘 → trayApp；配置只在启动时组合一次，写入前必须完全退出。 */
		id: 'dsh', name: 'DeepSeek Harness', variant: '桌面版', vendor: 'DeepSeek', site: 'deepseek.com',
		glyph: 'DS', accent: '#4d6bfe', mode: 'auto', writer: 'dsh', provider: 'openai',
		appDirs: ['DeepSeek Harness'],
		exeNames: ['DeepSeek Harness.exe'],
		exeRequiredSibling: path.join('resources', 'app.asar'),
		homeDir: '.dsh',
		requireExe: true,
		trayApp: true,
	},
];

function exists(p) {
	try { return rawfs.existsSync(p); } catch { return false; }
}

function isDir(p) {
	try { return rawfs.statSync(p).isDirectory(); } catch { return false; }
}

function iniValue(text, key) {
	const m = String(text).match(new RegExp(`^\\s*${key}\\s*=\\s*(.*?)\\s*$`, 'mi'));
	return m ? m[1].trim() : '';
}

/* 官方启动器把真实版本装在 <installDir>/.qoder-versions/<版本>/ 下，启动器自己目录的
 * state.ini 记录 installDir + appExecutable。exePath 只指向启动器时，版本与
 * app-update.yml 都读不到；安装根下的 Qoder.exe 又可能只是首装残留
 * （本机 F:\Qoder 根是 0.1.3，实际运行的是 .qoder-versions\0.6.2）。 */
function launcherStateExe(dir) {
	let buf;
	try { buf = fs.readFileSync(path.join(dir, 'state.ini')); } catch { return null; }
	const text = buf.includes(0) ? buf.toString('utf16le') : buf.toString('utf8');
	const installDir = iniValue(text, 'installDir');
	const appExecutable = iniValue(text, 'appExecutable');
	if (!installDir || !appExecutable) return null;
	const exe = path.join(installDir, appExecutable);
	return exists(exe) ? exe : null;
}

function exeAccept(c) {
	if (!c.exeRequiredSibling) return null;
	return (exe) => exists(path.join(path.dirname(exe), c.exeRequiredSibling));
}

function whereCmd(exe) {
	try {
		const r = spawnSync('where', [exe], { encoding: 'utf8', timeout: 8000, windowsHide: true });
		if (r.status === 0 && r.stdout) {
			const first = r.stdout.split(/\r?\n/).find((l) => l.trim());
			if (first) return first.trim();
		}
	} catch {}
	return null;
}

function regQueryUserEnv(name) {
	try {
		const r = spawnSync('reg', ['query', 'HKCU\\Environment', '/v', name], {
			encoding: 'utf8', timeout: 8000, windowsHide: true,
		});
		if (r.status === 0 && r.stdout) {
			const m = r.stdout.match(/REG_[A-Z_]+\s+(.*)/);
			if (m) return m[1].trim();
		}
	} catch {}
	return null;
}

/* 注册表 App Paths：覆盖任意盘符的自定义安装位置。
 * 查询结果带缓存（与 appxCache 同语义）：一次全量扫描要按 17 个客户端 × 候选 exe
 * × 3 个注册表根逐个 spawnSync，主进程同步阻塞可达数秒；一键配置一次流程里
 * detectClients 要跑三遍（检测 / 写入前 / 启动前），缓存后第二三遍几乎零开销。
 * 「重新检测」传 fresh:true 清缓存，刚装好的应用仍能被发现。 */
const appPathsCache = new Map();
function regQueryExe(exeName) {
	if (appPathsCache.has(exeName)) return appPathsCache.get(exeName);
	let hit = null;
	for (const root of APP_PATH_ROOTS) {
		try {
			const r = spawnSync('reg', ['query', root + '\\' + exeName, '/ve'], {
				encoding: 'utf8', timeout: 8000, windowsHide: true,
			});
			if (r.status === 0 && r.stdout) {
				const m = r.stdout.match(/REG_SZ\s+(.+)/);
				const v = m && m[1].trim();
				if (v && exists(v)) {
					hit = v;
					break;
				}
			}
		} catch {}
	}
	appPathsCache.set(exeName, hit);
	return hit;
}

/* 卸载信息：InstallLocation 很多产品会写，DisplayIcon 更是几乎都写（指向 exe 或其所在目录的图标）。
 * 实测本机：Kimi/ZCode/CodeBuddy/WorkBuddy/Qoder/QoderWork/Cursor/Trae 全都装在
 * F:\ 下的自定义目录（F:\rhhj\WorkBuddy、F:\360Downloads\QoderWork CN…），
 * 只按 C:\Program Files 猜路径一个都找不到 —— 这也是「配置写好了但客户端起不来」的根因。 */
let uninstallCache = null;
function uninstallEntries() {
	if (uninstallCache) return uninstallCache;
	const roots = [
		'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
		'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
		'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
	];
	const out = [];
	for (const root of roots) {
		try {
			const r = spawnSync('reg', ['query', root, '/s'], {
				/* 超时从 20s 收到 8s：该查询在主进程同步执行，超时即 UI 冻结时长；
				 * 正常机器 1s 内返回，8s 已覆盖机械硬盘高负载场景 */
				encoding: 'utf8', timeout: 8000, windowsHide: true,
			});
			if (r.status !== 0 || !r.stdout) continue;
			let displayName = null;
			let cur = null;
			for (const line of r.stdout.split(/\r?\n/)) {
				const key = /^HKEY_[^\r\n]*\\([^\\]+)\s*$/.exec(line.trim());
				if (key) {
					if (cur) out.push(cur);
					displayName = key[1];
					cur = { displayName, installLocation: null, displayIcon: null };
					continue;
				}
				const m = /^\s*(DisplayName|DisplayIcon|InstallLocation)\s+REG_SZ\s+(.+?)\s*$/i.exec(line);
				if (m && cur) {
					const field = m[1].toLowerCase();
					if (field === 'displayname') cur.displayName = m[2];
					else if (field === 'displayicon') cur.displayIcon = m[2];
					else cur.installLocation = m[2];
				}
			}
			if (cur) out.push(cur);
		} catch {}
	}
	uninstallCache = out;
	return out;
}

/** 快捷方式指向的真实 exe：开始菜单、桌面和任务栏固定项都走同一套解析。 */
let shortcutCache = null;
function startMenuTargets() {
	if (shortcutCache) return shortcutCache;
	const roots = [
		{ dir: path.join(APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs'), depth: 4 },
		{ dir: path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs'), depth: 4 },
		{ dir: path.join(HOME, 'Desktop'), depth: 1 },
		{ dir: path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop'), depth: 1 },
		{ dir: path.join(APPDATA, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar'), depth: 1 },
		...[process.env.OneDrive, process.env.OneDriveConsumer, process.env.OneDriveCommercial]
			.filter(Boolean)
			.map((dir) => ({ dir: path.join(dir, 'Desktop'), depth: 1 })),
	];
	const lnks = [];
	const visited = new Set();
	const walk = (dir, depth, maxDepth) => {
		if (depth > maxDepth || visited.has(dir)) return;
		visited.add(dir);
		let entries;
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const e of entries) {
			const p = path.join(dir, e.name);
			if (e.isDirectory()) walk(p, depth + 1, maxDepth);
			else if (e.name.toLowerCase().endsWith('.lnk')) lnks.push(p);
		}
	};
	for (const root of roots) walk(root.dir, 0, root.depth);

	const out = [];
	for (const lnk of lnks) {
		let text;
		try {
			text = fs.readFileSync(lnk);
		} catch {
			continue;
		}
		for (const enc of ['latin1', 'utf16le']) {
			for (const m of text.toString(enc).matchAll(/[A-Za-z]:\\[^\u0000-\u001f<>|?*"]{2,200}?\.exe/gi)) {
				out.push({ shortcut: path.basename(lnk, '.lnk'), target: m[0] });
			}
		}
	}
	shortcutCache = out;
	return out;
}

let processCache = null;
function runningProcessTargets() {
	if (processCache) return processCache;
	if (process.platform !== 'win32') return [];
	const out = [];
	try {
		const r = spawnSync('powershell', [
			'-NoProfile', '-NonInteractive', '-Command',
			'Get-CimInstance Win32_Process | Select-Object Name,ExecutablePath | ConvertTo-Json -Compress',
		], { encoding: 'utf8', timeout: 8000, windowsHide: true });
		if (r.status === 0 && r.stdout && r.stdout.trim()) {
			const parsed = JSON.parse(r.stdout.trim());
			for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
				if (!item || typeof item.ExecutablePath !== 'string' || !item.ExecutablePath) continue;
				out.push({ name: item.Name || path.basename(item.ExecutablePath), target: item.ExecutablePath });
			}
		}
	} catch {}
	processCache = out;
	return out;
}

/** 在目录里按 exeNames 找可执行文件（含浅层子目录，如 Qoder CN 的 .qoder-versions\0.3.3\） */
function findExeDeep(dir, exeNames, depth = 3, accept = null) {
	const direct = findExeInDir(dir, exeNames, accept);
	if (direct) return direct;
	if (depth <= 0) return null;
	let entries;
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return null;
	}
	for (const e of entries) {
		if (!e.isDirectory()) continue;
		const hit = findExeDeep(path.join(dir, e.name), exeNames, depth - 1, accept);
		if (hit) return hit;
	}
	return null;
}

/** 依次从 App Paths → 运行进程 → 快捷方式 → 卸载表里找 exe。 */
function findExeEverywhere(exeNames, accept = null) {
	for (const name of exeNames || []) {
		const p = regQueryExe(name);
		if (p && (!accept || accept(p))) return p;
	}
	const wanted = (exeNames || []).map((n) => n.toLowerCase());
	for (const p of runningProcessTargets()) {
		if (wanted.includes(path.basename(p.target).toLowerCase()) && exists(p.target) && (!accept || accept(p.target))) return p.target;
	}
	for (const t of startMenuTargets()) {
		if (wanted.includes(path.basename(t.target).toLowerCase()) && exists(t.target) && (!accept || accept(t.target))) return t.target;
	}
	for (const e of uninstallEntries()) {
		const icon = (e.displayIcon || '').replace(/,\s*-?\d+\s*$/, '').replace(/^"|"$/g, '');
		if (icon && wanted.includes(path.basename(icon).toLowerCase()) && exists(icon) && (!accept || accept(icon))) return icon;
	}
	for (const e of uninstallEntries()) {
		for (const raw of [e.displayIcon, e.installLocation]) {
			const p = (raw || '').replace(/,\s*-?\d+\s*$/, '').replace(/^"|"$/g, '');
			if (!p || !exists(p)) continue;
			/* DisplayIcon 常见两种：直接指向 exe（WorkBuddy），或指向 uninstallerIcon.ico
			 * 这类图标文件（ZCode / Qoder / Qoder CN）——后者要取其所在目录再找 exe */
			const dir = isDir(p) ? p : path.dirname(p);
			const hit = findExeDeep(dir, exeNames, 3, accept);
			if (hit) return hit;
		}
	}
	return null;
}

/**
 * 查询 MSIX 应用包（Get-AppxPackage）。
 *
 * 这类应用（Codex 桌面版 = OpenAI.Codex）装在 C:\Program Files\WindowsApps\<包全名>\ 下，
 * 既不在注册表 App Paths、也不在卸载表与开始菜单 .lnk 里，常规探测一个都找不到。
 * 返回 { familyName, aumid, installLocation, exe }；未安装（或 PowerShell 查询失败）返回 null。
 *   aumid —— AppUserModelId（<PackageFamilyName>!App），启动用 shell:AppsFolder\<aumid>
 *   exe   —— 包内主程序完整路径（可能因 ACL 不可直接执行，仅作展示/兜底启动）
 */
const appxCache = new Map();
function appxInfo(spec) {
	if (!spec || !spec.name) return null;
	if (appxCache.has(spec.name)) return appxCache.get(spec.name);
	let info = null;
	try {
		const query = spec.readManifest
			? `$p = Get-AppxPackage -Name '${spec.name}' | Select-Object -First 1; if ($p) { $a = (Get-AppxPackageManifest -Package $p.PackageFullName).Package.Applications.Application | Select-Object -First 1; [PSCustomObject]@{ PackageFamilyName = $p.PackageFamilyName; InstallLocation = $p.InstallLocation; Version = [string]$p.Version; AppId = $a.Id; Executable = $a.Executable } | ConvertTo-Json -Compress }`
			: `Get-AppxPackage -Name '${spec.name}' | Select-Object -First 1 PackageFamilyName,InstallLocation,Version | ConvertTo-Json -Compress`;
		const r = spawnSync(
			'powershell',
			['-NoProfile', '-NonInteractive', '-Command', query],
			{ encoding: 'utf8', timeout: 10000, windowsHide: true }
		);
		if (r.status === 0 && r.stdout && r.stdout.trim()) {
			const j = JSON.parse(r.stdout.trim());
			if (j && j.PackageFamilyName && (!spec.familyName || j.PackageFamilyName === spec.familyName)) {
				const dir = j.InstallLocation || '';
				const relativeExe = j.Executable || (spec.exe ? path.join(spec.subdir || '', spec.exe) : null);
				const exe = relativeExe && dir ? path.join(dir, relativeExe) : null;
				const accepted = exe && exists(exe)
					&& (!spec.requiredSibling || exists(path.join(path.dirname(exe), spec.requiredSibling)));
				info = {
					familyName: j.PackageFamilyName,
					aumid: j.PackageFamilyName + '!' + (j.AppId || 'App'),
					installLocation: dir || null,
					version: j.Version ? String(j.Version) : null,
					exe: accepted ? exe : null,
				};
			}
		}
	} catch {
		/* 查询失败按未安装处理：用户仍可在「详情」里手动指定路径 */
	}
	appxCache.set(spec.name, info);
	return info;
}

/** 按产品显示名（忽略大小写与空格差异）查安装目录 */
function regQueryInstallLocation(names) {
	const wanted = names.map((n) => n.toLowerCase().replace(/\s+/g, ''));
	for (const e of uninstallEntries()) {
		const dn = (e.displayName || '').toLowerCase().replace(/\s+/g, '');
		if (wanted.some((w) => dn === w || dn.startsWith(w))) {
			const dir = (e.installLocation || '').replace(/^"|"$/g, '').replace(/\\+$/, '');
			if (dir && exists(dir)) return dir;
		}
	}
	return null;
}

/** 在安装目录里找可执行文件 */
function findExeInDir(dir, exeNames, accept = null) {
	for (const name of exeNames || []) {
		const p = path.join(dir, name);
		if (exists(p) && (!accept || accept(p))) return p;
	}
	return null;
}

function detectAppDirs(names, exeNames, accept = null) {
	const found = [];
	for (const dir of names) {
		const userData = path.join(APPDATA, dir);
		let exe = null;
		for (const root of EXE_SEARCH_ROOTS) {
			const installDir = path.join(root, dir);
			const base = path.basename(dir);
			const directNames = [...new Set([
				...(exeNames || []),
				`${base}.exe`,
				`${base.replace(/\s+/g, '')}.exe`,
			])];
			exe = findExeInDir(installDir, directNames, accept);
			if (!exe && isDir(installDir)) exe = findExeDeep(installDir, exeNames, 2, accept);
			if (exe) break;
		}
		if (!exe) {
			/* 安装目录名常与 userData 名不同（如 WorkBuddy 装在 F:\rhhj\WorkBuddy） */
			const loc = regQueryInstallLocation([dir]);
			if (loc) exe = findExeDeep(loc, exeNames, 2, accept);
		}
		if (exists(userData) || exe) {
			found.push({ dir, userData, exe });
		}
	}
	return found;
}

/**
 * 从用户指定的自定义路径解析出可执行文件：
 *   - 路径本身是 .exe → 直接返回
 *   - 路径是目录 → 在其中（含浅层子目录）按 exeNames 查找
 *   - 都不是 → null（调用方据此判定 mismatch）
 * 与 launcher.findLaunchExe 的解析逻辑一致，这里独立一份供检测层展示/校验用，
 * 避免检测层反向依赖 launcher（launcher 依赖 clients，会成环）。
 */
function resolveCustomExe(c, custom) {
	if (!custom || !exists(custom)) return null;
	const accept = exeAccept(c);
	if (/\.exe$/i.test(custom)) return !accept || accept(custom) ? custom : null;
	if (isDir(custom)) return findExeDeep(custom, c.exeNames || [], 3, accept);
	return null;
}

/**
 * 校验用户所选路径是否像该客户端：
 *   strong  —— 程序名命中 exeNames，或在所选目录里找到了对应 exe（最可靠）
 *   medium  —— 所选是目录且里面有 .exe，但程序名对不上（可能是改名/便携版，建议人工核对）
 *   none    —— 既不是 exe、目录里也没有任何 .exe，或 exe 名完全不符且无旁证
 * 返回 { matched, reason, exe }。reason 直接喂给界面提示。
 *
 * 设计原则：宁可「medium 提示核对」也不要误判 strong——自定义路径场景本就是
 * 用户机器千差万别（改名 build、便携包、绿色版），强拦会误伤；但 none 要拦下，
 * 因为那几乎一定是选错了（比如把 Trae 指到了 Qoder 的目录）。
 */
function validateCustomPath(c, custom) {
	if (!custom || !exists(custom)) return { matched: 'none', reason: '路径不存在', exe: null };
	const exeNames = (c.exeNames || []).map((n) => n.toLowerCase());
	const isExe = /\.exe$/i.test(custom);

	if (isExe) {
		const base = path.basename(custom).toLowerCase();
		const accept = exeAccept(c);
		if (exeNames.includes(base) && (!accept || accept(custom))) return { matched: 'strong', reason: `程序名匹配 ${path.basename(custom)}`, exe: custom };
		if (exeNames.includes(base)) return { matched: 'none', reason: `${path.basename(custom)} 缺少桌面版组件，可能是同名 CLI`, exe: null };
		return { matched: 'none', reason: `所选是 ${path.basename(custom)}，与 ${c.name} 的已知程序名（${(c.exeNames || []).join(' / ') || '无'}）不符`, exe: custom };
	}

	if (isDir(custom)) {
		const exe = findExeDeep(custom, c.exeNames || [], 3, exeAccept(c));
		if (exe) return { matched: 'strong', reason: `在所选目录中找到 ${path.basename(exe)}`, exe };
		/* 目录里有任意 .exe 但对不上名：可能是改名/便携版，提示核对而非拦截 */
		let anyExe = null;
		try {
			for (const e of fs.readdirSync(custom, { withFileTypes: true })) {
				if (e.isFile() && /\.exe$/i.test(e.name)) { anyExe = e.name; break; }
			}
		} catch {}
		if (anyExe) return { matched: 'medium', reason: `目录中有 ${anyExe}，但未确认是否为 ${c.name}，建议核对后再使用`, exe: null };
		return { matched: 'none', reason: `所选目录中未找到 ${c.name} 的程序（${(c.exeNames || []).join(' / ') || '无'}）`, exe: null };
	}

	return { matched: 'none', reason: '请选择 .exe 程序文件或其安装目录', exe: null };
}

function detectOne(c, customPaths) {
	const result = {
		id: c.id, name: c.name, variant: c.variant, vendor: c.vendor, site: c.site,
		glyph: c.glyph, accent: c.accent, mode: c.mode, writer: c.writer || null,
		icon: BRAND_ICONS[c.id] || null,
		provider: c.provider || null,
		installed: false, evidence: [], details: {},
	};

	/* 用户手动指定的路径优先 */
	const custom = customPaths && customPaths[c.id];
	if (custom) {
		if (exists(custom)) {
			result.installed = true;
			result.evidence.push(`用户指定：${custom}`);
			result.details.customPath = custom;
			/* 校验路径是否像本客户端，并把解析到的 exe 回填，让卡片/启动器都能直接用 */
			const v = validateCustomPath(c, custom);
			result.details.pathMatched = v.matched;
			result.details.pathReason = v.reason;
			if (v.exe) {
				result.details.customResolvedExe = v.exe;
				if (!result.details.exePath) result.details.exePath = v.exe;
			}
		} else {
			result.details.staleCustomPath = custom;
			result.details.pathMatched = 'stale';
		}
	}

	if (c.cli) {
		const cliPath = whereCmd(c.cli);
		if (cliPath) {
			result.installed = true;
			result.evidence.push(`CLI：${cliPath}`);
			result.details.cliPath = cliPath;
		}
	}

	if (c.exeNames) {
		const accept = exeAccept(c);
		for (const exeName of c.exeNames) {
			const p = regQueryExe(exeName);
			if (p && (!accept || accept(p))) {
				result.installed = true;
				result.evidence.push(`注册表：${p}`);
				result.details.exePath = p;
				break;
			}
		}
	}

	if (c.appDirs) {
		const apps = detectAppDirs(c.appDirs, c.exeNames, exeAccept(c));
		if (apps.length) {
			result.installed = true;
			for (const a of apps) {
				result.evidence.push(a.exe ? `程序：${a.exe}` : `数据目录：${a.userData}`);
			}
			result.details.apps = apps;
			result.details.userData = apps[0].userData;
			const appExe = (apps.find((app) => app.exe) || {}).exe;
			if (appExe && !result.details.exePath) result.details.exePath = appExe;
		}
	}

	if (c.homeDir) {
		const dir = path.join(HOME, c.homeDir);
		result.details.homeDir = dir;
		if (exists(dir)) {
			/* homeDirShared：该目录与同产品线的另一个客户端共用（Qoder CN 桌面版与
			 * Qoder CN IDE 共用 ~/.qoder-cn），存在它并不代表本客户端装了——只装 IDE
			 * 的用户会看到桌面版卡片「已安装」，点配置后必然在运行时补丁处失败。
			 * 这类客户端只认可执行文件/数据目录证据，homeDir 仅作展示。 */
			if (!c.homeDirShared) result.installed = true;
			result.evidence.push(`数据目录：${dir}${c.homeDirShared ? '（与同产品线客户端共用，不作为已安装依据）' : ''}`);
		}
	}

	/* MSIX 应用包（Codex 桌面版）：常规探测覆盖不到，靠 Get-AppxPackage 查 */
	if (c.appx) {
		const info = appxInfo(c.appx);
		if (info) {
			result.installed = true;
			result.details.appx = info;
			result.evidence.push(`应用包：${info.familyName}`);
			if (info.exe && !result.details.exePath) {
				result.details.exePath = info.exe;
				result.evidence.push(`程序：${info.exe}`);
			}
		}
	}

	/* 兜底：按可执行文件名去开始菜单快捷方式与卸载表里找真实安装位置。
	 * 这一步专门解决「装在自定义目录（F:\rhhj\WorkBuddy 之类）」导致配置写得进、客户端却起不来的问题。 */
	if (c.exeNames && !result.details.exePath && !(result.details.apps || []).some((a) => a.exe)) {
		const p = findExeEverywhere(c.exeNames, exeAccept(c));
		if (p) {
			result.installed = true;
			result.details.exePath = p;
			result.evidence.push(`程序：${p}`);
		}
	}

	if (c.configDirs) {
		const existing = c.configDirs.filter(exists);
		result.details.configDirs = c.configDirs.map((d) => ({
			dir: d, exists: exists(d),
			modelsJson: path.join(d, 'models.json'),
			hasModelsJson: exists(path.join(d, 'models.json')),
		}));
		if (existing.length) {
			result.installed = true;
			result.evidence.push(`配置目录：${existing[0]}`);
		}
	}

	if (c.configDir) {
		result.details.configDir = c.configDir;
		result.details.hasConfigToml = exists(path.join(c.configDir, 'config.toml'));
		if (exists(c.configDir)) {
			result.installed = true;
			result.evidence.push(`配置目录：${c.configDir}`);
		}
	}

	if (c.desktopLauncher) {
		const candidates = [
			result.details.customResolvedExe,
			result.details.exePath,
			...((result.details.apps || []).map((app) => app.exe)),
		].filter(Boolean);
		for (const candidate of candidates) {
			const dir = path.dirname(candidate);
			const installRoot = path.basename(dir).toLowerCase() === 'launcher'
				&& path.basename(path.dirname(dir)).toLowerCase() === 'resources'
				? path.dirname(path.dirname(dir))
				: dir;
			const launcher = path.join(installRoot, c.desktopLauncher);
			const stateExe = launcherStateExe(dir) || launcherStateExe(path.join(installRoot, 'resources', 'launcher'));
			if (!stateExe && !exists(launcher)) continue;
			const appExe = stateExe || path.join(installRoot, 'Qoder.exe');
			if (exists(appExe)) {
				result.details.versionedExePath = appExe;
				result.evidence.push(`版本程序：${appExe}`);
			}
			if (exists(launcher)) {
				result.details.exePath = launcher;
				result.evidence.push(`官方启动器：${launcher}`);
			}
			break;
		}
	}

	if (c.launcherExe && result.details.exePath) {
		const versionedExe = result.details.exePath;
		const installRoot = path.dirname(path.dirname(versionedExe));
		const launcher = path.join(installRoot, c.launcherExe);
		if (exists(path.join(installRoot, 'updater.cfg')) && exists(launcher)) {
			result.details.versionedExePath = versionedExe;
			result.details.exePath = launcher;
		}
	}

	if (c.requireExe && !result.details.exePath && !(result.details.apps || []).some((a) => a.exe)) {
		result.installed = false;
	}
	return result;
}

/**
 * 检测全部客户端。
 * @param {object} [customPaths] 用户手动指定的路径
 * @param {{fresh?: boolean}} [opts] fresh —— 清掉**全部**探测缓存后再扫
 *   （「重新检测」按钮用：刚装好的应用这次才能被发现，否则会命中上一次的未安装结果）。
 *   注意必须连卸载表 / 开始菜单快捷方式缓存一起清：很多客户端（装在自定义目录的
 *   WorkBuddy / ZCode 等）只能靠这两处找到，此前只清 appxCache 的话，
 *   「重新检测」对新装的这类客户端永远无效（缓存里还是旧快照），是
 *   「明明刚装好却检测不到」的一个真实根因。
 */
function clearDetectionCaches() {
	appxCache.clear();
	appPathsCache.clear();
	uninstallCache = null;
	shortcutCache = null;
	processCache = null;
}

function detectClients(customPaths, opts) {
	if (opts && opts.fresh) clearDetectionCaches();
	return CLIENTS.map((c) => detectOne(c, customPaths));
}

function getClient(id) {
	return CLIENTS.find((c) => c.id === id) || null;
}

module.exports = {
	CLIENTS, BRAND_ICONS, detectClients, clearDetectionCaches, getClient, APPDATA, HOME,
	whereCmd, regQueryUserEnv, regQueryExe, regQueryInstallLocation, findExeEverywhere,
	uninstallEntries, startMenuTargets, runningProcessTargets, findExeDeep, detectAppDirs,
	validateCustomPath, resolveCustomExe, appxInfo,
};
