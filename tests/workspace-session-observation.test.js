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
const observerEntry=path.resolve('src/session-observer.js').replace(/\\/g,'/');
const carrierEntry=path.resolve('src/carrier-preparation.js').replace(/\\/g,'/');
const output=await dependencies('esbuild').build({entryPoints:['src/workspace.js'],bundle:true,write:false,
  platform:'node',format:'cjs',target:'node20',nodePaths:[path.join(depsRoot,'node_modules')],
  external:['electron','bufferutil','utf-8-validate'],plugins:[{name:'capture-recovery',setup(build){
    build.onResolve({filter:/^\.\/login-recovery\.js$/},()=>({path:'capture',namespace:'test'}));
    build.onLoad({filter:/^capture$/,namespace:'test'},()=>({loader:'js',resolveDir:process.cwd(),contents:
      `import {LoginRecovery as Base,isInMemoryLoginPending as pending,clearExpiredLogin as clear,
        loginObservationEpoch as epoch} from ${JSON.stringify(entry)};
       globalThis.__listingPending=pending;globalThis.__listingClear=clear;globalThis.__listingEpoch=epoch;
       export {hasPendingLoginVerification,isInMemoryLoginPending,loginObservationEpoch,clearExpiredLogin,
         reserveLoginObservation,markExpiredLogin,markLoginObservationUnknown} from ${JSON.stringify(entry)};
       export class LoginRecovery extends Base {
        constructor(options){super(options);globalThis.__listingSessionTest=this;}}`}));
    build.onResolve({filter:/^\.\/session-observer\.js$/},()=>({path:'capture-observer',namespace:'test'}));
    build.onLoad({filter:/^capture-observer$/,namespace:'test'},()=>({loader:'js',resolveDir:process.cwd(),contents:
      `import {SessionObserver as Base} from ${JSON.stringify(observerEntry)};
       export {sessionObservation} from ${JSON.stringify(observerEntry)};
       export class SessionObserver extends Base {
         constructor(options){super(options);globalThis.__listingObserverTest=this;}}`}));
    build.onResolve({filter:/^\.\/carrier-preparation\.js$/},()=>({path:'capture-carrier',namespace:'test'}));
    build.onLoad({filter:/^capture-carrier$/,namespace:'test'},()=>({loader:'js',resolveDir:process.cwd(),contents:
      `import {CarrierPreparation as Base} from ${JSON.stringify(carrierEntry)};
       export class CarrierPreparation extends Base {
         constructor(options){super(options);globalThis.__listingCarrierTest=this;}}`}));
  }}]});
const virtual=path.join(process.cwd(),'workspace-session-observation-test.cjs'),compiled=new Module(virtual);
compiled.filename=virtual;compiled.paths=Module._nodeModulePaths(depsRoot);compiled._compile(output.outputFiles[0].text,virtual);
const {createWorkspace}=compiled.exports;
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const profile='a'.repeat(32),other='b'.repeat(32);
const token='x.'+Buffer.from(JSON.stringify({uid:'22',coId:'100',exp:100})).toString('base64url')+'.y';
const secret=Buffer.from(JSON.stringify({token,gwfp:'test'})).toString('base64'),accountKey=identity(token).key;
function memory(initial){let value=structuredClone(initial),tail=Promise.resolve();return {
  read:async()=>{await tail;return structuredClone(value);},readCurrent:()=>structuredClone(value),update:fn=>{const next=tail.then(()=>{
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

function monitoredWorkspace(id){
  const store=memory({bit:{port:54345,key:''},cloud:{base:'https://example.test',secret:''},
    vendor:{profileId:id,profileName:'测试窗口',secret},selected:{shopIds:[],shopSettings:{},freightByShop:{}}});
  const credentials=memory({autoLogin:{[id]:{accountKey,pendingLoginVerification:false}}});
  const rows=[],windows={register(){},remove(){},observe(_id,status,at){rows.push(status);this.lastAt=at;}};
  createWorkspace({store,notificationStore:credentials,directoryFor:()=>'',boundProfile:{id,name:'测试窗口'},
    openProfile:async()=>{},openExternal:async()=>{},claimProfile:async()=>()=>{},publishCoordinator:{},
    templatePath:'unused',buildPayload:()=>{},carrierPending:()=>false,watchdogWindows:windows});
  const observer=globalThis.__listingObserverTest;
  observer.loginEvents=null;observer.failureScenes=null;
  return {rows,windows,observer,recovery:globalThis.__listingSessionTest,
    carrier:globalThis.__listingCarrierTest};
}

test('真实工作区的后台探测在任务开始后收到 401，仍建立同窗口写入围栏',async()=>{
  const id='c'.repeat(32),{observer,recovery,rows}=monitoredWorkspace(id);
  let started,release,entered=false,busy=false;
  const ready=new Promise(resolve=>{started=resolve;}),wait=new Promise(resolve=>{release=resolve;});
  observer.isBusy=()=>busy;observer.readShops=async()=>{started();await wait;throw Object.assign(Error('expired'),{code:'401'});};
  recovery.recover=async()=>{entered=true;};
  const check=observer.check();await ready;busy=true;release();await check;
  assert.equal(entered,true);assert.ok(rows.includes('expired'));
  assert.equal(globalThis.__listingPending(id,accountKey,secret,token),true);
  globalThis.__listingClear(id,accountKey,secret,globalThis.__listingEpoch(id,accountKey),token);
  observer.close();recovery.close();
});

test('刷新货源跨过多个周期时，两窗口照常查店铺，仅刷新中的窗口禁止关窗',async t=>{
  const id='d'.repeat(32),a=monitoredWorkspace(id),b=monitoredWorkspace('e'.repeat(32));
  const entered=Promise.withResolvers(),finish=Promise.withResolvers();
  t.after(async()=>{
    finish.resolve([]);
    for(const w of [a,b]){await w.carrier.close();w.observer.close();w.recovery.close();}
    globalThis.__listingClear(id,accountKey,secret,globalThis.__listingEpoch(id,accountKey),token);
  });
  a.carrier.getAuth=async()=>({accountKey});
  a.carrier.openTransport=async()=>({api:{}});
  a.carrier.makeCatalog=()=>({snapshot:()=>[],refresh:()=>{entered.resolve();return finish.promise;}});
  a.carrier.start();await entered.promise;
  let now=0;
  for(const w of [a,b]){
    w.observer.now=()=>now;
    w.observer.readShops=async()=>[];
    w.observer.schedule=ms=>{w.next=ms;};
  }
  for(let i=1;i<=3;i++){
    now+=240000;
    await Promise.all([a.observer.tick(),b.observer.tick()]);
    for(const w of [a,b]){
      assert.equal(w.rows.filter(status=>status==='valid').length,i);
      assert.equal(w.windows.lastAt,new Date(now).toISOString());
      assert.equal(w.next,240000);
    }
    assert.equal(a.recovery.windowBusy(),true);
    assert.equal(b.recovery.windowBusy(),false);
  }
  a.recovery.pending=Promise.resolve();
  let probes=0,duplicateLogins=0;
  a.observer.readShops=async()=>{probes++;return [];};
  assert.equal(await a.observer.check(),'busy');
  assert.equal(probes,1);
  a.recovery.recover=async()=>{duplicateLogins++;};
  a.observer.readShops=async()=>{throw Object.assign(Error('expired'),{code:'1006'});};
  await a.observer.check();
  assert.equal(a.rows.at(-1),'expired');
  assert.equal(duplicateLogins,0);
  assert.equal(b.rows.at(-1),'valid');
  a.recovery.pending=null;
  a.observer.readShops=async()=>{throw Error('timeout');};
  await a.observer.check();
  assert.equal(a.rows.at(-1),'unknown');
  let recoveries=0;
  a.recovery.recover=async()=>{recoveries++;};
  a.observer.readShops=async()=>{throw Object.assign(Error('expired'),{code:'1006'});};
  await a.observer.check();
  assert.equal(a.rows.at(-1),'expired');
  assert.equal(recoveries,1);
  assert.equal(globalThis.__listingPending(id,accountKey,secret,token),true);
  assert.equal(b.rows.at(-1),'valid');
  assert.equal(a.recovery.windowBusy(),true);
  finish.resolve([]);await a.carrier.active.promise;
  assert.equal(a.recovery.windowBusy(),false);
});
