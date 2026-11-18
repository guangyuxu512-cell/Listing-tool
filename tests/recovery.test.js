import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {recoverPrevious} from '../src/recovery.js';
import {visibleJob} from '../src/pending.js';

function job(status='uncertain'){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'jst-recovery-test-'));
  fs.writeFileSync(path.join(directory,'publisher-job.json'),JSON.stringify({status:'stopped',accountKey:'account-a',tasks:[
    {shopId:'1',productId:'item1',progressId:'p1',status},{shopId:'1',productId:'item2',status:'queued'}]}));
  return directory;
}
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
