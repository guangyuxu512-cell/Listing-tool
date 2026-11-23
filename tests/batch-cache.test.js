import test from 'node:test';
import assert from 'node:assert/strict';
import {BatchCache} from '../src/batch-cache.js';

test('同一批次按店铺和类目复用数据，过期后重新读取',async()=>{
  let now=1000,calls=0;
  const cache=new BatchCache({ttl:60000,now:()=>now});
  const load=async()=>({value:++calls});
  const first=await cache.get(['properties','shop-1','cat-1'],load);
  first.value=999;
  assert.equal((await cache.get(['properties','shop-1','cat-1'],load)).value,1);
  assert.equal((await cache.get(['properties','shop-2','cat-1'],load)).value,2);
  assert.equal((await cache.get(['properties','shop-1','cat-2'],load)).value,3);
  now+=60000;
  assert.equal((await cache.get(['properties','shop-1','cat-1'],load)).value,4);
});

test('读取失败不缓存，不同任务互不共享缓存',async()=>{
  const a=new BatchCache(),b=new BatchCache();let calls=0;
  const load=async()=>{if(++calls===1)throw new Error('临时失败');return {calls};};
  await assert.rejects(a.get(['freight','1'],load),/临时失败/);
  assert.equal((await a.get(['freight','1'],load)).calls,2);
  assert.equal((await b.get(['freight','1'],load)).calls,3);
});

test('并发读取同一资料时只发一次请求',async()=>{
  const cache=new BatchCache();let calls=0,release;
  const wait=new Promise(resolve=>{release=resolve;});
  const load=async()=>{calls++;await wait;return {id:'one'};};
  const first=cache.get(['freight','1'],load),second=cache.get(['freight','1'],load);
  await Promise.resolve();release();
  assert.deepEqual(await first,{id:'one'});assert.deepEqual(await second,{id:'one'});assert.equal(calls,1);
});
