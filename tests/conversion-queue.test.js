import test from 'node:test';
import assert from 'node:assert/strict';
import {ConversionQueue} from '../src/conversion-queue.js';

const deferred=()=>{let resolve;const promise=new Promise(done=>{resolve=done;});return {promise,resolve};};

test('最多同时运行 4 个转换，排队任务可以独立取消',async()=>{
  const queue=new ConversionQueue(4),gates=Array.from({length:4},deferred);
  const active=gates.map((gate,index)=>queue.run(async()=>{await gate.promise;return index;}));
  assert.equal(queue.active,4);
  let entered=false;
  const next=queue.run(async()=>{entered=true;return 'next';});
  const stop=new AbortController(),cancelled=queue.run(async()=>{throw new Error('不应开始');},stop.signal);
  stop.abort();await assert.rejects(cancelled,{code:'STOPPED'});assert.equal(entered,false);
  gates[0].resolve();assert.equal(await next,'next');assert.equal(entered,true);
  for(const gate of gates.slice(1))gate.resolve();
  assert.deepEqual(await Promise.all(active),[0,1,2,3]);
  assert.equal(queue.active,0);
});

test('转换已经开始后停止，不提前释放仍在运行的进程槽位',async()=>{
  const queue=new ConversionQueue(1),gate=deferred(),controller=new AbortController();
  const first=queue.run(async()=>{await gate.promise;return 'done';},controller.signal);
  assert.equal(queue.active,1);controller.abort();
  let entered=false;const next=queue.run(()=>{entered=true;});
  await Promise.resolve();assert.equal(entered,false);assert.equal(queue.active,1);
  gate.resolve();assert.equal(await first,'done');await next;
  assert.equal(entered,true);assert.equal(queue.active,0);
});
