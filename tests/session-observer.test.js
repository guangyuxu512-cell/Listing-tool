import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {SessionObserver,sessionObservation} from '../src/session-observer.js';
import {WatchdogWindows} from '../src/watchdog-windows.js';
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

test('only a successful authenticated read reports a window valid', async () => {
  const f=fixture(); await f.monitor.check();
  assert.equal(f.rows.get(a).status,'valid');
  assert.equal(f.rows.get(a).observedAt,'2026-12-06T00:00:00.000Z');
  assert.equal(JSON.stringify([...f.rows]).includes('not-persisted'),false);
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
