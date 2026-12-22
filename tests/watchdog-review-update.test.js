import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createReviewFixture} from '../scripts/review-fixture.mjs';
import {WatchdogActivity} from '../src/watchdog-activity.js';
import {hasUnresolvedWork,reviewEvidence} from '../src/watchdog-recovery-scan.js';
import {installedReviewMode,updateMode,requestUpdateExit,waitForUpdateCommit,rememberReviewExit} from '../src/watchdog-update.js';

const id='e'.repeat(32),appVersion='0.3.65';
const write=(file,value)=>fs.writeFileSync(file,JSON.stringify(value));
const read=file=>JSON.parse(fs.readFileSync(file));
const change=(file,fn)=>{const value=read(file);fn(value);write(file,value);};
function fixture(){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'review-fence-'));
  const files=createReviewFixture(directory);
  const appRoot=path.join(directory,'resources','app'),executablePath=path.join(directory,'synthetic.exe');
  fs.mkdirSync(appRoot,{recursive:true});
  write(path.join(appRoot,'package.json'),{name:'jushuitan-douyin-publisher',version:appVersion,
    main:'dist/main.cjs',siyuWatchdogUpdate:1,siyuWatchdogReviewUpdate:1});
  const activity=new WatchdogActivity({directory,processStartedAt:1000,executablePath,appVersion:'0.3.62',
    executableSha256:'1'.repeat(64),appTreeSha256:'2'.repeat(64),initialUncertain:true});
  const file=name=>path.join(directory,'watchdog-update-'+name+'.json');
  const args={directory,appRoot,executablePath,appVersion,review:true,id};
  const start=(during,patch={})=>{
    let t=0;
    return waitForUpdateCommit({...args,now:()=>t,sleep:async()=>{
      t+=25000;
      if(t===25000){
        const ready=read(file('ready'));during?.(ready);
        write(file('commit'),ready);
      }
    },...patch});
  };
  return {...files,file,activity,directory,args,start};
}

test('review scan accepts retained history and a never-connected tab only for replacement',()=>{
  const f=fixture();
  assert.equal(hasUnresolvedWork(f.directory),true);
  assert.match(reviewEvidence(f.directory),/^[a-f0-9]{64}$/);
  assert.equal(hasUnresolvedWork(f.directory),true);
  assert.equal(read(f.activity.file).uncertain,true);
});


function retryFixture(total=3,last=1,perItem=false){
  const f=fixture(),job=read(f.journal),worker=read(f.child);
  const shopId='1001',groupId=job.id,profileId='1'.repeat(32);
  const tasks=Array.from({length:total},(_,i)=>({
    shopId,groupId,productId:String(100000000+i),productVersion:'a'.repeat(64),
    status:'success',attempted:true,progressId:String(1000+i),result:{ok:true},
    carrier:{co:'test',spu:'item-'+i},receipt:{staged:2}
  }));
  const target={shopId,groupId,freightId:'11',productIds:tasks.map(row=>row.productId),
    expectedVersions:Object.fromEntries(tasks.map(row=>[row.productId,row.productVersion]))};
  job.resumePlan={version:1,profileId,targets:[target]};
  job.tasks=tasks;
  job.remoteTaskId=worker.remoteTaskId='5'.repeat(32);
  job.saleType=worker.saleType='warehouse';
  if(perItem)tasks.at(-1).lastRetry={version:1,attempts:7,phase:'preparing',reason:{kind:'network'},history:[],nextAt:'2026-12-21T01:00:00Z'};
  else job.retryCount=1;
  worker.tasks=tasks.slice(-last);
  write(f.journal,job);write(f.child,worker);
  return f;
}

test('保留疑点换包允许最后一轮只含重试商品，原任务和普通重启条件不变',async()=>{
  for(const [total,last] of [[3,1],[10,1],[50,30],[19,15],[100,79],[100,81]]){
    const f=retryFixture(total,last,total===10);
    change(f.journal,job=>{
      job.tasks[0].status='failed';job.tasks[0].message='平台拒绝';delete job.tasks[0].result;
      if(total>3){
        const row=job.tasks[1];
        Object.assign(row,{status:'failed',message:'预检不通过',issueDetails:[{kind:'shop',code:'size_template'}]});
        for(const k of ['attempted','progressId','result','carrier'])delete row[k];
      }
      if(total===19)delete job.resumePlan.targets[0].expectedVersions;
    });
    const bytes=[f.journal,f.child].map(p=>fs.readFileSync(p));
    assert.match(reviewEvidence(f.directory),/^[a-f0-9]{64}$/,total+' / '+last);
    assert.equal(await f.start(null,{check:true}),true);
    assert.equal(await f.start(),true);
    assert.equal(hasUnresolvedWork(f.directory),true);
    assert.deepEqual([f.journal,f.child].map(p=>fs.readFileSync(p)),bytes);
  }
});

test('换包不能把缺失或冲突的子店记录当成最后一轮重试',()=>{
  for(const mutate of [
    (j,w)=>w.tasks=[],(j,w)=>w.status='stopped',j=>delete j.retryCount,
    j=>delete j.resumePlan,j=>j.resumePlan.targets[0].productIds.pop(),
    j=>j.tasks[0].groupId='wrong',j=>j.tasks[0].productVersion='b'.repeat(64),
    j=>j.tasks[0].status='uncertain',j=>j.tasks[0].carrierLeaseId='held',
    j=>delete j.tasks[0].progressId,j=>delete j.tasks[0].result,
    j=>{j.tasks[0].status='failed';delete j.tasks[0].progressId;},
    j=>j.tasks[0].receipt.staged=1,(j,w)=>w.tasks[0].progressId='different',
    (j,w)=>w.remoteTaskId='other',(j,w)=>w.receiptScope={workerId:'other'},
    (j,w)=>w.tasks.push(w.tasks[0]),(j,w)=>w.tasks[0].productVersion='f'.repeat(64),
    (j,w)=>{delete j.retryCount;w.tasks[0].lastRetry=j.tasks[2].lastRetry={attempts:1};}
  ]){
    const f=retryFixture(),j=read(f.journal),w=read(f.child);
    mutate(j,w);write(f.journal,j);write(f.child,w);
    assert.equal(reviewEvidence(f.directory),null,String(mutate));
  }
});

test('active leases, uncertain attribution, missing evidence and delivery work all veto replacement',()=>{
  for(const alter of [
    f=>change(f.journal,j=>j.status='running'),
    f=>change(f.child,j=>j.tasks[0].progressId='other'),
    f=>change(f.child,j=>j.tasks=[]),
    f=>change(f.journal,j=>j.tasks[0].carrierReleasePending=true),
    f=>change(f.journal,j=>j.pendingTasks[0].accountKey='b'.repeat(64)),
    f=>change(f.primary,s=>s.remote.activeTasks={a:{}}),
    f=>change(f.profile,s=>s.localStoreTasks={b:{status:'queued'}}),
    f=>change(f.primary,s=>s.autoLogin={[f.empty]:{enabled:true}}),
    f=>change(f.primary,s=>s.autoLogin={[s.vendor.profileId]:{submitted:true}}),
    f=>change(f.primary,s=>s.tabLayout.tabs.pop()),
    f=>change(f.child,j=>j.tasks[0].status='watching'),
    f=>write(f.feedback,[{}]),
    f=>write(f.feedback+'.tmp',[]),
    f=>fs.mkdirSync(path.join(f.dir,'feedback-review')),
    f=>fs.renameSync(f.journal,f.journal+'.broken'),
    f=>fs.renameSync(f.profile,f.profile+'.lost'),
    f=>fs.writeFileSync(f.child,'invalid'),
    f=>{const receipts=path.join(f.dir,'listing-receipts');fs.mkdirSync(receipts);write(path.join(receipts,'a'.repeat(64)+'-1.json.conflict'),{});},
    f=>{for(const file of [f.journal,f.child])change(file,j=>{j.tasks=[];j.pendingTasks=[];});}
  ]){
    const f=fixture();alter(f);
    assert.equal(reviewEvidence(f.directory),null,String(alter));
  }
});

function firstWindow(){
  const f=fixture(),key='b'.repeat(64),id=f.empty,dir=path.join(f.directory,'account-jobs',key);
  const state=path.join(f.directory,'browser-profiles',id,'publisher-state.json');
  const base='https://example.invalid',outbox=path.join(dir,'feedback-'+createHash('sha256').update(base).digest('hex').slice(0,16));
  const catalog=path.join(dir,'carrier-catalog.json'),feedback=path.join(outbox,'listing-feedback-outbox.json');
  fs.mkdirSync(outbox,{recursive:true});
  write(state,{version:1,bit:{port:1},cloud:{base},selected:{},vendor:{profileId:id,revision:'r1',secret:'fixture'},
    remote:{profileId:id,accountKey:key,workerId:'e'.repeat(32),workerToken:'fixture',enabled:true}});
  change(f.primary,s=>s.autoLogin={[id]:{accountKey:key}});
  write(catalog,{version:1,accountKey:key,items:[],scanCompletedAt:1000,scanTarget:5000});
  write(feedback,[]);
  return {...f,key,id,state,dir,feedback,outbox,catalog};
}

function firstForm(){
  const f=firstWindow(),uuid='a0000000-1111-4222-8333-444444444444';
  change(f.primary,s=>Object.assign(s.autoLogin[f.id],{
    enabled:true,secret:'fixture',submitted:false,pendingLoginVerification:true,pendingLoginGeneration:uuid,
    freshLoginIntentKind:'initial',freshLoginNonce:uuid,freshLoginBrowser:'/devtools/browser/'+uuid,
    freshLoginBrowserPid:4321,freshLoginTarget:'A'.repeat(32),freshLoginFrame:'B'.repeat(32),freshLoginLoader:'C'.repeat(32),
    freshLoginCreateStarted:true,freshLoginNavigationStarted:true,freshLoginNavigationAck:true
  }));
  return f;
}

test('交接允许保留已确认导航且未提交的首次登录页，启动前重新比对快照',async()=>{
  const f=firstForm(),snapshot=reviewEvidence(f.directory);
  assert.match(snapshot,/^[a-f0-9]{64}$/);
  assert.equal(hasUnresolvedWork(f.directory),true);
  assert.equal(await f.start(null,{check:true}),true);
  assert.equal(reviewEvidence(f.directory),snapshot);
  assert.equal(await f.start(()=>change(f.primary,s=>s.autoLogin[f.id].freshLoginLoader='D'.repeat(32))),false);
  assert.notEqual(reviewEvidence(f.directory),snapshot);
});

test('提交、验证、状态不完整或账号和窗口已变化，保留原记录并拒绝换包',()=>{
  const f=firstForm(),initial=JSON.parse(fs.readFileSync(f.primary,'utf8'));
  for(const patch of [{submitted:true},{submitted:undefined},{enabled:false},{loginSubmissionVersion:1},
    {challengeAttempted:true},{loginRejected:'password'},{unconfirmedRetryUsed:true},{loginReopened:true},
    {loginWaitV1:{kind:'idle'}},{owned:true},{bitOpenNonce:'pending'},{bitClosingV1:{}},
    {freshLoginIntentKind:'verified'},{freshLoginNavigationAck:false},{freshLoginNavigationStarted:false},
    {freshLoginCreateStarted:false},{freshLoginBrowserPid:0},{freshLoginBrowser:'/devtools/browser/bad'},
    {freshLoginLoader:''},{freshLoginNonce:''},{freshLoginTarget:''},{freshLoginFrame:''},{freshLoginErrorLoader:'bad'},
    {pendingLoginGeneration:''},{pendingLoginVerification:false},{accountKey:'d'.repeat(64)}]){
    const copy=structuredClone(initial);
    Object.assign(copy.autoLogin[f.id],patch);write(f.primary,copy);
    const before=fs.readFileSync(f.primary);
    assert.equal(reviewEvidence(f.directory),null,Object.keys(patch)[0]);
    assert.deepEqual(fs.readFileSync(f.primary),before);
  }
  write(f.primary,initial);
  change(f.state,s=>s.remote.profileId='d'.repeat(32));
  assert.equal(reviewEvidence(f.directory),null);
});

test('首次登录已有货源缓存和空反馈、无任务日志，交接保持历史疑点且不写文件',async()=>{
  const f=firstWindow(),before=fs.readdirSync(f.dir),snapshot=reviewEvidence(f.directory);
  assert.match(snapshot,/^[a-f0-9]{64}$/);
  assert.equal(hasUnresolvedWork(f.directory),true);
  assert.equal(await f.start(null,{check:true}),true);
  assert.equal(reviewEvidence(f.directory),snapshot);
  assert.deepEqual(fs.readdirSync(f.dir),before);
  assert.equal(fs.existsSync(path.join(f.dir,'publisher-job.json')),false);
  assert.equal(await f.start(()=>change(f.catalog,c=>c.scanCompletedAt++)),false);
  assert.equal(await f.start(()=>change(f.state,s=>s.remote.activeTasks={claim:{}}),{id:'8'.repeat(32)}),false);
});

test('首单前不接受丢失或损坏的任务、交叉引用、错账号、非空反馈及残留写入',()=>{
  for(const alter of [
    f=>fs.renameSync(f.catalog,f.catalog+'.tmp'),
    f=>change(f.catalog,c=>c.version++),
    f=>change(f.catalog,c=>c.accountKey='c'.repeat(64)),
    f=>change(f.catalog,c=>c.items={}),
    f=>change(f.state,s=>s.remote.profileId='0'.repeat(32)),
    f=>change(f.state,s=>s.remote.workerToken=''),
    f=>change(f.state,s=>s.cloud.base='https://changed.invalid'),
    f=>change(f.primary,s=>s.autoLogin[f.id].accountKey='e'.repeat(64)),
    f=>change(f.primary,s=>s.tabLayout.tabs.pop()),
    f=>change(f.profile,s=>s.remote.accountKey=f.key),
    f=>change(f.state,s=>s.localStoreTasks={done:{status:'finished'}}),
    f=>change(f.state,s=>s.remoteTaskViews={done:{status:'finished'}}),
    f=>change(f.profile,s=>s.localStoreTasks={done:{accountKey:f.key,status:'finished'}}),
    f=>change(f.journal,j=>j.pendingTasks[0].accountKey=f.key),
    f=>write(path.join(f.dir,'publisher-job.json'),null),
    f=>write(path.join(f.dir,'publisher-job.json.tmp'),{}),
    f=>write(f.feedback,[{}]), f=>write(f.feedback+'.tmp',[]),
    f=>fs.renameSync(f.feedback,f.feedback+'.lost'),
    ...['listing-receipts','remote-jobs','store-workers','feedback-review'].map(name=>f=>fs.mkdirSync(path.join(f.dir,name)))
  ]){
    const f=firstWindow();alter(f);
    assert.equal(reviewEvidence(f.directory),null,String(alter));
  }
});

test('review exit is explicit, checks all windows and fences the next claim synchronously',()=>{
  const f=fixture(),{activity,directory}=f;
  let closes=0;
  const exit=(review,busy=false)=>{
    write(f.file('request'),{...activity.identity,nonce:id,from:'0.3.62',expires:30000,review});
    return requestUpdateExit({directory,activity,workspaces:()=>[{}, {busy}],close:()=>closes++,now:()=>1000});
  };
  assert.equal(exit(undefined),false);assert.equal(exit(1),false);assert.equal(exit(true,true),false);
  const end=activity.begin();assert.equal(exit(true),false);end();
  assert.equal(exit(true),true);assert.equal(exit(true),false);
  assert.equal(closes,1);assert.throws(()=>activity.begin(),{code:'WATCHDOG_UPDATING'});
  assert.deepEqual(read(f.file('exit')),read(f.file('request')));
  assert.equal(read(activity.file).uncertain,true);
});

test('staging only writes check, a cold start between swap and commit fails closed, commit retains old evidence',async()=>{
  const f=fixture(),old=fs.readFileSync(f.activity.file),digest=reviewEvidence(f.directory);
  assert.equal(await f.start(null,{check:true}),true);
  const expected={version:1,nonce:id,processId:process.pid,executablePath:f.args.executablePath,appVersion,
    review:true,activitySha256:createHash('sha256').update(old).digest('hex')};
  assert.deepEqual(read(f.file('check')),expected);
  assert.equal(fs.existsSync(f.file('ready')),false);
  assert.throws(()=>installedReviewMode(f.directory,appVersion),/未完成/);
  assert.equal(await f.start(null,{review:false}),false);
  assert.equal(await f.start(null,{id:'b'.repeat(32)}),true);
  assert.deepEqual(read(f.file('ready')),{...expected,nonce:'b'.repeat(32)});
  assert.deepEqual(fs.readFileSync(f.activity.file),old);
  assert.equal(reviewEvidence(f.directory),digest);
  assert.deepEqual(installedReviewMode(f.directory,appVersion),{nonce:'b'.repeat(32),confirmed:new Set()});
  assert.throws(()=>installedReviewMode(f.directory,'0.3.64'));
});

test('upgrade carries only a verified clean exit across nonces and consumes it once',async t=>{
  const original=process.execPath;
  t.after(()=>{process.execPath=original;});
  for(const reason of ['clean','handoff','changed','wrong-version','no-confirmation','different-checkpoint']){
    const f=fixture(),file=path.join(f.directory,'watchdog-review-mode.json'),binding='7'.repeat(64);
    process.execPath=f.args.executablePath;
    const old={version:1,nonce:'9'.repeat(32),appVersion:'0.3.65',activitySha256:'a'.repeat(64)};
    write(file,old);
    const activity=new WatchdogActivity({directory:f.directory,processStartedAt:2000,executablePath:process.execPath,
      appVersion:old.appVersion,executableSha256:'a'.repeat(64),appTreeSha256:'b'.repeat(64),initialUncertain:true});
    if(reason==='handoff'){
      write(f.file('request'),{...activity.identity,nonce:id,from:old.appVersion,expires:30000,review:true});
      assert.equal(requestUpdateExit({directory:f.directory,activity,workspaces:()=>[],close:()=>{},now:()=>1000}),true);
    }
    rememberReviewExit(f.directory,activity,old,reason==='no-confirmation'?[]:[binding]);
    if(reason==='changed')change(f.profile,state=>state.vendor.revision='different');
    if(reason==='wrong-version')change(file,marker=>marker.appVersion='0.3.60');
    if(reason==='different-checkpoint')change(activity.file,s=>s.processStartedAt++);
    const next='0.3.66';
    change(path.join(f.args.appRoot,'package.json'),meta=>meta.version=next);
    assert.equal(await f.start(null,{appVersion:next}),true);
    const mode=installedReviewMode(f.directory,next);
    const carries=reason==='clean'||reason==='handoff';
    assert.equal(mode.nonce,id);
    assert.equal(mode.bindingNonce,carries?old.nonce:undefined,reason);
    assert.deepEqual([...mode.confirmed],carries?[binding]:[],reason);
    assert.equal(installedReviewMode(f.directory,next).confirmed.size,0);
    assert.equal(read(activity.file).uncertain,true);
  }
});

test('normal exit remembers confirmed bindings once, an interrupted or changed exit never reuses them',async()=>{
  for(const reason of ['clean','busy','updated','changed','missing','failed']){
    const f=fixture();
    assert.equal(await f.start(),true);
    const mode=installedReviewMode(f.directory,appVersion);
    const active=new WatchdogActivity({directory:f.directory,processStartedAt:2000,executablePath:process.execPath,
      appVersion,executableSha256:'a'.repeat(64),appTreeSha256:'b'.repeat(64),initialUncertain:true});
    if(reason==='busy')active.begin();
    if(reason==='updated')active.updating=true;
    const binding='7'.repeat(64);
    if(reason!=='failed')rememberReviewExit(f.directory,active,mode,[binding]);
    if(reason==='changed')change(f.profile,state=>state.vendor.revision='different');
    if(reason==='missing')fs.renameSync(f.feedback,f.feedback+'.lost');
    const next=installedReviewMode(f.directory,appVersion);
    assert.deepEqual([...next.confirmed],reason==='clean'?[binding]:[],reason);
    assert.equal(installedReviewMode(f.directory,appVersion).confirmed.size,0);
    assert.equal(read(active.file).uncertain,true);
  }
});

test('changed checkpoint, journal, pending work, mismatched commit and incompatible packages cannot activate',async()=>{
  for(const alter of [
    (f,r)=>{delete r.review;},(f,r)=>r.activitySha256='e'.repeat(64),(f,r)=>r.nonce='b'.repeat(32),
    (f,r)=>r.executablePath+='x',f=>change(f.primary,s=>s.remote.active={}),
    f=>change(f.journal,j=>j.message='changed'),f=>fs.appendFileSync(f.activity.file,' ')
  ]){
    const f=fixture();
    assert.equal(await f.start(ready=>alter(f,ready)),false,String(alter));
  }
  for(const patch of [{activeCount:1},{uncertain:false},{version:99},{executablePath:'bad'}]){
    const f=fixture();change(f.activity.file,x=>Object.assign(x,patch));
    assert.equal(await f.start(null,{check:true}),false);assert.equal(fs.existsSync(f.file('check')),false);
  }
  const f=fixture();
  change(path.join(f.args.appRoot,'package.json'),pkg=>pkg.siyuWatchdogReviewUpdate=true);
  assert.equal(await f.start(null,{check:true}),false);
});

test('malformed or mixed watchdog modes cannot reach normal startup',()=>{
  const check='--watchdog-check-update='+id,update='--watchdog-update='+id,review='--watchdog-review';
  assert.deepEqual(updateMode([check]),{id,check:true,review:true});
  assert.deepEqual(updateMode([update,review]),{id,check:false,review:true});
  for(const args of [[check,review],[check,update],[review],[update,update],[check+'0'],['--watchdog-update']])
    assert.throws(()=>updateMode(args));
});
