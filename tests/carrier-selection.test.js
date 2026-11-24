import test from 'node:test';
import assert from 'node:assert/strict';
import {PublishingCoordinator} from '../src/coordinator.js';
import {reservePreparedCarrier} from '../src/carrier-selection.js';
import {carrierKey} from '../src/pending.js';

const carriers=[{spu:'one',co:'1'},{spu:'two',co:'2'}];
const options=c=>({candidates:carriers,tryAcquire:(key,signal)=>c.tryAcquireCarrier(key,signal),
  acquire:(key,signal)=>c.acquireCarrier(key,signal),pick:()=>0});

test('同时从资料池取用时自动避开已占用资料',async()=>{
  const c=new PublishingCoordinator();
  const [a,b]=await Promise.all([reservePreparedCarrier(options(c)),reservePreparedCarrier(options(c))]);
  assert.notDeepEqual(a.carrier,b.carrier);
  assert.equal(c.tryAcquireCarrier(carrierKey(a.carrier)),null);
  a.release();b.release();assert.equal(c.carriers.size,0);
});

test('结果待确认的资料不能被随机抽取；全部待确认时暂缓',async()=>{
  const c=new PublishingCoordinator(),base=options(c),blocked=[carrierKey(carriers[0])];
  const selected=await reservePreparedCarrier({...base,blocked});
  assert.deepEqual(selected.carrier,carriers[1]);selected.release();
  await assert.rejects(reservePreparedCarrier({...base,blocked:carriers.map(carrierKey)}),{code:'CARRIER_WAITING'});
});

test('资料全部占用时等待释放，停止任务可以取消等待',async()=>{
  const c=new PublishingCoordinator(),a=c.tryAcquireCarrier(carrierKey(carriers[0])),b=c.tryAcquireCarrier(carrierKey(carriers[1]));
  const stop=new AbortController();
  const waiting=reservePreparedCarrier({...options(c),signal:stop.signal});
  stop.abort();await assert.rejects(waiting,{code:'STOPPED'});
  a();b();assert.equal(c.carriers.size,0);
});

test('5000 条候选只抽一次随机起点，并避开占用记录',async()=>{
  const candidates=Array.from({length:5000},(_,index)=>({spu:'source-'+index,co:'1'}));
  let randomCalls=0,attempts=0;
  const selected=await reservePreparedCarrier({candidates,pick:size=>{randomCalls++;assert.equal(size,5000);return 4999;},
    tryAcquire:async()=>{attempts++;return attempts===1?null:()=>{};}});
  assert.equal(randomCalls,1);assert.equal(attempts,2);assert.equal(selected.carrier.spu,'source-0');selected.release();
});
