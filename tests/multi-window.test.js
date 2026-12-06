import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHmac} from 'node:crypto';
import {PublishingCoordinator} from '../src/coordinator.js';
import {accountJournal, carrierPendingElsewhere, carrierPendingInAccount, readAccountJobs, retryBackupJobs, JOB_FILENAME} from '../src/account-journal.js';
import {completionText, verificationFailureText, sendFeishuNotice, validFeishuWebhook} from '../src/feishu.js';

test('不同账号和店铺可并发，同账号、店铺和比特配置只能有一个任务', () => {
  const coordinator = new PublishingCoordinator();
  const acquire = (profileId, companyKey, ...shopIds) => coordinator.acquireBatch({profileId, companyKey, shopIds});
  const releaseA = acquire('a', 'companyA', '101');
  const releaseB = acquire('b', 'companyB', '202');
  assert.throws(() => acquire('c', 'companyA', '303'), /账号已有上架任务/);
  assert.throws(() => acquire('c', 'companyC', '202'), /店铺已在另一个窗口/);
  assert.throws(() => acquire('b', 'companyC', '303'), /比特窗口已有上架任务/);
  releaseA();
  const newBatch = acquire('c', 'companyA', '101');
  releaseA();
  assert.throws(() => acquire('d', 'companyD', '101'), {code:'BATCH_BUSY'});
  newBatch();releaseB();
});

test('同一聚水潭公司下不同账号和店铺可独立运行',()=>{
  const c=new PublishingCoordinator();
  const a=c.acquireBatch({profileId:'a',companyKey:'same',accountKey:'user-a',shopIds:['1']});
  const b=c.acquireBatch({profileId:'b',companyKey:'same',accountKey:'user-b',shopIds:['2']});
  assert.throws(()=>c.acquireBatch({profileId:'c',companyKey:'same',accountKey:'user-a',shopIds:['3']}),/已有上架任务/);
  a();b();
});

test('同一账号任务可增加其他店铺，已结束的店铺可独立继续',()=>{
  const c=new PublishingCoordinator();
  const batch=c.acquireBatch({profileId:'a',accountKey:'user-a',shopIds:['1','2']});
  const extra=c.acquireShops(['3']);
  assert.throws(()=>c.acquireShops(['2']),{code:'BATCH_BUSY'});
  batch.shop('1');const next=c.acquireShops(['1']);
  batch();assert.throws(()=>c.acquireShops(['1']),{code:'BATCH_BUSY'});
  assert.deepEqual(c.busyShops().sort(),['1','3']);next();extra();
  assert.deepEqual(c.busyShops(),[]);
});

test('一个比特窗口领取任务时不计入其他窗口的店铺数量',()=>{
  const c=new PublishingCoordinator();
  const a=c.acquireBatch({profileId:'a',accountKey:'user-a',shopIds:['1']});
  const b=c.acquireBatch({profileId:'b',accountKey:'user-b',shopIds:['2']});
  assert.deepEqual(c.busyShops('a'),['1']);assert.deepEqual(c.busyShops('b'),['2']);
  a();b();
});

test('验证失败通知带对应比特窗口',()=>{
  assert.match(verificationFailureText('14 号 · 店甲'),/14 号 · 店甲[\s\S]*仍需要安全验证/);
  assert.match(verificationFailureText('14 号 · 店甲','unconfirmed'),/尚未确认[\s\S]*保留页面/);
});

test('共用货源的写入排队，停止某个窗口可取消其等待', async () => {
  const coordinator = new PublishingCoordinator();
  const release = await coordinator.acquireCarrier('共享商品');
  const another = await coordinator.acquireCarrier('不同商品');
  another();
  const controller = new AbortController();
  const blocked = coordinator.acquireCarrier('共享商品',controller.signal);
  const rejected = assert.rejects(blocked,{code:'STOPPED'});
  controller.abort();
  await rejected;
  let entered=false;
  const next=coordinator.acquireCarrier('共享商品').then(value=>{entered=true;return value;});
  await Promise.resolve();assert.equal(entered,false);
  release();
  (await next)();
});

test('迁移旧记录时按账号复制，另一个账号的待确认货源会继续锁住', () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'jst-account-test-'));
  const owner='a'.repeat(64), other='b'.repeat(64), third='c'.repeat(64);
  const item={productId:'test-a',status:'uncertain',carrier:{spu:'shared',co:'1'}};
  const legacy={status:'stopped',accountKey:owner,tasks:[item],pendingTasks:[{...item,accountKey:other,productId:'test-b'}]};
  fs.writeFileSync(path.join(dir,JOB_FILENAME),JSON.stringify(legacy));
  const key='["shared","1"]';
  assert.equal(carrierPendingElsewhere(dir,third,key),true);
  const accountA=accountJournal(dir,owner), accountB=accountJournal(dir,other);
  const read=folder=>JSON.parse(fs.readFileSync(path.join(folder,JOB_FILENAME),'utf8'));
  assert.deepEqual(read(accountA).tasks,[item]);
  assert.equal(read(accountA).pendingTasks.length,0);
  assert.equal(read(accountB).pendingTasks[0].productId,'test-b');
  assert.deepEqual(read(accountB).tasks,[]);
  assert.deepEqual(read(dir),legacy);
  assert.equal(carrierPendingElsewhere(dir,owner,key),true);
  fs.writeFileSync(path.join(accountB,JOB_FILENAME),JSON.stringify({...read(accountB),pendingTasks:[]}));
  assert.equal(carrierPendingElsewhere(dir,owner,key),false);
});

test('无账号归属的旧成功或待确认记录不会被填成当前账号',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'listing-legacy-owner-'));
  const account='a'.repeat(64),source=path.join(dir,JOB_FILENAME),
    destination=path.join(dir,'account-jobs',account,JOB_FILENAME);
  fs.mkdirSync(path.dirname(destination),{recursive:true});
  const legacy={id:'same-job',status:'finished',tasks:[{shopId:'1',productId:'12345678',status:'success'}]};
  const copied={...legacy,accountKey:account};
  fs.writeFileSync(source,JSON.stringify(legacy));fs.writeFileSync(destination,JSON.stringify(copied));
  const before=fs.readFileSync(destination,'utf8');
  assert.throws(()=>accountJournal(dir,account,account),/账号归属无法确认/);
  assert.equal(fs.readFileSync(source,'utf8'),JSON.stringify(legacy));
  assert.equal(fs.readFileSync(destination,'utf8'),before,'已存在的推断副本也不能当作可信账号记录');
  legacy.tasks[0].status='uncertain';fs.writeFileSync(source,JSON.stringify(legacy));
  assert.throws(()=>accountJournal(dir,account,account),/账号归属无法确认/);
});

test('无父账号的旧记录只有逐行明确账号时才能按行迁移',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'listing-legacy-per-row-'));
  const a='a'.repeat(64),b='b'.repeat(64);
  const legacy={status:'finished',tasks:[{accountKey:a,shopId:'1',productId:'12345678',status:'success'},
    {accountKey:b,shopId:'2',productId:'87654321',status:'success'}]};
  fs.writeFileSync(path.join(dir,JOB_FILENAME),JSON.stringify(legacy));
  const one=JSON.parse(fs.readFileSync(path.join(accountJournal(dir,a),JOB_FILENAME),'utf8'));
  const two=JSON.parse(fs.readFileSync(path.join(accountJournal(dir,b),JOB_FILENAME),'utf8'));
  assert.deepEqual(one.tasks.map(row=>row.productId),['12345678']);
  assert.deepEqual(two.tasks.map(row=>row.productId),['87654321']);
  assert.equal(fs.readFileSync(path.join(dir,JOB_FILENAME),'utf8'),JSON.stringify(legacy));
});

test('旧任务的父账号与当前或已完成行冲突时不迁移或漏掉货源锁',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'listing-legacy-conflict-'));
  const a='a'.repeat(64),b='b'.repeat(64),source=path.join(dir,JOB_FILENAME);
  const conflicting={accountKey:b,shopId:'1',productId:'12345678',status:'uncertain',carrier:{spu:'x',co:'1'}};
  const legacy={accountKey:a,status:'finished',tasks:[conflicting]};
  fs.writeFileSync(source,JSON.stringify(legacy));
  assert.throws(()=>accountJournal(dir,a,a),/账号归属无法确认/);
  assert.throws(()=>carrierPendingElsewhere(dir,a,'["x","1"]',a),/账号归属无法确认/);
  legacy.tasks=[];legacy.completedTasks=[conflicting];fs.writeFileSync(source,JSON.stringify(legacy));
  assert.throws(()=>accountJournal(dir,a,a),/账号归属无法确认/);
  assert.equal(fs.readFileSync(source,'utf8'),JSON.stringify(legacy));
});

test('只导入明确属于当前账号的已备份重试记录',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'jst-backup-test-'));
  const owner='a'.repeat(64),other='b'.repeat(64);
  const account=path.join(dir,'account-jobs',owner),backups=path.join(dir,'backups');
  fs.mkdirSync(account,{recursive:true});fs.mkdirSync(backups,{recursive:true});
  fs.writeFileSync(path.join(backups,'publisher-job-before-retry-20261120-160000.json'),JSON.stringify({
    accountKey:owner,tasks:[{shopId:'1',productId:'kept',status:'success'}]}));
  fs.writeFileSync(path.join(backups,'publisher-job-before-retry-20261120-170000.json'),JSON.stringify({
    accountKey:other,tasks:[{shopId:'1',productId:'not-owned',status:'success'}]}));
  fs.writeFileSync(path.join(backups,'unrelated.json'),'not a job');
  const jobs=retryBackupJobs(account,owner);
  assert.equal(jobs.length,1);assert.equal(jobs[0].tasks[0].productId,'kept');
  assert.deepEqual(retryBackupJobs(account,other),[]);
});

test('独立任务记录也参与历史与待确认货源检查',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'jst-remote-journal-'));
  const owner='a'.repeat(64),other='b'.repeat(64),root=accountJournal(dir,owner),taskDir=path.join(root,'remote-jobs','c'.repeat(32));
  fs.mkdirSync(taskDir,{recursive:true});
  const job={accountKey:owner,tasks:[{shopId:'1',productId:'12345678',status:'uncertain',carrier:{spu:'shared',co:'88'}}]};
  fs.writeFileSync(path.join(taskDir,JOB_FILENAME),JSON.stringify(job));
  assert.equal(readAccountJobs(root,owner).length,1);
  assert.equal(carrierPendingInAccount(root,'["shared","88"]'),true);
  assert.equal(carrierPendingElsewhere(dir,other,'["shared","88"]'),true);
  job.tasks[0].status='success';fs.writeFileSync(path.join(taskDir,JOB_FILENAME),JSON.stringify(job));
  assert.equal(carrierPendingInAccount(root,'["shared","88"]'),false);
  fs.rmSync(dir,{recursive:true,force:true});
});

test('飞书通知只带本批次的汇总，签名和发送失败可在本地验证', async () => {
  const webhook='https://open.feishu.cn/open-apis/bot/v2/hook/dummy-local';
  const job={status:'stopped',saleType:1,tasks:[
    {shopId:'a',shopName:'测试店',status:'success',message:'内部响应忽略',productId:'sku-not-to-send'},
    {shopId:'a',shopName:'测试店',status:'uncertain'},
    {shopId:'b',shopName:'另一个店',status:'queued'}],pendingTasks:[{shopId:'old',status:'uncertain'}]};
  const text=completionText(job,'15 号');
  assert.match(text,/15 号 · 放入草稿箱/);
  assert.match(text,/共 3 件 · 已提交 1 · 失败 0 · 待确认 1 · 暂缓 0 · 未执行 1/);
  assert.doesNotMatch(text,/sku-not-to-send|内部响应忽略|old/);
  const signingSecret='local-only';
  let calls=0;
  await sendFeishuNotice({webhook,signingSecret,text,now:()=>1700000000000,fetcher:async(url,request)=>{
    calls++;
    assert.equal(url,webhook);assert.equal(request.redirect,'error');
    const body=JSON.parse(request.body);
    assert.equal(body.timestamp,'1700000000');
    assert.equal(body.sign,createHmac('sha256','1700000000\nlocal-only').digest('base64'));
    assert.deepEqual(body.content,{text});
    return {ok:true,json:async()=>({code:0})};
  }});
  assert.equal(calls,1);
  assert.throws(()=>validFeishuWebhook('https://open.feishu.cn.example.test/open-apis/bot/v2/hook/dummy-local'),/Webhook/);
  await assert.rejects(sendFeishuNotice({webhook,text,fetcher:async()=>({ok:true,json:async()=>({code:19021})})}),/19021/);
});
