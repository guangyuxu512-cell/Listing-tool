import test from 'node:test';
import assert from 'node:assert/strict';
import {RemoteCarrierLock} from '../src/remote-carrier-lock.js';

const profileId='a'.repeat(32),accountKey='b'.repeat(64),leaseId='c'.repeat(32);
function fixture(){
  const calls=[];
  const client={claimCarrier:async(_token,body)=>{calls.push(['claim',body]);return {acquired:true,leaseId};},
    touchCarrier:async(_token,body)=>{calls.push(['touch',body]);return {ok:true};},
    markCarrierWriting:async(_token,body)=>{calls.push(['writing',body]);return {ok:true};},
    releaseCarrier:async(_token,body)=>{calls.push(['release',body]);return {released:true};}};
  return {client,calls,lock:new RemoteCarrierLock({client,token:'test-token',profileId,accountKey})};
}

test('跨电脑协调只发送货源标识的摘要，写入前标记，确认后释放',async()=>{
  const f=fixture(),release=await f.lock.acquire('["商品编号","供应商"]');
  assert.equal(release.remoteLeaseId,leaseId);assert.match(f.calls[0][1].carrierHash,/^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(f.calls),/商品编号|供应商/);
  await release.beginWrite();await release();
  assert.deepEqual(f.calls.map(row=>row[0]),['claim','writing','release']);
  assert.equal(f.calls.at(-1)[1].confirmed,true);
});

test('写入结果未确认时不会释放，未开始写入则可以释放',async()=>{
  const f=fixture(),writing=await f.lock.acquire('first');
  await writing.beginWrite();await writing({hold:true});
  assert.deepEqual(f.calls.map(row=>row[0]),['claim','writing']);
  const unused=await f.lock.acquire('second');await unused({hold:true});
  assert.equal(f.calls.at(-1)[0],'release');assert.equal(f.calls.at(-1)[1].confirmed,false);
});

test('服务故障不会退回无协调的本地占用；繁忙时可以立即尝试其他资料',async()=>{
  const f=fixture();f.client.claimCarrier=async()=>{throw new Error('服务断线');};
  await assert.rejects(f.lock.acquire('key',{tryOnly:true}),/服务断线/);
  f.client.claimCarrier=async()=>({acquired:false});
  assert.equal(await f.lock.acquire('key',{tryOnly:true}),null);
});

test('恢复确认使用原占用编号，不能误释放后来创建的占用',async()=>{
  const f=fixture();await f.lock.releaseConfirmed(leaseId);
  assert.equal(f.calls[0][1].leaseId,leaseId);assert.equal(f.calls[0][1].confirmed,true);
  await assert.rejects(f.lock.releaseConfirmed('invalid'),/占用编号无效/);
});
