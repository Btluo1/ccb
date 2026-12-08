'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const proxy = require('./claudeproxy');

const DATA_DIR = path.join(os.homedir(), '.ccb');
const PID_FILE = path.join(DATA_DIR, 'claude-proxy.pid');
const LOG_FILE = path.join(DATA_DIR, 'claude-proxy.log');
const PORT = proxy.DEFAULT_PORT;

let electronApp = null;
try {
	const electron = require('electron');
	if (electron && typeof electron === 'object' && electron.app) electronApp = electron.app;
} catch {}

function fileLog(message) {
	try {
		fs.mkdirSync(DATA_DIR, { recursive: true });
		try {
			if (fs.statSync(LOG_FILE).size > 2 * 1024 * 1024) fs.rmSync(LOG_FILE);
		} catch {}
		fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${message}\n`, 'utf8');
	} catch {}
}

function writePid() {
	fs.mkdirSync(DATA_DIR, { recursive: true });
	fs.writeFileSync(PID_FILE, String(process.pid), 'utf8');
}

function clearPid() {
	try {
		if (fs.readFileSync(PID_FILE, 'utf8').trim() === String(process.pid)) fs.rmSync(PID_FILE);
	} catch {}
}

function exit(code) {
	clearPid();
	if (electronApp) electronApp.exit(code);
	else process.exit(code);
}

async function runServer() {
	const started = await proxy.start({
		port: PORT,
		dataDir: DATA_DIR,
		log: fileLog,
	});
	if (!started.ok) {
		fileLog(`启动失败：${started.error}`);
		exit(1);
		return;
	}
	writePid();
	fileLog(`running on ${started.port} pid ${process.pid}`);

	let reloadTimer = null;
	fs.watchFile(proxy.configFile(DATA_DIR), { interval: 1000 }, () => {
		clearTimeout(reloadTimer);
		reloadTimer = setTimeout(() => {
			try {
				const config = proxy.loadConfig(DATA_DIR);
				proxy.start({ config, dataDir: DATA_DIR }).then((result) => {
					if (result.ok) fileLog(`模型目录已热更新：${config.models.length} 个，默认 ${config.defaultModel}`);
				});
			} catch (error) {
				fileLog(`配置热更新失败：${error.message}`);
			}
		}, 250);
	});

	setInterval(() => {
		try {
			fs.readFileSync(PID_FILE);
		} catch {
			fileLog('pidfile 已移除，退出');
			exit(0);
		}
	}, 3000).unref();
}

process.on('SIGTERM', () => exit(0));
process.on('SIGINT', () => exit(0));

if (electronApp) {
	electronApp.setPath('userData', path.join(DATA_DIR, 'claude-proxy-userdata'));
	electronApp.on('window-all-closed', (event) => event.preventDefault());
	electronApp.whenReady().then(runServer).catch((error) => {
		fileLog(`初始化失败：${error.message || error}`);
		exit(1);
	});
} else {
	runServer().catch((error) => {
		fileLog(`初始化失败：${error.message || error}`);
		exit(1);
	});
}
