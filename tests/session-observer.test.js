import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {SessionObserver,sessionObservation} from '../src/session-observer.js';
import {WatchdogWindows} from '../src/watchdog-windows.js';
import {identity} from '../src/live-fetch.js';
import {createVendorAuth} from '../src/vendor-auth.js';
import {createLoginWriteGate} from '../src/login-write-gate.js';
import {createVendorFetcher} from '../src/vendor-transport.js';
import {VendorApi} from '../src/vendor-api.js';
import {reserveLoginObservation,markExpiredLogin,clearExpiredLogin,loginObservationEpoch,
  markLoginObservationUnknown,isInMemoryLoginPending} from '../src/login-recovery.js';
import PQueue from 'p-queue';

const a='a'.repeat(32), b='b'.repeat(32);
function fixture(readShops=async()=>[]) {
  let state={vendor:{profileId:a,profileName:'41 号',secret:'encrypted-test-a'}};
  const rows=new Map();
  const windows={register:(id,name)=>{if(!rows.has(id)) rows.set(id,{name,status:'unknown',observedAt:null});},
    observe:(id,status,observedAt)=>rows.set(id,{...rows.get(id),status,observedAt}),remove:id=>rows.delete(id)};
  const store={read:async()=>structuredClone(state)};
  const monitor=new SessionObserver({store,windows,readShops,vendorAuth:async()=>({token:'not-persisted'}),
    now:()=>Date.parse('2026-12-06T00:00:00Z')});
  return {monitor,rows,set:value=>{state=value;}};
}

test('登录中慢店铺查询超时让出队列，另一窗口可用，迟到的响应不再改状态',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.now()});
  const started=Promise.withResolvers(),late=Promise.withResolvers();
  const one=fixture(()=>{started.resolve();return late.promise;}),two=fixture();
  one.monitor.queue=two.monitor.queue=new PQueue({concurrency:1});
  one.monitor.isRecovering=()=>true;
  let recovery=0;one.monitor.onExpired=()=>{recovery++;};
  const checks=Promise.all([one.monitor.check(),two.monitor.check()]);
  await started.promise;t.mock.timers.tick(25000);await checks;
  late.reject(Object.assign(new Error('expired'),{code:'401'}));await new Promise(r=>setImmediate(r));
  assert.equal(one.rows.get(a).status,'unknown');assert.equal(recovery,0);
  assert.equal(two.rows.get(a).status,'valid');
});

test('only a successful authenticated read reports a window valid', async () => {
  const f=fixture(); await f.monitor.check();
  assert.equal(f.rows.get(a).status,'valid');
  assert.equal(f.rows.get(a).observedAt,'2026-12-06T00:00:00.000Z');
  assert.equal(JSON.stringify([...f.rows]).includes('not-persisted'),false);
});

test('登录验证码待确认时，周期店铺读取不覆盖真实验证观察或刷新时间',async()=>{
  const one=fixture(),two=fixture();let pending=true;
  one.monitor.hasPendingVerification=()=>pending;
  await one.monitor.binding();await one.monitor.observe('needs_verification',{},'2026-12-05T23:59:00.000Z');
  await one.monitor.check();await one.monitor.observe('valid');
  assert.equal(one.rows.get(a).status,'needs_verification');
  assert.equal(one.rows.get(a).observedAt,'2026-12-05T23:59:00.000Z');
  await two.monitor.check();assert.equal(two.rows.get(a).status,'valid');
  pending=false;await one.monitor.check();assert.equal(one.rows.get(a).status,'valid');
});

test('单次店铺读取成功不能解除仍有待验证证据的失效围栏',async()=>{
  const f=fixture();let validated=0,pending=true;
  f.monitor.hasPendingVerification=()=>pending;
  f.monitor.onValidated=()=>{validated++;};
  await f.monitor.binding();await f.monitor.observe('needs_verification',{},'2026-12-05T23:59:00.000Z');
  await f.monitor.check();assert.equal(validated,0);assert.equal(f.rows.get(a).status,'needs_verification');
  pending=false;await f.monitor.check();assert.equal(validated,1);assert.equal(f.rows.get(a).status,'valid');
});

test('platform authentication and verification failures are distinguished from network and permissions', async () => {
  for(const [code,status] of [['1006','expired'],['401','expired'],['10209998','needs_verification'],
    ['403','unknown'],['VENDOR_NETWORK','unknown'],['429','unknown']]) {
    assert.equal(sessionObservation({code}),status);
    const f=fixture(async()=>{throw Object.assign(new Error('test'),{code});});
    await f.monitor.check(); assert.equal(f.rows.get(a).status,status);
  }
});

test('only a confirmed expired session requests recovery for the same window and binding',async()=>{
  const calls=[];
  for(const code of ['1006','401','403','10209998','VENDOR_NETWORK']){
    const f=fixture(async()=>{throw Object.assign(new Error('probe'),{code});});
    f.monitor.vendorAuth=async()=>({accountKey:'account-a'});
    f.monitor.onExpired=(auth,binding)=>calls.push({auth,binding});
    await f.monitor.check();
  }
  assert.equal(calls.length,2);
  assert.ok(calls.every(item=>item.auth.accountKey==='account-a'&&item.binding.profileId===a&&
    item.binding.secret==='encrypted-test-a'));
});

test('an expired response from a prior binding does not start login for the new account',async()=>{
  let reject,called=0;
  const f=fixture(()=>new Promise((_,fail)=>{reject=fail;}));
  f.monitor.onExpired=()=>called++;
  const checking=f.monitor.check();await new Promise(resolve=>setImmediate(resolve));
  f.set({vendor:{profileId:b,profileName:'15 号',secret:'encrypted-test-b'}});
  reject(Object.assign(new Error('expired'),{code:'1006'}));await checking;
  assert.equal(called,0);assert.equal(f.rows.get(b).status,'unknown');
});

test('an observation from an old login never overwrites a changed account or a newer event', async () => {
  let done; const f=fixture(()=>new Promise(resolve=>{done=resolve;}));
  const pending=f.monitor.check(); await new Promise(resolve=>setImmediate(resolve));
  f.set({vendor:{profileId:b,profileName:'15 号',secret:'encrypted-test-b'}});
  done([]); await pending;
  assert.equal(f.rows.has(a),false); assert.equal(f.rows.get(b).status,'unknown');
  let done2; f.monitor.readShops=()=>new Promise(resolve=>{done2=resolve;});
  const pending2=f.monitor.check(); await new Promise(resolve=>setImmediate(resolve));
  await f.monitor.observe('needs_verification'); done2([]); await pending2;
  assert.equal(f.rows.get(b).status,'needs_verification');
});

test('busy work and missing login do not create probes or assert a valid session', async () => {
  let calls=0; const f=fixture(async()=>{calls++;});
  f.monitor.isBusy=()=>true;
  assert.equal(await f.monitor.check(),'busy'); assert.equal(calls,0);
  f.monitor.isBusy=()=>false; f.set({vendor:{profileId:a,profileName:'41 号',secret:''}});
  await f.monitor.check(); assert.equal(calls,0); assert.equal(f.rows.get(a).status,'unknown');
});

test('late verification from a different account cannot validate the current window',async()=>{
  const f=fixture();await f.monitor.binding();
  f.monitor.vendorAuth=async()=>({accountKey:'new-account'});
  await f.monitor.observe('valid',{profileId:a,accountKey:'old-account'});
  assert.equal(f.rows.get(a).status,'unknown');
  await f.monitor.observe('valid',{profileId:a,accountKey:'new-account'});
  assert.equal(f.rows.get(a).status,'valid');
});

test('delayed status persistence retains the actual observation time',async()=>{
  const f=fixture();let now=Date.parse('2026-12-06T00:00:00Z'),release;
  f.monitor.now=()=>now;
  f.monitor.vendorAuth=()=>new Promise(resolve=>{release=resolve;});
  const observed=f.monitor.observe('needs_verification',{profileId:a,accountKey:'account-a'});
  while(!release)await new Promise(resolve=>setImmediate(resolve));
  now+=6*60_000;release({accountKey:'account-a'});await observed;
  assert.equal(f.rows.get(a).status,'needs_verification');
  assert.equal(f.rows.get(a).observedAt,'2026-12-06T00:00:00.000Z');
});

test('delayed binding after a completed probe does not refresh its observation time',async()=>{
  for(const code of [null,'1006']){
    const f=fixture(async()=>{if(code)throw Object.assign(new Error('expired'),{code});});
    let now=Date.parse('2026-12-06T00:00:00Z'),calls=0,release;
    const original=f.monitor.binding.bind(f.monitor);
    f.monitor.now=()=>now;
    f.monitor.binding=async()=>{const value=await original();if(++calls===2)await new Promise(resolve=>{release=resolve;});return value;};
    const checking=f.monitor.check();
    while(!release)await new Promise(resolve=>setImmediate(resolve));
    now+=6*60_000;release();await checking;
    assert.equal(f.rows.get(a).status,code?'expired':'valid');
    assert.equal(f.rows.get(a).observedAt,'2026-12-06T00:00:00.000Z');
  }
});

test('an event from another window cannot cancel the current window probe',async()=>{
  let release;const f=fixture(()=>new Promise(resolve=>{release=resolve;}));
  const checking=f.monitor.check();while(!release)await new Promise(resolve=>setImmediate(resolve));
  await f.monitor.observe('needs_verification',{profileId:b});
  release([]);await checking;
  assert.equal(f.rows.get(a).status,'valid');
});

test('a verification event being authenticated blocks an older successful probe',async()=>{
  let releaseProbe,releaseEvent,authCalls=0;
  const f=fixture(()=>new Promise(resolve=>{releaseProbe=resolve;}));
  f.monitor.vendorAuth=()=>++authCalls===1?Promise.resolve({accountKey:'account-a'}):
    new Promise(resolve=>{releaseEvent=resolve;});
  const checking=f.monitor.check();while(!releaseProbe)await new Promise(resolve=>setImmediate(resolve));
  const observed=f.monitor.observe('needs_verification',{profileId:a,accountKey:'account-a'});
  while(!releaseEvent)await new Promise(resolve=>setImmediate(resolve));
  releaseProbe([]);await new Promise(resolve=>setImmediate(resolve));
  assert.notEqual(f.rows.get(a).status,'valid');
  releaseEvent({accountKey:'account-a'});await Promise.all([checking,observed]);
  assert.equal(f.rows.get(a).status,'needs_verification');
});

test('a rejected account event does not block the valid probe after validation finishes',async()=>{
  let releaseProbe,releaseEvent,authCalls=0;
  const f=fixture(()=>new Promise(resolve=>{releaseProbe=resolve;}));
  f.monitor.vendorAuth=()=>++authCalls===1?Promise.resolve({accountKey:'account-a'}):
    new Promise(resolve=>{releaseEvent=resolve;});
  const checking=f.monitor.check();while(!releaseProbe)await new Promise(resolve=>setImmediate(resolve));
  const observed=f.monitor.observe('needs_verification',{profileId:a,accountKey:'other-account'});
  while(!releaseEvent)await new Promise(resolve=>setImmediate(resolve));
  releaseProbe([]);releaseEvent({accountKey:'account-a'});await Promise.all([checking,observed]);
  assert.equal(f.rows.get(a).status,'valid');
});

test('an older event rejected by the real window snapshot does not cancel a newer probe',async()=>{
  let release;const f=fixture(()=>new Promise(resolve=>{release=resolve;}));
  const windows=new WatchdogWindows({directory:process.cwd(),processStartedAt:1,
    executablePath:path.resolve('fake-publisher.exe'),write:()=>{}});
  f.monitor.windows=windows;f.monitor.now=()=>Date.parse('2026-12-06T00:06:00Z');
  await f.monitor.binding();windows.observe(a,'needs_verification','2026-12-06T00:05:00.000Z');
  const checking=f.monitor.check();while(!release)await new Promise(resolve=>setImmediate(resolve));
  await f.monitor.observe('unknown',{profileId:a},'2026-12-06T00:00:00.000Z');
  release([]);await checking;
  assert.equal(windows.windows.get(a).status,'valid');
  assert.equal(windows.windows.get(a).observedAt,'2026-12-06T00:06:00.000Z');
});

test('an event from an earlier session of the same account is not applied to its replacement',async()=>{
  const f=fixture();await f.monitor.binding();
  f.set({vendor:{profileId:a,profileName:'41 号',secret:'encrypted-new'}});
  f.monitor.vendorAuth=async()=>({accountKey:'same-account'});
  await f.monitor.observe('needs_verification',{profileId:a,accountKey:'same-account',secret:'encrypted-test-a'});
  assert.equal(f.rows.get(a).status,'unknown');
});

test('an event using an old token cannot overwrite the same account\'s newer session',async()=>{
  const f=fixture();await f.monitor.binding();
  f.monitor.vendorAuth=async()=>({accountKey:'same-account',token:'new-token'});
  await f.monitor.observe('valid',{profileId:a,accountKey:'same-account',token:'new-token'});
  await f.monitor.observe('expired',{profileId:a,accountKey:'same-account',token:'old-token'});
  assert.equal(f.rows.get(a).status,'valid');
  assert.equal(JSON.stringify([...f.rows]).includes('new-token'),false);
});

test('an added but unconnected Bit window is shown as unknown and never borrows another profile login',async()=>{
  let calls=0;const f=fixture(async()=>{calls++;});
  f.monitor.boundProfile={id:b,name:'15 号'};
  f.set({vendor:{profileId:'',profileName:'',secret:''}});
  await f.monitor.check();assert.equal(f.rows.get(b).status,'unknown');assert.equal(calls,0);
  f.set({vendor:{profileId:a,profileName:'41 号',secret:'encrypted-other'}});
  await f.monitor.check();assert.equal(f.rows.get(b).status,'unknown');assert.equal(calls,0);
});

test('50 windows share a bounded probe queue and keep independent status observations',async()=>{
  const queue=new PQueue({concurrency:1}), rows=new Map();let active=0,maxActive=0;
  const windows={register:(id,name)=>{if(!rows.has(id))rows.set(id,{name,status:'unknown'});},
    observe:(id,status,observedAt)=>rows.set(id,{...rows.get(id),status,observedAt}),remove:id=>rows.delete(id)};
  const monitors=Array.from({length:50},(_,index)=>{
    const id=index.toString(16).padStart(32,'0');
    const store={read:async()=>({vendor:{profileId:id,profileName:'窗口 '+index,secret:'encrypted-'+index}})};
    return new SessionObserver({store,windows,queue,vendorAuth:async()=>({}),readShops:async()=>{
      active++;maxActive=Math.max(maxActive,active);await new Promise(resolve=>setTimeout(resolve,2));active--;
      if(index%4===1)throw Object.assign(new Error('expired'),{code:'1006'});
      if(index%4===2)throw Object.assign(new Error('verification'),{code:'10209998'});
      if(index%4===3)throw Object.assign(new Error('offline'),{code:'VENDOR_NETWORK'});
      return [];
    }});
  });
  await Promise.all(monitors.map(item=>item.check()));
  assert.equal(maxActive,1);assert.equal(rows.size,50);
  for(let i=0;i<50;i++)assert.equal(rows.get(i.toString(16).padStart(32,'0')).status,
    ['valid','expired','needs_verification','unknown'][i%4]);
});

const testJwt=(uid,tag='old')=>'x.'+Buffer.from(JSON.stringify({uid,coId:'synthetic',tag,
  exp:Math.floor(Date.now()/1000)+3600})).toString('base64url')+'.x';
const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};

function fencedFixture(uid){
  const token=testJwt(uid),nextToken=testJwt(uid,'new'),account=identity(token);
  const values={one:{token,gwfp:'g'},two:{token,gwfp:'g'},different:{token:nextToken,gwfp:'g'}};
  let state={vendor:{profileId:a,profileName:'窗口 A',secret:'one'}};
  const shared={autoLogin:{[a]:{enabled:true,secret:'credentials',accountKey:account.key}}};
  const store={read:async()=>structuredClone(state),readCurrent:()=>structuredClone(state),
    decrypt:secret=>JSON.stringify(values[secret])};
  const credentialsStore={read:async()=>structuredClone(shared),readCurrent:()=>structuredClone(shared)};
  const gate=createLoginWriteGate({store,credentialsStore,sleep:()=>new Promise(resolve=>setTimeout(resolve,2))});
  const vendorAuth=createVendorAuth({store,waitForWrite:gate});
  const statuses=[],recoveries=[],observed=[],windows={register(){},remove(){},
    observe:(id,status)=>{statuses.push({id,status});return true;}};
  const monitor=new SessionObserver({store,vendorAuth,windows,
    reserveExpiredObservation:(auth,binding)=>reserveLoginObservation(binding.profileId,auth.accountKey),
    onExpiredObserved:(auth,binding)=>{
      const current=store.readCurrent(),saved=JSON.parse(store.decrypt(current.vendor.secret));
      if(current.vendor.profileId!==binding.profileId||saved.token!==auth.token||
        identity(saved.token).key!==auth.accountKey)return false;
      markExpiredLogin(binding.profileId,auth.accountKey,current.vendor.secret,saved.token);
      observed.push({profileId:binding.profileId,secret:current.vendor.secret});return true;
    },onExpired:(auth,binding)=>recoveries.push({auth,binding})});
  return {token,nextToken,account,store,gate,monitor,statuses,recoveries,observed,
    setSecret:secret=>{state.vendor.secret=secret;},setProfile:id=>{state.vendor.profileId=id;}};
}

test('店铺探测返回 401 时即使任务中途开始也先围栏，另一窗口仍可写入',async()=>{
  const f=fencedFixture('busy-observer'),probe=deferred(),entered=deferred(),after=deferred(),continueBinding=deferred();
  let busy=false,writes=0;
  f.monitor.isBusy=()=>busy;
  f.monitor.readShops=async()=>{entered.resolve();await probe.promise;throw Object.assign(new Error('synthetic'),{code:'401'});};
  const binding=f.monitor.binding.bind(f.monitor);let bindings=0;
  f.monitor.binding=async()=>{if(++bindings===2){after.resolve();await continueBinding.promise;}return binding();};
  const checking=f.monitor.check();await entered.promise;busy=true;probe.resolve();await after.promise;
  assert.equal(f.gate.checkNow({profileId:a,accountKey:f.account.key}),false);
  const transport=await createVendorFetcher({store:f.store,bitService:async()=>({}),vendorPacer:{wrap:fn=>fn},
    waitForWrite:f.gate,fetchDirect:async()=>{writes++;return Response.json({success:true,data:{}});}})
    ({token:f.token,gwfp:'g',accountKey:f.account.key});
  const write=new VendorApi({token:f.token,gwfp:'g'},transport.fetcher).submit({});
  await new Promise(resolve=>setTimeout(resolve,10));assert.equal(writes,0);
  const other=fencedFixture('other-observer');other.setProfile(b);
  await other.gate({profileId:b,accountKey:other.account.key,background:true});
  continueBinding.resolve();await checking;
  assert.equal(f.recoveries.length,1);assert.equal(f.observed.length,1);assert.equal(writes,0);
  const secret=(await f.store.read()).vendor.secret;
  clearExpiredLogin(a,f.account.key,secret,loginObservationEpoch(a,f.account.key));
  await write;assert.equal(writes,1);transport.close();f.monitor.close();
});

test('旧探测 401 遇到重新加密时按实际 Token 区分同会话与新会话',async()=>{
  for(const [replacement,expired] of [['two',true],['different',false]]){
    const f=fencedFixture('reencrypt-'+replacement),probe=deferred(),entered=deferred();
    f.monitor.readShops=async()=>{entered.resolve();await probe.promise;throw Object.assign(new Error('synthetic'),{code:'1006'});};
    const checking=f.monitor.check();await entered.promise;f.setSecret(replacement);probe.resolve();await checking;
    assert.equal(f.observed.length,expired?1:0,replacement);
    assert.equal(f.recoveries.length,expired?1:0,replacement);
    assert.equal(f.gate.checkNow({profileId:a,accountKey:f.account.key}),!expired,replacement);
    if(expired){
      assert.equal(f.observed[0].secret,'two');assert.equal(f.recoveries[0].binding.secret,'two');
      clearExpiredLogin(a,f.account.key,'two',loginObservationEpoch(a,f.account.key));
    }
    f.monitor.close();
  }
});

test('同 Token 的 401 即使有较新显示也须围栏，切换窗口不串用',async()=>{
  for(const mode of ['new-event','profile-changed']){
    const f=fencedFixture('stale-'+mode),probe=deferred(),entered=deferred();
    f.monitor.readShops=async()=>{entered.resolve();await probe.promise;throw Object.assign(new Error('synthetic'),{code:'401'});};
    const checking=f.monitor.check();await entered.promise;
    if(mode==='new-event')await f.monitor.observe('valid',{profileId:a,accountKey:f.account.key,token:f.token});
    else f.setProfile(b);
    probe.resolve();await checking;
    assert.equal(f.observed.length,mode==='new-event'?1:0,mode);
    assert.equal(f.recoveries.length,mode==='new-event'?1:0,mode);
    if(mode==='new-event'){
      assert.equal(f.gate.checkNow({profileId:a,accountKey:f.account.key}),false);
      assert.equal(f.statuses.at(-1).status,'unknown');
      clearExpiredLogin(a,f.account.key,'one',loginObservationEpoch(a,f.account.key),f.token);
    }
    assert.equal(f.statuses.some(item=>item.id===b&&item.status==='expired'),false);
    f.monitor.close();
  }
});

test('401 预约后有效事件才完成，仍须对同 Token 落锁但不覆盖事件显示',async()=>{
  const f=fencedFixture('event-in-401'),probe=deferred(),entered=deferred(),suspended=deferred(),resume=deferred();
  f.monitor.readShops=async()=>{entered.resolve();await probe.promise;throw Object.assign(new Error('synthetic'),{code:'401'});};
  const binding=f.monitor.binding.bind(f.monitor);let calls=0;
  f.monitor.binding=async()=>{if(++calls===2){suspended.resolve();await resume.promise;}return binding();};
  const checking=f.monitor.check();await entered.promise;probe.resolve();await suspended.promise;
  assert.equal(f.gate.checkNow({profileId:a,accountKey:f.account.key}),false);
  await f.monitor.observe('valid',{profileId:a,accountKey:f.account.key,token:f.token});
  resume.resolve();await checking;
  assert.equal(f.observed.length,1);assert.equal(f.recoveries.length,1);
  assert.equal(f.gate.checkNow({profileId:a,accountKey:f.account.key}),false);
  assert.equal(f.statuses.at(-1).status,'unknown');
  clearExpiredLogin(a,f.account.key,'one',loginObservationEpoch(a,f.account.key),f.token);f.monitor.close();
});

test('同 Token 401 后仅把竞态中的 valid 显示降为未知，保留验证状态和真实观察时间',async()=>{
  for(const [status,time,expected] of [
    ['valid','2026-12-05T23:59:00.000Z','unknown'],
    ['valid','2026-12-06T00:01:00.000Z','unknown'],
    ['needs_verification','2026-12-05T23:59:00.000Z','needs_verification'],
    ['needs_verification','2026-12-06T00:01:00.000Z','needs_verification'],
  ]){
    const entered=deferred(),probe=deferred();
    const f=fixture(async()=>{entered.resolve();await probe.promise;throw Object.assign(new Error('synthetic'),{code:'401'});});
    f.monitor.vendorAuth=async()=>({token:'not-persisted',accountKey:'synthetic-account'});
    const checking=f.monitor.check();await entered.promise;
    await f.monitor.observe(status,{},time);probe.resolve();await checking;
    assert.equal(f.rows.get(a).status,expected,status+' '+time);
    assert.equal(f.rows.get(a).observedAt,expected==='unknown'?null:time,status+' '+time);
    f.monitor.close();
  }
});

test('失效状态写入失败也不阻止真实 401 启动恢复',async()=>{
  const f=fencedFixture('expired-status-write-failure');
  const observe=f.monitor.windows.observe;
  f.monitor.windows.observe=(id,status)=>{if(status==='expired')throw new Error('synthetic disk failure');return observe(id,status);};
  f.monitor.readShops=async()=>{throw Object.assign(new Error('synthetic'),{code:'401'});};
  await f.monitor.check();
  assert.equal(f.observed.length,1);assert.equal(f.recoveries.length,1);
  assert.equal(f.gate.checkNow({profileId:a,accountKey:f.account.key}),false);
  clearExpiredLogin(a,f.account.key,'one',loginObservationEpoch(a,f.account.key),f.token);f.monitor.close();
});

test('401 围栏遇到状态写入排队时保持预约，并按最新实际 Token 安全重试',async()=>{
  for(const replacement of ['two','different','profile-changed']){
    const f=fencedFixture('queued-'+replacement),suspended=deferred(),resume=deferred();
    const observed=f.monitor.onExpiredObserved.bind(f.monitor);let attempts=0;
    f.monitor.onExpiredObserved=(auth,binding)=>{
      if(++attempts===1)throw new Error('state update is pending');
      return observed(auth,binding);
    };
    f.monitor.sleep=async()=>{suspended.resolve();await resume.promise;};
    f.monitor.readShops=async()=>{throw Object.assign(new Error('synthetic'),{code:'401'});};
    const checking=f.monitor.check();await suspended.promise;
    assert.equal(f.gate.checkNow({profileId:a,accountKey:f.account.key}),false,replacement);
    if(replacement==='profile-changed')f.setProfile(b);
    else f.setSecret(replacement);
    let nextEpoch;
    if(replacement==='different')nextEpoch=markExpiredLogin(a,f.account.key,'different',f.nextToken);
    resume.resolve();await checking;
    assert.equal(f.observed.length,replacement==='two'?1:0,replacement);
    assert.equal(f.recoveries.length,replacement==='two'?1:0,replacement);
    if(replacement==='two'){
      assert.equal(f.observed[0].secret,'two');
      // Subsequent re-encryption of the same actual token cannot bypass it.
      f.setSecret('one');assert.equal(f.gate.checkNow({profileId:a,accountKey:f.account.key}),false);
      clearExpiredLogin(a,f.account.key,'two',loginObservationEpoch(a,f.account.key),f.token);
    }
    if(replacement==='different'){
      // The delayed old 401 must not overwrite the newer token's own fence.
      assert.equal(loginObservationEpoch(a,f.account.key),nextEpoch);
      assert.equal(f.gate.checkNow({profileId:a,accountKey:f.account.key}),false);
      clearExpiredLogin(a,f.account.key,'different',nextEpoch,f.nextToken);
    }
    f.monitor.close();
  }
});

test('401 围栏遇到绑定读取暂时失败时，不会放行其他店铺写请求',async()=>{
  const f=fencedFixture('binding-read-failure'),suspended=deferred(),resume=deferred();
  const binding=f.monitor.binding.bind(f.monitor);let calls=0;
  f.monitor.binding=async()=>{if(++calls===2)throw new Error('synthetic read failure');return binding();};
  f.monitor.sleep=async()=>{suspended.resolve();await resume.promise;};
  f.monitor.readShops=async()=>{throw Object.assign(new Error('synthetic'),{code:'1006'});};
  const checking=f.monitor.check();await suspended.promise;
  assert.equal(f.gate.checkNow({profileId:a,accountKey:f.account.key}),false);
  resume.resolve();await checking;
  assert.equal(f.observed.length,1);assert.equal(f.recoveries.length,1);
  assert.equal(f.gate.checkNow({profileId:a,accountKey:f.account.key}),false);
  clearExpiredLogin(a,f.account.key,'one',loginObservationEpoch(a,f.account.key),f.token);
  f.monitor.close();
});

test('上报状态写入失败也不能释放尚未完成的 401 围栏',async()=>{
  const f=fencedFixture('failed-watchdog-write'),suspended=deferred(),resume=deferred();
  const observed=f.monitor.onExpiredObserved.bind(f.monitor);let attempts=0;
  f.monitor.onExpiredObserved=(auth,binding)=>{if(++attempts===1)throw new Error('queued update');return observed(auth,binding);};
  const observe=f.monitor.windows.observe;let failed=false;
  f.monitor.windows.observe=(id,status)=>{
    if(status==='unknown'&&attempts>0&&!failed){failed=true;throw new Error('synthetic disk failure');}
    return observe(id,status);
  };
  f.monitor.sleep=async()=>{suspended.resolve();await resume.promise;};
  f.monitor.readShops=async()=>{throw Object.assign(new Error('synthetic'),{code:'401'});};
  const checking=f.monitor.check();await suspended.promise;
  assert.equal(f.gate.checkNow({profileId:a,accountKey:f.account.key}),false);
  resume.resolve();await checking;assert.equal(f.observed.length,1);
  assert.equal(f.gate.checkNow({profileId:a,accountKey:f.account.key}),false);
  clearExpiredLogin(a,f.account.key,'one',loginObservationEpoch(a,f.account.key),f.token);f.monitor.close();
});

test('绑定读取永不返回时，关闭观察器会登记未知并及时释放临时预约',async()=>{
  const f=fencedFixture('stuck-close'),entered=deferred(),late=deferred();
  const read=f.store.read;let reads=0,unknown=0;
  f.store.read=async()=>{if(++reads===3){entered.resolve();await late.promise;}return read();};
  f.monitor.onExpiredObservationUnknown=(auth,binding)=>{
    unknown++;markLoginObservationUnknown(binding.profileId,auth.accountKey);
  };
  f.monitor.readShops=async()=>{throw Object.assign(new Error('synthetic'),{code:'401'});};
  const checking=f.monitor.check();await entered.promise;
  assert.equal(f.gate.checkNow({profileId:a,accountKey:f.account.key}),false);
  f.monitor.close();
  const result=await Promise.race([checking.then(()=>'closed'),new Promise(resolve=>setTimeout(()=>resolve('hung'),100))]);
  assert.equal(result,'closed');assert.equal(unknown,1);
  assert.equal(isInMemoryLoginPending(a,f.account.key,'one',f.token),true);
  // The delayed read is invalidated; it cannot switch or publish a new window.
  f.setProfile(b);late.resolve();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.monitor.profileId,a);
  assert.equal(f.statuses.some(item=>item.id===b),false);
});

test('绑定长期不可读时有界结束观察并保留未知围栏',async()=>{
  const f=fencedFixture('stuck-deadline'),entered=deferred(),late=deferred(),read=f.store.read;let reads=0,unknown=0;
  f.store.read=async()=>{if(++reads>=3){entered.resolve();await late.promise;}return read();};
  f.monitor.observationWaitMs=10;f.monitor.observationDeadlineMs=20;
  f.monitor.sleep=()=>new Promise(resolve=>setTimeout(resolve,5));
  f.monitor.onExpiredObservationUnknown=(auth,binding)=>{unknown++;markLoginObservationUnknown(binding.profileId,auth.accountKey);};
  f.monitor.readShops=async()=>{throw Object.assign(new Error('synthetic'),{code:'401'});};
  const checking=f.monitor.check();await entered.promise;
  const result=await Promise.race([checking.then(()=>'unknown'),new Promise(resolve=>setTimeout(()=>resolve('hung'),200))]);
  assert.equal(result,'unknown');assert.equal(unknown,1);
  assert.equal(isInMemoryLoginPending(a,f.account.key,'one',f.token),true);
  late.resolve();await new Promise(resolve=>setImmediate(resolve));f.monitor.close();
});

test('失效探测的超时绑定读取迟到时，不覆盖随后已确认的新 Token',async()=>{
  const f=fencedFixture('stale-binding'),entered=deferred(),late=deferred(),read=f.store.read;let reads=0;
  f.store.read=async()=>{
    const captured=await read();
    if(++reads===3){entered.resolve();await late.promise;}
    return captured;
  };
  f.monitor.observationWaitMs=10;f.monitor.sleep=async()=>{};
  f.monitor.readShops=async()=>{throw Object.assign(new Error('synthetic'),{code:'401'});};
  const checking=f.monitor.check();await entered.promise;
  f.setSecret('different');const epoch=markExpiredLogin(a,f.account.key,'different',f.nextToken);
  await checking;
  assert.equal(f.observed.length,0);assert.equal(f.recoveries.length,0);
  assert.equal(loginObservationEpoch(a,f.account.key),epoch);assert.equal(f.monitor.secret,'different');
  late.resolve();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(f.monitor.secret,'different');assert.equal(loginObservationEpoch(a,f.account.key),epoch);
  clearExpiredLogin(a,f.account.key,'different',epoch,f.nextToken);f.monitor.close();
});

test('单次 403 判未知并要求 30 秒复探，连续两次 403 判失效走恢复',async()=>{
  const f=fixture(async()=>{throw Object.assign(new Error('forbidden'),{code:'403'});});
  let expired=0;
  f.monitor.vendorAuth=async()=>({accountKey:'account-a'});
  f.monitor.onExpired=()=>expired++;
  assert.equal(await f.monitor.check(),'busy');
  assert.equal(f.rows.get(a).status,'unknown');
  assert.equal(expired,0);
  await f.monitor.check();
  assert.equal(f.rows.get(a).status,'expired');
  assert.equal(expired,1);
});

test('403 之间夹一次成功读取则计数清零',async()=>{
  let fail=true;
  const f=fixture(async()=>{if(fail)throw Object.assign(new Error('forbidden'),{code:'403'});return [];});
  await f.monitor.check();
  assert.equal(f.rows.get(a).status,'unknown');
  fail=false;
  await f.monitor.check();
  assert.equal(f.rows.get(a).status,'valid');
  fail=true;
  await f.monitor.check();
  assert.equal(f.rows.get(a).status,'unknown');
});
