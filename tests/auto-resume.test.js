import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ParallelStoreRunner} from '../src/parallel-store-runner.js';
import {snapshotResumePlan,restoreResumePlan,queuedRound,validateResumeRoute} from '../src/resume-plan.js';
import {stopReason,nextQuotaReset} from '../src/job-stop-reason.js';
import {resumableWindows,startupWindows} from '../src/resume-windows.js';
import {identity} from '../src/live-fetch.js';
import {reconcileUncertain} from '../src/task-outcome.js';
import {upgradeLegacyJob} from '../src/legacy-resume.js';
import {resumeLegacyJob} from '../scripts/resume-legacy-job.js';
import {createHash} from 'node:crypto';

function makePlan(){
  const plan=['1','2'].map(id=>({shop:{id,name:'店'+id},groupId:'g-'+id,freightId:'7'+id,
    productIds:['item-'+id+'a','item-'+id+'b']}));
  return {profileId:'a'.repeat(32),saleType:2,streamChecks:true,plan,
    results:plan.map(target=>({shopId:target.shop.id,reports:target.productIds.map(id=>({id,title:id,issues:[],pendingCheck:true}))}))};
}
function dir(t){const p=fs.mkdtempSync(path.join(os.tmpdir(),'resume-listing-'));t.after(()=>fs.rmSync(p,{recursive:true,force:true}));return p;}
function save(directory,prepared,auth,tasks){
  fs.mkdirSync(directory,{recursive:true});
  fs.writeFileSync(path.join(directory,'publisher-job.json'),JSON.stringify({parentJobId:prepared.parentJobId,
    accountKey:auth.accountKey,status:'finished',tasks}));
}

test('限频冷却后只继续未执行商品，成功和待确认商品不再提交',async t=>{
  const directory=dir(t),prepared=makePlan(),attempts=[],waits=[];let manager,round=0,arrived=0,ready;
  const bothReady=new Promise(resolve=>{ready=resolve;});
  manager=new ParallelStoreRunner({directory,sleep:async ms=>{waits.push(ms);round++;},retryBaseMs:10,
    workerFactory:({directory:folder,onJournal})=>({
      stop:()=>{},run:async input=>{
        const target=input.prepared.plan[0],shop=target.shop.id;
        const tasks=target.productIds.map(productId=>({shopId:shop,shopName:target.shop.name,productId,
          status:round===0?(productId.endsWith('a')?'success':shop==='1'?'uncertain':'queued'):'success',
          ...(round===0&&shop==='1'&&productId.endsWith('b')?{carrier:{spu:'blocked',co:'123'},progressId:'p1'}:{})}));
        attempts.push({shop,ids:[...target.productIds],locks:structuredClone(input.prepared.pendingLocks)});
        save(folder,input.prepared,input.auth,tasks);onJournal();
        if(round===0){if(++arrived===2)ready();await bothReady;}
        if(round===0&&shop==='1')manager.stopOthers(null,Object.assign(new Error('操作过于频繁'),{code:'VENDOR_PAUSE',rateLimited:true}));
        return {status:round===0?'stopped':'finished',tasks};
      }
    })});
  const job=await manager.run({auth:{accountKey:'account'},prepared});
  assert.deepEqual(job.tasks.map(x=>x.status),['success','uncertain','success','success']);
  assert.equal(job.lastPauseReason.kind,'rate_limit');assert.deepEqual(waits,[10]);
  const second=attempts.filter(row=>row.ids.includes('item-2b')&&row.ids.length===1);
  assert.equal(second.length,1);assert.deepEqual(second[0].ids,['item-2b']);
  assert.ok(second[0].locks.keys.includes(JSON.stringify(['blocked','123'])));
  assert.equal(attempts.filter(row=>row.ids.includes('item-1b')).length,1);
  assert.equal(job.tasks[1].progressId,'p1');
});

test('手动停止冷却中的任务不会自动重启，并保存停止原因',async t=>{
  const directory=dir(t),prepared=makePlan();let manager,calls=0;
  manager=new ParallelStoreRunner({directory,sleep:async()=>manager.stop(),retryBaseMs:1,
    workerFactory:({directory:folder,onJournal})=>({stop:()=>{},run:async input=>{
      calls++;const target=input.prepared.plan[0],tasks=target.productIds.map(productId=>({
        shopId:target.shop.id,productId,status:'queued'}));
      save(folder,input.prepared,input.auth,tasks);onJournal();
      manager.stopOthers(null,Object.assign(new Error('请求频繁'),{code:'VENDOR_PAUSE',rateLimited:true}));
      return {status:'stopped',tasks};
    }})});
  const job=await manager.run({auth:{accountKey:'account'},prepared});
  assert.equal(job.status,'stopped');assert.equal(job.stopReason.kind,'manual');assert.equal(job.autoResume,false);
  assert.ok(job.tasks.some(x=>x.status==='queued'));assert.ok(calls<=2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory,'publisher-job.json'))).stopReason.kind,'manual');
});

test('单店每日额度用完时其他店继续，次日只继续该店未执行商品',async t=>{
  const directory=dir(t),prepared=makePlan(),ran=[],waits=[];let clock=Date.parse('2026-11-25T15:59:00Z'),day=0;
  const manager=new ParallelStoreRunner({directory,now:()=>clock,sleep:async ms=>{waits.push(ms);clock+=ms;day++;},
    workerFactory:({directory:folder,onJournal})=>({stop:()=>{},run:async input=>{
      const target=input.prepared.plan[0],shop=target.shop.id;ran.push([day,shop,...target.productIds]);
      const tasks=target.productIds.map(productId=>({shopId:shop,groupId:target.groupId,productId,
        status:shop==='1'&&day===0?(productId.endsWith('a')?'failed':'queued'):'success'}));
      save(folder,input.prepared,input.auth,tasks);onJournal();
      return shop==='1'&&day===0?{status:'stopped',tasks,stopReason:{kind:'quota',code:'110102163',message:'今日发品上限'}}:
        {status:'finished',tasks};
    }})});
  const result=await manager.run({auth:{accountKey:'account'},prepared});
  assert.deepEqual(result.tasks.map(row=>row.status),['failed','success','success','success']);
  assert.deepEqual(waits,[90000]);assert.equal(nextQuotaReset(Date.parse('2026-11-25T15:59:00Z')),Date.parse('2026-11-25T16:00:30Z'));
  assert.ok(ran.some(row=>row[0]===0&&row[1]==='2'));assert.ok(ran.some(row=>row[0]===1&&row[1]==='1'&&row[2]==='item-1b'));
  assert.equal(ran.filter(row=>row.includes('item-1a')).length,1);
});

test('重建原店铺和运费设置，只选择仍未执行的商品',()=>{
  const prepared=makePlan(),job={autoResume:true,accountKey:'account',saleType:2,
    resumePlan:{version:1,profileId:prepared.profileId,targets:prepared.plan.map(t=>({shopId:t.shop.id,shopName:t.shop.name,
      groupId:t.groupId,freightId:t.freightId,productIds:t.productIds}))},
    tasks:[{shopId:'1',groupId:'g-1',productId:'item-1a',status:'success'}, {shopId:'1',groupId:'g-1',productId:'item-1b',status:'uncertain',carrier:{spu:'s',co:'1'}},
      {shopId:'2',groupId:'g-2',productId:'item-2a',status:'queued'},{shopId:'2',groupId:'g-2',productId:'item-2b',status:'failed'}]};
  assert.equal(restoreResumePlan(job,'b'.repeat(32)),null);
  const restored=restoreResumePlan(job,prepared.profileId),round=queuedRound(restored,job);
  assert.equal(round.plan.length,1);assert.equal(round.plan[0].shop.id,'2');assert.equal(round.plan[0].freightId,'72');
  assert.deepEqual(round.plan[0].productIds,['item-2a']);assert.equal(round.pendingTasks.length,1);
  assert.ok(round.pendingLocks.keys.includes(JSON.stringify(['s','1'])));
  assert.doesNotThrow(()=>validateResumeRoute(job,restored));
  restored.plan[0].freightId='99';assert.throws(()=>validateResumeRoute(job,restored),/运费模板/);
  job.tasks[2].groupId='other';assert.throws(()=>restoreResumePlan(job,prepared.profileId),/不一致/);
});

test('旧任务没有原始路由和手动停止任务不会自动恢复',()=>{
  assert.equal(restoreResumePlan({tasks:[],autoResume:true},'a'.repeat(32)),null);
  assert.equal(restoreResumePlan({tasks:[],autoResume:false,resumePlan:{version:1,profileId:'a'.repeat(32),targets:[{}]}},'a'.repeat(32)),null);
});

test('进程重启后沿用原任务 ID 和全部历史，只运行原任务中的排队商品',async t=>{
  const directory=dir(t),original=makePlan(),ran=[];
  const job={id:'11111111-1111-4111-8111-111111111111',accountKey:'account',status:'stopped',autoResume:true,saleType:2,
    resumePlan:{version:1,profileId:original.profileId,targets:original.plan.map(t=>({shopId:t.shop.id,shopName:t.shop.name,
      groupId:t.groupId,freightId:t.freightId,productIds:t.productIds}))},
    tasks:[{shopId:'1',groupId:'g-1',productId:'item-1a',status:'success',result:{productId:'existing'}},
      {shopId:'1',groupId:'g-1',productId:'item-1b',status:'uncertain',carrier:{spu:'s',co:'1'}},
      {shopId:'2',groupId:'g-2',productId:'item-2a',status:'queued'},
      {shopId:'2',groupId:'g-2',productId:'item-2b',status:'failed',message:'规格不符'}]};
  const prepared=restoreResumePlan(job,original.profileId);prepared.resumeJob=job;
  const manager=new ParallelStoreRunner({directory,workerFactory:({directory:folder,onJournal})=>({stop:()=>{},run:async input=>{
    const target=input.prepared.plan[0];ran.push(...target.productIds);
    const tasks=target.productIds.map(productId=>({shopId:target.shop.id,groupId:target.groupId,productId,status:'success'}));
    save(folder,input.prepared,input.auth,tasks);onJournal();return {status:'finished',tasks};
  }})});
  const result=await manager.run({auth:{accountKey:'account'},prepared});
  assert.equal(result.id,job.id);assert.deepEqual(ran,['item-2a']);
  assert.deepEqual(result.tasks.map(row=>row.status),['success','uncertain','success','failed']);
  assert.equal(result.tasks[0].result.productId,'existing');assert.equal(result.tasks[3].message,'规格不符');
});

test('资料包任务重启时只恢复原店的包编号、商品版本和图片顺序',async t=>{
  const directory=dir(t),ran=[],prepared=makePlan(),productId='manual:23300000',productVersion='c'.repeat(64);
  const images=['https://example.test/1.jpg','https://example.test/2.jpg','https://example.test/3.jpg'];
  prepared.closure={libraryBase:'https://example.test',batchId:'12345678-1234-4123-8123-123456789012'};
  prepared.plan=prepared.plan.map((target,index)=>({...target,productIds:[productId],expectedVersions:{[productId]:productVersion},
    listingPackages:{[productId]:{...prepared.closure,schemaVersion:1,packageId:(index?'b':'a').repeat(64),
      shopId:target.shop.id,groupId:target.groupId,productId,productVersion,sourcePlatform:'jushuitan',sourceProductId:'资料一',
      mainImageUrls:index?[...images].reverse():images}}}));
  const file=path.join(directory,'publisher-job.json');
  fs.writeFileSync(file,JSON.stringify({id:'11111111-1111-4111-8111-111111111111',accountKey:'account',status:'stopped',
    autoResume:true,saleType:2,resumePlan:snapshotResumePlan(prepared),tasks:prepared.plan.map((target,index)=>({
      shopId:target.shop.id,groupId:target.groupId,productId,status:index?'queued':'success'}))}));
  const job=JSON.parse(fs.readFileSync(file,'utf8')),restored=restoreResumePlan(job,prepared.profileId);
  assert.equal(job.resumePlan.version,2);
  const changed=structuredClone(restored);
  changed.plan[1].listingPackages[productId].mainImageUrls.reverse();
  assert.throws(()=>validateResumeRoute(job,changed),/资料包不一致/);
  restored.resumeJob=job;
  const manager=new ParallelStoreRunner({directory,workerFactory:({directory:folder,onJournal})=>({stop:()=>{},run:async input=>{
    const target=input.prepared.plan[0];
    ran.push(target.listingPackages[productId]);
    const tasks=[{shopId:target.shop.id,productId,status:'success'}];
    save(folder,input.prepared,input.auth,tasks);onJournal();return {status:'finished',tasks};
  }})});
  const result=await manager.run({auth:{accountKey:'account'},prepared:restored});
  assert.deepEqual(ran,[prepared.plan[1].listingPackages[productId]]);
  assert.deepEqual(result.tasks.map(row=>row.status),['success','success']);
});

test('停止原因包含类型和平台编号，但不保存敏感信息',()=>{
  const reason=stopReason(Object.assign(new Error('失败 Bearer private-value'),{code:'VENDOR_PAUSE',vendorCode:'1020200'}));
  assert.equal(reason.vendorCode,'1020200');assert.doesNotMatch(JSON.stringify(reason),/private-value/);
});

test('重启时只重新打开原任务绑定的比特窗口',t=>{
  const root=dir(t),profile='a'.repeat(32),other='b'.repeat(32);
  const token='x.'+Buffer.from(JSON.stringify({coId:'company',uid:'user'})).toString('base64url')+'.x';
  const accountKey=identity(token).key;
  for(const id of [profile,other]){
    const folder=path.join(root,'browser-profiles',id);fs.mkdirSync(folder,{recursive:true});
    fs.writeFileSync(path.join(folder,'publisher-state.json'),JSON.stringify({vendor:{profileId:id,profileName:'店铺 '+id[0],secret:'opaque'}}));
  }
  const folder=path.join(root,'account-jobs',accountKey);fs.mkdirSync(folder,{recursive:true});
  const job={accountKey,status:'stopped',autoResume:true,saleType:2,stopReason:{kind:'worker'},
    resumePlan:{version:1,profileId:profile,targets:[{shopId:'1',shopName:'店',groupId:'g',freightId:'7',productIds:['item']}]},
    tasks:[{shopId:'1',groupId:'g',productId:'item',status:'queued'}]};
  fs.writeFileSync(path.join(folder,'publisher-job.json'),JSON.stringify(job));
  const decrypt=()=>JSON.stringify({token});
  assert.deepEqual(resumableWindows({dataRoot:root,decrypt}).map(x=>x.id),[profile]);
  assert.deepEqual(resumableWindows({dataRoot:root,decrypt,primaryId:profile}),[]);
  const profileState=path.join(root,'browser-profiles',profile,'publisher-state.json');
  fs.writeFileSync(profileState,JSON.stringify({vendor:{profileId:profile,profileName:'店铺 a',secret:'opaque'},
    remote:{enabled:true,profileId:profile,workerId:'w',workerToken:'encrypted',accountKey}}));
  assert.deepEqual(startupWindows({dataRoot:root,decrypt}),[{id:profile,name:'店铺 a',background:false}]);
  job.autoResume=false;fs.writeFileSync(path.join(folder,'publisher-job.json'),JSON.stringify(job));
  assert.deepEqual(resumableWindows({dataRoot:root,decrypt}),[]);
});

test('重启时只打开有未完成单店任务且账号匹配的比特窗口',t=>{
  const root=dir(t),profile='a'.repeat(32),wrong='b'.repeat(32),done='c'.repeat(32);
  const token='x.'+Buffer.from(JSON.stringify({coId:'company',uid:'user'})).toString('base64url')+'.x';
  const owner=identity(token).key;
  for(const [id,accountKey,status] of [[profile,owner,'running'],[wrong,'f'.repeat(64),'queued'],[done,owner,'finished']]){
    const folder=path.join(root,'browser-profiles',id);fs.mkdirSync(folder,{recursive:true});
    fs.writeFileSync(path.join(folder,'publisher-state.json'),JSON.stringify({vendor:{profileId:id,profileName:'窗口 '+id[0],secret:'opaque'},
      localStoreTasks:{task:{profileId:id,accountKey,status}}}));
  }
  assert.deepEqual(resumableWindows({dataRoot:root,decrypt:()=>JSON.stringify({token})}).map(row=>row.id),[profile]);
});

test('重启后已启用的 AI 接收窗口自动在后台恢复，未配对或已停用的窗口不启动',t=>{
  const root=dir(t),enabled='a'.repeat(32),disabled='b'.repeat(32),wrong='c'.repeat(32),primary='d'.repeat(32);
  const write=(id,remote)=>{
    const folder=path.join(root,'browser-profiles',id);fs.mkdirSync(folder,{recursive:true});
    fs.writeFileSync(path.join(folder,'publisher-state.json'),JSON.stringify({vendor:{profileId:id,profileName:'窗口',secret:'opaque'},remote}));
  };
  const remote=id=>({enabled:true,profileId:id,workerId:'e'.repeat(32),workerToken:'encrypted',accountKey:'f'.repeat(64)});
  write(enabled,remote(enabled));write(disabled,{...remote(disabled),enabled:false});
  write(wrong,remote(enabled));write(primary,remote(primary));
  assert.deepEqual(startupWindows({dataRoot:root,decrypt:()=>'',primaryId:primary}),[{id:enabled,name:'窗口',background:true}]);
});

test('自动恢复只查询待确认结果，不重新提交且无进度号继续保留',async()=>{
  const tasks=[{status:'uncertain',shopId:'1',productId:'a',progressId:'p1',carrierLeaseId:'lease'},
    {status:'uncertain',shopId:'1',productId:'b'}, {status:'queued',shopId:'1',productId:'c'}];
  const calls=[],released=[];let saves=0;
  await reconcileUncertain({tasks,save:()=>saves++,onRecover:async row=>{released.push(row.productId);return true;},
    api:{progress:async(id,shop)=>{calls.push([id,shop]);return {progressInfo:[{isEnd:true,successInfo:{productId:'online'}}]};}}});
  assert.deepEqual(calls,[['p1','1']]);assert.deepEqual(tasks.map(row=>row.status),['success','uncertain','queued']);
  assert.deepEqual(released,['a']);assert.equal(tasks[0].carrierLeaseId,undefined);assert.equal(saves,2);
});

test('同一待确认记录出现两份时只查一次并同步结果',async()=>{
  const original={status:'uncertain',shopId:'1',productId:'a',progressId:'p1',carrierLeaseId:'lease'};
  const tasks=[original,{...original}];let reads=0,releases=0;
  await reconcileUncertain({tasks,api:{progress:async()=>{reads++;return {progressInfo:[{isEnd:true,successInfo:{productId:'online'}}]};}},
    onRecover:async()=>{releases++;return true;}});
  assert.equal(reads,1);assert.equal(releases,1);
  assert.deepEqual(tasks.map(row=>row.status),['success','success']);
  assert.deepEqual(tasks.map(row=>row.carrierLeaseId),[undefined,undefined]);
});

test('仅明确指定的旧任务可接续：账号、店铺、分组和两份记录必须吻合',()=>{
  const id='11111111-1111-4111-8111-111111111111',accountKey='a'.repeat(64),profileId='b'.repeat(32),
    groupId='12345678-1234-1234-1234-123456789012';
  const tasks=[{shopId:'1',shopName:'店',groupId,productId:'douyin:12345678',status:'queued'},
    {shopId:'1',shopName:'店',groupId,productId:'douyin:87654321',status:'uncertain',carrier:{spu:'s',co:'1'}}];
  const job={id,accountKey,status:'stopped',saleType:2,workerShops:['1'],tasks};
  const selected={shopIds:['1'],shopSettings:{'1':{groupId,freightId:'77'}}};
  const child={parentJobId:id,accountKey,status:'stopped',tasks:structuredClone(tasks)};
  const args={job,children:{'1':child},profileId,selected,expectedJobId:id};
  const upgraded=upgradeLegacyJob(args);
  assert.equal(upgraded.queued,1);assert.equal(upgraded.job.resumePlan.targets[0].freightId,'77');
  assert.equal(upgraded.job.tasks[1].status,'uncertain');assert.equal(job.autoResume,undefined);
  child.tasks[0].attempted=true;
  assert.throws(()=>upgradeLegacyJob(args),/可能已提交/);
  child.tasks[0].attempted=false;selected.shopSettings['1'].groupId='ffffffff-ffff-ffff-ffff-ffffffffffff';
  assert.throws(()=>upgradeLegacyJob(args),/分组不一致/);
});

test('旧任务迁移必须核对原记录指纹并保留备份，不重发待确认商品',t=>{
  const appdata=dir(t),root=path.join(appdata,'jushuitan-douyin-publisher'),accountKey='a'.repeat(64),profileId='b'.repeat(32);
  const jobId='11111111-1111-4111-8111-111111111111',groupId='22222222-2222-4222-8222-222222222222';
  const tasks=[{shopId:'1',groupId,productId:'12345678',status:'queued'},
    {shopId:'1',groupId,productId:'12345679',status:'uncertain',progressId:'p1'}];
  const job={id:jobId,accountKey,saleType:2,status:'stopped',workerShops:['1'],tasks};
  const directory=path.join(root,'account-jobs',accountKey),child=path.join(directory,'store-workers',jobId,'1');
  const profile=path.join(root,'browser-profiles',profileId);fs.mkdirSync(child,{recursive:true});fs.mkdirSync(profile,{recursive:true});
  const file=path.join(directory,'publisher-job.json'),old=JSON.stringify(job);
  fs.writeFileSync(file,old);fs.writeFileSync(path.join(child,'publisher-job.json'),JSON.stringify({parentJobId:jobId,accountKey,status:'stopped',tasks}));
  fs.writeFileSync(path.join(profile,'publisher-state.json'),JSON.stringify({vendor:{profileId,secret:'encrypted'},
    selected:{shopIds:['1'],shopSettings:{'1':{groupId,freightId:'77'}}}}));
  const before=process.env.APPDATA;process.env.APPDATA=appdata;t.after(()=>{if(before===undefined)delete process.env.APPDATA;else process.env.APPDATA=before;});
  const args={accountKey,profileId,jobId,expectedHash:createHash('sha256').update(old).digest('hex'),expectedQueued:1,expectedUncertain:1};
  assert.throws(()=>resumeLegacyJob({...args,expectedHash:'f'.repeat(64)}),/已变化/);
  assert.equal(fs.readFileSync(file,'utf8'),old);
  const result=resumeLegacyJob(args),saved=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.equal(result.queued,1);assert.equal(saved.tasks[1].status,'uncertain');
  assert.equal(fs.readFileSync(path.join(root,'backups',result.backup),'utf8'),old);
  assert.throws(()=>resumeLegacyJob(args),/已变化/);
});

test('品牌随原店铺快照恢复，没设置品牌的旧任务保持原行为',()=>{
  const p=makePlan(),choice={id:'77',name:'甲牌'};
  p.plan[0].shopBrand=choice;
  const job={autoResume:true,resumePlan:snapshotResumePlan(p),saleType:p.saleType,
    tasks:p.plan.flatMap(t=>t.productIds.map(productId=>({shopId:t.shop.id,groupId:t.groupId,productId,status:'queued'})))};
  choice.name='后来修改';
  const restored=restoreResumePlan(job,p.profileId);
  assert.deepEqual(restored.plan.map(t=>t.shopBrand),[{id:'77',name:'甲牌'},undefined]);
  validateResumeRoute(job,restored);
  assert.throws(()=>validateResumeRoute(job,p),/品牌/);
});
