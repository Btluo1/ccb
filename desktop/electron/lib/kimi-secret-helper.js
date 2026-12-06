// 隔离目标客户端的 Local State profile，通过本机 IPC 批量加解密，避免凭据落盘。
'use strict';

const { app, safeStorage } = require('electron');

const PROFILE = process.argv[2] || '';

function receiveRequest() {
	return new Promise((resolve, reject) => {
		const cleanup = () => {
			process.off('message', onMessage);
			process.off('disconnect', onDisconnect);
		};
		const onMessage = (message) => { cleanup(); resolve(message); };
		const onDisconnect = () => { cleanup(); reject(new Error('安全存储 IPC 已断开')); };
		process.once('message', onMessage);
		process.once('disconnect', onDisconnect);
	});
}

async function main() {
	const reply = (value, code = 0) => {
		process.send(value, () => app.exit(code));
	};
	if (!PROFILE) {
		reply({ ok: false, error: '缺少隔离 profile' }, 1);
		return;
	}
	app.setPath('userData', PROFILE);
	await app.whenReady();
	if (!safeStorage.isEncryptionAvailable()) {
		reply({ ok: false, error: 'safeStorage 不可用' }, 1);
		return;
	}
	const input = receiveRequest();
	process.send({ ready: true });
	const request = await input;
	if (!request || !Array.isArray(request.operations)) {
		reply({ ok: false, error: '操作请求格式无效' }, 1);
		return;
	}
	const results = [];
	try {
		for (const operation of request.operations) {
			if (!operation || typeof operation.data !== 'string') {
				throw new Error('操作格式无效');
			}
			if (operation.op === 'decrypt') {
				results.push({ id: operation.id, value: safeStorage.decryptString(Buffer.from(operation.data, 'base64')) });
			} else if (operation.op === 'encrypt') {
				const encrypted = safeStorage.encryptString(operation.data);
				if (safeStorage.decryptString(encrypted) !== operation.data) throw new Error('roundtrip 校验失败');
				results.push({ id: operation.id, value: encrypted.toString('base64') });
			} else {
				throw new Error('不支持的安全存储操作');
			}
		}
	} catch (error) {
		reply({ ok: false, error: error.message || String(error) }, 1);
		return;
	}
	reply({ ok: true, results });
}

main().catch((error) => {
	if (process.send) process.send({ ok: false, error: error.message || String(error) }, () => app.exit(1));
	else app.exit(1);
});
