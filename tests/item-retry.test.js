import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {ParallelStoreRunner} from '../src/parallel-store-runner.js';
import {PublisherRunner} from '../src/publisher.js';
import {VendorApi} from '../src/vendor-api.js';
import {prepareProductMedia} from '../src/product-media.js';
import {restoreResumePlan,queuedRound} from '../src/resume-plan.js';
import {scheduleItemRetry} from '../src/item-retry.js';
import {SharedProductChecks} from '../src/shared-product-checks.js';
import {submitListing} from '../src/listing-submission.js';
import {waitForListingResult} from '../src/listing-outcome.js';
import {mergeStoreJournals} from '../src/recovery.js';
import {listFreight,categoryProperties,categoryTree} from '../src/shops.js';
import {CloudClient} from '../src/cloud.js';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'listing-item-retry-'));
console.log('模拟记录',root);
const network=(code='VENDOR_NETWORK')=>Object.assign(new Error('连接中断'),{code});
const auth={accountKey:'a'.repeat(64)};
const start=Date.parse('2026-12-12T04:00:00Z');

function runStores(name,count,execute,{ids=['A','B','C'],onWait,stream=false,inspect,previous,account=auth,api={},now=start}={}){
  const directory=path.join(root,name),waits=[],calls=[],lastAttemptByShop=new Map();
  const plan=Array.from({length:count},(_,i)=>({shop:{id:String(i+1),name:'店'+(i+1)},groupId:'g',freightId:'7',productIds:ids}));
  const prepared={profileId:'a'.repeat(32),accountKey:account.accountKey,saleType:2,streamChecks:stream,plan,
    results:plan.map(t=>({shopId:t.shop.id,reports:ids.map(id=>({id,title:id,issues:[],pendingCheck:stream}))})),
    ...(previous?{resumeJob:previous}:{})};
  let slots=0;
  const manager=new ParallelStoreRunner({directory,now:()=>now,acquireWorker:async()=>{slots++;return ()=>slots--;},
    sleep:async ms=>{
      assert.equal(slots,0);waits.push(ms);assert.ok(waits.length<=10,'unexpected loop');
      await onWait?.(manager,ms);now+=ms;
    },
    workerFactory:opts=>{
      const worker=new PublisherRunner({...opts,auth:account,cloud:{edit:async()=>({}),detail:async()=>({})},api,
        now:()=>now,sleep:async ms=>{now+=ms;},lastAttemptByShop,shopMedia:opts.mediaCache,inspect});
      worker.one=async(target,report,row,mode,lease,prefetch)=>{
        await prefetch;
        calls.push([row.shopId,report.id]);
        return execute({worker,row,lease,now});
      };
      return {run:input=>worker.run(input.prepared),stop:reason=>worker.stop(reason)};
    }});
  return manager.run({prepared,auth:account}).then(job=>({job,waits,calls,manager,directory}));
}

test('同店一件故障让出资料和执行位，后续先提交；20 和 50 店跨两窗口各自只提交一次',async()=>{
  for(const count of [20,50]){
    await Promise.all(['a','b'].map(async w=>{
      const sent=new Set(),held=new Set(),firstFailed=new Set(),sequence=new Map(),order=new Map();
      const result=await runStores(w+count,count,async({row,lease})=>{
        const k=row.shopId+'-'+row.productId;
        assert.ok(!held.has(row.shopId));held.add(row.shopId);
        lease.release=async({hold})=>{assert.equal(hold,false);held.delete(row.shopId);};
        if(row.productId==='A'&&!firstFailed.has(k)){
          firstFailed.add(k);
          throw network(Number(row.shopId)%2?'CLOUD_NETWORK':'VENDOR_NETWORK');
        }
        sequence.set(k,(sequence.get(k)||0)+1);
        order.set(row.shopId,(order.get(row.shopId)||'')+row.productId);
        sent.add(k);
        return {productId:w+'-'+k};
      },{account:{accountKey:w.repeat(64)}});
      assert.equal(held.size,0);assert.equal(result.job.status,'finished');
      assert.equal(sent.size,count*3);assert.equal(result.calls.length,count*4);
      for(const row of result.job.tasks){
        const key=row.shopId+'-'+row.productId;
        assert.equal(row.status,'success');assert.equal(sequence.get(key),1);
        assert.equal(row.result.productId,w+'-'+key);assert.equal(order.get(row.shopId),'BCA');
        assert.equal(row.itemRetry,undefined);
        if(row.productId==='A')assert.equal(row.lastRetry.attempts,1);
      }
    }));
  }
});

test('50 件中 4 件遇读取故障，仅释放未确认的那一件暂缓，另三件正常续跑',async()=>{
  const ids=Array.from({length:50},(_,i)=>'P'+i),attempts=new Set(),sent=[];
  const {job,calls,directory}=await runStores('release-pending',1,async({row,lease})=>{
    const id=row.productId;
    if(ids.slice(0,4).includes(id)&&!attempts.has(id)){
      attempts.add(id);
      if(id==='P1'){
        row.carrierLeaseId='f'.repeat(32);
        lease.release=async()=>{throw network();};
      }
      throw network();
    }
    sent.push(id);return {productId:id};
  },{ids});
  assert.equal(job.status,'finished');assert.equal(calls.length,53);
  assert.deepEqual(sent,[...ids.slice(4),'P0','P2','P3']);
  assert.equal(job.tasks.filter(t=>t.status==='success').length,49);
  const disk=JSON.parse(fs.readFileSync(path.join(directory,'publisher-job.json'),'utf8'));
  const row=disk.tasks[1];
  assert.equal(row.status,'deferred');assert.equal(row.receiptProblemCode,'carrier_waiting');
  assert.ok(row.carrierReleasePending);assert.equal(row.carrierLeaseId,'f'.repeat(32));
  assert.equal(row.itemRetry,undefined);assert.equal(row.lastRetry.attempts,1);
  assert.match(row.message,/未提交/);
  // A 0.3.56 parent can still say queued and keep the same lease.
  const old=structuredClone(disk);old.status='running';old.tasks[1].status='queued';
  old.tasks[1].itemRetry=row.lastRetry;old.tasks[2]={...old.tasks[2],status:'queued',result:undefined};
  const next=await runStores('release-upgrade',1,async()=>({}),{ids,previous:old});
  assert.deepEqual(next.calls,[['1','P2']]);assert.equal(next.job.tasks[1].status,'deferred');
  old.tasks[1].receiptSubmittedAt=new Date(start).toISOString();
  await assert.rejects(runStores('release-submitted',1,async()=>assert.fail(),{ids,previous:old}),/提交记录/);
});

test('预检故障最多补读三次，正常商品先执行，切换操作不重置总次数',async()=>{
  let remaining=3;
  const {job,waits,calls}=await runStores('checks',1,async()=>({}),{stream:true,
    inspect:async({productId})=>{
      if(productId==='A'&&remaining-->0)throw network();
      return {id:productId,issues:[],category:[],warnings:[]};
    }});
  assert.deepEqual(calls,[['1','B'],['1','C'],['1','A']]);
  assert.deepEqual(waits,[10000,20000]); // B/C used the first 5 seconds
  const last=job.tasks[0].lastRetry;
  assert.equal(Date.parse(last.history[1].at)-Date.parse(last.history[0].at),15000);
  assert.equal(last.attempts,3);assert.equal(last.history.length,2);assert.equal(job.retryCount,undefined);
  const row={status:'checking',itemRetry:last};
  assert.ok(scheduleItemRetry(row,Object.assign(network(),{requestSummary:{operation:'queryGoodsDetail'}}),start));
  assert.equal(row.status,'failed');assert.equal(row.itemRetry,undefined);assert.match(row.message,/上限，未提交/);
});

test('转存与格式转换接口模拟 504，29 张图只重取未确认部分，分店隔离',async()=>{
  const requests={},formats={},detail={images:Array.from({length:29},(_,i)=>({image_type:'main',source_url:'https://example.test/'+i+'.jpg'}))};
  const {job}=await runStores('media',2,async({worker,row})=>{
    if(row.productId!=='A')return {};
    const id=row.shopId;
    const api=new VendorApi({token:'mock',gwfp:'fixture'},async(url,{body})=>{
      const copy=url.endsWith('/imageToOss'),items=copy?JSON.parse(body).imageList:JSON.parse(body);
      const list=copy?requests[id]??=[]:formats[id]??=[];
      list.push(items.length);
      if(id==='1'&&list.length===2)return {ok:false,status:504};
      return {ok:true,status:200,json:async()=>({success:true,data:items.map(item=>copy?
        {sourceImage:item,ossImage:'https://images.sursung.com/'+id+'/'+item.split('/').at(-1)}:
        {oldUrl:item.url,newUrl:item.url+'?ok'})})};
    });
    const result=await prepareProductMedia({detail,snapshot:{},api,cache:worker.mediaCache});
    assert.ok(result.detail.images.every(i=>i.source_url.startsWith('https://images.sursung.com/'+id+'/')));
    return {};
  });
  assert.ok(job.tasks.every(t=>t.status==='success'),JSON.stringify(job.tasks.map(t=>t.message)));
  assert.deepEqual(requests,{'1':[20,9,9],'2':[20,9]});assert.deepEqual(formats,requests);
  const retry=job.tasks[0].lastRetry;
  assert.equal(retry.history[0].request.operation,'imageToOss');
  assert.equal(retry.reason.request.operation,'imageResize');assert.equal(retry.attempts,2);
  assert.equal(retry.reason.request.httpStatus,504);assert.ok(retry.reason.request.elapsedMs>=0);
  assert.doesNotMatch(JSON.stringify(retry),/example.test|fixture|mock/);
});

test('同一商品连续故障只补读三次，换接口、换检查阶段和重启均不重置，其他商品先完成',async()=>{
  let saved;
  const fail=async({row})=>{
    if(row.productId!=='A')return {productId:row.productId};
    throw Object.assign(network(),{requestSummary:{operation:row.itemRetry?'imageResize':'queryFreightTemplateList'}});
  };
  const {job,calls}=await runStores('cap',2,fail,{onWait:async manager=>{
    saved=structuredClone(manager.job);
  }});
  assert.equal(job.status,'finished');assert.equal(job.retryCount,undefined);
  for(const shop of ['1','2']){
    const items=job.tasks.filter(t=>t.shopId===shop);
    assert.deepEqual(items.map(t=>t.status),['failed','success','success']);
    assert.equal(items[0].receiptProblemCode,'read_retries_exhausted');
    assert.deepEqual(calls.filter(([id])=>id===shop).map(([,p])=>p),['A','B','C','A','A','A']);
  }
  const after=await runStores('cap-resume',2,fail,{previous:saved,now:Date.parse(saved.nextRetryAt)});
  assert.equal(after.job.status,'finished');
  assert.ok(after.calls.length>0&&after.calls.length<=2&&after.calls.every(([,p])=>p==='A'));
  const legacy={status:'checking',itemRetry:{...job.tasks[0].lastRetry,attempts:1}};
  assert.equal(scheduleItemRetry(legacy,network('CLOUD_NETWORK'),start),true);
  assert.equal(legacy.status,'failed');
});

const busy='【抖店】平台接口服务繁忙，请稍后重试，如果多次报错，可以联系在线客服。';
const busyEvent={progressInfo:[{isEnd:true,exceptionStatus:true,errorMsg:busy}]};
const busyFailure={state:'failed',message:'上架失败：'+busy};
test('平台繁忙仅双重证实的单店单品终局失败可以延后一次，迟到成功、冲突、重启均不重发',async()=>{
  for(const mode of ['second-failed','later-success','log-empty','lost','new-success','conflict','stop','prior-success']){
    let polls=0,logs=0,writes=0,saved;
    const api={
      progress:async(id,shop)=>{
        assert.equal(shop,'1');assert.match(id,/^attempt-[12]$/);polls++;
        if(polls>=2&&mode==='lost')throw network();
        if(mode==='prior-success')return {progressInfo:[{successInfo:{productId:'seen'}},...busyEvent.progressInfo]};
        if(polls===2&&mode==='later-success'||polls===3&&mode==='new-success')
          return {progressInfo:[{isEnd:true,successInfo:{productId:'accepted'}}]};
        return busyEvent;
      },
      batchResult:async(id,shop)=>{
        logs++;assert.equal(shop,'1');assert.match(id,/^attempt-[12]$/);
        if(mode==='lost'&&polls>=2)throw network();
        if(mode==='log-empty'||mode==='conflict'&&logs===2)return {state:'unresolved'};
        return busyFailure;
      }
    };
    const run=async({worker,row,now})=>{
      if(row.productId!=='A')return {productId:'other'};
      assert.ok(++writes<=2);
      row.productVersion='d'.repeat(64);row.receiptSubmittedAt=new Date(now).toISOString();
      row.carrier={spu:'7',co:'9'};row.status='watching';row.progressId='attempt-'+writes;
      worker.save();
      return waitForListingResult({api,progressId:row.progressId,shopId:'1',now:()=>now,sleep:assert.fail,onProgress:assert.fail});
    };
    const {job,calls}=await runStores('busy-'+mode,1,run,{ids:['A','B'],api,onWait:async manager=>{
      saved=structuredClone(manager.job);if(mode==='stop')manager.stop();
    }});
    assert.equal(job.tasks[1].status,'success');
    assert.deepEqual(calls.slice(0,2),[['1','A'],['1','B']]);
    assert.equal(writes,['second-failed','new-success'].includes(mode)?2:1);
    assert.equal(job.tasks[0].status,({ 'new-success':'success','later-success':'success','second-failed':'failed',
      stop:'queued'})[mode]||'uncertain',mode);
    if(mode==='stop'){
      assert.equal(saved.tasks[0].itemRetry.rejected.progressId,'attempt-1');
      api.progress=async()=>({progressInfo:[{isEnd:true,successInfo:{productId:'accepted'}}]});
      const reopened=await runStores('busy-resume',1,run,{previous:saved,ids:['A','B'],api});
      assert.equal(reopened.job.tasks[0].status,'success');assert.equal(writes,1);
      assert.equal(reopened.job.tasks[0].progressId,'attempt-1');
    }
  }
});

test('读取模板和类目预测异常有限重读，5000 的写入未知不进入读取队列',async()=>{
  const fake={token:'fake',gwfp:'fake'},response=data=>async()=>({ok:true,status:200,json:async()=>data});
  const api=new VendorApi(fake,response({success:false,code:5000,message:'系统异常,请重试'}));
  await assert.rejects(api.submit({}),error=>error.uncertain===true);
  const transient=e=>e.code==='VENDOR_NETWORK';
  await assert.rejects(api.productRule('101','7'),transient);
  await assert.rejects(listFreight(fake,'101',response({success:false})),transient);
  await assert.rejects(new VendorApi(fake,response({success:true,data:[]})).forecast('101',{spu:'1'},'标题','',[]),transient);
  await assert.rejects(new VendorApi(fake,response({success:true,data:{}})).sizeTemplates('101'),transient);
  await assert.rejects(listFreight(fake,'101',response({success:false,code:1006})),e=>e.code==='1006');
});

test('提交已发出后查询 504 只核对进度，缺进度号保持待确认，后面的商品仍能提交',async()=>{
  let reads=0,writes=0;
  const {job,calls}=await runStores('lost',1,async({worker,row})=>{
    writes++;
    if(row.productId==='C')return {};
    row.carrier={spu:row.productId,co:'7'};
    if(row.productId==='A')row.progressId='only-a';
    row.status='watching';
    worker.api.progress=async(id,shop)=>{
      assert.equal(id,'only-a');assert.equal(shop,'1');reads++;
      return {progressInfo:[{isEnd:true,successInfo:{productId:'posted-a'}}]};
    };
    throw Object.assign(network(),{uncertain:true});
  });
  assert.deepEqual(job.tasks.map(t=>t.status),['success','uncertain','success']);
  assert.equal(job.tasks[0].recoveredFromUnknown,true);assert.equal(reads,1);
  assert.equal(calls.length,3);assert.equal(writes,3);
});

test('延时中途可加店、停止，重启沿用截止时间，不接用未知记录',async()=>{
  let saved;
  const {job}=await runStores('stopped',1,async()=>{throw network();},{ids:['A'],onWait:async(manager,ms)=>{
    assert.equal(ms,5000);
    saved=JSON.parse(fs.readFileSync(path.join(manager.directory,'publisher-job.json'),'utf8'));
    const other=await runStores('added',1,async()=>({}),{ids:['D']});
    assert.equal(other.job.tasks[0].status,'success');
    manager.stop();
  }});
  assert.equal(job.autoResume,false);assert.equal(job.stopReason.kind,'manual');assert.equal(job.nextRetryAt,undefined);
  assert.equal(restoreResumePlan(job,job.resumePlan.profileId),null);
  const original=restoreResumePlan(saved,saved.resumePlan.profileId);
  assert.equal(queuedRound(original,saved,{now:start+4999}).plan.length,0);
  const result=await runStores('resumed',1,async()=>({}),{previous:saved,ids:['A'],now:start+2000});
  assert.deepEqual(result.waits,[3000]);assert.equal(result.job.tasks[0].status,'success');
  const task=saved.tasks[0];
  task.itemRetry.version=99;
  assert.throws(()=>restoreResumePlan(saved,saved.resumePlan.profileId),/重试记录/);
  delete task.itemRetry; // 0.3.52 journal, unchanged route
  assert.equal(queuedRound(original,saved,{now:start}).plan.length,1);
  task.progressId='unknown';assert.throws(()=>queuedRound(original,saved),/提交记录/);
  task.status='uncertain';assert.equal(queuedRound(original,saved).plan.length,0);
});

test('真实写入流程遇 502/503/504 或断网，写入后只能查结果；跨重启不会重发',async()=>{
  for(const failure of ['upsertPlatformData','singleShelvesDouDian','queryShelvesProgres','disconnect']){
    const writes=[],submits=[],polls=[];
    const {job,directory}=await runStores(failure,1,async({worker,row})=>{
      const id=row.productId;
      const api=new VendorApi({token:'mock',gwfp:'fixture'},async address=>{
        const op=new URL(address).pathname.split('/').at(-1);
        if(op==='upsertPlatformData')writes.push(id);
        if(op==='singleShelvesDouDian')submits.push(id);
        if(op==='queryShelvesProgres')polls.push(id);
        if(id==='A'&&failure==='disconnect'&&op==='singleShelvesDouDian')throw new Error('offline');
        if(id==='A'&&op===failure&&polls.length<=1)return {ok:false,status:
          op==='upsertPlatformData'?502:op==='singleShelvesDouDian'?503:504};
        const data=op==='queryPlatformData'?{id:'321',itemSpuId:id,itemCoId:'11',categoryData:['7']}:
          op==='singleShelvesDouDian'?{progressId:'progress-'+id}:
          {progressInfo:[{isEnd:true,successInfo:{productId:'posted-'+id}}]};
        return {ok:true,status:200,json:async()=>({success:true,data})};
      });
      if(id==='A')worker.api=api;
      row.carrier={spu:id,co:'11'};
      return submitListing({api,directory:worker.directory,target:{shop:{id:row.shopId}},record:row,carrier:row.carrier,
        sourceBase:{},payload:{product:{},upsertDouYinData:{}},category:[{id:'7'}],brand:{brandId:'1',brandName:'无品牌'},
        save:()=>worker.save(),now:worker.now,sleep:worker.sleep,isStopped:()=>false,onProgress:()=>{}});
    });
    assert.deepEqual(writes,['A','B','C']);
    assert.deepEqual(submits,failure==='upsertPlatformData'?['B','C']:['A','B','C']);
    const recovered=failure==='queryShelvesProgres';
    assert.deepEqual(job.tasks.map(t=>t.status),[recovered?'success':'uncertain','success','success']);
    if(recovered)assert.deepEqual(polls,['A','B','C','A']);
    const disk=JSON.parse(fs.readFileSync(path.join(directory,'publisher-job.json'),'utf8'));
    disk.status='running';
    mergeStoreJournals(directory,disk,auth.accountKey);
    const restored=restoreResumePlan(disk,disk.resumePlan.profileId);
    assert.equal(queuedRound(restored,disk).plan.length,0);
  }
});

test('升级和回退兼容旧任务，过期截止时间不重复等待，旧子记录不能覆盖较新终态',async()=>{
  const {job,directory}=await runStores('old-format',1,async()=>({}));
  job.tasks[0].status='preparing';
  scheduleItemRetry(job.tasks[0],network(),start);
  const prepared=restoreResumePlan(job,job.resumePlan.profileId);
  const due=queuedRound(prepared,job,{now:start+65000});
  assert.deepEqual(due.plan[0].productIds,['A']);
  const old=structuredClone(job);
  delete old.tasks[0].itemRetry;
  assert.deepEqual(queuedRound(prepared,old).plan[0].productIds,['A']);
  const newer={...old.tasks[1],result:{productId:'newer'}};
  old.tasks[1]=newer;
  mergeStoreJournals(directory,old,auth.accountKey);
  assert.deepEqual(old.tasks[1].result,{productId:'newer'});
});

test('共享检查中断仅由本店独立复核；限频与认证仍沿用账号保护',async()=>{
  for(const code of ['VENDOR_NETWORK','CLOUD_NETWORK','STOPPED','AUTH','VENDOR_PAUSE']){
    const checks=new SharedProductChecks();
    const a=checks.run('item','1',async()=>{throw network(code);});
    const b=checks.run('item','2',async()=>42);
    await assert.rejects(a);
    if(['AUTH','VENDOR_PAUSE'].includes(code))await assert.rejects(b);
    else assert.equal(await b,42);
  }
});

test('店铺与商品库的网络错误记录固定操作名、耗时、状态码，不含具体商品和查询参数',async()=>{
  const failed=async()=>({ok:false,status:504});
  const fake={token:'fixture',gwfp:'fixture'},cloud=new CloudClient('https://example.test','fixture',failed);
  for(const [op,call] of [
    ['queryFreightTemplateList',()=>listFreight(fake,'72',failed)],
    ['getCateProperty',()=>categoryProperties(fake,'72','6',failed)],
    ['getCategory',()=>categoryTree(fake,'72','6',failed)],
    ['productEdit',()=>cloud.edit('private-product')],['productDetail',()=>cloud.detail('private-product')]
  ])await assert.rejects(call(),error=>{
    assert.deepEqual(error.requestSummary,{operation:op,elapsedMs:error.requestSummary.elapsedMs,httpStatus:504});
    return error.requestSummary.elapsedMs>=0;
  });
});

test('执行器反复中断最多自动恢复三次，保留未发商品，重启不重置次数',async()=>{
  const directory=path.join(root,'bounded-worker');
  let calls=0,now=start,interrupted;
  const waits=[];
  const prepared={profileId:'a'.repeat(32),accountKey:auth.accountKey,saleType:2,
    plan:[{shop:{id:'1',name:'一店'},groupId:'g',freightId:'7',productIds:['A']}],
    results:[{shopId:'1',reports:[{id:'A',issues:[]}]}]};
  const manager=()=>new ParallelStoreRunner({directory,now:()=>now,
    workerFactory:()=>{calls++;throw new Error('执行器启动失败');},
    sleep:async ms=>{
      waits.push(ms);assert.ok(waits.length<=4);now+=ms;
      if(waits.length===2)interrupted=JSON.parse(fs.readFileSync(path.join(directory,'publisher-job.json'),'utf8'));
    }});
  const result=await manager().run({prepared,auth});
  assert.equal(calls,4);assert.deepEqual(waits,[60000,60000,60000]);
  assert.equal(result.autoResume,false);assert.equal(result.status,'stopped');assert.equal(result.tasks[0].status,'queued');
  const saved=JSON.parse(fs.readFileSync(path.join(directory,'publisher-job.json'),'utf8'));
  assert.equal(saved.retryCount,3);assert.equal(saved.autoResume,false);
  assert.equal(restoreResumePlan(saved,prepared.profileId),null);
  assert.equal(interrupted.retryCount,2);
  const resumed=await manager().run({prepared:{...prepared,resumeJob:interrupted},auth});
  assert.equal(calls,6);assert.equal(waits.length,4);assert.equal(resumed.autoResume,false);
});
