import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import qb from '../electron/lib/qoderbridge';

/* 合成最小 runtime 片段：还原 openCall 锚点段、JA（get_model_policy 回调）段、
 * reconcile 默认模型段、传输工厂段与目录同步回写段（真实文件为单行混淆 ESM，
 * 前后缀字节与 qoder-worker-runtime.obf.mjs 1.0.45 一致） */
const SAMPLE = [
	'export async function openCall(A){',
	'try{let i=ZPI(A);gLi()&&m4i({sessionId:A.sessionId,requestId:A.requestId,bodyKind:"req",body:i});let I=e.ChatCompletionStream(i,t,{deadline:1});return{call:I,client:e,requestId:A.requestId,serverRequestId:null};}catch(B){throw B;}}',
	'var hA=1e3,MA=!1,JA=u&&iA?async(i,I,B,e,Q,E)=>{if(!MA)return;let{requestId:t,promise:g}=iA.createRequest(Q),o=PF(A).map(Qte);q(hO(t,{subtype:"get_model_policy",purpose:i,sessionId:I,turnIndex:B,agentId:e,models:o}));try{let G=Mhg(await Promise.race([g]));if(null!==G)return G;throw new Error("policy failed")}catch(B){throw B}}:void 0;',
	'class C{reconcileModelWithCatalog(A){let i=dt(),I=Qi(),B=i.getAvailableModels().length>0,e=A?.catalogWasAwaited??!0;if(this.model){}else try{let A=i.getDefaultModel().key;this.model=A,this.RN=A}catch{let A=opA({uid:I.getUserInfo()?.uid??"",scene:tC().scene});A&&(D.debug(`[config] Using cached default model: "${A}"`),this.model=A,this.RN=A)}}}',
	'function OTe(){let{protocol:A,rewriteProtocol:i}=ZJI(),I=KJI(A);if(XmA&&AVn===I&&eVn===A&&iVn===i)return XmA;switch(AVn=I,eVn=A,iVn=i,I){case"http":XmA=new bTe(i);break;case"grpc":XmA=new RTe(i);break;default:XmA=new GTe}return XmA}',
	'class X{async syncCatalog(){this.getDefaultModel=()=>({key:"auto"});Xme({key:this.getDefaultModel().key,uid:t,scene:i}).catch(()=>{})}}',
	'',
].join('\n');

/* 测试用 QoderWork CN 客户端定义（与 clients.js 的字段保持一致） */
const CLIENT = { id: 'qoderwork-cn', appDirs: ['QoderWork CN'], exeNames: ['QoderWork CN.exe'] };

let tmpRoot;
beforeEach(() => {
	tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-qwbridge-'));
});
afterEach(() => {
	fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('qoderbridge 锚点提取（extractAnchor）', () => {
	it('从真实锚点段提取变量名与注入位置', () => {
		const a = qb.extractAnchor(SAMPLE);
		expect(a.ok).toBe(true);
		expect(a.varName).toBe('A');
		expect(a.insertPos).toBe(SAMPLE.indexOf('try{') + 4);
	});

	it('支持其它混淆变量名', () => {
		const src = 'async function f(Zz){try{let i=ZPI(Zz);gLi()&&m4i({sessionId:Zz.sessionId,requestId:Zz.requestId,bodyKind:"req",body:i});}catch(e){}}';
		const a = qb.extractAnchor(src);
		expect(a.ok).toBe(true);
		expect(a.varName).toBe('Zz');
	});

	it('缺锚点时失败且不写盘（fail-fast）', () => {
		expect(qb.extractAnchor('const x=1;').ok).toBe(false);
	});

	it('锚点不唯一时失败', () => {
		expect(qb.extractAnchor(SAMPLE + SAMPLE).ok).toBe(false);
	});

	it('锚点距 try{ 过远时失败', () => {
		const pad = 'y'.repeat(500);
		const src = 'try{' + pad + 'm4i({sessionId:A.sessionId,requestId:A.requestId,bodyKind:"req"});';
		expect(qb.extractAnchor(src).ok).toBe(false);
	});
});

describe('qoderbridge 策略门禁锚点提取（extractPolicyGuard）', () => {
	it('从 JA 段提取变量名与 guard 位置', () => {
		const a = qb.extractPolicyGuard(SAMPLE);
		expect(a.ok).toBe(true);
		expect(a.varName).toBe('MA');
		expect(SAMPLE.slice(a.start, a.start + a.len)).toBe('if(!MA)return;');
	});

	it('无 get_model_policy 字面量时标记 absent（无门禁=正常跳过）', () => {
		const a = qb.extractPolicyGuard('export const x=1;\n');
		expect(a.ok).toBe(false);
		expect(a.absent).toBe(true);
	});

	it('字面量不唯一时失败（版本不兼容）', () => {
		expect(qb.extractPolicyGuard(SAMPLE + SAMPLE).ok).toBe(false);
	});

	it('有字面量但缺 guard 形状时失败（版本不兼容）', () => {
		const a = qb.extractPolicyGuard('async f()=>{q(hO(t,{subtype:"get_model_policy"}));}');
		expect(a.ok).toBe(false);
		expect(a.absent).toBeUndefined();
		expect(a.reason).toContain('guard');
	});

	it('guard 距字面量过远时失败', () => {
		const src = 'async x=>{if(!Foo)return;' + 'a'.repeat(600) + 'q(hO(t,{subtype:"get_model_policy"}));}';
		expect(qb.extractPolicyGuard(src).ok).toBe(false);
	});
});

describe('qoderbridge reconcile 锚点提取（extractReconcilePatch）', () => {
	it('从 reconcile 段提取全部混淆变量名', () => {
		const p = qb.extractReconcilePatch(SAMPLE);
		expect(p.ok).toBe(true);
		expect(p.modelVar).toBe('A');
		expect(p.catalogVar).toBe('i');
		expect(p.cacheFn).toBe('opA');
		expect(p.uidExpr).toBe('I.getUserInfo()?.uid??""');
		expect(p.sceneExpr).toBe('tC().scene');
		expect(SAMPLE.slice(p.start, p.start + p.len))
			.toBe('try{let A=i.getDefaultModel().key;this.model=A,this.RN=A}catch{let A=opA({uid:I.getUserInfo()?.uid??"",scene:tC().scene})');
	});

	it('支持其它混淆变量名', () => {
		const src = 'try{let Q=cat.getDefaultModel().key;this.model=Q,this.zz=Q}catch{let Q=rd({uid:au.getUserInfo()?.uid??"",scene:sc().scene});Q&&(this.model=Q)}';
		const p = qb.extractReconcilePatch(src);
		expect(p.ok).toBe(true);
		expect(p.modelVar).toBe('Q');
		expect(p.catalogVar).toBe('cat');
		expect(p.cacheFn).toBe('rd');
		expect(p.uidExpr).toBe('au.getUserInfo()?.uid??""');
		expect(p.sceneExpr).toBe('sc().scene');
	});

	it('缺锚点 / 锚点不唯一时失败', () => {
		expect(qb.extractReconcilePatch('const x=1;').ok).toBe(false);
		expect(qb.extractReconcilePatch(SAMPLE + SAMPLE).ok).toBe(false);
	});

	it('applyReconcilePatch：try 体改为「缓存默认 || 目录默认」，标记还原字节级', () => {
		const p = qb.extractReconcilePatch(SAMPLE);
		const out = qb.applyReconcilePatch(SAMPLE, p);
		expect(out).toContain(
			'let A=/*__CCB_QW_RGUARD_B:[i]__*/opA({uid:I.getUserInfo()?.uid??"",scene:tC().scene})||i.getDefaultModel().key/*__CCB_QW_RGUARD_E__*/;'
		);
		/* catch 体原样保留（表达式提取复用、不破坏原逻辑） */
		expect(out).toContain('catch{let A=opA({uid:I.getUserInfo()?.uid??"",scene:tC().scene});');
		/* 剥离后字节级还原 */
		expect(qb.stripReconcileGuard(out)).toBe(SAMPLE);
	});
});

describe('qoderbridge 传输工厂锚点提取（extractFactoryPatch）', () => {
	it('从工厂分派尾提取变量名', () => {
		const p = qb.extractFactoryPatch(SAMPLE);
		expect(p.ok).toBe(true);
		expect(p.cacheVar).toBe('XmA');
		expect(p.grpcCls).toBe('RTe');
		expect(p.rewriteVar).toBe('i');
		expect(SAMPLE.slice(p.start, p.start + p.len))
			.toBe('case"grpc":XmA=new RTe(i);break;default:XmA=new GTe}return XmA}');
	});

	it('缺锚点 / 锚点不唯一时失败', () => {
		expect(qb.extractFactoryPatch('const x=1;').ok).toBe(false);
		expect(qb.extractFactoryPatch(SAMPLE + SAMPLE).ok).toBe(false);
	});

	it('applyFactoryWrapper：包装插在 default 与 return 之间，标记剥离字节级还原', () => {
		const p = qb.extractFactoryPatch(SAMPLE);
		const out = qb.applyFactoryWrapper(SAMPLE, p);
		expect(out).toContain('default:XmA=new GTe}/*__CCB_QW_TGUARD_B__*/{let __ccbOT=XmA;');
		expect(out).toContain('return new RTe(i).open(q);');
		expect(out).toContain('return __ccbOT.open(q)}}}/*__CCB_QW_TGUARD_E__*/return XmA}');
		expect(qb.stripFactoryWrapper(out)).toBe(SAMPLE);
	});
});

describe('qoderbridge 目录回写保护（extractXlPatch）', () => {
	it('从 Xl 回写段提取 uid/scene 变量名', () => {
		const p = qb.extractXlPatch(SAMPLE);
		expect(p.ok).toBe(true);
		expect(p.uidVar).toBe('t');
		expect(p.sceneVar).toBe('i');
		expect(SAMPLE.slice(p.start, p.start + p.len))
			.toBe('Xme({key:this.getDefaultModel().key,uid:t,scene:i}).catch(()=>{})');
	});

	it('支持其它混淆变量名', () => {
		const src = 'Xme({key:this.getDefaultModel().key,uid:Ux,scene:Sc}).catch(()=>{})';
		const p = qb.extractXlPatch(src);
		expect(p.ok).toBe(true);
		expect(p.uidVar).toBe('Ux');
		expect(p.sceneVar).toBe('Sc');
	});

	it('缺锚点 / 锚点不唯一时失败', () => {
		expect(qb.extractXlPatch('const x=1;').ok).toBe(false);
		expect(qb.extractXlPatch(SAMPLE + SAMPLE).ok).toBe(false);
	});

	it('applyXlPatch：缓存读取函数名动态传入（不写死 opA），标记剥离字节级还原', () => {
		const p = qb.extractXlPatch(SAMPLE);
		p.cacheFn = 'opA'; /* patchQoderWorkRuntime 从 reconcile 段提取后传入 */
		const out = qb.applyXlPatch(SAMPLE, p);
		expect(out).toContain(
			'/*__CCB_QW_XGUARD_B:[t,i]__*/'
			+ 'Xme({key:(function(c){return typeof c==="string"&&c.indexOf("ccb/")===0?c:this.getDefaultModel().key})'
			+ '.call(this,opA({uid:t,scene:i})),uid:t,scene:i})'
			+ '/*__CCB_QW_XGUARD_E__*/'
		);
		/* 原始回写不再存在（整段被替换） */
		expect(out.indexOf('Xme({key:this.getDefaultModel().key,uid:t,scene:i})')).toBe(-1);
		/* 剥离后字节级还原 */
		expect(qb.stripXlGuard(out)).toBe(SAMPLE);
	});

	it('applyXlPatch：混淆名变化时缓存读取函数随 reconcile 提取值', () => {
		const src = 'try{let A=c.getDefaultModel().key;this.model=A,this.RN=A}catch{let A=rd({uid:U.getUserInfo()?.uid??"",scene:S().scene});A&&(this.model=A)}}Xme({key:this.getDefaultModel().key,uid:U2,scene:S2}).catch(()=>{})';
		const rp = qb.extractReconcilePatch(src);
		expect(rp.cacheFn).toBe('rd');
		const xp = qb.extractXlPatch(src);
		xp.cacheFn = rp.cacheFn;
		const out = qb.applyXlPatch(src, xp);
		expect(out).toContain('.call(this,rd({uid:U2,scene:S2}))');
		expect(out).not.toContain('.call(this,opA(');
		expect(qb.stripXlGuard(out)).toBe(src);
	});
});

describe('qoderbridge 补丁 / 回滚（合成 runtime 文件）', () => {
	const log = () => {};

	it('patch：注入 guard 与 bridge、生成原始备份、幂等重入', () => {
		const file = path.join(tmpRoot, 'runtime.obf.mjs');
		fs.writeFileSync(file, SAMPLE);
		expect(qb.patchQoderWorkRuntime(file, log)).toBe(true);

		const out = fs.readFileSync(file, 'utf8');
		/* guard 紧跟锚点 try{ 之后 */
		const bi = out.indexOf('bodyKind:"req"');
		const ti = out.lastIndexOf('try{', bi);
		expect(out.indexOf(qb.GUARD_BEGIN)).toBe(ti + 4);
		/* guard 内容：变量名动态 + sk-ccb- 前缀判定 + 短路调用 */
		const guard = out.slice(out.indexOf(qb.GUARD_BEGIN), out.indexOf(qb.GUARD_END));
		expect(guard).toContain('if(A&&A.customModel&&A.customModel.parameters');
		expect(guard).toContain('api_key.indexOf("sk-ccb-")===0');
		expect(guard).toContain('return await __ccbOpenAiBridge(A);');
		/* bridge 块追加在末尾，语法整体通过 node --check（patch 内部已校验） */
		expect(out.indexOf(qb.MARK_BEGIN)).toBeGreaterThan(0);
		expect(out.endsWith(qb.MARK_END)).toBe(true);
		/* policy 门禁跳过：JA 的 if(!MA)return; 被替换为恒真跳过，原始 guard 不再存在 */
		expect(out).toContain(qb.PGUARD_MARK + '[MA]__*/if(!0)return;' + qb.PGUARD_END);
		expect(out.indexOf('if(!MA)return;')).toBe(-1);
		/* reconcile：try 体改为 opA 缓存优先，catch 体原样保留 */
		expect(out).toContain(
			'let A=' + qb.RGUARD_MARK + '[i]__*/opA({uid:I.getUserInfo()?.uid??"",scene:tC().scene})||i.getDefaultModel().key' + qb.RGUARD_END + ';'
		);
		expect(out).toContain('catch{let A=opA({uid:I.getUserInfo()?.uid??"",scene:tC().scene});');
		/* 传输路由：工厂返回值包装，sk-ccb- 请求改走 gRPC 传输 */
		expect(out).toContain('default:XmA=new GTe}' + qb.TGUARD_MARK + '{let __ccbOT=XmA;');
		expect(out).toContain('api_key.indexOf("sk-ccb-")===0)return new RTe(i).open(q);');
		expect(out).toContain('return __ccbOT.open(q)}}}' + qb.TGUARD_END + 'return XmA}');
		/* 目录回写保护：缓存现值为 ccb/ 前缀时保留，目录默认不再无条件覆盖 */
		expect(out).toContain(qb.XGUARD_MARK + '[t,i]__*/');
		expect(out).toContain('c.indexOf("ccb/")===0?c:this.getDefaultModel().key');
		expect(out).toContain('.call(this,opA({uid:t,scene:i}))');
		expect(out.indexOf('Xme({key:this.getDefaultModel().key,uid:t,scene:i})')).toBe(-1);
		/* 备份恒为原始内容 */
		expect(fs.readFileSync(file + '.ccb.bak', 'utf8')).toBe(SAMPLE);

		/* 幂等：第二次 patch 内容不变 */
		expect(qb.patchQoderWorkRuntime(file, log)).toBe(true);
		expect(fs.readFileSync(file, 'utf8')).toBe(out);
	});

	it('patch：无 get_model_policy 门禁的版本照常打桥（policy 跳过）', () => {
		const noPolicy = [
			'export async function openCall(A){',
			'try{let i=ZPI(A);gLi()&&m4i({sessionId:A.sessionId,requestId:A.requestId,bodyKind:"req",body:i});let I=e.ChatCompletionStream(i,t,{deadline:1});return{call:I,client:e,requestId:A.requestId,serverRequestId:null};}catch(B){throw B;}}',
			SAMPLE.split('\n')[3],
			SAMPLE.split('\n')[4],
			SAMPLE.split('\n')[5],
			'',
		].join('\n');
		const file = path.join(tmpRoot, 'runtime.obf.mjs');
		fs.writeFileSync(file, noPolicy);
		expect(qb.patchQoderWorkRuntime(file, log)).toBe(true);
		const out = fs.readFileSync(file, 'utf8');
		expect(out.indexOf(qb.GUARD_BEGIN)).toBeGreaterThan(0);
		expect(out).not.toContain(qb.PGUARD_MARK);
		expect(out.indexOf('if(!MA)return;')).toBe(-1); /* 原本就没有 */
		expect(out).toContain(qb.RGUARD_MARK);
		expect(out).toContain(qb.TGUARD_MARK);
		expect(out).toContain(qb.XGUARD_MARK);
	});

	it('不兼容的 runtime：报错且文件不动、不留备份', () => {
		const file = path.join(tmpRoot, 'runtime.obf.mjs');
		fs.writeFileSync(file, 'export const x=1;\n');
		expect(() => qb.patchQoderWorkRuntime(file, log)).toThrow(/不兼容/);
		expect(fs.readFileSync(file, 'utf8')).toBe('export const x=1;\n');
		expect(fs.existsSync(file + '.ccb.bak')).toBe(false);
	});

	it('缺 reconcile / 缺传输工厂时 fail-fast 且文件不动；缺目录回写时记录提示并继续', () => {
		/* 缺 reconcile 段（有工厂与回写） */
		const noRecon = [SAMPLE.split('\n')[0], SAMPLE.split('\n')[1], SAMPLE.split('\n')[2], SAMPLE.split('\n')[4], SAMPLE.split('\n')[5], ''].join('\n');
		let file = path.join(tmpRoot, 'a.obf.mjs');
		fs.writeFileSync(file, noRecon);
		expect(() => qb.patchQoderWorkRuntime(file, log)).toThrow(/reconcile/);
		expect(fs.readFileSync(file, 'utf8')).toBe(noRecon);
		expect(fs.existsSync(file + '.ccb.bak')).toBe(false);
		/* 缺工厂段（有 reconcile 与回写） */
		const noFactory = [SAMPLE.split('\n')[0], SAMPLE.split('\n')[1], SAMPLE.split('\n')[2], SAMPLE.split('\n')[3], SAMPLE.split('\n')[5], ''].join('\n');
		file = path.join(tmpRoot, 'b.obf.mjs');
		fs.writeFileSync(file, noFactory);
		expect(() => qb.patchQoderWorkRuntime(file, log)).toThrow(/传输工厂/);
		expect(fs.readFileSync(file, 'utf8')).toBe(noFactory);
		expect(fs.existsSync(file + '.ccb.bak')).toBe(false);
		/* 缺目录回写段（有 reconcile 与工厂）：Xl 回写保护为可选（部分 SDK 无此段），
		 * 缺失时记录提示并继续打其余补丁，文件仍被修改 */
		const noXl = [SAMPLE.split('\n')[0], SAMPLE.split('\n')[1], SAMPLE.split('\n')[2], SAMPLE.split('\n')[3], SAMPLE.split('\n')[4], ''].join('\n');
		file = path.join(tmpRoot, 'c.obf.mjs');
		fs.writeFileSync(file, noXl);
		const xlLog = [];
		expect(qb.patchQoderWorkRuntime(file, (m) => xlLog.push(m))).toBe(true);
		expect(fs.readFileSync(file, 'utf8')).not.toBe(noXl);
		expect(fs.existsSync(file + '.ccb.bak')).toBe(true);
		expect(xlLog.some((m) => /回写/.test(m))).toBe(true);
	});

	it('rollback：优先还原备份；无备份时按标记精确剥离到字节级原样', () => {
		const file = path.join(tmpRoot, 'runtime.obf.mjs');
		fs.writeFileSync(file, SAMPLE);
		qb.patchQoderWorkRuntime(file, log);

		/* 有备份：还原原始内容，备份保留 */
		expect(qb.rollbackQoderWorkRuntime(file, log)).toBe(true);
		expect(fs.readFileSync(file, 'utf8')).toBe(SAMPLE);
		expect(fs.existsSync(file + '.ccb.bak')).toBe(true);

		/* 无备份：剥离路径也能字节级还原 */
		fs.rmSync(file + '.ccb.bak');
		qb.patchQoderWorkRuntime(file, log);
		expect(qb.rollbackQoderWorkRuntime(file, log)).toBe(true);
		expect(fs.readFileSync(file, 'utf8')).toBe(SAMPLE);
	});
});

describe('qoderbridge runtime 定位（SDK 包名 / fast-update 版本目录 / 日志兜底）', () => {
	it('两种 SDK 包名都作为候选（Qoder CN 桌面版用 qoder-cn-agent-sdk）', () => {
		// 回归防护：2026-10-20 用户报障——桌面版运行时补丁永远失败。
		// 根因：只认 qoder-agent-sdk，而桌面版实际包名是 qoder-cn-agent-sdk。
		expect(qb.SDK_PACKAGES).toContain('qoder-agent-sdk');
		expect(qb.SDK_PACKAGES).toContain('qoder-cn-agent-sdk');
		const paths = qb.sdkWorkerPaths('C:\\App');
		expect(paths.length).toBe(qb.SDK_PACKAGES.length);
		for (const p of paths) {
			expect(p.endsWith(path.join('@qoder-ai', 'qoder-cn-agent-sdk', 'dist', '_worker', 'qoder-worker-runtime.obf.mjs'))
				|| p.endsWith(path.join('@qoder-ai', 'qoder-agent-sdk', 'dist', '_worker', 'qoder-worker-runtime.obf.mjs'))).toBe(true);
			expect(p).toContain(path.join('resources', 'app.asar.unpacked', 'node_modules', '@qoder-ai'));
		}
	});

	it('cmpVersion 按段数值比较，字符串序不算数（0.4.10 应大于 0.4.9）', () => {
		expect(qb.cmpVersion('0.4.10', '0.4.9')).toBeGreaterThan(0);
		expect(qb.cmpVersion('0.4.9', '0.4.10')).toBeLessThan(0);
		expect(qb.cmpVersion('0.4.8', '0.4.8')).toBe(0);
		expect(qb.cmpVersion('1.0', '0.9.9')).toBeGreaterThan(0);
	});

	it('listVersionDirs 只认版本号目录并升序返回；目录不存在时返回空数组', () => {
		const root = path.join(tmpRoot, 'install');
		fs.mkdirSync(path.join(root, '.qoder-versions', '0.4.10'), { recursive: true });
		fs.mkdirSync(path.join(root, '.qoder-versions', '0.4.9'), { recursive: true });
		fs.mkdirSync(path.join(root, '.qoder-versions', '0.4.7'), { recursive: true });
		fs.writeFileSync(path.join(root, '.qoder-versions', '0.4.8.qoder-update-ready.json'), '{}');
		expect(qb.listVersionDirs(root)).toEqual(['0.4.7', '0.4.9', '0.4.10']);
		expect(qb.listVersionDirs(path.join(tmpRoot, 'nope'))).toEqual([]);
	});

	it('runtimeCandidatesIn：版本目录副本优先（版本从高到低），原始安装副本垫底', () => {
		const root = path.join(tmpRoot, 'install');
		const rel = (ver, pkg) => path.join(
			...(ver ? [ '.qoder-versions', ver ] : []),
			'resources', 'app.asar.unpacked', 'node_modules', '@qoder-ai', pkg, 'dist', '_worker', 'qoder-worker-runtime.obf.mjs',
		);
		fs.mkdirSync(path.join(root, '.qoder-versions', '0.4.7'), { recursive: true });
		fs.mkdirSync(path.join(root, '.qoder-versions', '0.4.8'), { recursive: true });
		const list = qb.runtimeCandidatesIn(root);
		expect(list).toEqual([
			path.join(root, rel('0.4.8', 'qoder-agent-sdk')),
			path.join(root, rel('0.4.8', 'qoder-cn-agent-sdk')),
			path.join(root, rel('0.4.7', 'qoder-agent-sdk')),
			path.join(root, rel('0.4.7', 'qoder-cn-agent-sdk')),
			path.join(root, rel(null, 'qoder-agent-sdk')),
			path.join(root, rel(null, 'qoder-cn-agent-sdk')),
		]);
	});

	it('日志兜底：两个日志文件名都认，最新日志优先，只收仍存在的路径并去重', () => {
		const logRoot = path.join(tmpRoot, 'logs', '20261017-043106', 'qodercli');
		fs.mkdirSync(logRoot, { recursive: true });
		const oldRuntime = path.join(tmpRoot, 'old-version.mjs');
		const newRuntime = path.join(tmpRoot, 'new-version.mjs');
		fs.writeFileSync(oldRuntime, 'x');
		fs.writeFileSync(newRuntime, 'x');
		fs.writeFileSync(
			path.join(logRoot, 'qoder-agent-sdk.log'),
			'Using asar-unpacked worker runtime: ' + oldRuntime + '\n'
				+ 'Using asar-unpacked worker runtime: ' + path.join(tmpRoot, 'deleted-version.mjs') + '\n',
		);
		const newer = path.join(tmpRoot, 'logs', '20261018-101010');
		fs.mkdirSync(newer, { recursive: true });
		fs.writeFileSync(
			path.join(newer, 'qoder-cn-agent-sdk.log'),
			'Using asar-unpacked worker runtime: ' + newRuntime + '\n'
				+ 'Using asar-unpacked worker runtime: ' + newRuntime + '\n',
		);
		/* 显式拉开 mtime：同一毫秒内创建的日志文件 sort 顺序不保证（曾导致偶发失败） */
		const oldLog = path.join(logRoot, 'qoder-agent-sdk.log');
		const newLog = path.join(newer, 'qoder-cn-agent-sdk.log');
		fs.utimesSync(oldLog, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
		fs.utimesSync(newLog, new Date(), new Date());
		const dir = path.join(tmpRoot, 'logs');
		const hits = qb.runtimesFromLogs({ appDirs: ['x'] }, dir);
		expect(hits).toEqual([newRuntime, oldRuntime]); /* 新日志优先；不存在的路径与重复项被剔除 */
		/* 引用已被升级清理的版本目录时不得返回（否则后续 patch 会写坏/报不存在） */
		expect(hits).not.toContain(path.join(tmpRoot, 'deleted-version.mjs'));
	});

	it('日志兜底：0.5.21+ 的 [DaemonLaunch] mode=worker 行（args 为 JSON 数组，反斜杠双写）', () => {
		const dir = path.join(tmpRoot, 'logs-daemon');
		fs.mkdirSync(dir, { recursive: true });
		const runtime = path.join(tmpRoot, 'ver 0.5.21', 'qoder-worker-runtime.obf.mjs');
		fs.mkdirSync(path.dirname(runtime), { recursive: true });
		fs.writeFileSync(runtime, 'x');
		const json = JSON.stringify(runtime);
		fs.writeFileSync(
			path.join(dir, 'qoder-agent-sdk.log'),
			'2026-11-30T14:42:45.705Z [DaemonLaunch] mode=worker command=F:\\Qoder CN\\.qoder-versions\\0.5.21\\Qoder CN.exe '
				+ 'args=["--import","file:///F:/Qoder%20CN/x.js",' + json + ',"--sdk"]\n',
		);
		expect(qb.runtimesFromLogs({ appDirs: ['x'] }, dir)).toEqual([runtime]);
	});

	it('日志兜底：无日志目录 / 无 runtime 行时返回空数组', () => {
		expect(qb.runtimesFromLogs({ appDirs: ['x'] }, path.join(tmpRoot, 'absent'))).toEqual([]);
		const dir = path.join(tmpRoot, 'logs-empty');
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, 'qoder-agent-sdk.log'), 'nothing here\n');
		fs.writeFileSync(path.join(dir, 'other.log'), 'Using asar-unpacked worker runtime: /x\n');
		expect(qb.runtimesFromLogs({ appDirs: ['x'] }, dir)).toEqual([]);
	});

	it('自定义安装目录的 versionedExePath 贯穿 runtime 定位、桥接与回滚', () => {
		const install = path.join(tmpRoot, 'custom-install', '0.5.21');
		const exe = path.join(install, 'Qoder CN.exe');
		const runtime = path.join(
			install, 'resources', 'app.asar.unpacked', 'node_modules', '@qoder-ai',
			'qoder-cn-agent-sdk', 'dist', '_worker', 'qoder-worker-runtime.obf.mjs',
		);
		fs.mkdirSync(path.dirname(exe), { recursive: true });
		fs.writeFileSync(exe, 'isolated executable fixture');
		fs.mkdirSync(path.dirname(runtime), { recursive: true });
		fs.writeFileSync(runtime, SAMPLE);
		const client = { id: 'qoder-app-cn', name: 'Qoder CN', appDirs: ['absent'], exeNames: ['absent.exe'] };
		const detected = { details: { versionedExePath: exe, exePath: path.join(tmpRoot, 'Launcher.exe') } };
		const files = qb.findQoderWorkRuntimes(client, () => {}, detected);
		expect(files).toEqual([runtime]);
		expect(qb.ensureQoderWorkBridge(client, () => {}, detected)).toBe(true);
		expect(fs.readFileSync(runtime, 'utf8')).not.toBe(SAMPLE);
		expect(qb.removeQoderWorkBridge(client, () => {}, detected)).toBe(true);
		expect(fs.readFileSync(runtime, 'utf8')).toBe(SAMPLE);
	});

	it('未安装（无 exe、无日志）时返回空列表，且报错按客户端名而非一律 QoderWork', () => {
		const client = {
			id: 'qoder-app-cn', name: 'Qoder CN',
			appDirs: ['ccb-nonexistent-appdir'], exeNames: ['ccb-nonexistent.exe'],
		};
		expect(qb.findQoderWorkRuntimes(client, () => {})).toEqual([]);
		expect(qb.findQoderWorkRuntime(client, () => {})).toBe(null);
		expect(() => qb.ensureQoderWorkBridge(client, () => {}))
			.toThrow(/未定位到 Qoder CN 的 worker runtime/);
	});
});

describe('qoderbridge 写盘失败指引（EPERM/EACCES/EBUSY）', () => {
	const log = () => {};

	it('isWriteDenied：按 code 与 message 识别权限类错误，其余不命中', () => {
		expect(qb.isWriteDenied(Object.assign(new Error('x'), { code: 'EPERM' }))).toBe(true);
		expect(qb.isWriteDenied(Object.assign(new Error('x'), { code: 'EACCES' }))).toBe(true);
		expect(qb.isWriteDenied(Object.assign(new Error('x'), { code: 'EBUSY' }))).toBe(true);
		expect(qb.isWriteDenied(new Error('EPERM: operation not permitted'))).toBe(true);
		expect(qb.isWriteDenied(Object.assign(new Error('x'), { code: 'ENOENT' }))).toBe(false);
		expect(qb.isWriteDenied(new Error('syntax error'))).toBe(false);
	});

	it('writeFailureMessage：Windows 给三步排查指引，其他平台给通用提示', () => {
		const msg = qb.writeFailureMessage(Object.assign(new Error('x'), { code: 'EPERM' }), 'C:\\foo\\runtime.obf.mjs');
		expect(msg).toContain('EPERM');
		expect(msg).toContain('C:\\foo\\runtime.obf.mjs');
		if (process.platform === 'win32') {
			expect(msg).toContain('彻底退出正在运行的 Qoder CN / QoderWork');
			expect(msg).toContain('以管理员身份运行');
			expect(msg).toContain('白名单');
		} else {
			expect(msg).toContain('写入权限');
		}
	});

	it('withWriteGuard：权限错误翻译成指引，其余错误原样抛出，成功原样返回', () => {
		expect(() => qb.withWriteGuard(() => {
			throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
		}, 'C:\\foo')).toThrow(/写入 runtime 文件被系统拒绝（EPERM）/);
		const other = new Error('disk full');
		expect(() => qb.withWriteGuard(() => { throw other; }, 'C:\\foo')).toThrow(other);
		expect(qb.withWriteGuard(() => 42, 'C:\\foo')).toBe(42);
	});

	it('assertWritable：可写文件通过；不存在路径抛指引文案', () => {
		const file = path.join(tmpRoot, 'w.mjs');
		fs.writeFileSync(file, 'x');
		expect(() => qb.assertWritable(file)).not.toThrow();
		expect(() => qb.assertWritable(path.join(tmpRoot, 'nope.mjs')))
			.toThrow(/写入 runtime 文件被系统拒绝/);
	});

	it('patch：只读 runtime 直接报指引且不产生备份、文件内容不变', () => {
		const file = path.join(tmpRoot, 'runtime.obf.mjs');
		fs.writeFileSync(file, SAMPLE);
		fs.chmodSync(file, 0o444);
		try {
			expect(() => qb.patchQoderWorkRuntime(file, log)).toThrow(/写入 runtime 文件被系统拒绝/);
			expect(fs.readFileSync(file, 'utf8')).toBe(SAMPLE);
			expect(fs.existsSync(file + '.ccb.bak')).toBe(false);
		} finally {
			fs.chmodSync(file, 0o666);
		}
	});
});

describe('qoderbridge 真实 runtime 副本冒烟（未安装则跳过）', () => {
	it('真实文件：锚点提取 → patch → 幂等 → rollback 字节级往返', () => {
		const file = qb.findQoderWorkRuntime(CLIENT, () => {});
		if (!file) return; /* 本机未装 QoderWork 时跳过 */

		/* 实机 runtime 可能已打过补丁（含 CCB 标记）：优先取原始备份，
		 * 保证冒烟从干净态出发、rollback 期望为真正的原始字节 */
		const srcFile = fs.existsSync(file + '.ccb.bak') ? file + '.ccb.bak' : file;
		const src = fs.readFileSync(srcFile, 'utf8');
		const a = qb.extractAnchor(src);
		expect(a.ok).toBe(true);
		expect(a.varName).toMatch(/^[\w$]+$/);
		const pa = qb.extractPolicyGuard(src);
		expect(pa.ok).toBe(true);
		expect(pa.varName).toMatch(/^[\w$]+$/);
		const rp = qb.extractReconcilePatch(src);
		expect(rp.ok).toBe(true);
		expect(rp.modelVar).toBe(a.varName);
		expect(rp.catalogVar).toMatch(/^[\w$]+$/);
		expect(rp.cacheFn).toMatch(/^[\w$]+$/);
		expect(rp.uidExpr).toMatch(/\S/);
		expect(rp.uidExpr).not.toContain(',');
		expect(rp.sceneExpr).toMatch(/\S/);
		expect(rp.sceneExpr).not.toContain('}');
		const tp = qb.extractFactoryPatch(src);
		expect(tp.ok).toBe(true);
		expect(tp.cacheVar).toMatch(/^[\w$]+$/);
		expect(tp.grpcCls).toMatch(/^[\w$]+$/);
		expect(tp.rewriteVar).toMatch(/^[\w$]+$/);
		const xp = qb.extractXlPatch(src);
		expect(xp.ok).toBe(true);
		expect(['qw', 'cn']).toContain(xp.type);
		if (xp.type === 'qw') {
			expect(xp.uidVar).toMatch(/^[\w$]+$/);
			expect(xp.sceneVar).toMatch(/^[\w$]+$/);
		} else {
			expect(xp.fnName).toMatch(/^[\w$]+$/);
		}

		const tmp = path.join(tmpRoot, 'runtime.obf.mjs');
		fs.writeFileSync(tmp, src);
		expect(qb.patchQoderWorkRuntime(tmp, () => {})).toBe(true);
		const patched = fs.readFileSync(tmp, 'utf8');

		/* guard 位置正确且紧跟锚点 try{ */
		const bi = patched.indexOf('bodyKind:"req"');
		const ti = patched.lastIndexOf('try{', bi);
		expect(patched.indexOf(qb.GUARD_BEGIN)).toBe(ti + 4);
		/* policy 门禁跳过已注入 */
		expect(patched).toContain(qb.PGUARD_MARK + `[${pa.varName}]__*/if(!0)return;` + qb.PGUARD_END);
		expect(patched.indexOf(`if(!${pa.varName})return;`)).toBe(-1);
		/* reconcile 缓存优先已注入 */
		expect(patched).toContain(
			`let ${rp.modelVar}=` + qb.RGUARD_MARK + `[${rp.catalogVar}]__*/${rp.cacheFn}({uid:${rp.uidExpr},scene:${rp.sceneExpr}})||${rp.catalogVar}.getDefaultModel().key` + qb.RGUARD_END + ';'
		);
		/* 传输路由包装已注入 */
		expect(patched).toContain(qb.TGUARD_MARK + `{let __ccbOT=${tp.cacheVar};`);
		expect(patched).toContain(`api_key.indexOf("sk-ccb-")===0)return new ${tp.grpcCls}(${tp.rewriteVar}).open(q);`);
		expect(patched).toContain('return __ccbOT.open(q)}}}' + qb.TGUARD_END + `return ${tp.cacheVar}}`);
		/* 目录回写保护按当前 runtime 的分支校验 */
		if (xp.type === 'qw') {
			expect(patched).toContain(qb.XGUARD_MARK + '[' + xp.uidVar + ',' + xp.sceneVar + ']__*/');
			expect(patched).toContain('c.indexOf("ccb/")===0?c:this.getDefaultModel().key');
			expect(patched).toContain(`.call(this,${rp.cacheFn}({uid:${xp.uidVar},scene:${xp.sceneVar}}))`);
		} else {
			expect(patched).toContain(`async function ${xp.fnName}(A){` + qb.XGUARD_MARK + 'cn__*/');
			expect(patched).toContain('if(_c&&typeof _c.key==="string"&&_c.key.indexOf("ccb/")===0)return');
		}

		/* 幂等 + 回滚字节级还原 */
		expect(qb.patchQoderWorkRuntime(tmp, () => {})).toBe(true);
		expect(fs.readFileSync(tmp, 'utf8')).toBe(patched);
		expect(qb.rollbackQoderWorkRuntime(tmp, () => {})).toBe(true);
		expect(fs.readFileSync(tmp, 'utf8')).toBe(src);
	}, 120000);
});

describe('qoderbridge 真实新版 runtime 冒烟（0.5.x，未安装则跳过）', () => {
	it('0.5.x 文件：streamFrames 注入 → 幂等 → rollback 字节级往返', () => {
		/* 与 QoderWork 冒烟同理：只操作临时副本，绝不触碰真实 runtime。
		 * 快速判定：任一候选 runtime 含 async*streamFrames( 才跑本用例。 */
		const client = { id: 'qoder-app-cn', appDirs: ['QoderCN'], exeNames: ['Qoder CN.exe'] };
		const files = qb.findQoderWorkRuntimes(client, () => {});
		const target = files.find((f) => {
			try { return fs.readFileSync(f, 'utf8').includes('async*streamFrames('); } catch { return false; }
		});
		if (!target) return; /* 本机未装 0.5.x 新版客户端时跳过 */

		/* 实机 runtime 可能已打过补丁（本机一键配置写过）：优先取原始备份，
		 * 保证冒烟从干净态出发、rollback 期望为真正的原始字节 */
		const srcFile = fs.existsSync(target + '.ccb.bak') ? target + '.ccb.bak' : target;
		const src = fs.readFileSync(srcFile, 'utf8');
		const sr = qb.extractStreamFramesPatch(src);
		expect(sr.ok).toBe(true);

		const tmp = path.join(tmpRoot, 'runtime-new.obf.mjs');
		fs.writeFileSync(tmp, src);
		expect(qb.patchQoderWorkRuntime(tmp, () => {})).toBe(true);
		const patched = fs.readFileSync(tmp, 'utf8');

		/* guard 紧跟 streamFrames 签名（参数名以提取值为准） */
		const sig = `async*streamFrames(${sr.payloadVar},${sr.optsVar}){`;
		const bi = patched.indexOf(sig);
		expect(bi).toBeGreaterThan(0);
		expect(patched.indexOf(qb.RBRIDGE_BEGIN)).toBe(bi + sig.length);
		const guard = patched.slice(patched.indexOf(qb.RBRIDGE_BEGIN), patched.indexOf(qb.RBRIDGE_END));
		expect(guard).toContain(`{yield*__ccbRemoteChat(${sr.payloadVar},${sr.optsVar});return;}`);
		/* bridge 块在末尾且含远程桥函数 */
		expect(patched.endsWith(qb.MARK_END)).toBe(true);
		expect(patched).toContain('async function* __ccbRemoteChat(');
		/* 备份恒为原始内容 */
		expect(fs.readFileSync(tmp + '.ccb.bak', 'utf8')).toBe(src);

		/* 幂等 + 回滚字节级还原 */
		expect(qb.patchQoderWorkRuntime(tmp, () => {})).toBe(true);
		expect(fs.readFileSync(tmp, 'utf8')).toBe(patched);
		expect(qb.rollbackQoderWorkRuntime(tmp, () => {})).toBe(true);
		expect(fs.readFileSync(tmp, 'utf8')).toBe(src);
	}, 120000);
});

/* ---------- 桥函数（vm 隔离，mock fetch/SSE） ---------- */

function sseResponse(chunks) {
	const text = chunks.map((o) => 'data: ' + JSON.stringify(o) + '\n\n').join('') + 'data: [DONE]\n\n';
	return {
		ok: true,
		status: 200,
		headers: { get: () => 'text/event-stream' },
		body: new ReadableStream({
			start(c) {
				c.enqueue(new TextEncoder().encode(text));
				c.close();
			},
		}),
	};
}

function makeCtx(fetchImpl) {
	const ctx = { fetch: fetchImpl, AbortController, TextDecoder, console };
	vm.createContext(ctx);
	vm.runInContext(qb.bridgeSource(), ctx);
	return ctx;
}

function baseReq(over) {
	return Object.assign({
		requestId: 'req-1',
		customModel: {
			model: 'glm-5.3',
			url: 'https://code.btluo.com/v1/chat/completions',
			parameters: { api_key: 'sk-ccb-abc123' },
		},
		messages: [{ role: 'user', content: '你好' }],
	}, over);
}

/* 按 worker 消费方（rJI/oJI）的事件注册顺序消费 fake call */
async function consume(call) {
	const meta = await new Promise((res, rej) => {
		call.once('metadata', res);
		call.once('error', rej);
	});
	const chunks = [];
	await new Promise((res, rej) => {
		call.on('data', (c) => chunks.push(c));
		call.on('end', res);
		call.on('error', rej);
	});
	return { meta, chunks };
}

describe('qoderbridge 桥函数（vm 隔离）', () => {
	it('OpenAI body 映射 + SSE 透传 + rJI/oJI 事件语义', async () => {
		const seen = [];
		const ctx = makeCtx(async (url, opts) => {
			seen.push({ url, auth: opts.headers.authorization, body: JSON.parse(opts.body) });
			return sseResponse([
				{ id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', content: '回复' } }] },
				{ id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
			]);
		});
		const req = baseReq({
			messages: [
				{ role: 'user', content: '你好' },
				{ role: 'assistant', contents: '前回复', tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{"x":1}' } }] },
				{ role: 'tool', tool_call_id: 't1', content: [{ type: 'text', text: '结果' }, { type: 'other' }] },
				{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'http://x/y.png' } }] },
			],
			tools: [{ type: 'function', function: { name: 'f', description: 'd', parameters: { type: 'object' } } }],
			parameters: { max_tokens: 1024, temperature: 0.5, tool_choice: null },
			reasoningEffort: 'none',
		});
		const r = await ctx.__ccbOpenAiBridge(req);
		expect(r.requestId).toBe('req-1');
		expect(r.serverRequestId).toBe(null);

		/* fetch 请求映射 */
		expect(seen.length).toBe(1);
		expect(seen[0].url).toBe('https://code.btluo.com/v1/chat/completions');
		expect(seen[0].auth).toBe('Bearer sk-ccb-abc123');
		const b = seen[0].body;
		expect(b.model).toBe('glm-5.3');
		expect(b.stream).toBe(true);
		expect(b.stream_options).toEqual({ include_usage: true });
		expect(b.max_tokens).toBe(1024);
		expect(b.temperature).toBe(0.5);
		expect(b.tool_choice).toBeUndefined(); /* null 不传，防 +null=0 */
		expect(b.thinking).toEqual({ type: 'disabled' }); /* reasoningEffort=none */
		expect(b.tools).toEqual([{ type: 'function', function: { name: 'f', description: 'd', parameters: { type: 'object' } } }]);
		expect(b.messages).toEqual([
			{ role: 'user', content: '你好' },
			{ role: 'assistant', content: '前回复', tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{"x":1}' } }] },
			{ role: 'tool', tool_call_id: 't1', content: [{ type: 'text', text: '结果' }] },
			{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'http://x/y.png' } }] },
		]);

		/* 事件流：metadata 立即可得（sJI 兼容），SSE chunk 原样入 data 队列 */
		const { meta, chunks } = await consume(r.call);
		expect(meta.get('x-request-id')).toEqual([]);
		expect(chunks).toEqual([
			{ id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', content: '回复' } }] },
			{ id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
		]);
	});

	it('reasoningEffort 非 none 时不传 thinking；采样参数缺省不落键', async () => {
		const seen = [];
		const ctx = makeCtx(async (u, o) => { seen.push(JSON.parse(o.body)); return sseResponse([]); });
		await ctx.__ccbOpenAiBridge(baseReq({ reasoningEffort: 'high' }));
		const b = seen[0];
		expect(b.thinking).toBeUndefined();
		expect('max_tokens' in b).toBe(false);
		expect('temperature' in b).toBe(false);
	});

	it('非流式 JSON 响应兜底：转 delta+finish 两块再 end', async () => {
		const ctx = makeCtx(async () => ({
			ok: true, status: 200,
			headers: { get: () => 'application/json' },
			text: async () => JSON.stringify({
				id: 'j1', model: 'glm-5.3',
				choices: [{ index: 0, message: { role: 'assistant', content: '答案' }, finish_reason: 'stop' }],
				usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
			}),
		}));
		const r = await ctx.__ccbOpenAiBridge(baseReq({}));
		const { chunks } = await consume(r.call);
		expect(chunks.length).toBe(2);
		expect(chunks[0].choices[0].delta).toEqual({ role: 'assistant', content: '答案' });
		expect(chunks[0].choices[0].finish_reason).toBe(null);
		expect(chunks[1].choices[0]).toEqual({ index: 0, delta: {}, finish_reason: 'stop' });
		expect(chunks[1].usage).toEqual({ prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 });
	});

	it('HTTP 错误：status 与响应体进入 error 事件', async () => {
		const ctx = makeCtx(async () => ({
			ok: false, status: 401,
			headers: { get: () => 'application/json' },
			text: async () => '{"error":"Invalid key"}',
		}));
		const r = await ctx.__ccbOpenAiBridge(baseReq({}));
		const err = await new Promise((res, rej) => {
			r.call.on('end', () => rej(new Error('should not end')));
			r.call.on('error', res);
		});
		expect(err.message).toContain('CCB HTTP 401');
		expect(err.message).toContain('Invalid key');
	});

	it('abort：call.cancel() 转发到 fetch signal（AbortError 传播）', async () => {
		let fetchSignal;
		const ctx = makeCtx((u, o) => new Promise((res, rej) => {
			fetchSignal = o.signal;
			fetchSignal.addEventListener('abort', () => {
				const e = new Error('aborted');
				e.name = 'AbortError';
				rej(e);
			});
		}));
		const r = await ctx.__ccbOpenAiBridge(baseReq({}));
		expect(fetchSignal.aborted).toBe(false);
		r.call.cancel();
		expect(fetchSignal.aborted).toBe(true);
		const err = await new Promise((res) => r.call.on('error', res));
		expect(err.name).toBe('AbortError');
	});

	it('外部 signal 已 abort 时立即传播', async () => {
		let fetchSignal;
		const ctx = makeCtx((u, o) => new Promise((res, rej) => {
			fetchSignal = o.signal;
			fetchSignal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })));
		}));
		const ac = new AbortController();
		ac.abort();
		const r = await ctx.__ccbOpenAiBridge(baseReq({ signal: ac.signal }));
		expect(fetchSignal.aborted).toBe(true);
	});

	it('url 缺失：error 事件而非崩溃；url 为 base 时补全 /chat/completions', async () => {
		const seen = [];
		const ctx = makeCtx(async (u) => { seen.push(u); return sseResponse([]); });
		/* 缺 url */
		const r1 = await ctx.__ccbOpenAiBridge(baseReq({ customModel: { model: 'glm-5.3', url: '', parameters: { api_key: 'sk-ccb-x' } } }));
		const err = await new Promise((res) => r1.call.on('error', res));
		expect(err.message).toContain('missing custom model url');
		/* base url 补全 */
		const r2 = await ctx.__ccbOpenAiBridge(baseReq({ customModel: { model: 'glm-5.3', url: 'https://code.btluo.com/v1', parameters: { api_key: 'sk-ccb-x' } } }));
		await consume(r2.call);
		expect(seen[0]).toBe('https://code.btluo.com/v1/chat/completions');
	});
});

/* ---------- 桥函数双契约（Qoder CN qoder-cn-agent-sdk：chunks 异步迭代） ---------- */

async function collectChunks(iterable) {
	const out = [];
	for await (const c of iterable) out.push(c);
	return out;
}

describe('qoderbridge 桥函数 chunks 契约（Qoder CN SDK）', () => {
	it('chunks 异步迭代透传 OpenAI chunk，[DONE] 正常收束；辅助字段齐备', async () => {
		const ctx = makeCtx(async () => sseResponse([
			{ id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', content: '回复' } }] },
			{ id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
		]));
		const r = await ctx.__ccbOpenAiBridge(baseReq({}));
		/* payloadsFromCall 解构 {chunks, requestId}，BOc/XF 在 SDK 侧归一化 */
		expect(typeof r.chunks[Symbol.asyncIterator]).toBe('function');
		expect(r.requestId).toBe('req-1');
		expect(r.serverRequestId).toBe(null);
		expect(typeof r.execution.reportStreamHealth).toBe('function');
		expect(typeof r.finishRouteLifecycle).toBe('function');
		expect(() => r.execution.reportStreamHealth({ phase: 'stream_end', elapsedMs: 1 })).not.toThrow();
		expect(() => r.finishRouteLifecycle()).not.toThrow();
		const chunks = await collectChunks(r.chunks);
		expect(chunks).toEqual([
			{ id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', content: '回复' } }] },
			{ id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
		]);
	});

	it('HTTP 错误：chunks 迭代器 reject（CCB HTTP 状态码+响应体）', async () => {
		const ctx = makeCtx(async () => ({
			ok: false, status: 401,
			headers: { get: () => 'application/json' },
			text: async () => '{"error":"Invalid key"}',
		}));
		const r = await ctx.__ccbOpenAiBridge(baseReq({}));
		await expect(collectChunks(r.chunks)).rejects.toThrow(/CCB HTTP 401.*Invalid key/);
	});

	it('url 缺失：chunks 迭代器 reject 而非 TypeError', async () => {
		const ctx = makeCtx(async () => sseResponse([]));
		const r = await ctx.__ccbOpenAiBridge(baseReq({ customModel: { model: 'glm-5.3', url: '', parameters: { api_key: 'sk-ccb-x' } } }));
		await expect(collectChunks(r.chunks)).rejects.toThrow(/missing custom model url/);
	});

	it('非流式 JSON 兜底：chunks 产出合成 delta+finish 两块', async () => {
		const ctx = makeCtx(async () => ({
			ok: true, status: 200,
			headers: { get: () => 'application/json' },
			text: async () => JSON.stringify({
				id: 'j1', model: 'glm-5.3',
				choices: [{ index: 0, message: { role: 'assistant', content: '答案' }, finish_reason: 'stop' }],
				usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
			}),
		}));
		const r = await ctx.__ccbOpenAiBridge(baseReq({}));
		const chunks = await collectChunks(r.chunks);
		expect(chunks.length).toBe(2);
		expect(chunks[0].choices[0].delta).toEqual({ role: 'assistant', content: '答案' });
		expect(chunks[1].choices[0].finish_reason).toBe('stop');
	});

	it('取消前置路径：chunks.return() 后迭代立即 done（onCancelBeforeIteration 语义）', async () => {
		const ctx = makeCtx(() => new Promise(() => {})); /* 挂起的 fetch */
		const r = await ctx.__ccbOpenAiBridge(baseReq({}));
		const it = r.chunks[Symbol.asyncIterator]();
		const ret = await it.return(void 0); /* onCancelBeforeIteration: await A.chunks.return(void 0) */
		expect(ret.done).toBe(true);
		/* finishRouteLifecycle 可随后调用（abort fetch 清理） */
		expect(() => r.finishRouteLifecycle()).not.toThrow();
	});

	it('双通道并存：EventEmitter 消费与 chunks 消费互不影响（QoderWork 回归护栏）', async () => {
		const ctx = makeCtx(async () => sseResponse([
			{ id: 'c1', choices: [{ index: 0, delta: { content: 'A' } }] },
			{ id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
		]));
		/* 仅走 EventEmitter（QoderWork 路径）：chunks 无人迭代不报错 */
		const r1 = await ctx.__ccbOpenAiBridge(baseReq({}));
		const { chunks: viaEvents } = await consume(r1.call);
		expect(viaEvents.length).toBe(2);
		/* 仅走 chunks（Qoder CN 路径）：事件队列无人订阅不影响迭代 */
		const r2 = await ctx.__ccbOpenAiBridge(baseReq({}));
		const viaIter = await collectChunks(r2.chunks);
		expect(viaIter.length).toBe(2);
		expect(viaIter[0].choices[0].delta.content).toBe('A');
	});
});

/* ───── 新版 runtime（0.5.12+ Remote Chat，streamFrames 注入）─────
 * 合成最小片段：h8t 类的 stream/streamFrames 方法对，字节形状与
 * qoder-cn-agent-sdk 0.5.14 的关键段一致（streamFrames 为方法名，
 * payload/opts 参数名为混淆名）。 */
const NEW_RUNTIME_SAMPLE = [
	'var h8t=class{constructor(A,e,t){this.pipeline=A,this.userInfoResolver=e,this.authResolver=t}',
	'async*stream(A,e={}){try{for await(let t of this.streamFrames(A,e))yield t;}catch(t){throw t}}',
	'async*streamFrames(A,e){let{signal:t}=e;if(t?.throwIfAborted(),0===A.session_id.trim().length)throw new Error("empty session_id");if(!A.stream)throw new Error("stream required");let i=JSON.stringify(A),r=Cr.builder().operation("inference.remoteChat.stream").body(i).withWasmInferSigningMeta({modelKey:A.model_config.key}).build(),s=await this.pipeline.execute(r);for await(let e of s.sse()){let n=e.data.trim();if(!n)continue;if("[DONE]"===n)break;yield JSON.parse(n)}}};',
	'',
].join('\n');

/* 新版 payload 形状（qFr 产物，custom_model 由 ICa 构建） */
function baseRemoteReq(over) {
	return Object.assign({
		request_id: 'req-1',
		session_id: 'sess-1',
		stream: true,
		model_config: { key: 'custom_model', source: 'system', format: 'openai', api_key: '', url: '' },
		custom_model: {
			model: 'glm-5.3',
			url: 'https://code.btluo.com/v1/chat/completions',
			parameters: { api_key: 'sk-ccb-abc123' },
		},
		messages: [{ role: 'user', content: '你好' }],
		tools: [{ type: 'function', function: { name: 'f', description: 'd', parameters: { type: 'object' } } }],
		parameters: { temperature: 0.5, max_tokens: 1024, top_k: 40, reasoning_effort: 'none', context_length: 128000 },
	}, over);
}

async function drainRemote(gen) {
	const out = [];
	for await (const c of gen) out.push(c);
	return out;
}

describe('qoderbridge 新版 runtime 锚点提取（extractStreamFramesPatch）', () => {
	it('提取 payload/opts 参数名与注入位置', () => {
		const p = qb.extractStreamFramesPatch(NEW_RUNTIME_SAMPLE);
		expect(p.ok).toBe(true);
		expect(p.payloadVar).toBe('A');
		expect(p.optsVar).toBe('e');
		expect(NEW_RUNTIME_SAMPLE.slice(p.start, p.start + p.len)).toBe('async*streamFrames(A,e){');
	});

	it('支持其它混淆参数名（含 $）', () => {
		const src = 'class X{async*streamFrames($q,$o){let{signal:t}=$o;yield 1}}';
		const p = qb.extractStreamFramesPatch(src);
		expect(p.ok).toBe(true);
		expect(p.payloadVar).toBe('$q');
		expect(p.optsVar).toBe('$o');
	});

	it('缺失时失败并带原因', () => {
		expect(qb.extractStreamFramesPatch('export const x=1;').ok).toBe(false);
	});

	it('不唯一时失败（版本不兼容）', () => {
		expect(qb.extractStreamFramesPatch(NEW_RUNTIME_SAMPLE + NEW_RUNTIME_SAMPLE).ok).toBe(false);
	});
});

describe('qoderbridge 新版 runtime 补丁 / 回滚（合成 runtime 文件）', () => {
	const log = () => {};

	it('patch：streamFrames 顶部注入远程桥 guard，旧 span 全部缺席，幂等，备份为原始内容', () => {
		const file = path.join(tmpRoot, 'new-runtime.obf.mjs');
		fs.writeFileSync(file, NEW_RUNTIME_SAMPLE);
		expect(qb.patchQoderWorkRuntime(file, log)).toBe(true);

		const out = fs.readFileSync(file, 'utf8');
		/* guard 紧跟 streamFrames 签名 { 之后，内容含 sk-ccb- 判定与 yield* 短路 */
		const bi = out.indexOf('async*streamFrames(A,e){');
		expect(out.indexOf(qb.RBRIDGE_BEGIN)).toBe(bi + 'async*streamFrames(A,e){'.length);
		const guard = out.slice(out.indexOf(qb.RBRIDGE_BEGIN), out.indexOf(qb.RBRIDGE_END));
		expect(guard).toContain('if(A&&A.custom_model&&A.custom_model.parameters');
		expect(guard).toContain('api_key.indexOf("sk-ccb-")===0');
		expect(guard).toContain('{yield*__ccbRemoteChat(A,e);return;}');
		/* guard 之后原首语句原样保留 */
		expect(out).toContain(qb.RBRIDGE_END + 'let{signal:t}=e;');
		/* 新版 runtime：旧 span 一律不存在 */
		expect(out).not.toContain(qb.GUARD_BEGIN);
		expect(out).not.toContain(qb.PGUARD_MARK);
		expect(out).not.toContain(qb.RGUARD_MARK);
		expect(out).not.toContain(qb.TGUARD_MARK);
		expect(out).not.toContain(qb.XGUARD_MARK);
		/* bridge 块含远程桥函数 */
		expect(out).toContain('function __ccbBodyR(');
		expect(out).toContain('async function* __ccbRemoteChat(');
		expect(out.endsWith(qb.MARK_END)).toBe(true);
		/* 备份恒为原始内容 */
		expect(fs.readFileSync(file + '.ccb.bak', 'utf8')).toBe(NEW_RUNTIME_SAMPLE);

		/* 幂等：第二次 patch 内容不变 */
		expect(qb.patchQoderWorkRuntime(file, log)).toBe(true);
		expect(fs.readFileSync(file, 'utf8')).toBe(out);
	});

	it('patch：非 sk-ccb- 请求不短路——guard 之后原代码逐字节保留（静态）', () => {
		const file = path.join(tmpRoot, 'new-runtime2.obf.mjs');
		fs.writeFileSync(file, NEW_RUNTIME_SAMPLE);
		qb.patchQoderWorkRuntime(file, log);
		const out = fs.readFileSync(file, 'utf8');
		/* guard 只是插在签名 { 之后：原 streamFrames 行的尾部原样保留 */
		const tail = NEW_RUNTIME_SAMPLE.split('\n')[2].slice('async*streamFrames(A,e){'.length);
		expect(out).toContain(qb.RBRIDGE_END + tail);
	});

	it('patch：新版 runtime 若重新出现 policy/reconcile/工厂/回写锚点则照常打上', () => {
		const hybrid = [
			NEW_RUNTIME_SAMPLE.split('\n')[0],
			NEW_RUNTIME_SAMPLE.split('\n')[1],
			NEW_RUNTIME_SAMPLE.split('\n')[2],
			SAMPLE.split('\n')[2], /* JA policy guard 段 */
			SAMPLE.split('\n')[3], /* reconcile 段 */
			SAMPLE.split('\n')[4], /* 传输工厂段 */
			SAMPLE.split('\n')[5], /* 目录回写段 */
			'',
		].join('\n');
		const file = path.join(tmpRoot, 'hybrid.obf.mjs');
		fs.writeFileSync(file, hybrid);
		expect(qb.patchQoderWorkRuntime(file, log)).toBe(true);
		const out = fs.readFileSync(file, 'utf8');
		expect(out).toContain(qb.RBRIDGE_BEGIN);
		expect(out).toContain(qb.PGUARD_MARK);
		expect(out).toContain(qb.RGUARD_MARK);
		expect(out).toContain(qb.TGUARD_MARK);
		expect(out).toContain(qb.XGUARD_MARK);
	});

	it('rollback：从备份字节级还原；无备份时按标记精确剥离', () => {
		const file = path.join(tmpRoot, 'rb1.obf.mjs');
		fs.writeFileSync(file, NEW_RUNTIME_SAMPLE);
		qb.patchQoderWorkRuntime(file, log);
		expect(qb.rollbackQoderWorkRuntime(file, log)).toBe(true);
		expect(fs.readFileSync(file, 'utf8')).toBe(NEW_RUNTIME_SAMPLE);

		/* 无备份剥离：patch 后删掉备份再回滚 */
		const file2 = path.join(tmpRoot, 'rb2.obf.mjs');
		fs.writeFileSync(file2, NEW_RUNTIME_SAMPLE);
		qb.patchQoderWorkRuntime(file2, log);
		fs.rmSync(file2 + '.ccb.bak');
		expect(qb.rollbackQoderWorkRuntime(file2, log)).toBe(true);
		expect(fs.readFileSync(file2, 'utf8')).toBe(NEW_RUNTIME_SAMPLE);
	});

	it('两版锚点都缺失：fail-fast 报不兼容且文件不动', () => {
		const file = path.join(tmpRoot, 'future.obf.mjs');
		fs.writeFileSync(file, 'export const x=1;\n');
		expect(() => qb.patchQoderWorkRuntime(file, log)).toThrow(/不兼容/);
		expect(fs.readFileSync(file, 'utf8')).toBe('export const x=1;\n');
		expect(fs.existsSync(file + '.ccb.bak')).toBe(false);
	});
});

describe('qoderbridge 远程桥 __ccbRemoteChat（vm 隔离）', () => {
	it('OpenAI body 映射（白名单参数 + reasoning_effort=none→thinking disabled）+ SSE chunk 透传', async () => {
		const seen = [];
		const ctx = makeCtx(async (url, opts) => {
			seen.push({ url, auth: opts.headers.authorization, body: JSON.parse(opts.body), signal: opts.signal });
			return sseResponse([
				{ id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', content: '回复' } }] },
				{ id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
			]);
		});
		const req = baseRemoteReq({
			messages: [
				{ role: 'system', content: '你是助手' },
				{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'http://x/y.png' } }] },
				{ role: 'assistant', content: '前回复', tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{"x":1}' } }] },
				{ role: 'tool', tool_call_id: 't1', content: '结果' },
			],
		});
		const chunks = await drainRemote(ctx.__ccbRemoteChat(req, {}));
		/* fetch 请求映射：OpenAI 形状直传，非白名单参数（top_k/context_length）不落键 */
		expect(seen.length).toBe(1);
		expect(seen[0].url).toBe('https://code.btluo.com/v1/chat/completions');
		expect(seen[0].auth).toBe('Bearer sk-ccb-abc123');
		const b = seen[0].body;
		expect(b.model).toBe('glm-5.3');
		expect(b.stream).toBe(true);
		expect(b.stream_options).toEqual({ include_usage: true });
		expect(b.temperature).toBe(0.5);
		expect(b.max_tokens).toBe(1024);
		expect('top_k' in b).toBe(false);
		expect('context_length' in b).toBe(false);
		expect(b.thinking).toEqual({ type: 'disabled' });
		expect(b.tools).toEqual([{ type: 'function', function: { name: 'f', description: 'd', parameters: { type: 'object' } } }]);
		expect(b.messages).toEqual(req.messages);
		/* SSE chunk 原样 yield（zFr.accept 直接消费） */
		expect(chunks).toEqual([
			{ id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', content: '回复' } }] },
			{ id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
		]);
	});

	it('reasoning_effort 非 none 时不传 thinking；参数缺省不落键', async () => {
		const seen = [];
		const ctx = makeCtx(async (u, o) => { seen.push(JSON.parse(o.body)); return sseResponse([]); });
		await drainRemote(ctx.__ccbRemoteChat(baseRemoteReq({ parameters: {} }), {}));
		const b = seen[0];
		expect(b.thinking).toBeUndefined();
		expect('temperature' in b).toBe(false);
		expect('max_tokens' in b).toBe(false);
		await drainRemote(ctx.__ccbRemoteChat(baseRemoteReq({ parameters: { reasoning_effort: 'high' } }), {}));
		expect(seen[1].thinking).toBeUndefined();
	});

	it('非流式 JSON 响应兜底：合成 delta+finish 两块（含 tool_calls）', async () => {
		const ctx = makeCtx(async () => ({
			ok: true, status: 200,
			headers: { get: () => 'application/json' },
			text: async () => JSON.stringify({
				id: 'j1', model: 'glm-5.3',
				choices: [{
					index: 0,
					message: { role: 'assistant', content: '答案', tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
					finish_reason: 'tool_calls',
				}],
				usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
			}),
		}));
		const chunks = await drainRemote(ctx.__ccbRemoteChat(baseRemoteReq({}), {}));
		expect(chunks.length).toBe(3);
		expect(chunks[0].choices[0].delta).toEqual({ role: 'assistant', content: '答案' });
		expect(chunks[1].choices[0].delta.tool_calls).toEqual([
			{ index: 0, id: 't1', type: 'function', function: { name: 'f', arguments: '{}' } },
		]);
		expect(chunks[2].choices[0]).toEqual({ index: 0, delta: {}, finish_reason: 'tool_calls' });
		expect(chunks[2].usage).toEqual({ prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 });
	});

	it('HTTP 错误：迭代器 reject（CCB HTTP 状态码+响应体）', async () => {
		const ctx = makeCtx(async () => ({
			ok: false, status: 401,
			headers: { get: () => 'application/json' },
			text: async () => '{"error":"Invalid key"}',
		}));
		await expect(drainRemote(ctx.__ccbRemoteChat(baseRemoteReq({}), {}))).rejects.toThrow(/CCB HTTP 401.*Invalid key/s);
	});

	it('url 缺失：reject 而非挂起；base url 补全 /chat/completions；signal 透传到 fetch', async () => {
		const seen = [];
		const ctx = makeCtx(async (u, o) => { seen.push({ url: u, signal: o.signal }); return sseResponse([]); });
		const ac = new AbortController();
		await expect(drainRemote(ctx.__ccbRemoteChat(baseRemoteReq({ custom_model: { model: 'm', url: '', parameters: { api_key: 'sk-ccb-x' } } }), {})))
			.rejects.toThrow(/missing custom model url/);
		/* url 缺失在 fetch 前就抛：seen[0] 是补全 url 那次调用 */
		await drainRemote(ctx.__ccbRemoteChat(baseRemoteReq({ custom_model: { model: 'm', url: 'https://relay.example/v1', parameters: { api_key: 'sk-ccb-x' } } }), { signal: ac.signal }));
		expect(seen.length).toBe(1);
		expect(seen[0].url).toBe('https://relay.example/v1/chat/completions');
		expect(seen[0].signal).toBe(ac.signal);
	});
});
