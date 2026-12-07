import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {identity} from '../src/live-fetch.js';
import {createLoginWriteGate} from '../src/login-write-gate.js';
import {createVendorFetcher} from '../src/vendor-transport.js';
import {createVendorPacer} from '../src/vendor-pacer.js';
import {createVendorAuth} from '../src/vendor-auth.js';
import {VendorApi} from '../src/vendor-api.js';
import {clearExpiredLogin,loginObservationEpoch,markExpiredLogin} from '../src/login-recovery.js';
import {SessionObserver} from '../src/session-observer.js';

const profile='a'.repeat(32),otherProfile='b'.repeat(32);
const jwt=(uid,exp)=>'x.'+Buffer.from(JSON.stringify({uid,coId:'company',exp})).toString('base64url')+'.x';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const wait=ms=>delay(ms);
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
function memory(initial){
  let value=structuredClone(initial),tail=Promise.resolve(),pending=0;
  return {read:async()=>{await tail;return structuredClone(value);},
    readCurrent:()=>{if(pending)throw new Error('write pending');return structuredClone(value);},
    update:fn=>{pending++;const next=tail.then(()=>{try{const draft=structuredClone(value);fn(draft);value=draft;}finally{pending--;}});
      tail=next.catch(()=>{});return next;},
    encrypt:value=>Buffer.from(String(value)).toString('base64'),decrypt:value=>Buffer.from(value,'base64').toString()};
}
function setup(id=profile,uid='user',pending=true){
  const exp=Math.floor(Date.now()/1000)+3600,old=jwt(uid,exp),next=jwt(uid,exp+1800),accountKey=identity(old).key;
  const secret=Buffer.from(JSON.stringify({token:old,gwfp:'old'})).toString('base64');
  const store=memory({vendor:{profileId:id,secret}}),credentials=memory({autoLogin:{[id]:{accountKey,
    pendingLoginVerification:pending,unconfirmedRetryUsed:false,unconfirmedChallengeCleared:false}}});
  let probes=0;
  const gate=createLoginWriteGate({store,credentialsStore:credentials,requestProbe:()=>{probes++;},
    sleep:(_ms,_value,options)=>delay(5,undefined,options)});
  return {id,old,next,accountKey,store,credentials,gate,probes:()=>probes};
}

test('登录待确认只等待对应窗口，取消和账号变化不会发请求',async()=>{
  const a=setup(),b=setup(otherProfile,'other',false),controller=new AbortController();
  const args={profileId:a.id,accountKey:a.accountKey};let ready=false;
  const blocked=a.gate(args).then(()=>{ready=true;});
  await b.gate({profileId:b.id,accountKey:b.accountKey});await wait(20);
  assert.equal(ready,false);assert.ok(a.probes()>0);
  const cancelled=a.gate({...args,signal:controller.signal});controller.abort();
  await assert.rejects(cancelled,error=>error.code==='STOPPED'&&error.beforeRequest===true);
  await a.credentials.update(s=>{s.autoLogin[a.id].pendingLoginVerification=false;});
  await blocked;assert.equal(ready,true);
  await a.credentials.update(s=>{s.autoLogin[a.id].pendingLoginVerification=true;});
  const changed=a.gate(args);
  await a.store.update(s=>{s.vendor.profileId=otherProfile;});
  await assert.rejects(changed,error=>error.code==='AUTH'&&error.beforeRequest===true);
});

test('401 恢复后查询可用，但真正上架写入等待验证清除，其他窗口独立',async()=>{
  const a=setup(profile,'user',false),b=setup(otherProfile,'other',false);let reads=0,writesA=0,writesB=0;
  let current;
  const pacer=createVendorPacer({minGap:0,concurrency:4});
  const transport=await createVendorFetcher({store:a.store,vendorPacer:pacer,bitService:async()=>({}),waitForWrite:a.gate,
    currentLogin:()=>current,recoverLogin:async()=>{
      await a.credentials.update(s=>{s.autoLogin[a.id].pendingLoginVerification=true;});
      current={token:a.next,gwfp:'new',accountKey:a.accountKey};
      await a.store.update(s=>{s.vendor.secret=a.store.encrypt(JSON.stringify(current));});return current;
    },fetchDirect:async(url)=>{
      const path=new URL(url).pathname;
      if(path.includes('queryProductUpdateRule')&&++reads===1)return new Response('',{status:401});
      if(path.includes('singleShelvesDouDian'))writesA++;
      return Response.json({success:true,data:{ok:true}});
    }})({token:a.old,gwfp:'old',accountKey:a.accountKey});
  const api=new VendorApi({token:a.old,gwfp:'old',accountKey:a.accountKey},transport.fetcher);
  assert.deepEqual(await api.productRule('1','2'),{ok:true});assert.equal(reads,2);
  const queued=api.submit({});await wait(25);assert.equal(writesA,0);
  assert.deepEqual(await api.progress('progress','1'),{ok:true});
  const other=await createVendorFetcher({store:b.store,vendorPacer:createVendorPacer({minGap:0}),
    bitService:async()=>({}),waitForWrite:b.gate,fetchDirect:async()=>{writesB++;return Response.json({success:true,data:{ok:true}});}})
    ({token:b.old,gwfp:'old',accountKey:b.accountKey});
  await new VendorApi({token:b.old,gwfp:'old'},other.fetcher).submit({});assert.equal(writesB,1);
  const controller=new AbortController();
  const cancelled=api.request('/api/goods/supplier/shelves/singleShelvesDouDian',
    {method:'POST',body:{},write:true,signal:controller.signal});controller.abort();
  await assert.rejects(cancelled,error=>error.code==='STOPPED'&&error.beforeRequest===true);assert.equal(writesA,0);
  await a.credentials.update(s=>{s.autoLogin[a.id].pendingLoginVerification=false;});
  assert.deepEqual(await queued,{ok:true});assert.equal(writesA,1);
  transport.close();other.close();
});

test('待发送写入在最终同步检查时遇到新验证，必须等清除后才发送',async()=>{
  const f=setup(profile,'race',false);let writes=0,injected=false;
  const check=f.gate.checkNow;f.gate.checkNow=args=>{
    if(!injected){injected=true;void f.credentials.update(s=>{s.autoLogin[f.id].pendingLoginVerification=true;});}
    return check(args);
  };
  const transport=await createVendorFetcher({store:f.store,bitService:async()=>({}),waitForWrite:f.gate,
    vendorPacer:createVendorPacer({minGap:0}),fetchDirect:async()=>{writes++;return Response.json({success:true,data:{}});}})
    ({token:f.old,gwfp:'old',accountKey:f.accountKey});
  const task=new VendorApi({token:f.old,gwfp:'old'},transport.fetcher).submit({});
  for(let i=0;i<100&&!injected;i++)await tick();await wait(20);assert.equal(writes,0);
  await f.credentials.update(s=>{s.autoLogin[f.id].pendingLoginVerification=false;});
  await task;assert.equal(writes,1);transport.close();
});

test('获取可用会话等待验证完成后重读同账号新 Token',async()=>{
  const f=setup(),auth=createVendorAuth({store:f.store,waitForWrite:f.gate});
  const pending=auth({requireUsable:true});await wait(15);
  await f.store.update(s=>{s.vendor.secret=f.store.encrypt(JSON.stringify({token:f.next,gwfp:'new'}));});
  await f.credentials.update(s=>{s.autoLogin[f.id].pendingLoginVerification=false;});
  assert.equal((await pending).token,f.next);
});

test('已发出的写请求收到 401 只发一次并保持结果待确认',async()=>{
  const f=setup(profile,'write',false);let writes=0,recoveries=0;
  const transport=await createVendorFetcher({store:f.store,bitService:async()=>({}),waitForWrite:f.gate,
    vendorPacer:createVendorPacer({minGap:0}),recoverLogin:async()=>{recoveries++;return {accountKey:f.accountKey};},
    fetchDirect:async()=>{writes++;return new Response('',{status:401});}})
    ({token:f.old,gwfp:'old',accountKey:f.accountKey});
  await assert.rejects(new VendorApi({token:f.old,gwfp:'old'},transport.fetcher).submit({}),error=>error.uncertain===true);
  await tick();assert.equal(writes,1);assert.equal(recoveries,1);transport.close();
});

test('401 返回到恢复开始之间，同窗口其他店铺的写入也必须等待',async()=>{
  const f=setup(profile,'early-401',false),entered=deferred(),recovery=deferred();let reads=0,writes=0;
  const transport=await createVendorFetcher({store:f.store,bitService:async()=>({}),waitForWrite:f.gate,
    vendorPacer:createVendorPacer({minGap:0,concurrency:4}),recoverLogin:()=>{entered.resolve();return recovery.promise;},
    fetchDirect:async url=>{
      if(new URL(url).pathname.includes('singleShelvesDouDian')){writes++;return Response.json({success:true,data:{}});}
      return ++reads===1?new Response('',{status:401}):Response.json({success:true,data:{}});
    }})({token:f.old,gwfp:'old',accountKey:f.accountKey});
  const api=new VendorApi({token:f.old,gwfp:'old'},transport.fetcher),read=api.productRule('1','2');
  await entered.promise;const write=api.submit({});await wait(25);assert.equal(writes,0);
  recovery.resolve({token:f.old,gwfp:'old',accountKey:f.accountKey});await read;await wait(15);assert.equal(writes,0);
  clearExpiredLogin(f.id,f.accountKey,(await f.store.read()).vendor.secret,loginObservationEpoch(f.id,f.accountKey));
  await write;assert.equal(writes,1);transport.close();
});

test('迟到旧 Token 的 401 不暂停已经切换到的新会话',async()=>{
  const f=setup(profile,'late-401',false),started=deferred(),response=deferred();let writes=0,reads=0;
  const transport=await createVendorFetcher({store:f.store,bitService:async()=>({}),waitForWrite:f.gate,
    vendorPacer:createVendorPacer({minGap:0}),recoverLogin:async()=>({token:f.next,gwfp:'new',accountKey:f.accountKey}),
    fetchDirect:async url=>{
      if(new URL(url).pathname.includes('singleShelvesDouDian')){writes++;return Response.json({success:true,data:{}});}
      if(++reads===1){started.resolve();return response.promise;}
      return Response.json({success:true,data:{}});
    }})({token:f.old,gwfp:'old',accountKey:f.accountKey});
  const api=new VendorApi({token:f.old,gwfp:'old'},transport.fetcher),read=api.productRule('1','2');
  await started.promise;await f.store.update(s=>{s.vendor.secret=f.store.encrypt(JSON.stringify({token:f.next,gwfp:'new'}));});
  response.resolve(new Response('',{status:401}));
  // The replacement is authenticated by the retried read; an actual 401 for
  // that replacement is tested separately and must establish its own fence.
  await read;await api.submit({});assert.equal(writes,1);transport.close();
});

test('同一 Token 重新加密后收到真实 401，仍需阻止后续写入',async()=>{
  const f=setup(profile,'same-token',false),started=deferred(),response=deferred(),entered=deferred(),recovery=deferred();
  let reads=0,writes=0;
  const auth={token:f.old,gwfp:'old',accountKey:f.accountKey};
  const transport=await createVendorFetcher({store:f.store,bitService:async()=>({}),waitForWrite:f.gate,
    vendorPacer:createVendorPacer({minGap:0,concurrency:4}),recoverLogin:()=>{entered.resolve();return recovery.promise;},
    fetchDirect:async url=>{
      if(new URL(url).pathname.includes('singleShelvesDouDian')){writes++;return Response.json({success:true,data:{}});}
      if(++reads===1){started.resolve();return response.promise;}
      return Response.json({success:true,data:{}});
    }})(auth);
  const api=new VendorApi(auth,transport.fetcher),read=api.productRule('1','2');await started.promise;
  const oldSecret=(await f.store.read()).vendor.secret;
  const refresh=createVendorAuth({store:f.store,bitService:async()=>({ports:async()=>({[profile]:1234})}),
    openSession:async()=>({token:f.old,env:{gwfp:'old'},account:identity(f.old),close(){}})});
  await refresh({refresh:true});const newSecret=(await f.store.read()).vendor.secret;assert.notEqual(newSecret,oldSecret);
  response.resolve(new Response('',{status:401}));await entered.promise;
  const write=api.submit({});await wait(20);assert.equal(writes,0);
  recovery.resolve(auth);await read;await wait(15);assert.equal(writes,0);
  clearExpiredLogin(profile,f.accountKey,newSecret,loginObservationEpoch(profile,f.accountKey));
  await write;assert.equal(writes,1);transport.close();
});

test('较早的成功店铺观察不能清除随后发生的 401',async()=>{
  const f=setup(profile,'epoch',false),secret=(await f.store.read()).vendor.secret,entered=deferred(),read=deferred();
  const auth={token:f.old,accountKey:f.accountKey};markExpiredLogin(profile,f.accountKey,secret);
  const statuses=[],windows={register(){},remove(){},observe(_id,status){statuses.push(status);}};
  const observer=new SessionObserver({store:f.store,vendorAuth:async()=>auth,windows,
    readShops:async()=>{entered.resolve();await read.promise;},observationEpoch:loginObservationEpoch,
    onValidated:(value,binding,epoch)=>clearExpiredLogin(binding.profileId,value.accountKey,binding.secret,epoch),
    hasPendingVerification:()=>!f.gate.checkNow({profileId:profile,accountKey:f.accountKey})});
  const first=observer.check();await entered.promise;markExpiredLogin(profile,f.accountKey,secret);read.resolve();await first;
  assert.equal(f.gate.checkNow({profileId:profile,accountKey:f.accountKey}),false);
  observer.readShops=async()=>{};await observer.check();
  // A single later shop read does not prove that the login challenge cleared.
  assert.equal(f.gate.checkNow({profileId:profile,accountKey:f.accountKey}),false);
  clearExpiredLogin(profile,f.accountKey,secret,loginObservationEpoch(profile,f.accountKey));
  await observer.check();
  assert.equal(f.gate.checkNow({profileId:profile,accountKey:f.accountKey}),true);assert.equal(statuses.at(-1),'valid');
  observer.close();
});

test('响应体挂起只释放短暂观察预约，原请求继续等待或取消',async()=>{
  for(const mode of ['timeout','cancel']){
    const f=setup(profile,'slow-'+mode,false),started=deferred();let writes=0;
    const transport=await createVendorFetcher({store:f.store,bitService:async()=>({}),waitForWrite:f.gate,
      vendorPacer:createVendorPacer({minGap:0,concurrency:4}),responseCheckTimeoutMs:30,onSessionStatus:()=>{},
      fetchDirect:async url=>{
        if(new URL(url).pathname.includes('singleShelvesDouDian')){writes++;return Response.json({success:true,data:{}});}
        started.resolve();return {status:200,ok:true,clone:()=>({json:()=>new Promise(()=>{})}),json:async()=>({success:true,data:{}})};
      }})({token:f.old,gwfp:'old',accountKey:f.accountKey});
    const api=new VendorApi({token:f.old,gwfp:'old'},transport.fetcher),controller=new AbortController();
    const read=api.request('/api/goods/goods/goGoodsDouyin/queryProductUpdateRule',{signal:controller.signal});
    await started.promise;const write=api.submit({});await wait(5);assert.equal(writes,0,mode);
    if(mode==='cancel')controller.abort();
    if(mode==='timeout'){await wait(40);await write;assert.equal(writes,1,mode);controller.abort();}
    await assert.rejects(read);await write;assert.equal(writes,1,mode);transport.close();
  }
});

test('50 家店等待同一窗口的验证，另一窗口继续，清除后各提交一次',async()=>{
  const a=setup(profile,'fifty',true),b=setup(otherProfile,'fifty-other',false),seen=new Set();let otherWrites=0;
  const transport=await createVendorFetcher({store:a.store,bitService:async()=>({}),waitForWrite:a.gate,
    vendorPacer:createVendorPacer({minGap:0,concurrency:4}),fetchDirect:async(_url,options)=>{
      const id=JSON.parse(options.body).shop;assert.equal(seen.has(id),false);seen.add(id);
      return Response.json({success:true,data:{}});
    }})({token:a.old,gwfp:'old',accountKey:a.accountKey});
  const api=new VendorApi({token:a.old,gwfp:'old'},transport.fetcher);
  const jobs=Array.from({length:50},(_,shop)=>api.submit({shop}));await wait(20);assert.equal(seen.size,0);
  const other=await createVendorFetcher({store:b.store,bitService:async()=>({}),waitForWrite:b.gate,
    vendorPacer:createVendorPacer({minGap:0}),fetchDirect:async()=>{otherWrites++;return Response.json({success:true,data:{}});}})
    ({token:b.old,gwfp:'old',accountKey:b.accountKey});
  await new VendorApi({token:b.old,gwfp:'old'},other.fetcher).submit({});assert.equal(otherWrites,1);
  await a.credentials.update(s=>{s.autoLogin[a.id].pendingLoginVerification=false;});
  await Promise.all(jobs);assert.equal(seen.size,50);transport.close();other.close();
});
