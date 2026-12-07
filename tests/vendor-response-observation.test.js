import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {identity} from '../src/live-fetch.js';
import {createLoginWriteGate} from '../src/login-write-gate.js';
import {createVendorFetcher} from '../src/vendor-transport.js';
import {createVendorPacer} from '../src/vendor-pacer.js';
import {clearExpiredLogin,loginObservationEpoch,markExpiredLogin} from '../src/login-recovery.js';
import {VendorApi} from '../src/vendor-api.js';

const profile='c'.repeat(32);
const token='x.'+Buffer.from(JSON.stringify({uid:'observation-test',coId:'company',exp:Math.floor(Date.now()/1000)+3600})).toString('base64url')+'.x';
const accountKey=identity(token).key,auth={token,gwfp:'g',accountKey};
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};
function fixture(){
  let state={vendor:{profileId:profile,secret:JSON.stringify(auth)}};
  const store={read:async()=>structuredClone(state),readCurrent:()=>structuredClone(state),decrypt:x=>x,encrypt:x=>x,
    update:async fn=>{const next=structuredClone(state);fn(next);state=next;}};
  const snapshot=()=>({autoLogin:{[profile]:{accountKey,pendingLoginVerification:false}}});
  const credentials={readCurrent:snapshot,read:async()=>snapshot()};
  const gate=createLoginWriteGate({store,credentialsStore:credentials,sleep:(_ms,_value,options)=>delay(5,undefined,options)});
  return {store,gate};
}
function slowJson(data,ms){
  return new Response(new ReadableStream({start(controller){setTimeout(()=>{
    controller.enqueue(new TextEncoder().encode(JSON.stringify(data)));controller.close();
  },ms);}}),{status:200,headers:{'content-type':'application/json'}});
}

test('已发送的上架成功响应超过 2 秒仍正常收回执，不重复提交',async()=>{
  const f=fixture();let writes=0;
  const transport=await createVendorFetcher({store:f.store,waitForWrite:f.gate,
    vendorPacer:createVendorPacer({minGap:0}),recoverLogin:async()=>auth,
    fetchDirect:async()=>{writes++;return slowJson({success:true,data:{progressId:'fixture'}},2200);}})(auth);
  const result=await new VendorApi(auth,transport.fetcher).submit({});
  assert.equal(result.progressId,'fixture');assert.equal(writes,1);transport.close();
});

test('慢响应不长期阻塞同窗口其他店铺，但迟到 1006 仍重新阻止写入',async()=>{
  const f=fixture(),recovery=deferred(),started=deferred();let writes=0;
  const transport=await createVendorFetcher({store:f.store,waitForWrite:f.gate,responseCheckTimeoutMs:20,
    vendorPacer:createVendorPacer({minGap:0,concurrency:4}),recoverLogin:()=>{started.resolve();return recovery.promise;},
    fetchDirect:async()=>{writes++;return writes===1?slowJson({success:false,code:1006},100):Response.json({success:true,data:{}});}})(auth);
  const api=new VendorApi(auth,transport.fetcher);
  const first=api.submit({shop:'1'}).catch(error=>error);
  await delay(35);await api.submit({shop:'2'});assert.equal(writes,2);
  await started.promise;const firstResult=await first;assert.equal(firstResult.uncertain,true);
  const third=api.submit({shop:'3'});await delay(30);assert.equal(writes,2);
  recovery.resolve(auth);await delay(10);
  clearExpiredLogin(profile,accountKey,JSON.stringify(auth),loginObservationEpoch(profile,accountKey));
  await third;assert.equal(writes,3);transport.close();
});

test('恢复后的只读重试成功时，随后写请求使用当前已认证的会话',async()=>{
  const f=fixture(),replacement='x.'+Buffer.from(JSON.stringify({uid:'observation-test',coId:'company',
    exp:Math.floor(Date.now()/1000)+7200})).toString('base64url')+'.x';
  const updated={...auth,token:replacement};let reads=0,writtenToken='';
  const transport=await createVendorFetcher({store:f.store,waitForWrite:f.gate,
    vendorPacer:createVendorPacer({minGap:0}),recoverLogin:async()=>{
      await f.store.update(s=>{s.vendor.secret=JSON.stringify(updated);});return updated;
    },fetchDirect:async(url,options)=>{
      if(new URL(url).pathname.includes('queryProductUpdateRule'))
        return ++reads===1?new Response('',{status:401}):Response.json({success:true,data:{}});
      writtenToken=options.headers.Authorization;return Response.json({success:true,data:{}});
    }})(auth);
  const api=new VendorApi(auth,transport.fetcher);await api.productRule('1','2');await api.submit({});
  assert.equal(reads,2);assert.equal(writtenToken,replacement);transport.close();
});

test('恢复后的只读重试仍失效时，只再启动一次恢复并等待，不重放写请求',async()=>{
  const f=fixture(),replacement='x.'+Buffer.from(JSON.stringify({uid:'observation-test',coId:'company',
    exp:Math.floor(Date.now()/1000)+7200})).toString('base64url')+'.x';
  const updated={...auth,token:replacement},pending=deferred(),entered=deferred();let reads=0,recoveries=0,writes=0;
  const transport=await createVendorFetcher({store:f.store,waitForWrite:f.gate,
    vendorPacer:createVendorPacer({minGap:0}),recoverLogin:async()=>{
      if(++recoveries===1){await f.store.update(s=>{s.vendor.secret=JSON.stringify(updated);});return updated;}
      entered.resolve();return pending.promise;
    },fetchDirect:async(url)=>{
      if(new URL(url).pathname.includes('queryProductUpdateRule')){reads++;return new Response('',{status:401});}
      writes++;return Response.json({success:true,data:{}});
    }})(auth);
  const api=new VendorApi(auth,transport.fetcher),read=api.productRule('1','2');
  await entered.promise;await assert.rejects(read,error=>error.code==='401');
  const write=api.submit({});await delay(25);assert.equal(writes,0);assert.equal(recoveries,2);assert.equal(reads,2);
  pending.resolve(updated);await delay(10);
  clearExpiredLogin(profile,accountKey,JSON.stringify(updated),loginObservationEpoch(profile,accountKey));
  await write;assert.equal(writes,1);transport.close();
});

test('失效后同一 Token 重新加密仍受保护，已认证的新 Token 不继承旧锁',async()=>{
  const f=fixture(),oldSecret=(await f.store.read()).vendor.secret;
  const epoch=markExpiredLogin(profile,accountKey,oldSecret,token);
  await f.store.update(s=>{s.vendor.secret=JSON.stringify({...auth,serialization:'different'});});
  assert.equal(f.gate.checkNow({profileId:profile,accountKey}),false);
  const replacement='x.'+Buffer.from(JSON.stringify({uid:'observation-test',coId:'company',
    exp:Math.floor(Date.now()/1000)+7200})).toString('base64url')+'.x';
  await f.store.update(s=>{s.vendor.secret=JSON.stringify({...auth,token:replacement});});
  assert.equal(f.gate.checkNow({profileId:profile,accountKey}),true);
  clearExpiredLogin(profile,accountKey,oldSecret,epoch,token);
});

test('401 碰到账号状态正在写入，等读到当前绑定后再恢复，不放过其他写入',async()=>{
  const f=fixture(),current=f.store.readCurrent,entered=deferred(),recovery=deferred();let failures=0,reads=0,writes=0;
  f.store.readCurrent=()=>{if(failures++===0)throw Error('write pending');return current();};
  const transport=await createVendorFetcher({store:f.store,waitForWrite:f.gate,
    vendorPacer:createVendorPacer({minGap:0,concurrency:4}),recoverLogin:()=>{entered.resolve();return recovery.promise;},
    fetchDirect:async url=>{
      if(new URL(url).pathname.includes('queryProductUpdateRule'))
        return ++reads===1?new Response('',{status:401}):Response.json({success:true,data:{}});
      writes++;return Response.json({success:true,data:{}});
    }})(auth);
  const api=new VendorApi(auth,transport.fetcher),read=api.productRule('1','2');
  await entered.promise;const write=api.submit({});await delay(25);assert.equal(writes,0);
  recovery.resolve(auth);await read;await delay(5);
  clearExpiredLogin(profile,accountKey,JSON.stringify(auth),loginObservationEpoch(profile,accountKey),token);
  await write;assert.equal(writes,1);transport.close();
});

test('401 绑定持续不可读且请求取消时，结果保留未知，不放行后续写入',async()=>{
  const f=fixture(),current=f.store.readCurrent,failed=deferred(),controller=new AbortController();
  f.store.readCurrent=()=>{failed.resolve();throw Error('write pending');};
  const transport=await createVendorFetcher({store:f.store,waitForWrite:f.gate,
    vendorPacer:createVendorPacer({minGap:0}),recoverLogin:async()=>auth,
    fetchDirect:async()=>new Response('',{status:401})})(auth);
  const api=new VendorApi(auth,transport.fetcher);
  const read=api.request('/api/goods/goods/goGoodsDouyin/queryProductUpdateRule',{signal:controller.signal});
  await failed.promise;controller.abort();await assert.rejects(read);f.store.readCurrent=current;
  assert.equal(f.gate.checkNow({profileId:profile,accountKey}),false);transport.close();
});

test('401 后状态读取本身卡住时，取消仍能结束并保留未知围栏',async()=>{
  const id='d'.repeat(32),f=fixture(),started=deferred(),controller=new AbortController();
  await f.store.update(s=>{s.vendor.profileId=id;});
  const originalRead=f.store.read;
  const transport=await createVendorFetcher({store:f.store,vendorPacer:createVendorPacer({minGap:0}),
    recoverLogin:async()=>auth,fetchDirect:async()=>{
      f.store.read=()=>new Promise(()=>{});started.resolve();return new Response('',{status:401});
    }})(auth);
  const api=new VendorApi(auth,transport.fetcher);
  const read=api.request('/api/goods/goods/goGoodsDouyin/queryProductUpdateRule',{signal:controller.signal});
  await started.promise;await delay(5);controller.abort();
  await Promise.race([assert.rejects(read),delay(1000).then(()=>{throw Error('请求未响应取消');})]);
  f.store.read=originalRead;
  const credentials={read:async()=>({}),readCurrent:()=>({})};
  const gate=createLoginWriteGate({store:f.store,credentialsStore:credentials});
  assert.equal(gate.checkNow({profileId:id,accountKey}),false);transport.close();
});
