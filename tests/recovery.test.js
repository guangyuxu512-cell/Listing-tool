import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {recoverPrevious,releaseResolvedCarrierLeases} from '../src/recovery.js';
import {visibleJob} from '../src/pending.js';

function job(status='uncertain'){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'jst-recovery-test-'));
  fs.writeFileSync(path.join(directory,'publisher-job.json'),JSON.stringify({status:'stopped',accountKey:'account-a',tasks:[
    {shopId:'1',productId:'item1',progressId:'p1',status},{shopId:'1',productId:'item2',status:'queued'}]}));
  return directory;
}
test('旧任务单件释放断线不阻塞后续任务，持久证据隔离到原商品，仅核原资料',async()=>{
  const directory=job(),file=path.join(directory,'publisher-job.json');
  const data=JSON.parse(fs.readFileSync(file,'utf8'));
  data.tasks[0].carrierLeaseId='unknown';data.tasks[1].carrierLeaseId='reserved';
  data.tasks.push({status:'queued',carrierLeaseId:'other',accountKey:'account-b'},
    {status:'queued',carrierLeaseId:'written',receiptSubmittedAt:'2026-12-13T03:00:00Z'});
  const calls=[],lock={releaseLease:async(id,confirmed)=>{
    calls.push([id,confirmed]);if(calls.length===1)throw new Error('断线');
  }};
  await releaseResolvedCarrierLeases({directory,job:data,accountKey:'account-a',lock});
  const saved=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.equal(saved.tasks[1].status,'deferred');assert.equal(saved.tasks[1].carrierLeaseId,'reserved');
  await releaseResolvedCarrierLeases({directory,job:saved,accountKey:'account-a',lock});
  assert.deepEqual(calls,[['reserved',false],['reserved',false]]);
  assert.equal(saved.tasks[1].carrierLeaseId,undefined);assert.equal(saved.tasks[1].status,'deferred');
  assert.equal(saved.tasks[0].carrierLeaseId,'unknown');assert.equal(saved.tasks[2].carrierLeaseId,'other');
});

test('恢复上次超时但实际已发布的商品，保留未执行的商品',async()=>{
  const directory=job();
  const recovered=await recoverPrevious({directory,accountKey:'account-a',api:{progress:async()=>({progressInfo:[
    {isEnd:true,successInfo:{productId:'online-id'}}]})}});
  assert.deepEqual(recovered.tasks.map(x=>x.status),['success','queued']);
  assert.equal(recovered.tasks[0].recoveredFromUnknown,true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory,'publisher-job.json'))).tasks[0].result.productId,'online-id');
  const second=await recoverPrevious({directory,accountKey:'account-a',api:{progress:async()=>{throw new Error('must not repeat');}}});
  assert.equal(second.tasks[0].recoveredFromUnknown,true);
});
test('恢复平台的异常信息，不把未执行项当成失败',async()=>{
  const recovered=await recoverPrevious({directory:job(),accountKey:'account-a',api:{progress:async()=>({progressInfo:[
    {exceptionStatus:true,isEnd:false,errorMsg:'图片不合格'}]})}});
  assert.deepEqual(recovered.tasks.map(x=>x.status),['failed','queued']);assert.match(recovered.tasks[0].message,/图片不合格/);
});
test('账号不同时不查询也不改写另一账号的记录',async()=>{
  const directory=job();let calls=0;
  const result=await recoverPrevious({directory,accountKey:'account-b',api:{progress:async()=>{calls++;}}});
  assert.equal(visibleJob(result,'account-b'),null);assert.equal(calls,0);
});
test('进度接口没有记录时清楚展示原因，保留待确认状态',async()=>{
  const result=await recoverPrevious({directory:job(),accountKey:'account-a',api:{progress:async()=>({progressInfo:[]})}});
  assert.equal(result.tasks[0].status,'uncertain');assert.match(result.tasks[0].message,/未返回.*进度记录/);
});
test('查询失败时显示原因，但不泄露令牌',async()=>{
  const result=await recoverPrevious({directory:job(),accountKey:'account-a',api:{progress:async()=>{
    throw new Error('登录失效 Bearer secret-value');
  }}});
  assert.match(result.tasks[0].message,/登录失效/);assert.doesNotMatch(result.tasks[0].message,/secret-value/);
});
test('进度仍显示处理中时，用铺货日志恢复真实失败原因',async()=>{
  const recovered=await recoverPrevious({directory:job(),accountKey:'account-a',api:{progress:async()=>({progressInfo:[
    {isEnd:false,picMsg:'正在发布商品，请稍后'}]}),batchResult:async(id,shop)=>{
      assert.equal(id,'p1');assert.equal(shop,'1');return {state:'failed',message:'上架失败：请选择尺码模板'};
    }}});
  assert.equal(recovered.tasks[0].status,'failed');assert.match(recovered.tasks[0].message,/尺码模板/);
});

test('恢复时只释放已经确认结果的原占用，未确认记录继续保留',async()=>{
  const directory=job(),file=path.join(directory,'publisher-job.json');
  const data=JSON.parse(fs.readFileSync(file,'utf8'));
  data.tasks=[{shopId:'1',productId:'done',status:'success',carrierLeaseId:'lease-done'},
    {shopId:'1',productId:'waiting',status:'uncertain',carrierLeaseId:'lease-waiting'}];
  fs.writeFileSync(file,JSON.stringify(data));const released=[];
  await releaseResolvedCarrierLeases({directory,job:data,accountKey:'account-a',lock:{releaseLease:async (id,confirmed)=>{
    assert.equal(confirmed,true);released.push(id);
  }}});
  assert.deepEqual(released,['lease-done']);
  const saved=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.equal(saved.tasks[0].carrierLeaseId,undefined);assert.equal(saved.tasks[1].carrierLeaseId,'lease-waiting');
});

test('协调服务断线时保留占用编号，不覆盖可恢复记录',async()=>{
  const directory=job(),file=path.join(directory,'publisher-job.json');
  const data=JSON.parse(fs.readFileSync(file,'utf8'));data.tasks[0].status='success';data.tasks[0].carrierLeaseId='lease-done';
  fs.writeFileSync(file,JSON.stringify(data));
  await assert.rejects(releaseResolvedCarrierLeases({directory,job:data,accountKey:'account-a',
    lock:{releaseLease:async()=>{throw new Error('断线');}}}),/断线/);
  assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).tasks[0].carrierLeaseId,'lease-done');
});

test('主进程中断时合并各店独立记录，已确认结果不会被旧记录覆盖',async()=>{
  const directory=job(),file=path.join(directory,'publisher-job.json'),data=JSON.parse(fs.readFileSync(file,'utf8'));
  data.id='12345678-1234-1234-1234-123456789012';data.status='running';data.workerShops=['1','2'];
  data.tasks=[{shopId:'1',productId:'item1',status:'queued'},{shopId:'2',productId:'item2',status:'queued'}];
  fs.writeFileSync(file,JSON.stringify(data));
  for(const [shopId,status] of [['1','watching'],['2','success']]){
    const folder=path.join(directory,'store-workers',data.id,shopId);fs.mkdirSync(folder,{recursive:true});
    fs.writeFileSync(path.join(folder,'publisher-job.json'),JSON.stringify({parentJobId:data.id,accountKey:'account-a',
      tasks:[{shopId,productId:shopId==='1'?'item1':'item2',status,progressId:'p-'+shopId}]}));
  }
  let checks=0;
  const api={progress:async()=>{checks++;return {progressInfo:[{isEnd:true,successInfo:{productId:'posted'}}]};}};
  const first=await recoverPrevious({directory,accountKey:'account-a',api});
  assert.equal(first.status,'stopped');assert.deepEqual(first.tasks.map(row=>row.status),['success','success']);assert.equal(checks,1);
  const second=await recoverPrevious({directory,accountKey:'account-a',api});
  assert.deepEqual(second.tasks.map(row=>row.status),['success','success']);assert.equal(checks,1);
});

test('店铺记录包含未知商品时停止恢复，避免跨店覆盖结果',async()=>{
  const directory=job(),file=path.join(directory,'publisher-job.json'),data=JSON.parse(fs.readFileSync(file,'utf8'));
  data.id='12345678-1234-1234-1234-123456789012';data.workerShops=['1'];fs.writeFileSync(file,JSON.stringify(data));
  const folder=path.join(directory,'store-workers',data.id,'1');fs.mkdirSync(folder,{recursive:true});
  fs.writeFileSync(path.join(folder,'publisher-job.json'),JSON.stringify({parentJobId:data.id,accountKey:'account-a',
    tasks:[{shopId:'2',productId:'other',status:'success'}]}));
  await assert.rejects(recoverPrevious({directory,accountKey:'account-a',api:{}}),/未知商品/);
});
