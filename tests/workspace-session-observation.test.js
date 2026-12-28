import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {createRequire,Module} from 'node:module';
import {identity} from '../src/live-fetch.js';
import {CHANNEL_URL} from '../src/login-window.js';
import {AutoEnrollment} from '../src/auto-enrollment.js';

// Exercise the real workspace wiring while capturing its real recovery service.
// The bundle exists only in memory and uses simulated browser and account data.
const require=createRequire(import.meta.url),depsRoot=process.env.JST_DEPS_ROOT||process.cwd();
const dependencies=createRequire(path.join(depsRoot,'package.json'));
const entry=path.resolve('src/login-recovery.js').replace(/\\/g,'/');
const observerEntry=path.resolve('src/session-observer.js').replace(/\\/g,'/');
const carrierEntry=path.resolve('src/carrier-preparation.js').replace(/\\/g,'/');
const output=await dependencies('esbuild').build({stdin:{resolveDir:process.cwd(),contents:`
  export {createWorkspace} from './src/workspace.js';
  export {VendorSession} from './src/vendor.js';
  export {BitBrowserService} from './src/bitbrowser-service.ts';`},bundle:true,write:false,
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
const {createWorkspace,VendorSession,BitBrowserService}=compiled.exports;
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const profile='a'.repeat(32),other='b'.repeat(32);
const token='x.'+Buffer.from(JSON.stringify({uid:'22',coId:'100',exp:100})).toString('base64url')+'.y';
const secret=Buffer.from(JSON.stringify({token,gwfp:'test'})).toString('base64'),accountKey=identity(token).key;
function memory(initial){let value=structuredClone(initial),tail=Promise.resolve();return {
  read:async()=>{await tail;return structuredClone(value);},readCurrent:()=>structuredClone(value),update:fn=>{const next=tail.then(()=>{
    const copy=structuredClone(value);fn(copy);value=copy;});tail=next.catch(()=>{});return next;},
  encrypt:value=>Buffer.from(String(value)).toString('base64'),decrypt:value=>Buffer.from(value,'base64').toString()};}

test('旧窗口或已换账号的请求不能写入同店号的选择和设置',async t=>{
  const store=memory({bit:{port:54345,key:''},cloud:{base:'https://example.test',secret:''},
    vendor:{profileId:profile,profileName:'fixture',revision:'current',secret},selected:{shopIds:[]}});
  const ws=createWorkspace({store,notificationStore:store,directoryFor:()=>{throw new Error('no jobs');}});
  t.after(()=>ws.closeRemote());
  const call=(name,input)=>ws.handlers.get(name)(input,{sender:{isDestroyed:()=>false,send(){}}});
  for(const windowBinding of [{profileId:profile,accountVersion:'previous'},{profileId:other,accountVersion:'current'},
    {profileId:profile,accountVersion:'current',cloudBase:'https://old.example.test'}]){
    await assert.rejects(call('select',{windowBinding,shopIds:['1002']}),/已变化/);
    await assert.rejects(call('shop-settings',{windowBinding,shopId:'1002',count:4}),/已变化/);
  }
  assert.deepEqual(store.readCurrent().selected,{shopIds:[]});
  await call('select',{windowBinding:{profileId:profile,accountVersion:'current'},shopIds:['1002']});
  assert.deepEqual(store.readCurrent().selected.shopIds,['1002']);
});

test('三窗口交接后均巡检且手动可用，仅明确启用的窗口连接中转，不自动恢复历史',async t=>{
  const sender={isDestroyed:()=>false,send(){}},calls=[],probes=[],logins=[],third='c'.repeat(32);
  const make=(id,confirmed=new Set(),revision='r1',mode={})=>{
    const store=memory({bit:{port:54345,key:''},cloud:{base:'https://example.test',secret:''},
      vendor:{profileId:id,profileName:'fixture',revision,secret},selected:{shopIds:[]},
      remote:{profileId:id,accountKey,enabled:true,activeTasks:{},workerToken:Buffer.from('test').toString('base64')}});
    const ws=createWorkspace({store,notificationStore:store,reviewMode:{nonce:'f'.repeat(32),confirmed,...mode},
      directoryFor:()=>{throw new Error('unexpected history lookup');},boundProfile:{id,name:'模拟窗口'},watchdogWindows:{},
      remoteAgentOptions:{clientFactory:()=>({heartbeat:async()=>{calls.push(id);throw new Error('offline');}})}});
    t.after(()=>ws.closeRemote());
    t.mock.method(globalThis.__listingSessionTest,'start',()=>logins.push(id));
    t.mock.method(globalThis.__listingObserverTest,'start',()=>probes.push(id));
    ws.startRemote(sender);
    return {ws,store,call:(name,input={})=>ws.handlers.get(name)(input,{sender})};
  };
  const a=make(profile),b=make(other),c=make(third);
  await tick();assert.deepEqual(calls,[]);
  assert.deepEqual(probes,[profile,other,third]);assert.deepEqual(logins,probes);
  for(const name of ['remote-enable','remote-pair'])await assert.rejects(a.call(name),/远程/);
  for(const [id,win] of [[profile,a],[other,b],[third,c]]){
    const windowBinding={profileId:id,accountVersion:'r1'};
    await win.call('select',{windowBinding,shopIds:['1002']});
    assert.deepEqual((await win.store.read()).selected.shopIds,['1002']);
    await win.call('shop-settings',{windowBinding,shopId:'1002',count:'8',saleType:'2'});
    assert.equal((await win.store.read()).selected.shopSettings['1002'].count,'8');
    assert.equal(await win.call('previous'),null);
    await assert.rejects(win.call('check-group',{targets:[]}),/商品库分组/);
    assert.deepEqual(await win.call('store-tasks'),[]);
    await assert.rejects(win.call('store-start',{targets:[]}),/分组和运费模板/);
    assert.equal((await win.call('config')).awaitingRemote,true);
  }
  await assert.rejects(a.call('enable-new',{profileId:other,accountVersion:'r1'}),/当前窗口/);
  await assert.rejects(a.call('enable-new',{profileId:profile,accountVersion:'r0'}),/当前窗口/);
  assert.deepEqual(calls,[]);
  await c.call('enable-new',{profileId:third,accountVersion:'r1'});await tick();
  assert.equal((await b.call('config')).awaitingRemote,true);
  assert.equal((await b.store.read()).remote.enabled,true);
  assert.equal((await c.call('config')).awaitingRemote,false);
  assert.deepEqual(calls,[third]);assert.deepEqual(logins,[profile,other,third]);
  const saved=new Set([c.ws.confirmedBinding]);
  assert.match(c.ws.confirmedBinding,/^[a-f0-9]{64}$/);
  assert.equal(b.ws.confirmedBinding,'');
  const swapped=make(other,saved),changed=make(third,saved,'r2'),reopened=make(third,saved,'r1',{nonce:'e'.repeat(32),bindingNonce:'f'.repeat(32)});
  await tick();
  assert.equal((await swapped.call('config')).awaitingRemote,true);
  assert.equal((await changed.call('config')).awaitingRemote,true);
  assert.equal((await reopened.call('config')).awaitingRemote,false);
  assert.deepEqual(calls,[third,third]);assert.deepEqual(logins,probes);
  assert.match(reopened.ws.confirmedBinding,/^[a-f0-9]{64}$/);
  assert.notEqual(reopened.ws.confirmedBinding,c.ws.confirmedBinding);
});

test('首次启用后仅同窗口自动接入产生的新编号沿用选择，换账号后不沿用',async t=>{
  for(const switchAccount of [false,true]){
    const store=memory({bit:{port:54345},cloud:{base:'https://example.test'},
      vendor:{profileId:profile,profileName:'69',revision:'r1',secret},selected:{},
      remoteInstallation:{id:'a'.repeat(32),base:'https://relay.test',
        secret:Buffer.from('lst_installation_'+'z'.repeat(35)).toString('base64')}});
    let registers=0,heartbeats=0;
    const autoEnrollment=new AutoEnrollment({rootStore:store,normalizeBase:base=>base,clientFactory:()=>({
      async registerInstallationWindow(){
        registers++;
        if(switchAccount)await store.update(next=>{next.vendor.revision='r2';});
        return {profileId:profile,workerId:'d'.repeat(32),workerToken:'lst_worker_'+'x'.repeat(36)};
      }
    })});
    const ws=createWorkspace({store,notificationStore:store,autoEnrollment,reviewMode:{nonce:'a'.repeat(32),confirmed:new Set()},
      boundProfile:{id:profile,name:'69'},directoryFor:()=>{throw new Error('no jobs');},
      remoteAgentOptions:{clientFactory:()=>({heartbeat:async()=>{heartbeats++;throw new Error('offline');}})}});
    t.after(()=>ws.closeRemote());
    t.mock.method(globalThis.__listingSessionTest,'start',()=>{});
    ws.startRemote({isDestroyed:()=>false,send(){}});
    await tick();assert.equal(registers,0);
    await ws.handlers.get('enable-new')({profileId:profile,accountVersion:'r1'});
    await tick();assert.equal(registers,1);
    assert.equal(heartbeats,switchAccount?0:1);
    await ws.closeRemote();
    assert.equal(!!ws.confirmedBinding,!switchAccount);
  }
});

test('手动打开只使用当前比特窗口，重复点击或已开启时不重开，不读写登录',async t=>{
  const store=memory({bit:{port:54345,key:''},vendor:{profileId:''},cloud:{},selected:{}});
  const before=await store.read(),claims=[],opened=[];
  const workspace=createWorkspace({store,notificationStore:store,boundProfile:{id:profile},
    claimProfile:async id=>{claims.push(id);return ()=>claims.pop();},directoryFor:()=>''});
  t.after(()=>workspace.closeRemote());
  let ports={[other]:4444},members=[{id:profile},{id:other}];
  t.mock.method(BitBrowserService.prototype,'listWindows',async()=>members);
  t.mock.method(BitBrowserService.prototype,'ports',async()=>ports);
  t.mock.method(BitBrowserService.prototype,'open',async(id,url)=>{
    opened.push(id);assert.equal(url,CHANNEL_URL);
    ports={...ports,[id]:5555};return 5555;
  });
  const open=workspace.handlers.get('open-bit');
  await assert.rejects(open({profileId:other}),/其他比特/);
  const job=open({profileId:profile});
  await assert.rejects(open({profileId:profile}),/正在连接/);
  assert.deepEqual(await job,{alreadyOpen:false});
  assert.deepEqual(await open({}),{alreadyOpen:true});
  ports[other]=5555;
  await assert.rejects(open({}),/无法确认/);
  members=[];
  await assert.rejects(open({}),/找不到/);
  assert.deepEqual(opened,[profile]);assert.deepEqual(claims,[]);
  assert.deepEqual(await store.read(),before);
});

test('新标签缺少首次登录时不误报换窗，拒绝错窗和过期账号的保存',async t=>{
  const store=memory({bit:{port:54345,key:''},cloud:{base:'https://example.test',secret:''},
    vendor:{profileId:'',profileName:'',secret:''},selected:{shopIds:[],shopSettings:{}}});
  const credentials=memory({autoLogin:{[other]:{enabled:true,secret:'keep'}}});
  const ws=createWorkspace({store,notificationStore:credentials,directoryFor:()=>'',boundProfile:{id:profile,name:'69 号'},
    openProfile:async()=>{},openExternal:async()=>{},claimProfile:async()=>()=>{},publishCoordinator:{},
    templatePath:'unused',buildPayload:()=>{},carrierPending:()=>false});
  t.after(()=>ws.closeRemote());
  const save=ws.handlers.get('auto-login'),input={profileId:profile,username:'test',password:'test',agreed:true};
  await assert.rejects(save(input),/请先连接/);
  await assert.rejects(ws.handlers.get('vendor-connect')({profileId:other}),/其他比特/);
  await store.update(state=>{state.vendor={profileId:profile,profileName:'69 号',secret,revision:'v2'};});
  await assert.rejects(save({...input,profileId:other}),/窗口已变化/);
  await assert.rejects(save({...input,accountVersion:'v1'}),/账号已变化/);
  assert.deepEqual(await credentials.read(),{autoLogin:{[other]:{enabled:true,secret:'keep'}}});
  const result=await save({...input,accountVersion:'v2'});
  assert.equal(result.autoLogin.configured,true);
  const settings=(await credentials.read()).autoLogin;
  assert.equal(settings[profile].accountKey,accountKey);assert.equal(settings[other].secret,'keep');
});

test('新窗口首次未打开、端口重复和读取中变更不落绑定，恢复后只关联当前窗口',async t=>{
  const store=memory({bit:{port:54345,key:''},cloud:{base:'https://example.test',secret:''},
    vendor:{profileId:'',profileName:'',secret:''},selected:{shopIds:[],shopSettings:{}}});
  const credentials=memory({autoLogin:{[other]:{enabled:true,secret:'keep'}}});
  const ws=createWorkspace({store,notificationStore:credentials,directoryFor:()=>'',boundProfile:{id:profile,name:'69 号'},
    claimProfile:async id=>{assert.equal(id,profile);return ()=>{};},publishCoordinator:{},carrierPending:()=>false});
  t.after(()=>ws.closeRemote());
  const ports={[profile]:5555,[other]:4444};
  const samples=[{}, {...ports,[other]:5555}, ports,{...ports,[profile]:5556},ports,ports];
  t.mock.method(BitBrowserService.prototype,'listWindows',async()=>[{id:other,seq:15},{id:profile,seq:69}]);
  t.mock.method(BitBrowserService.prototype,'ports',async()=>samples.shift());
  const fresh='x.'+Buffer.from(JSON.stringify({uid:'69',coId:'100',exp:Math.floor(Date.now()/1000)+3600})).toString('base64url')+'.y';
  const seen=[];
  t.mock.method(VendorSession,'open',async port=>{
    seen.push(port);
    return {token:fresh,account:identity(fresh),env:{gwfp:'fixture'},close(){},
      fetch:async()=>Response.json({success:true,data:[{shopType:'TouTiaoFXG',shopId:'123',shopName:'模拟店铺'}]})};
  });
  const connect=ws.handlers.get('vendor-connect');
  await assert.rejects(connect({}),/请先打开/);
  await assert.rejects(connect({}),/端口冲突/);
  await assert.rejects(connect({}),/连接已变化/);
  assert.equal((await store.read()).vendor.secret,'');
  const {shops,config}=await connect({});
  assert.deepEqual(seen,[5555,5555]);assert.equal(shops[0].id,'123');assert.equal(config.hasVendor,true);
  assert.equal(config.profileId,profile);assert.equal(config.boundProfileId,profile);
  const saved=await ws.handlers.get('auto-login')({profileId:profile,accountVersion:config.accountVersion,
    username:'synthetic',password:'fixture',agreed:true});
  assert.equal(saved.autoLogin.enabled,true);
  const result=(await credentials.read()).autoLogin;
  assert.equal(result[profile].accountKey,identity(fresh).key);assert.equal(result[other].secret,'keep');
});

test('15 号误读 41 号，先提示重复，撤回不改原设置，明确换号和切回均不转接单权限',async t=>{
  const fresh=uid=>'x.'+Buffer.from(JSON.stringify({uid,coId:'100',exp:Math.floor(Date.now()/1000)+3600})).toString('base64url')+'.y';
  const owner=fresh('22'),second=fresh('23'),encode=token=>Buffer.from(JSON.stringify({token,gwfp:'fixture'})).toString('base64');
  const vendor=(profileId,profileName,token)=>({profileId,profileName,revision:'v1',secret:encode(token)});
  const selection={shopIds:[],freightByShop:{},shopSettings:{'10':{count:100}}};
  const remote={profileId:profile,accountKey,workerId:'w',workerToken:'test-only',enabled:true};
  const store=memory({bit:{port:54345,key:''},cloud:{base:'https://example.test',secret:''},
    vendor:vendor(profile,'15 号',owner),selected:selection,remote});
  const peer=memory({vendor:vendor(other,'41 号',second)});
  const credentials=memory({autoLogin:{[profile]:{enabled:true,accountKey,secret:'test',
    pendingLoginVerification:true,pendingLoginVerificationAt:1,submitted:true}}});
  let live=second,accept=false;
  const dialogs=[],alerts=[];
  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    assert.equal(new URL(url).host,'open.feishu.cn');alerts.push(JSON.parse(opts.body).content.text);
    return Response.json({code:0});
  });
  const ws=createWorkspace({store,notificationStore:credentials,directoryFor:()=>'',boundProfile:{id:profile,name:'15 号'},
    peerStores:()=>[store,peer],confirmAccountChange:async info=>{dialogs.push(info);return accept;},
    claimProfile:async()=>()=>{},publishCoordinator:{},carrierPending:()=>false});
  t.after(()=>ws.closeRemote());
  await ws.handlers.get('feishu')({webhook:['https://open.feishu.cn/open-apis/bot/v2/hook','mock-only'].join('/')});
  t.mock.method(BitBrowserService.prototype,'listWindows',async()=>[{id:profile,seq:15,name:'private'},{id:other,seq:41}]);
  t.mock.method(BitBrowserService.prototype,'ports',async()=>({[profile]:5555,[other]:4444}));
  t.mock.method(VendorSession,'open',async port=>{
    assert.equal(port,5555);
    return {token:live,account:identity(live),env:{gwfp:'fixture'},close(){},
      fetch:async()=>Response.json({success:true,data:Array.from({length:live===owner?6:3},(_,i)=>({
        shopType:'TouTiaoFXG',shopId:String(10+i),shopName:'店'+i}))})};
  });
  const connect=ws.handlers.get('vendor-connect'),before=await store.read();
  await assert.rejects(connect({}),/已保留/);
  assert.deepEqual(await store.read(),before);assert.equal(dialogs[0].duplicate,'41 号');
  assert.equal(dialogs[0].shops.length,3);assert.equal(alerts.length,0);
  accept=true;
  const swapped=await connect({});
  assert.match(swapped.config.accountWarning,/41 号.*重复/);assert.equal(swapped.config.remote.mismatch,true);
  assert.equal(swapped.config.autoLogin.enabled,false);assert.deepEqual((await store.read()).remote,remote);
  await connect({});
  await new Promise(resolve=>setTimeout(resolve,300));
  assert.equal(alerts.length,1);assert.match(alerts[0],/15 号.*\n.*未用新账号上报/);
  assert.doesNotMatch(alerts[0],/private|fixture|mock-only|test-only/);
  live=owner;
  const recovered=await connect({});
  assert.equal(recovered.shops.length,6);assert.equal(recovered.config.accountWarning,'');
  assert.deepEqual((await store.read()).selected,selection);assert.equal(recovered.config.remote.mismatch,false);
  assert.deepEqual((await store.read()).remote,remote);assert.equal(dialogs.length,2);
});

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
