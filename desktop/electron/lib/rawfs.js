'use strict';

const fs = require('fs');

/* Electron 的 fs 会把 *.asar 本体当成归档路径：访问一次就打开归档并常驻文件句柄，
   其它客户端的安装器/更新器因此换不掉 resources/app.asar（LobsterAI 安装器即卡在此）。
   探测与读写客户端安装目录下的 .asar 本体必须走未打补丁的 original-fs。 */
let original = null;

function rawFs() {
	if (!original) {
		try { original = require('original-fs'); } catch { original = fs; }
	}
	return original;
}

function isAsarFile(p) {
	return /\.asar$/i.test(String(p || ''));
}

function existsSync(p) {
	return (isAsarFile(p) ? rawFs() : fs).existsSync(p);
}

function statSync(p) {
	return (isAsarFile(p) ? rawFs() : fs).statSync(p);
}

module.exports = { rawFs, isAsarFile, existsSync, statSync };
