import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';

const require = createRequire(import.meta.url);
const childProcess = require('child_process');
const originalSpawnSync = childProcess.spawnSync;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-client-paths-'));
const envKeys = [
	'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ProgramFiles', 'ProgramW6432',
	'ProgramFiles(x86)', 'ProgramData', 'PUBLIC', 'OneDrive', 'OneDriveConsumer', 'OneDriveCommercial',
];
const savedEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
const home = path.join(root, 'home');
Object.assign(process.env, {
	HOME: home,
	USERPROFILE: home,
	APPDATA: path.join(root, 'roaming'),
	LOCALAPPDATA: path.join(root, 'local'),
	ProgramFiles: path.join(root, 'Program Files'),
	ProgramW6432: path.join(root, 'Program Files'),
	'ProgramFiles(x86)': path.join(root, 'Program Files (x86)'),
	ProgramData: path.join(root, 'ProgramData'),
	PUBLIC: path.join(root, 'Public'),
	OneDrive: path.join(root, 'OneDrive'),
	OneDriveConsumer: path.join(root, 'OneDrive'),
	OneDriveCommercial: path.join(root, 'OneDriveBusiness'),
});

let processEntries = [];
let uninstallOutput = '';
function fakeSpawnSync(command, args = []) {
	const line = args.join(' ');
	if (command === 'reg' && args.includes('/s')) {
		return { status: uninstallOutput ? 0 : 1, stdout: uninstallOutput, stderr: '' };
	}
	if (command === 'powershell' && line.includes('Get-CimInstance Win32_Process')) {
		return { status: 0, stdout: processEntries.length ? JSON.stringify(processEntries) : '', stderr: '' };
	}
	return { status: 1, stdout: '', stderr: '' };
}

const clientsPath = require.resolve('../electron/lib/clients');
delete require.cache[clientsPath];
childProcess.spawnSync = fakeSpawnSync;
const clients = require('../electron/lib/clients');
childProcess.spawnSync = originalSpawnSync;
const registrations = [...clients.CLIENTS];

function writeExe(file, requiredSibling) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, 'isolated executable fixture');
	if (requiredSibling) {
		const sibling = path.join(path.dirname(file), requiredSibling);
		fs.mkdirSync(path.dirname(sibling), { recursive: true });
		fs.writeFileSync(sibling, 'isolated sibling fixture');
	}
}

function writeShortcut(file, target) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, Buffer.from(`shortcut\0${target}\0`, 'utf16le'));
}

beforeEach(() => {
	processEntries = [];
	uninstallOutput = '';
	clients.clearDetectionCaches();
});

afterEach(() => {
	clients.CLIENTS.splice(0, clients.CLIENTS.length, ...registrations);
	clients.clearDetectionCaches();
});

afterAll(() => {
	childProcess.spawnSync = originalSpawnSync;
	for (const key of envKeys) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
	delete require.cache[clientsPath];
	fs.rmSync(root, { recursive: true, force: true });
});

describe('所有一键配置客户端的安装路径检测', () => {
	it('每个带 appDirs 的注册项都按真实 exeNames 命中，嵌套目录也不例外', () => {
		expect(clients.HOME).toBe(home);
		const checked = [];
		for (const client of registrations.filter((entry) => entry.appDirs && entry.exeNames && entry.exeNames.length)) {
			const dir = client.appDirs[0];
			const exe = path.join(process.env.LOCALAPPDATA, 'Programs', dir, client.exeNames[0]);
			writeExe(exe, client.exeRequiredSibling);
			const accept = client.exeRequiredSibling
				? (candidate) => fs.existsSync(path.join(path.dirname(candidate), client.exeRequiredSibling))
				: null;
			const apps = clients.detectAppDirs([dir], client.exeNames, accept);
			expect(apps, client.id).toHaveLength(1);
			expect(apps[0].exe, client.id).toBe(exe);
			checked.push(client.id);
		}
		expect(checked.length).toBeGreaterThanOrEqual(20);
	});

	it('版本化安装目录保留真实程序路径，并把官方 Launcher 作为启动路径', () => {
		const registration = {
			id: 'versioned-fixture', name: 'Versioned Fixture', variant: '', vendor: '', site: '',
			glyph: 'V', accent: '#000000', mode: 'auto', writer: null,
			appDirs: ['Versioned Fixture'], exeNames: ['Versioned Fixture.exe'], launcherExe: 'Launcher.exe',
		};
		clients.CLIENTS.splice(0, clients.CLIENTS.length, registration);
		const install = path.join(process.env.LOCALAPPDATA, 'Programs', 'Versioned Fixture');
		const exe = path.join(install, '2.3.4-test', 'Versioned Fixture.exe');
		const launcher = path.join(install, 'Launcher.exe');
		writeExe(exe);
		writeExe(launcher);
		fs.writeFileSync(path.join(install, 'updater.cfg'), JSON.stringify({ currentVersion: '2.3.4-test' }));
		const [detected] = clients.detectClients();
		expect(detected.details.versionedExePath).toBe(exe);
		expect(detected.details.exePath).toBe(launcher);
		expect(detected.details.apps[0].exe).toBe(exe);
	});

	it('运行中进程的 ExecutablePath 可定位任意目录，不读取 CommandLine', () => {
		const exe = path.join(root, 'another-drive', 'portable', 'Portable Fixture.exe');
		writeExe(exe);
		processEntries = [{ Name: 'Portable Fixture.exe', ExecutablePath: exe }];
		expect(clients.findExeEverywhere(['Portable Fixture.exe'])).toBe(exe);
		expect(clients.runningProcessTargets()).toEqual([{ name: 'Portable Fixture.exe', target: exe }]);
	});

	it('用户/公共/OneDrive 桌面与任务栏快捷方式都进入统一兜底', () => {
		const exe = path.join(root, 'shortcut-target', 'Shortcut Fixture.exe');
		writeExe(exe);
		const shortcuts = [
			path.join(clients.HOME, 'Desktop', 'user-desktop.lnk'),
			path.join(process.env.PUBLIC, 'Desktop', 'public-desktop.lnk'),
			path.join(process.env.OneDrive, 'Desktop', 'onedrive-desktop.lnk'),
			path.join(process.env.APPDATA, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar', 'taskbar.lnk'),
		];
		for (const shortcut of shortcuts) writeShortcut(shortcut, exe);
		const hits = clients.startMenuTargets().filter((entry) => entry.target.toLowerCase() === exe.toLowerCase());
		expect(new Set(hits.map((entry) => entry.shortcut))).toEqual(new Set(shortcuts.map((file) => path.basename(file, '.lnk'))));
		expect(clients.findExeEverywhere(['Shortcut Fixture.exe'])).toBe(exe);
	});

	it('GUID 卸载键解析 DisplayName，空 InstallLocation 不会导致检测异常', () => {
		const install = path.join(root, 'uninstall-location');
		fs.mkdirSync(install, { recursive: true });
		uninstallOutput = [
			'HKEY_CURRENT_USER\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{GUID-FIXTURE}',
			'    DisplayName    REG_SZ    Uninstall Product',
			`    InstallLocation    REG_SZ    "${install}"`,
			'',
			'HKEY_CURRENT_USER\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\{NO-LOCATION}',
			'    DisplayName    REG_SZ    No Location Product',
			'',
		].join('\r\n');
		clients.clearDetectionCaches();
		expect(clients.uninstallEntries()[0].displayName).toBe('Uninstall Product');
		expect(clients.regQueryInstallLocation(['Uninstall Product'])).toBe(install);
		expect(clients.regQueryInstallLocation(['No Location Product'])).toBe(null);
	});

	it('fresh 清理运行进程缓存，新启动的客户端无需重启 CCB 即可发现', () => {
		const registration = {
			id: 'fresh-fixture', name: 'Fresh Fixture', variant: '', vendor: '', site: '',
			glyph: 'F', accent: '#000000', mode: 'auto', writer: null, exeNames: ['Fresh Fixture.exe'],
		};
		clients.CLIENTS.splice(0, clients.CLIENTS.length, registration);
		expect(clients.detectClients()[0].installed).toBe(false);
		const exe = path.join(root, 'started-later', 'Fresh Fixture.exe');
		writeExe(exe);
		processEntries = [{ Name: 'Fresh Fixture.exe', ExecutablePath: exe }];
		expect(clients.detectClients()[0].installed).toBe(false);
		expect(clients.detectClients({}, { fresh: true })[0].details.exePath).toBe(exe);
	});
});
