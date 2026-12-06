import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {FeedbackDelivery} from '../src/feedback-delivery.js';
import {FeedbackOutbox} from '../src/listing-feedback.js';
import {quarantineFeedback} from '../src/feedback-quarantine.js';
import {ReceiptDelivery} from '../src/receipt-delivery.js';
import {stageJournalReceipts} from '../src/listing-receipts.js';
import {accountJournal} from '../src/account-journal.js';
import {WatchdogActivity} from '../src/watchdog-activity.js';
import {hasUnresolvedWork,unresolvedJob} from '../src/watchdog-recovery-scan.js';

// Retained for Dot review under the task's temporary-test prefix.
const root=()=>fs.mkdtempSync(path.join(os.tmpdir(),'listing-watchdog-feedback-'));
const account='a'.repeat(64),base='https://library.example';
const feedbackName='feedback-'+createHash('sha256').update(base).digest('hex').slice(0,16);
const report={productId:'manual:12345678',shopId:'101',stage:'check',observedAt:'2026-12-06T00:00:00Z'};
const sender=()=>({messages:[],isDestroyed:()=>false,send(_channel,value){this.messages.push(value);}});

test('真实终态回执只保存阶段号，仍扫描未送达文件',()=>{
  const dir=root(),accountDir=path.join(dir,'account-jobs',account);
  fs.mkdirSync(accountDir,{recursive:true});
  fs.writeFileSync(path.join(dir,'publisher-state.json'),JSON.stringify({version:1,vendor:{}}));
  const job={id:'12345678-1234-1234-1234-123456789abc',accountKey:account,status:'finished',saleType:0,
    receiptScope:{libraryBase:base,source:'desktop'},tasks:[{status:'success',shopId:'101',
      productId:'manual:12345678',receiptSubmittedAt:'2026-12-06T00:00:00Z',progressId:'progress-1',
      result:{productId:'3800000000000000001'}}]};
  stageJournalReceipts(path.join(accountDir,'publisher-job.json'),job);
  assert.deepEqual(job.tasks[0].receipt,{staged:2});
  assert.equal(unresolvedJob(job),false,'最终回执的合法结构不能误报');
  fs.writeFileSync(path.join(accountDir,'publisher-job.json'),JSON.stringify(job));
  assert.equal(hasUnresolvedWork(dir),true,'回执文件未获确认仍禁止自动重启');
});

test('反馈文件或残留暂存是链接时不得跟随或覆盖',t=>{
  const dir=root(),folder=path.join(dir,'feedback'),target=path.join(dir,'other.json');
  fs.mkdirSync(folder);fs.writeFileSync(target,'[]');
  const file=path.join(folder,'listing-feedback-outbox.json');
  try{fs.symlinkSync(target,file,'file');}catch(error){
    if(['EPERM','EACCES'].includes(error?.code)){t.skip('系统不允许创建文件链接');return;}throw error;
  }
  const outbox=new FeedbackOutbox(folder);
  assert.throws(()=>outbox.enqueue([report]),/反馈文件无效/);
  assert.equal(fs.readFileSync(target,'utf8'),'[]');
  const second=path.join(dir,'second');fs.mkdirSync(second);
  const normal=path.join(second,'listing-feedback-outbox.json');fs.writeFileSync(normal,'[]');
  fs.symlinkSync(path.join(dir,'missing-target'),normal+'.tmp','file');
  assert.throws(()=>new FeedbackOutbox(second).read(),/暂存文件待核查/);
});

test('文件系统替身模拟反馈文件链接和失效暂存链接',t=>{
  const outbox=new FeedbackOutbox(path.join(root(),'feedback'));
  const lstat=fs.lstatSync.bind(fs);let scenario='file';
  t.mock.method(fs,'lstatSync',(file,...args)=>{
    if(scenario==='file'&&file===outbox.file)return {isFile:()=>true,isSymbolicLink:()=>true};
    if(scenario==='temporary'&&file===outbox.file+'.tmp')return {isSymbolicLink:()=>true};
    return lstat(file,...args);
  });
  assert.throws(()=>outbox.read(),/反馈文件无效/);
  scenario='temporary';assert.throws(()=>outbox.read(),/暂存文件待核查/);
});

test('账号目录被链接到其他位置时，反馈保留待核查而不写入目标',()=>{
  for(const linkedParent of [true,false]){
    const dir=root(),target=path.join(dir,'other');fs.mkdirSync(target);
    const accounts=path.join(dir,'account-jobs');
    if(linkedParent)fs.symlinkSync(target,accounts,'junction');
    else{fs.mkdirSync(accounts);fs.symlinkSync(target,path.join(accounts,account),'junction');}
    let requests=0;const sink=sender(),cloud={base,request:async()=>{requests++;}};
    const delivery=new FeedbackDelivery({directoryFor:key=>accountJournal(dir,key),cloudClient:async()=>cloud,retryMs:600000});
    assert.throws(()=>delivery.queue(cloud,account,[report],sink),error=>error.code==='FEEDBACK_UNSAVED');
    assert.equal(delivery.unstaged.size,1);assert.equal(requests,0);
    assert.deepEqual(fs.readdirSync(target),[],'不能写入链接指向的目录');
  }
});

test('旧反馈目录缺文件或残留暂存时，新反馈持久隔离且不覆盖旧证据',()=>{
  for(const old of ['missing','temporary','invalid']){
    const dir=root(),accountDir=path.join(dir,'account-jobs',account),outboxDir=path.join(accountDir,feedbackName);
    fs.mkdirSync(outboxDir,{recursive:true});
    const outbox=path.join(outboxDir,'listing-feedback-outbox.json');
    if(old==='temporary'){fs.writeFileSync(outbox,'[]');fs.writeFileSync(outbox+'.tmp','old-evidence');}
    if(old==='invalid')fs.writeFileSync(outbox,'{not-json');
    let requests=0,finished=[];
    const cloud={base,token:'private-token-canary',request:async()=>{requests++;return {}}};
    const delivery=new FeedbackDelivery({directoryFor:()=>accountDir,cloudClient:async()=>cloud,
      activity:{begin:()=>uncertain=>finished.push(uncertain)}}),sink=sender();
    delivery.queue(cloud,account,[report],sink);
    const quarantine=path.join(accountDir,'feedback-review'),names=fs.readdirSync(quarantine);
    assert.equal(names.length,1);const raw=fs.readFileSync(path.join(quarantine,names[0]),'utf8');
    const saved=JSON.parse(raw);assert.equal(saved.accountKey,account);assert.equal(saved.libraryBase,base);
    assert.deepEqual(saved.reports,[report]);assert.doesNotMatch(raw,/private-token-canary/);
    assert.equal(requests,0);assert.deepEqual(finished,[true]);assert.equal(hasUnresolvedWork(dir),true);
    if(old==='missing')assert.equal(fs.existsSync(outbox),false);
    if(old==='temporary')assert.equal(fs.readFileSync(outbox+'.tmp','utf8'),'old-evidence');
    if(old==='invalid')assert.equal(fs.readFileSync(outbox,'utf8'),'{not-json');
  }
});

test('隔离记录按原账号和规范地址幂等保存，重复名称的不同内容不覆盖',()=>{
  const dir=root(),saved=quarantineFeedback({directory:dir,libraryBase:base+'/',accountKey:account,reports:[report]});
  assert.equal(quarantineFeedback({directory:dir,libraryBase:base,accountKey:account,reports:[report]}),saved);
  assert.equal(fs.readdirSync(path.dirname(saved)).length,1);
  const original=fs.readFileSync(saved,'utf8');fs.writeFileSync(saved,'mismatched-evidence');
  assert.throws(()=>quarantineFeedback({directory:dir,libraryBase:base,accountKey:account,reports:[report]}),/不一致/);
  assert.equal(fs.readFileSync(saved,'utf8'),'mismatched-evidence');
  assert.ok(original.includes('manual:12345678'));
  assert.throws(()=>quarantineFeedback({directory:dir,libraryBase:'https://user:password@library.example',accountKey:account,reports:[report]}),/地址无效/);
});

test('隔离也无法落盘时反馈保留在内存、抛错并停止后续提交',()=>{
  const dir=root(),accountDir=path.join(dir,'account-jobs',account),outboxDir=path.join(accountDir,feedbackName);
  fs.mkdirSync(outboxDir,{recursive:true});
  let requests=0,finished=[];const cloud={base,request:async()=>{requests++;}};
  const sink=sender(),delivery=new FeedbackDelivery({directoryFor:()=>accountDir,cloudClient:async()=>cloud,retryMs:600000,
    quarantine:()=>{throw Object.assign(new Error('disk full'),{code:'ENOSPC'});},
    activity:{begin:()=>uncertain=>finished.push(uncertain)}});
  assert.throws(()=>delivery.queue(cloud,account,[report],sink),error=>error.code==='FEEDBACK_UNSAVED');
  assert.equal(delivery.unstaged.size,1);assert.deepEqual([...delivery.unstaged.values()][0].reports,[report]);
  assert.equal(requests,0);assert.deepEqual(finished,[true]);
  assert.match(sink.messages.at(-1).message,/请勿关闭软件/);
  for(const timer of delivery.unstagedTimers.values())clearTimeout(timer);
});

test('反馈账号未知时不丢弃、不发送，也不猜测归属',()=>{
  const dir=root(),sink=sender();let requests=0;
  const cloud={base,request:async()=>{requests++;}};
  const delivery=new FeedbackDelivery({directoryFor:()=>dir,cloudClient:async()=>cloud,retryMs:600000});
  assert.throws(()=>delivery.queue(cloud,'',[report],sink),error=>error.code==='FEEDBACK_UNSAVED');
  assert.equal(delivery.unstaged.size,1);assert.equal(requests,0);
  assert.match(sink.messages.at(-1).message,/账号无法确认/);
  for(const timer of delivery.unstagedTimers.values())clearTimeout(timer);
});

test('存储恢复后，内存中的反馈自动落入隔离队列，旧证据仍保留',async()=>{
  const dir=root(),accountDir=path.join(dir,'account-jobs',account),outboxDir=path.join(accountDir,feedbackName);
  fs.mkdirSync(outboxDir,{recursive:true});let blocked=true;
  const cloud={base,request:async()=>{throw new Error('must not send');}},sink=sender();
  const delivery=new FeedbackDelivery({directoryFor:()=>accountDir,cloudClient:async()=>cloud,retryMs:15,
    quarantine:value=>{if(blocked)throw new Error('disk full');return quarantineFeedback(value);}});
  assert.throws(()=>delivery.queue(cloud,account,[report],sink),error=>error.code==='FEEDBACK_UNSAVED');
  blocked=false;const deadline=Date.now()+3000;
  while(delivery.unstaged.size&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(delivery.unstaged.size,0);
  assert.equal(fs.readdirSync(path.join(accountDir,'feedback-review')).length,1);
  assert.equal(fs.existsSync(path.join(outboxDir,'listing-feedback-outbox.json')),false);
  assert.match(sink.messages.at(-1).message,/已隔离/);
});

test('账号或商品库变化时保留原反馈，不发送给其他账号或库',async()=>{
  const dir=root(),accountDir=path.join(dir,'account-jobs',account);fs.mkdirSync(accountDir,{recursive:true});
  let allowed=false,requests=0;const sink=sender();
  const cloud={base,request:async()=>{requests++;return {saved:1,stale:[],unavailable:[]};}};
  const delivery=new FeedbackDelivery({directoryFor:()=>accountDir,cloudClient:async()=>cloud,retryMs:600000,
    canDeliver:async(key,library)=>allowed&&key===account&&library===base});
  delivery.queue(cloud,account,[report],sink);await delivery.tail;
  assert.equal(requests,0);
  const outbox=new FeedbackOutbox(path.join(accountDir,feedbackName));assert.deepEqual(outbox.read(),[report]);
  assert.equal(hasUnresolvedWork(dir),true);allowed=true;
  delivery.queue(cloud,account,[],sink);await delivery.tail;
  assert.equal(requests,1);assert.deepEqual(outbox.read(),[]);
  for(const timer of delivery.retryTimers.values())clearTimeout(timer);
});

test('重启后未打开原窗口时，已有反馈保留待同步，不伪称已补发',async()=>{
  const dir=root(),accountDir=path.join(dir,'account-jobs',account);fs.mkdirSync(accountDir,{recursive:true});
  const outbox=new FeedbackOutbox(path.join(accountDir,feedbackName));outbox.enqueue([report]);
  let requests=0;const cloud={base,request:async()=>{requests++;return {saved:1,stale:[],unavailable:[]};}};
  const restarted=new FeedbackDelivery({directoryFor:()=>accountDir,cloudClient:async()=>cloud});
  await new Promise(resolve=>setTimeout(resolve,25));assert.equal(requests,0);
  assert.deepEqual(outbox.read(),[report]);assert.equal(hasUnresolvedWork(dir),true);
  restarted.queue(cloud,account,[],sender());await restarted.tail;
  assert.equal(requests,1);assert.deepEqual(outbox.read(),[]);
});

test('商品库明确拒收的反馈先隔离，无法隔离时原队列不丢',async()=>{
  for(const quarantineFails of [false,true]){
    const dir=root(),accountDir=path.join(dir,'account-jobs',account);fs.mkdirSync(accountDir,{recursive:true});
    const sink=sender(),cloud={base,request:async()=>({saved:0,stale:[report.productId],unavailable:[]})};
    const delivery=new FeedbackDelivery({directoryFor:()=>accountDir,cloudClient:async()=>cloud,retryMs:600000,
      ...(quarantineFails?{quarantine:()=>{throw new Error('disk full');}}:{})});
    delivery.queue(cloud,account,[report],sink);await delivery.tail;
    const outbox=new FeedbackOutbox(path.join(accountDir,feedbackName));
    if(quarantineFails)assert.deepEqual(outbox.read(),[report]);
    else{
      assert.deepEqual(outbox.read(),[]);
      const folder=path.join(accountDir,'feedback-review'),files=fs.readdirSync(folder);
      assert.equal(files.length,1);const item=JSON.parse(fs.readFileSync(path.join(folder,files[0]),'utf8'));
      assert.equal(item.reason,'stale');assert.deepEqual(item.reports,[report]);
    }
    assert.equal(hasUnresolvedWork(dir),true);assert.equal(sink.messages.at(-1).pending,true);
    for(const timer of delivery.retryTimers.values())clearTimeout(timer);
  }
});

test('商品库确认格式不明或包含其他商品时保留原反馈',async()=>{
  const dir=root(),outbox=new FeedbackOutbox(path.join(dir,'feedback'));outbox.enqueue([report]);
  await assert.rejects(outbox.flush({request:async()=>({})}),/确认格式无效/);
  assert.deepEqual(outbox.read(),[report]);
  await assert.rejects(outbox.flush({request:async()=>({saved:0,stale:['other'],unavailable:[]})}),/不匹配/);
  assert.deepEqual(outbox.read(),[report]);
});

test('商品库只返回保存数量不足时，必须逐条确认同店同阶段的实际记录',async()=>{
  const dir=root(),outbox=new FeedbackOutbox(path.join(dir,'feedback'));
  const sent={...report,version:'a'.repeat(64),groupId:'12345678-1234-1234-1234-123456789012',
    shopName:'测试店',status:'ready',issues:[]};
  outbox.enqueue([sent]);
  const response={saved:0,stale:[],unavailable:[]};
  await assert.rejects(outbox.flush({request:async route=>route.endsWith('/reports')?response:{reports:[]}}),/确认不完整/);
  assert.equal(outbox.read().length,1);
  await assert.rejects(outbox.flush({request:async route=>route.endsWith('/reports')?response:
    {reports:[{...sent,shopId:'102',observedAt:'2026-12-07T00:00:00Z'}]}}),/确认不完整/);
  assert.equal(outbox.read().length,1);
  await outbox.flush({request:async route=>route.endsWith('/reports')?response:
    {reports:[{...sent,observedAt:'2026-12-07T00:00:00Z'}]}});
  assert.deepEqual(outbox.read(),[]);
});

test('相同时间但内容不同的记录不能当作反馈确认',async()=>{
  const dir=root(),outbox=new FeedbackOutbox(path.join(dir,'feedback'));
  const sent={...report,version:'a'.repeat(64),groupId:'12345678-1234-1234-1234-123456789012',
    shopName:'测试店',status:'ready',issues:[]};
  outbox.enqueue([sent]);
  await assert.rejects(outbox.flush({request:async route=>route.endsWith('/reports')?
    {saved:0,stale:[],unavailable:[]}:{reports:[{...sent,status:'blocked'}]}}),/确认不完整/);
  assert.equal(outbox.read().length,1);
});

test('新建反馈目录有明确空状态，旧暂存不会被另一个工作区覆盖',()=>{
  const dir=root(),folder=path.join(dir,'feedback');
  const a=new FeedbackOutbox(folder),b=new FeedbackOutbox(folder);
  assert.deepEqual(a.read(),[]);a.enqueue([report]);assert.deepEqual(b.read(),[report]);
  const temp=path.join(folder,'listing-feedback-outbox.json.tmp');fs.writeFileSync(temp,'old-evidence');
  assert.throws(()=>b.enqueue([{...report,shopId:'102'}]),/暂存文件待核查/);
  assert.equal(fs.readFileSync(temp,'utf8'),'old-evidence');
});

test('回执发送及冲突改名期间持续持久标记活动，冲突保留待核查',async()=>{
  const dir=root(),accountDir=path.join(dir,'account-jobs',account),receiptDir=path.join(accountDir,'listing-receipts');
  fs.mkdirSync(receiptDir,{recursive:true});const id='b'.repeat(64),file=path.join(receiptDir,id+'-1.json');
  fs.writeFileSync(file,'{}');let disk;
  const activity=new WatchdogActivity({directory:dir,processId:123,processStartedAt:1700000000,
    executablePath:path.resolve('test-app.exe'),appVersion:'0.3.47',executableSha256:'c'.repeat(64),appTreeSha256:'d'.repeat(64),
    read:()=>{throw Object.assign(new Error('missing'),{code:'ENOENT'});},
    write:(_file,data)=>{disk=JSON.parse(data);},pendingWork:()=>hasUnresolvedWork(dir)});
  let release;const wait=new Promise(resolve=>{release=resolve});
  const client={listingReceipts:async()=>{assert.equal(disk.activeCount,1);await wait;
    return {items:[{receiptId:id,revision:1,status:'conflict'}]};}};
  const delivery=new ReceiptDelivery({store:{},directoryFor:()=>accountDir,activity});
  const sent=delivery.deliver(client,'test','profile',[{key:id+'-1',file,data:{receiptId:id,revision:1}}]);
  assert.equal(disk.activeCount,1);release();await sent;
  assert.equal(disk.activeCount,0);assert.equal(disk.uncertain,true);
  assert.equal(fs.existsSync(file+'.conflict'),true);assert.equal(hasUnresolvedWork(dir),true);
});

test('回执 ACK 丢失或删除失败不会让守护误判为空闲',async()=>{
  for(const failure of ['lost-ack','delete-failed']){
    const dir=root(),accountDir=path.join(dir,'account-jobs',account),receiptDir=path.join(accountDir,'listing-receipts');
    fs.mkdirSync(receiptDir,{recursive:true});const id='e'.repeat(64),file=path.join(receiptDir,id+'-1.json');
    if(failure==='delete-failed')fs.mkdirSync(file);else fs.writeFileSync(file,'{}');
    let disk;
    const activity=new WatchdogActivity({directory:dir,processId:123,processStartedAt:1700000000,
      executablePath:path.resolve('test-app.exe'),appVersion:'0.3.47',executableSha256:'c'.repeat(64),appTreeSha256:'d'.repeat(64),
      read:()=>{throw Object.assign(new Error('missing'),{code:'ENOENT'});},
      write:(_file,data)=>{disk=JSON.parse(data);},pendingWork:()=>hasUnresolvedWork(dir)});
    const client={listingReceipts:async()=>{if(failure==='lost-ack')throw new Error('lost');
      return {items:[{receiptId:id,revision:1,status:'saved'}]};}};
    const delivery=new ReceiptDelivery({store:{},directoryFor:()=>accountDir,activity});
    const work=delivery.deliver(client,'test','profile',[{key:id+'-1',file,data:{receiptId:id,revision:1}}]);
    if(failure==='lost-ack')await assert.rejects(work,/lost/);else await work;
    assert.equal(fs.existsSync(file),true);assert.equal(disk.activeCount,0);assert.equal(disk.uncertain,true);
  }
});

test('账号回执目录被链接替换时，即使目标为空也保持待核查',()=>{
  const dir=root(),accountDir=path.join(dir,'account-jobs',account),target=path.join(dir,'other');
  fs.mkdirSync(accountDir,{recursive:true});fs.mkdirSync(target);
  fs.writeFileSync(path.join(dir,'publisher-state.json'),JSON.stringify({version:1,vendor:{}}));
  const link=path.join(accountDir,'listing-receipts');fs.symlinkSync(target,link,'junction');
  assert.equal(hasUnresolvedWork(dir),true);
});
