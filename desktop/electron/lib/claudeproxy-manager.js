'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const proxy = require('./claudeproxy');
const { buildScriptArgs } = require('./script-dispatch');

const PORT = proxy.DEFAULT_PORT;
const RUN_VALUE = 'CCBClaudeProxy';
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const DATA_DIR = path.join(os.homedir(), '.ccb');
const PID_FILE = path.join(DATA_DIR, 'claude-proxy.pid');
const CONFIG_FILE = proxy.configFile(DATA_DIR);
const BASE_URL = `http://127.0.0.1:${PORT}`;

function electronApp() {
	try {
		const electron = require('electron');
		return electron && electron.app || null;
	} catch {
		return null;
	}
}

function runnerScript() {
	return path.join(__dirname, 'claude-proxy-runner.js');
}

function autostartCommand() {
	if (process.env.PORTABLE_EXECUTABLE_FILE || !fs.existsSync(runnerScript())) return null;
	const app = electronApp();
	const args = buildScriptArgs(Boolean(app && app.isPackaged), runnerScript(), String(PORT));
	return `"${process.execPath}" ${args.map((arg) => `"${arg}"`).join(' ')}`;
}

function setAutostart(enabled) {
	const command = autostartCommand();
	if (!command) return;
	try {
		if (enabled) {
			const result = spawnSync('reg', ['add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', command, '/f'], {
				windowsHide: true, encoding: 'utf8', timeout: 8000,
			});
			if (result.status !== 0) throw new Error('无法写入 Claude 代理开机启动项');
		} else {
			spawnSync('reg', ['delete', RUN_KEY, '/v', RUN_VALUE, '/f'], {
				windowsHide: true, encoding: 'utf8', timeout: 8000,
			});
		}
	} catch (error) {
		if (enabled) throw error;
	}
}

async function health() {
	try {
		const response = await fetch(BASE_URL + proxy.HEALTH_PATH, { signal: AbortSignal.timeout(800) });
		if (!response.ok) return null;
		const data = await response.json();
		return data && data.service === proxy.SERVICE_ID ? data : null;
	} catch {
		return null;
	}
}

async function waitHealthy(expected, attempts = 25) {
	for (let i = 0; i < attempts; i += 1) {
		const current = await health();
		if (current && (!expected || current.modelCount === expected.models.length
			&& current.defaultModel === expected.defaultModel)) return current;
		await new Promise((resolve) => setTimeout(resolve, 200));
	}
	return null;
}

function readRawConfig() {
	try {
		return fs.readFileSync(CONFIG_FILE, 'utf8');
	} catch {
		return null;
	}
}

function restoreRawConfig(raw) {
	try {
		if (raw === null) fs.rmSync(CONFIG_FILE, { force: true });
		else {
			fs.mkdirSync(DATA_DIR, { recursive: true });
			const tmp = CONFIG_FILE + '.restore-tmp';
			fs.writeFileSync(tmp, raw, 'utf8');
			fs.renameSync(tmp, CONFIG_FILE);
		}
	} catch {}
}

function pidImageName(pid) {
	try {
		const result = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
			encoding: 'utf8', timeout: 8000, windowsHide: true,
		});
		if (result.status !== 0 || !result.stdout) return null;
		const match = /^\s*"([^"]+\.exe)"/i.exec(result.stdout.split(/\r?\n/)[0] || '');
		return match ? match[1] : null;
	} catch {
		return null;
	}
}

function stopDetached() {
	try {
		const pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
		if (pid && pid !== process.pid) {
			const selfImage = path.basename(process.execPath).toLowerCase();
			const image = (pidImageName(pid) || '').toLowerCase();
			if (image && (image === selfImage || image === 'electron.exe')) {
				try { process.kill(pid); } catch {}
			}
		}
	} catch {}
	try { fs.rmSync(PID_FILE, { force: true }); } catch {}
}

function halt(disableAutostart) {
	proxy.stop();
	stopDetached();
	if (disableAutostart) {
		try { setAutostart(false); } catch {}
	}
}

function startDetached() {
	if (process.env.PORTABLE_EXECUTABLE_FILE || !fs.existsSync(runnerScript())) return false;
	try {
		const app = electronApp();
		const env = { ...process.env };
		delete env.ELECTRON_RUN_AS_NODE;
		const child = spawn(process.execPath, buildScriptArgs(Boolean(app && app.isPackaged), runnerScript(), String(PORT)), {
			detached: true, stdio: 'ignore', windowsHide: true, env,
		});
		child.unref();
		return true;
	} catch {
		return false;
	}
}

async function begin(input) {
	const next = proxy.normalizeConfig(input);
	const previousRaw = readRawConfig();
	const previousHealth = await health();
	if (previousHealth && previousRaw === null) {
		throw new Error('Claude 本地代理正在运行，但原配置无法读取；为避免覆盖已有状态，本轮未修改');
	}
	try {
		proxy.saveConfig(next, DATA_DIR);
		if (!previousHealth) {
			if (!startDetached()) {
				const started = await proxy.start({ port: PORT, dataDir: DATA_DIR, config: next });
				if (!started.ok) throw new Error(`Claude 本地代理启动失败：${started.error}`);
			}
		}
		if (!await waitHealthy(next)) {
			throw new Error(`Claude 本地代理未在 ${BASE_URL} 就绪，请检查端口是否被其他程序占用`);
		}
	} catch (error) {
		if (!previousHealth) halt(true);
		restoreRawConfig(previousRaw);
		throw error;
	}

	let finished = false;
	return {
		baseUrl: BASE_URL,
		commit() {
			if (finished) return;
			setAutostart(true);
			finished = true;
		},
		rollback() {
			if (finished) return;
			finished = true;
			if (!previousHealth) halt(true);
			restoreRawConfig(previousRaw);
		},
	};
}

async function resume() {
	if (readRawConfig() === null) return { ok: true, skipped: true };
	const config = proxy.loadConfig(DATA_DIR);
	const session = await begin(config);
	session.commit();
	return { ok: true, baseUrl: session.baseUrl };
}

function stop() {
	halt(true);
	try { fs.rmSync(CONFIG_FILE, { force: true }); } catch {}
	return { ok: true };
}

module.exports = {
	PORT,
	BASE_URL,
	CONFIG_FILE,
	PID_FILE,
	begin,
	resume,
	stop,
};
