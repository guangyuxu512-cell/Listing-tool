import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {createRequire,Module} from 'node:module';
import {identity} from '../src/live-fetch.js';

// Exercise the real workspace wiring while capturing its real recovery service.
// The bundle exists only in memory and uses simulated browser and account data.
const require=createRequire(import.meta.url),depsRoot=process.env.JST_DEPS_ROOT||process.cwd();
const dependencies=createRequire(path.join(depsRoot,'package.json'));
const entry=path.resolve('src/login-recovery.js').replace(/\\/g,'/');
const output=await dependencies('esbuild').build({entryPoints:['src/workspace.js'],bundle:true,write:false,
  platform:'node',format:'cjs',target:'node20',nodePaths:[path.join(depsRoot,'node_modules')],
  external:['electron','bufferutil','utf-8-validate'],plugins:[{name:'capture-recovery',setup(build){
    build.onResolve({filter:/^\.\/login-recovery\.js$/},()=>({path:'capture',namespace:'test'}));
    build.onLoad({filter:/.*/,namespace:'test'},()=>({loader:'js',resolveDir:process.cwd(),contents:
      `import {LoginRecovery as Base} from ${JSON.stringify(entry)}; export class LoginRecovery extends Base {
        constructor(options){super(options);globalThis.__listingSessionTest=this;}}`}));
  }}]});
const virtual=path.join(process.cwd(),'workspace-session-observation-test.cjs'),compiled=new Module(virtual);
compiled.filename=virtual;compiled.paths=Module._nodeModulePaths(depsRoot);compiled._compile(output.outputFiles[0].text,virtual);
const {createWorkspace}=compiled.exports;
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const profile='a'.repeat(32),other='b'.repeat(32);
const token='x.'+Buffer.from(JSON.stringify({uid:'22',coId:'100',exp:100})).toString('base64url')+'.y';
const secret=Buffer.from(JSON.stringify({token,gwfp:'test'})).toString('base64'),accountKey=identity(token).key;
function memory(initial){let value=structuredClone(initial),tail=Promise.resolve();return {
  read:async()=>{await tail;return structuredClone(value);},update:fn=>{const next=tail.then(()=>{
    const copy=structuredClone(value);fn(copy);value=copy;});tail=next.catch(()=>{});return next;},
  encrypt:value=>Buffer.from(String(value)).toString('base64'),decrypt:value=>Buffer.from(value,'base64').toString()};}

test('真实工作区里验证页消失后，等待文案不会把窗口重新标记为待验证',async()=>{
  const store=memory({bit:{port:54345,key:''},cloud:{base:'https://example.test',secret:''},
    vendor:{profileId:profile,profileName:'41 号',secret},selected:{shopIds:[],shopSettings:{},freightByShop:{}}});
  const credentials=memory({}),rows=new Map(),history=[];
  const windows={register:(id,name)=>{if(!rows.has(id))rows.set(id,{name,status:'unknown'});},
    observe:(id,status,observedAt)=>{rows.set(id,{...rows.get(id),status,observedAt});history.push({id,status});},
    remove:id=>rows.delete(id)};
  windows.register(other,'15 号');windows.observe(other,'valid','2026-12-07T00:00:00.000Z');
  const permit={profileId:profile,consumed:false};
  const options={store,notificationStore:credentials,directoryFor:()=>'',boundProfile:{id:profile,name:'41 号'},
    openProfile:async()=>{},openExternal:async()=>{},claimProfile:async()=>()=>{},publishCoordinator:{},
    templatePath:'unused',buildPayload:()=>{},carrierPending:()=>false,watchdogWindows:windows,
    legacyRenderRetryPermit:permit};
  createWorkspace(options);const recovery=globalThis.__listingSessionTest;
  createWorkspace({...options,boundProfile:{id:other,name:'15 号'}});
  const misbound=globalThis.__listingSessionTest;delete globalThis.__listingSessionTest;
  assert.equal(misbound.allowLegacyRenderRetry(profile),false);
  assert.equal(misbound.consumeLegacyRenderRetry(profile),false);
  await assert.rejects(misbound.configure({username:'a',password:'b',agreed:true}),/当前工作区的比特窗口已变化/);
  await assert.rejects(misbound.recover({accountKey,token}),error=>error.code==='AUTH');
  assert.equal(recovery.allowLegacyRenderRetry(profile),true);
  assert.equal(recovery.allowLegacyRenderRetry(other),false);
  assert.equal(recovery.consumeLegacyRenderRetry(other),false);
  assert.equal(recovery.consumeLegacyRenderRetry(profile),true);
  assert.equal(recovery.allowLegacyRenderRetry(profile),false);
  assert.equal(recovery.consumeLegacyRenderRetry(profile),false);
  await recovery.configure({username:'a',password:'b',agreed:true});
  await credentials.update(s=>Object.assign(s.autoLogin[profile],{submitted:true,tabId:'tab',
    challengeAttempted:true,challengeAttempts:1,challengeRounds:1,challengeAt:1000,challengeOutcome:'pending'}));
  let clock=1000,pages=0,waits=0;const statuses=[];
  const originalStatus=recovery.onStatus;recovery.onStatus=(status,...args)=>{statuses.push(status);originalStatus(status,...args);};
  recovery.now=()=>clock;recovery.bitService=async()=>({ports:async()=>({[profile]:1234})});
  recovery.readCandidate=async()=>null;recovery.loginCookie=async()=>({state:'unknown'});
  recovery.pages=async()=>++pages===1?[{id:'tab',type:'page',url:'https://account.scm121.com/user/login'}]:[];
  recovery.connectPage=async()=>({evaluate:async()=>({kind:'form'}),send:async()=>{},close(){}});
  recovery.probeChallenge=async()=>({observed:true,visible:true,key:'same'});
  recovery.wait=async()=>{clock+=1000;if(++waits>=18)recovery.close();await tick();await tick();};
  await assert.rejects(recovery.recover({accountKey,token,gwfp:'test'}),error=>error.code==='STOPPED');
  for(let i=0;i<10;i++)await tick();
  assert.ok(statuses.includes('等待聚水潭登录验证'));
  assert.ok(history.some(row=>row.id===profile&&row.status==='needs_verification'));
  assert.equal(rows.get(profile).status,'unknown');
  assert.equal(rows.get(other).status,'valid');
});
