import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {ParallelStoreRunner} from '../src/parallel-store-runner.js';
import {PublisherProcess} from '../src/publisher-process.js';
import {PublishingCoordinator} from '../src/coordinator.js';
import {createVendorPacer} from '../src/vendor-pacer.js';

const script=fileURLToPath(new URL('./fixtures/publisher-parallel-fake-child.cjs',import.meta.url));
function prepared(count){
  const plan=Array.from({length:count},(_,i)=>({shop:{id:String(i+1),name:'店'+(i+1)},groupId:'group',freightId:'77',productIds:['product-'+(i+1)]}));
  return {saleType:1,plan,results:plan.map(target=>({shopId:target.shop.id,
    reports:[{id:target.productIds[0],title:'商品'+target.shop.id,issues:[]}]}))};
}
const timeout=ms=>new Promise((_,reject)=>{const timer=setTimeout(()=>reject(new Error('并发工作进程超时')),ms);timer.unref();});

test('协调器隔离 20 个模拟执行器的资料和结果，共享平台请求节奏',async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'parallel-stores-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const coordinator=new PublishingCoordinator(),seen=[];let ready,inFlight=0,maxInFlight=0;
  const allReady=new Promise(resolve=>{ready=resolve;});
  const raw=async()=>{inFlight++;maxInFlight=Math.max(maxInFlight,inFlight);await new Promise(resolve=>setTimeout(resolve,10));inFlight--;
    return {status:200,ok:true,json:async()=>({success:true})};};
  const runner=new ParallelStoreRunner({script,directory,workerFactory:options=>new PublisherProcess(options),
    acquireCarrier:(key,signal)=>coordinator.acquireCarrier(key,signal),
    tryAcquireCarrier:(key,signal)=>coordinator.tryAcquireCarrier(key,signal),
    vendorFetch:createVendorPacer({minGap:0}).wrap(raw),onProgress:value=>{seen.push(value);if(seen.length===20)ready();}});
  const running=runner.run({auth:{accountKey:'a'.repeat(64)},port:54321,prepared:prepared(20),wait:true});
  await Promise.race([allReady,timeout(15000)]);
  assert.equal(runner.workers.size,20);assert.equal(new Set(seen.map(row=>row.pid)).size,20);
  assert.ok(seen.every(row=>row.port===54321&&row.shared===true));
  assert.ok(maxInFlight>1&&maxInFlight<=4,`平台请求并发数 ${maxInFlight}`);
  for(const worker of runner.workers)worker.child.send({type:'go'});
  const job=await running;
  assert.equal(job.tasks.length,20);assert.ok(job.tasks.every(row=>row.status==='success'));
  for(const row of job.tasks){assert.equal(row.result.productId,'posted-'+row.shopId);assert.equal(row.carrier.spu,'spu-'+row.shopId);}
  assert.equal(coordinator.carriers.size,0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory,'publisher-job.json'),'utf8')).workerShops.length,20);
});

test('店铺执行器启动失败时仅该店等待，其他店继续',async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'parallel-start-failure-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  let stopped=0,started=0;
  const runner=new ParallelStoreRunner({directory,retryLimit:0,workerFactory:({directory:workerDirectory})=>{
    if(path.basename(workerDirectory)==='2')throw new Error('执行器启动失败');
    return {run:()=>{started++;return Promise.resolve({status:'finished',tasks:[]});},stop:()=>{stopped++;}};
  }});
  const result=await runner.run({auth:{accountKey:'a'.repeat(64)},prepared:prepared(3)});
  assert.equal(result.stopReason.kind,'worker');
  assert.equal(started,2);assert.equal(stopped,0);
  const job=JSON.parse(fs.readFileSync(path.join(directory,'publisher-job.json'),'utf8'));
  assert.equal(job.status,'stopped');assert.ok(job.tasks.every(task=>task.status==='queued'));
});

test('一家店进程中断不会把结果算到其他店，已提交的商品保持待确认',async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'parallel-stores-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const coordinator=new PublishingCoordinator();
  const runner=new ParallelStoreRunner({script,directory,workerFactory:options=>new PublisherProcess(options),
    acquireCarrier:(key,signal)=>coordinator.acquireCarrier(key,signal),
    tryAcquireCarrier:(key,signal)=>coordinator.tryAcquireCarrier(key,signal),
    vendorFetch:async()=>({status:200,ok:true,json:async()=>({success:true})})});
  const job=await runner.run({auth:{accountKey:'a'.repeat(64)},prepared:prepared(3),testCrashShop:'2'});
  assert.deepEqual(job.tasks.map(row=>row.status),['success','uncertain','success'],JSON.stringify(job.tasks));
  assert.equal(job.tasks[1].carrier.spu,'spu-2');
  assert.equal(job.tasks[0].result.productId,'posted-1');assert.equal(job.tasks[2].result.productId,'posted-3');
});

test('单店网络失败不停止其他店，未提交商品保留重试',async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'parallel-isolated-network-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  let stopped=0;
  const runner=new ParallelStoreRunner({directory,retryLimit:0,workerFactory:({directory:folder})=>({
    stop:()=>{stopped++;},run:async input=>{
      const target=input.prepared.plan[0],shop=target.shop.id,record={shopId:shop,shopName:target.shop.name,
        groupId:target.groupId,productId:target.productIds[0],status:shop==='1'?'queued':'success'};
      const job={accountKey:input.auth.accountKey,parentJobId:input.prepared.parentJobId,
        status:shop==='1'?'stopped':'finished',tasks:[record],
        ...(shop==='1'?{stopReason:{kind:'network',code:'VENDOR_NETWORK',message:'网络连接中断'}}:{})};
      fs.writeFileSync(path.join(folder,'publisher-job.json'),JSON.stringify(job));return job;
    }} )});
  const job=await runner.run({auth:{accountKey:'a'.repeat(64)},prepared:prepared(2)});
  assert.deepEqual(job.tasks.map(row=>row.status),['queued','success']);
  assert.equal(job.stopReason.kind,'network');assert.equal(stopped,0);
});

test('平台限频时停止其他店，但已发送的请求仍保留待确认',async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'parallel-stores-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const coordinator=new PublishingCoordinator();let limited=0,arrived=0,release;
  const bothInFlight=new Promise(resolve=>{release=resolve;});
  const runner=new ParallelStoreRunner({script,directory,retryLimit:0,workerFactory:options=>new PublisherProcess(options),
    acquireCarrier:(key,signal)=>coordinator.acquireCarrier(key,signal),
    tryAcquireCarrier:(key,signal)=>coordinator.tryAcquireCarrier(key,signal),onRateLimited:()=>limited++,
    vendorFetch:async()=>{if(++arrived===2)release();await bothInFlight;
      throw Object.assign(new Error('请求过于频繁'),{code:'VENDOR_PAUSE',rateLimited:true});}});
  let timer;
  const watchdog=new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('并发限频处理没有结束')),15000);});
  let job;try{job=await Promise.race([runner.run({auth:{accountKey:'a'.repeat(64)},prepared:prepared(2)}),watchdog]);}
  finally{clearTimeout(timer);}
  assert.equal(arrived,2,'两家店的请求应先同时发出');
  assert.equal(job.status,'stopped');assert.ok(limited>=1);
  assert.ok(job.tasks.some(row=>row.status==='uncertain'));
  assert.ok(job.tasks.every(row=>!['success','queued','submitting'].includes(row.status)));
});
