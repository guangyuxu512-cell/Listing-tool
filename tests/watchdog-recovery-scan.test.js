import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {unresolvedJob,unresolvedState,hasUnresolvedWork} from '../src/watchdog-recovery-scan.js';

test('only live and unconfirmed local or remotely leased work blocks idle', () => {
  const state={version:1,vendor:{},localStoreTasks:{a:{status:'finished'}}};
  assert.equal(unresolvedState(state),false);
  assert.equal(unresolvedState({...state,remote:{activeTasks:{x:{final:{}}}}}),true);
  assert.equal(unresolvedState({...state,remote:{active:{}}}),true,'空的旧领取记录不能视为空闲');
  assert.equal(unresolvedState({...state,remote:{active:[]}}),true);
  assert.equal(unresolvedState({...state,remote:{active:false}}),true);
  assert.equal(unresolvedState({...state,remote:{activeTasks:[]}}),true);
  assert.equal(unresolvedState({...state,remote:{activeTasks:false}}),true);
  assert.equal(unresolvedState({...state,remote:{active:null,activeTasks:{}}}),false);
  assert.equal(unresolvedState({...state,remote:[]}),true);
  assert.equal(unresolvedState({...state,localStoreTasks:false}),true);
  assert.equal(unresolvedState({...state,localStoreTasks:{a:{status:'queued'}}}),true);
  assert.equal(unresolvedState({...state,localStoreTasks:{a:{status:'stopped',counts:{uncertain:1}}}}),true);
  assert.equal(unresolvedState({...state,localStoreTasks:{a:{status:'finished',counts:{uncertain:'bad'}}}}),true);
  assert.equal(unresolvedState({version:1}),true);
});

test('unresolved platform writes and unfinished receipts remain protected', () => {
  assert.equal(unresolvedJob({status:'finished',tasks:[{status:'success'}]}),false);
  assert.equal(unresolvedJob({status:'running',tasks:[]}),true);
  assert.equal(unresolvedJob({status:'stopped',autoResume:true,tasks:[{status:'queued'}]}),true);
  assert.equal(unresolvedJob({status:'finished',tasks:[{status:'uncertain'}]}),true);
  assert.equal(unresolvedJob({status:'finished',tasks:[{status:'unrecognized'}]}),true);
  assert.equal(unresolvedJob({status:'finished',tasks:[{status:'success',receipt:{scope:{},data:{}}}]}),true);
  assert.equal(unresolvedJob({status:'finished',tasks:[{status:'success',receipt:{staged:2}}]}),false,'final receipts retain only their staged revision');
  assert.equal(unresolvedJob({status:'finished',tasks:[{status:'success',receipt:{scope:{},data:{},staged:1}}]}),true,'an earlier uncertain receipt is not a staged final result');
  assert.equal(unresolvedJob({status:'finished',tasks:[{status:'deferred',receipt:{scope:{},data:{},staged:1}}]}),false);
  assert.equal(unresolvedJob({status:'finished',tasks:[{status:'deferred',receipt:{staged:1}}]}),true);
  assert.equal(unresolvedJob({status:'finished',tasks:[{status:'success',receipt:{scope:{},data:{},staged:'1'}}]}),true);
  assert.equal(unresolvedJob({status:'finished',tasks:[{status:'success',receipt:{}}]}),true);
  assert.equal(unresolvedJob({status:'finished',tasks:[{status:'success',carrierLeaseId:'lease'}]}),true);
  assert.equal(unresolvedJob({status:'finished',tasks:[{status:'failed',carrierReleasePending:true}]}),true);
  assert.equal(unresolvedJob({status:'finished',tasks:[{status:'deferred',receiptProblemCode:'existing_listing_pending'}]}),true);
  assert.equal(unresolvedJob({status:'finished',tasks:[{status:'deferred',blockedCarrier:{spu:'carrier'}}]}),true);
  assert.equal(unresolvedJob({status:'finished'}),true);
});

test('recovery scan ignores old backups but never ignores another account or an unacknowledged receipt', () => {
  const root=path.resolve('synthetic-profile'), owner='a'.repeat(64), other='b'.repeat(64);
  const profile='c'.repeat(32), sub='d'.repeat(32);
  const files=new Map(), dirs=new Map();
  const dir=(name,type='directory')=>({name,isDirectory:()=>type==='directory',isFile:()=>type==='file'});
  const at=(...items)=>path.join(root,...items);
  const missing=()=>{throw Object.assign(new Error('missing'),{code:'ENOENT'});};
  const io={readFileSync:file=>files.has(file)?JSON.stringify(files.get(file)):missing(),
    readdirSync:folder=>dirs.has(folder)?dirs.get(folder):missing()};
  files.set(at('publisher-state.json'),{version:1,vendor:{}});
  dirs.set(at('browser-profiles'),[dir(profile)]);
  files.set(at('browser-profiles',profile,'publisher-state.json'),{version:1,vendor:{}});
  dirs.set(at('account-jobs'),[dir(owner),dir(other)]);
  const completed={shopId:'1',productId:'manual:12345678',groupId:'group-1',productVersion:'version-1',
    status:'success',attempted:true,progressId:'progress-1',carrier:{spu:'spu-1',co:'co-1'},
    result:{productId:'3800000000000000001'},receipt:{staged:2}};
  const migrated={id:'same-job',accountKey:owner,status:'finished',tasks:[structuredClone(completed)]};
  const legacy={id:'same-job',accountKey:owner,status:'running',tasks:[structuredClone(completed)]};
  files.set(at('account-jobs',owner,'publisher-job.json'),migrated);
  files.set(at('publisher-job.json'),legacy);
  dirs.set(at('account-jobs',owner,'remote-jobs'),[dir(sub)]);
  files.set(at('account-jobs',owner,'remote-jobs',sub,'publisher-job.json'),{status:'finished',tasks:[{status:'success'}]});
  assert.equal(hasUnresolvedWork(root,io),false,'同一账号和任务的完整一致终态可以覆盖旧的运行中状态');
  dirs.set(root,[dir('publisher-state.json.tmp','file')]);
  assert.equal(hasUnresolvedWork(root,io),true,'根配置更新中断时不能忽略暂存');dirs.delete(root);
  dirs.set(at('browser-profiles',profile),[dir('publisher-state.json.tmp','file')]);
  assert.equal(hasUnresolvedWork(root,io),true,'任意窗口配置的暂存未完成时待核查');dirs.delete(at('browser-profiles',profile));
  dirs.set(at('account-jobs',owner),[dir('publisher-job.json.123','file')]);
  assert.equal(hasUnresolvedWork(root,io),true,'账号任务的原子写暂存残留时待核查');dirs.delete(at('account-jobs',owner));
  dirs.set(at('account-jobs',owner,'remote-jobs',sub),[dir('publisher-job.json.456','file')]);
  assert.equal(hasUnresolvedWork(root,io),true,'远程任务的原子写暂存残留时待核查');dirs.delete(at('account-jobs',owner,'remote-jobs',sub));
  migrated.saleType=1;
  assert.equal(hasUnresolvedWork(root,io),true,'上架方式不一致不能确认');
  delete migrated.saleType;migrated.receiptScope={libraryBase:'https://another.example'};
  assert.equal(hasUnresolvedWork(root,io),true,'商品库归属不一致不能确认');
  delete migrated.receiptScope;
  migrated.tasks=[];
  assert.equal(hasUnresolvedWork(root,io),true,'同任务 ID 但迁移记录缺行时不能忽略旧商品');
  migrated.tasks=[structuredClone(completed),structuredClone(completed)];
  assert.equal(hasUnresolvedWork(root,io),true,'迁移记录多行或重复身份不能确认');
  legacy.tasks=[structuredClone(completed),structuredClone(completed)];
  assert.equal(hasUnresolvedWork(root,io),true,'两边数量相同但商品身份重复也不能确认');
  legacy.tasks=[structuredClone(completed)];
  migrated.tasks=[structuredClone(completed)];
  legacy.tasks.push({shopId:'1',productId:'manual:87654321',status:'failed'});
  assert.equal(hasUnresolvedWork(root,io),true,'部分迁移不能确认');
  legacy.tasks.pop();
  migrated.tasks[0].result.productId='3800000000000000002';
  assert.equal(hasUnresolvedWork(root,io),true,'同一商品的终态证据冲突不能确认');
  migrated.tasks[0]=structuredClone(completed);
  migrated.tasks[0].carrier.spu='another-spu';
  assert.equal(hasUnresolvedWork(root,io),true,'承载资料不一致不能确认');
  migrated.tasks[0]=structuredClone(completed);
  migrated.tasks[0].productVersion='another-version';
  assert.equal(hasUnresolvedWork(root,io),true,'商品版本不一致不能确认');
  migrated.tasks[0]=structuredClone(completed);
  migrated.tasks[0].receiptSku={skuCount:1};
  assert.equal(hasUnresolvedWork(root,io),true,'SKU 回执资料不一致不能确认');
  migrated.tasks[0]=structuredClone(completed);
  delete migrated.tasks[0].receipt;
  assert.equal(hasUnresolvedWork(root,io),true,'终态回执证据缺失不能确认');
  migrated.tasks[0]=structuredClone(completed);
  migrated.tasks[0].status='failed';
  assert.equal(hasUnresolvedWork(root,io),true,'同一商品状态冲突不能确认');
  migrated.tasks[0]=structuredClone(completed);
  legacy.tasks[0].status='submitting';
  assert.equal(hasUnresolvedWork(root,io),true,'旧提交未确认不能仅凭新状态当成终态证据');
  migrated.tasks[0]={...structuredClone(completed),status:'failed',message:'平台拒绝'};
  legacy.tasks[0].status='uncertain';
  assert.equal(hasUnresolvedWork(root,io),true,'旧结果待确认时不能只凭新记录的失败文案结案');
  legacy.tasks[0]=structuredClone(migrated.tasks[0]);
  assert.equal(hasUnresolvedWork(root,io),false,'旧记录本身已确定失败且新记录完整一致');
  legacy.tasks[0]=structuredClone(completed);
  migrated.tasks[0]=structuredClone(completed);
  migrated.id='unrelated-job';
  assert.equal(hasUnresolvedWork(root,io),true,'不同任务不能当作旧任务迁移完成的证据');
  migrated.id='same-job';
  dirs.set(at('account-jobs',other,'listing-receipts'),[dir('e'.repeat(64)+'-1.json','file')]);
  assert.equal(hasUnresolvedWork(root,io),true);
  dirs.set(at('account-jobs',other,'listing-receipts'),[]);
  legacy.pendingTasks=[{accountKey:owner,shopId:'1',productId:'manual:87654321',status:'uncertain'}];
  assert.equal(hasUnresolvedWork(root,io),true,'本账号待确认行不能因新任务缺行而消失');
  legacy.pendingTasks=[{accountKey:other,shopId:'2',productId:'manual:87654321',status:'uncertain'}];
  assert.equal(hasUnresolvedWork(root,io),true,'其他账号的旧待确认不能被迁移记录掩盖');
  files.set(at('account-jobs',other,'publisher-job.json'),{id:'unrelated-job',accountKey:other,status:'finished',tasks:[]});
  assert.equal(hasUnresolvedWork(root,io),true,'其他账号的新任务也不能掩盖旧待确认');
  files.get(at('account-jobs',other,'publisher-job.json')).id='same-job';
  assert.equal(hasUnresolvedWork(root,io),true,'同任务编号也不能覆盖其他账号缺失的待确认行');
  legacy.pendingTasks=[];
  files.get(at('account-jobs',other,'publisher-job.json')).accountKey=owner;
  assert.equal(hasUnresolvedWork(root,io),true,'账号目录与任务账号不一致必须待核查');
  files.get(at('account-jobs',other,'publisher-job.json')).accountKey=other;
  delete legacy.id;
  assert.equal(hasUnresolvedWork(root,io),true,'没有任务编号时不能证明旧记录已经迁移');
});

test('an unreadable live record is never treated as idle', () => {
  const io={readFileSync:()=>{throw new Error('access denied');},readdirSync:()=>[]};
  assert.equal(hasUnresolvedWork(path.resolve('synthetic-profile'),io),true);
});

test('当前账号不能证明旧记录的归属，也不能据此解除待确认保护',()=>{
  const root=path.resolve('synthetic-legacy-owner'),owner='a'.repeat(64),files=new Map(),dirs=new Map();
  const dir=name=>({name,isDirectory:()=>true});
  const at=(...items)=>path.join(root,...items);
  const missing=()=>{throw Object.assign(new Error('missing'),{code:'ENOENT'});};
  const io={readFileSync:file=>files.has(file)?JSON.stringify(files.get(file)):missing(),
    readdirSync:folder=>dirs.has(folder)?dirs.get(folder):missing()};
  files.set(at('publisher-state.json'),{version:1,vendor:{}});
  dirs.set(at('account-jobs'),[dir(owner)]);
  const legacy={id:'same-job',status:'finished',tasks:[{shopId:'1',productId:'manual:12345678',status:'success'}]};
  files.set(at('publisher-job.json'),legacy);
  files.set(at('account-jobs',owner,'publisher-job.json'),{...legacy,accountKey:owner});
  assert.equal(hasUnresolvedWork(root,io,{legacyOwner:owner}),true);
  legacy.accountKey=owner;legacy.tasks[0].accountKey='b'.repeat(64);
  assert.equal(hasUnresolvedWork(root,io,{legacyOwner:owner}),true,'父账号与当前行冲突不能当作安全');
});

test('current child worker evidence cannot be hidden by a finished parent',()=>{
  const root=path.resolve('synthetic-workers'),account='a'.repeat(64),jobId='12345678-1234-1234-1234-123456789abc';
  const files=new Map(),dirs=new Map(),at=(...parts)=>path.join(root,...parts);
  const dir=(name,type='directory')=>({name,isDirectory:()=>type==='directory',isFile:()=>type==='file'});
  const missing=()=>{throw Object.assign(new Error('missing'),{code:'ENOENT'});};
  const io={readFileSync:file=>files.has(file)?JSON.stringify(files.get(file)):missing(),
    readdirSync:folder=>dirs.has(folder)?dirs.get(folder):missing()};
  const accountDir=at('account-jobs',account),workerDir=at('account-jobs',account,'store-workers',jobId,'101');
  files.set(at('publisher-state.json'),{version:1,vendor:{}});
  dirs.set(at('account-jobs'),[dir(account)]);
  const row={shopId:'101',productId:'manual:12345678',status:'success',attempted:true};
  files.set(path.join(accountDir,'publisher-job.json'),{id:jobId,accountKey:account,status:'finished',workerShops:['101'],tasks:[row]});
  dirs.set(at('account-jobs',account,'store-workers',jobId),[dir('101')]);
  const child={parentJobId:jobId,accountKey:account,status:'running',tasks:[{...row,status:'submitting'}]};
  files.set(path.join(workerDir,'publisher-job.json'),child);
  assert.equal(hasUnresolvedWork(root,io),true,'child may still have an unknown write');
  child.status='finished';child.tasks=[{...row}];
  dirs.set(workerDir,[dir('publisher-job.json.123','file')]);
  assert.equal(hasUnresolvedWork(root,io),true,'interrupted child write is evidence');
  dirs.set(workerDir,[]);
  assert.equal(hasUnresolvedWork(root,io),false,'matching terminal child is safe');
  child.tasks[0].productId='manual:87654321';
  assert.equal(hasUnresolvedWork(root,io),true,'other product is not the parent result');
  child.tasks[0].productId=row.productId;child.accountKey='b'.repeat(64);
  assert.equal(hasUnresolvedWork(root,io),true,'other account cannot satisfy this parent');
  dirs.set(at('account-jobs',account,'store-workers',jobId),[]);
  assert.equal(hasUnresolvedWork(root,io),true,'a missing worker cannot prove its submitted row completed');
});

test('a rejected receipt and unsent or unreadable feedback block the account across restarts', () => {
  const root=path.resolve('synthetic-delivery'), owner='a'.repeat(64), other='b'.repeat(64);
  const files=new Map(),dirs=new Map();
  const dir=(name,type='directory')=>({name,isDirectory:()=>type==='directory',isFile:()=>type==='file'});
  const at=(...items)=>path.join(root,...items);
  const missing=()=>{throw Object.assign(new Error('missing'),{code:'ENOENT'});};
  const io={readFileSync:file=>files.has(file)?JSON.stringify(files.get(file)):missing(),
    readdirSync:folder=>dirs.has(folder)?dirs.get(folder):missing()};
  files.set(at('publisher-state.json'),{version:1,vendor:{}});
  dirs.set(at('account-jobs'),[dir(owner),dir(other)]);
  files.set(at('account-jobs',owner,'publisher-job.json'),{status:'finished',tasks:[]});
  files.set(at('account-jobs',other,'publisher-job.json'),{status:'finished',tasks:[]});
  const receiptDir=at('account-jobs',other,'listing-receipts');
  for(const suffix of ['', '.conflict','.invalid','.writing']) {
    dirs.set(receiptDir,[dir('e'.repeat(64)+'-1.json'+suffix,'file')]);
    assert.equal(hasUnresolvedWork(root,io),true,suffix||'pending');
  }
  dirs.set(receiptDir,[]);
  const feedbackDir='feedback-'+'f'.repeat(16), feedbackPath=at('account-jobs',other,feedbackDir);
  dirs.set(at('account-jobs',other),[dir(feedbackDir)]);
  assert.equal(hasUnresolvedWork(root,io),true,'existing feedback directory without a file is unknown');
  const outbox=path.join(feedbackPath,'listing-feedback-outbox.json');
  files.set(outbox,{});assert.equal(hasUnresolvedWork(root,io),true,'invalid outbox is unknown');
  files.set(outbox,[{productId:'manual:12345678'}]);
  assert.equal(hasUnresolvedWork(root,io),true,'other account has unsent feedback');
  files.set(outbox,[]);assert.equal(hasUnresolvedWork(root,io),false,'empty outbox is delivered');
  dirs.set(feedbackPath,[dir('listing-feedback-outbox.json.tmp','file')]);
  assert.equal(hasUnresolvedWork(root,io),true,'an interrupted replacement remains unknown');
  dirs.set(feedbackPath,[]);assert.equal(hasUnresolvedWork(root,io),false);
  dirs.set(at('account-jobs',other),[dir(feedbackDir,'file')]);
  assert.equal(hasUnresolvedWork(root,io),true,'a replaced directory is unknown');
});

test('existing accounts or profile directories with missing settings are unknown',()=>{
  const root=path.resolve('synthetic-missing-state'),profile='c'.repeat(32),account='a'.repeat(64);
  const files=new Map(),dirs=new Map();
  const entry=name=>({name,isDirectory:()=>true});
  const at=(...items)=>path.join(root,...items);
  const missing=()=>{throw Object.assign(new Error('missing'),{code:'ENOENT'});};
  const io={readFileSync:file=>files.has(file)?JSON.stringify(files.get(file)):missing(),
    readdirSync:folder=>dirs.has(folder)?dirs.get(folder):missing()};
  assert.equal(hasUnresolvedWork(root,io),false,'fresh profile without any data');
  dirs.set(at('account-jobs'),[entry(account)]);
  assert.equal(hasUnresolvedWork(root,io),true,'root settings missing with an existing account');
  dirs.set(at('account-jobs'),[]);files.set(at('publisher-state.json'),{version:1,vendor:{}});
  dirs.set(at('browser-profiles'),[entry(profile)]);
  assert.equal(hasUnresolvedWork(root,io),true,'existing profile has no settings');
  files.set(at('browser-profiles',profile,'publisher-state.json'),{version:1,vendor:{}});
  assert.equal(hasUnresolvedWork(root,io),false);
});
