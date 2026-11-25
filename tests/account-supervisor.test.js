import test from 'node:test';
import assert from 'node:assert/strict';
import {AccountSupervisor,StoreSlots} from '../src/account-supervisor.js';

test('账号任务运行中可加入其他任务，并分别结束',async()=>{
  const finishes=new Map(),results=[];
  const account=new AccountSupervisor({makeManager:key=>({
    run:()=>new Promise(resolve=>finishes.set(key,resolve)),stop:()=>{}
  }),onResult:(key,job)=>results.push([key,job])});
  const a=account.start('a',{});await new Promise(resolve=>setImmediate(resolve));
  const b=account.start('b',{});await new Promise(resolve=>setImmediate(resolve));
  finishes.get('b')({store:'b'});assert.deepEqual(await b,{store:'b'});
  assert.equal(account.jobs.has('a'),true);assert.equal(account.jobs.has('b'),false);
  finishes.get('a')({store:'a'});await a;await account.waitForIdle();
  assert.deepEqual(results.map(row=>row[0]),['b','a']);
});

test('账号内所有任务共用店铺并发数量，等待取消不占位置',async()=>{
  const slots=new StoreSlots(1),first=await slots.acquire();
  const aborter=new AbortController();const waiting=slots.acquire(aborter.signal);
  const next=slots.acquire();aborter.abort();await assert.rejects(waiting,{code:'STOPPED'});
  let entered=false;next.then(()=>{entered=true;});await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(entered,false);first();const release=await next;assert.equal(entered,true);release();
});
