import test from 'node:test';
import {openSkuRule,mockSkuPlan} from './fixtures/sku-rule-test-helper.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {PublisherRunner,validatePayload} from '../src/publisher.js';
import {carrierKey} from '../src/pending.js';
import {recoverPrevious} from '../src/recovery.js';
import {PublishingCoordinator} from '../src/coordinator.js';
import {publishReports} from '../src/listing-feedback.js';
import {ReceiptDelivery} from '../src/receipt-delivery.js';
import {receiptScope,receiptsDirectory} from '../src/listing-receipts.js';
import {RemoteClient} from '../src/remote-client.js';
import {identity} from '../src/live-fetch.js';

function fixture({uncertain=false,wrongShop=false,wrongSale=false,wrongVideo=false,progressResponses=null,missingSource=false,
  missingSku=false,accountRoot,accountKey='a'.repeat(64),snapshotVersion='version1',productId='manual:123456789'}={}){
  const group='12345678-1234-1234-1234-123456789012',category=[{id:'11',name:'类目'}];
  const snapshot={version:snapshotVersion,specGroups:[{name:'规格',values:[{id:'v',name:'一件'}]}],
    skus:[{skuId:'catalog-sku-1',specIds:['v'],price:'10.00',stock:4,merchantCode:'货号一',enabled:true}]};
  const detail={product:{product_id:productId,source_platform:'jushuitan',source_product_id:'资料一',group_id:group,title:'测试商品'},
    images:[0,1,2].map(i=>({image_type:'main',sort_order:i,source_url:'https://example.test/'+i+'.jpg'})),
    sourceAttributes:[{name:'品牌',values:['无品牌']}],targetAttributes:[]};
  const cloud={detail:async id=>{const value=structuredClone(detail);if(id)value.product.product_id=String(id);return value;},
    edit:async()=>structuredClone(snapshot),skuPlan:mockSkuPlan(()=>snapshot)};
  let writes=0,submits=0,updated=false;const sentModes=[];
  const api={findSource:async()=>{if(missingSource)throw Object.assign(new Error('未找到货源'),{code:'SOURCE_NOT_FOUND'});return {spu:'source-spu',co:'123'};},store:async(_carrier,shopId)=>({shopId,shopName:'店'+shopId,supplierId:'888',sessionStatus:2}),
    copyImages:async urls=>urls.map(sourceImage=>({sourceImage,ossImage:'https://images.sursung.com/'+encodeURIComponent(sourceImage)})),
    resizeImages:async items=>items.map(({url})=>({oldUrl:url,newUrl:url+'?square=1'})),
    platform:async(carrier)=>({id:'321',itemSpuId:carrier.spu,itemCoId:carrier.co,categoryData:['11']}),
    detail:async()=>({itemSkuList:missingSku?[]:[{itemCode:'货号一',supplyPrice:'3.12',dealPriceNinetyMax:null}]}),
    brand:async()=>({brandId:'5',brandName:'无品牌'}),productRule:async()=>openSkuRule('规格'),
    forecast:async()=>[{categoryId:'11',categoryName:'类目',isLeaf:true}],
    upsert:async payload=>{writes++;updated=true;sentModes.push(['update',payload.saleType]);},
    submit:async payload=>{submits++;sentModes.push(['submit',payload.saleType,payload.upsertDouYinData.saleType]);if(uncertain){const e=new Error('结果待确认');e.uncertain=true;throw e;}return {progressId:'p1'};},
    progress:async()=>progressResponses?.shift()||({progressInfo:[{isEnd:true,successInfo:{productId:'posted'}}]})};
  const fetcher=async url=>({ok:true,json:async()=>url.includes('queryFreightTemplateList')?
    {success:true,data:{defaultExpressId:'77',expressTemplateDetailVOS:[{id:'77',templateName:'模板',calculateType:2}]}}:
    {success:true,data:[{property_id:'0',property_name:'品牌',required:true}]} });
  const template={coId:'456',shopShelvesParams:[{itemParam:[{itemSpuId:'fallback'}]}]};
  const engine=async input=>({coId:input.carrier.co,categoryData:['11'],saleType:wrongSale?(input.saleType===1?0:1):input.saleType,mainVideo:wrongVideo?'https://example.test/old.mp4':'',product:{id:'321'},
    shopShelvesParams:[{shopId:wrongShop?'999':input.store.shopId,costTemplateId:input.freight.id,itemParam:[{itemSpuId:input.carrier.spu}]}],
    shopReleaseInfo:{shopId:input.store.shopId,itemSpuId:input.carrier.spu,shopIds:[input.store.shopId]},
    upsertDouYinData:{id:'321',saleType:input.saleType,mainVideo:'',newProductFormat:{},shopShelvesFreights:[{shopId:input.store.shopId,data:{id:input.freight.id}}],
      skuInfo:{goodsSku:[{name:1001,label:'规格',value:[{value:1012,label:'一件',pic:null}]}],
        goodsSkuDetail:[{price:10,quantity:4,itemNo:'货号一',supplyPrice:3.12,douYinSkuDetailExtra:{skuStatus:true},
          skus:[{kid:1001,k:'规格',vid:1012,v:'一件'}]}]}}});
  const progress=[];
  const directory=accountRoot?path.join(accountRoot,'account-jobs',accountKey):
    fs.mkdtempSync(path.join(os.tmpdir(),'jst-publisher-test-'));
  const runner=new PublisherRunner({cloud,api,auth:{accountKey,token:'x',gwfp:'y'},template,engine,directory,fetcher,
    onProgress:p=>progress.push(p),sleep:async()=>{},now:()=>100000});
  const target=shopId=>({shop:{id:shopId,name:'店'+shopId},groupId:group,freightId:'77',productIds:[productId]});
  const report={id:productId,title:'测试商品',version:snapshotVersion,category,issues:[]};
  const prepared={saleType:0,plan:[target('1'),target('2')],results:[{shopId:'1',reports:[report]},{shopId:'2',reports:[report]}]};
  return {runner,prepared,progress,stats:()=>({writes,submits,updated}),sentModes,directory};
}

test('资料已更新或商品已提交后写盘失败，任务保留待确认并占住原资料',async()=>{
  for(const phase of ['submitting','watching','progress']){
    const f=fixture(),holds=[];let failed=false;
    f.prepared.plan=f.prepared.plan.slice(0,1);f.prepared.results=f.prepared.results.slice(0,1);
    f.runner.acquireCarrier=async()=>async({hold})=>holds.push(hold);
    if(phase==='progress')f.runner.api.progress=async()=>({progressInfo:[{isEnd:false,picMsg:'处理中'}]});
    const save=f.runner.save.bind(f.runner);
    f.runner.save=()=>{
      const row=f.runner.job?.tasks?.[0];
      if(!failed&&(phase==='progress'?row?.status==='watching'&&row.progressMessage:row?.status===phase)){
        failed=true;throw Object.assign(new Error('模拟写盘失败'),{code:'EPERM'});
      }
      return save();
    };
    const job=await f.runner.run(f.prepared);
    assert.equal(failed,true,phase);assert.equal(job.tasks[0].status,'uncertain',phase);
    assert.equal(f.stats().writes,1,phase);assert.equal(f.stats().submits,phase==='submitting'?0:1,phase);
    assert.deepEqual(holds,[true],phase);
    if(phase!=='submitting')assert.equal(job.tasks[0].progressId,'p1',phase);
  }
});

test('最终结果落盘失败不重提商品，旧进度仍可恢复且资料未释放',async()=>{
  const f=fixture(),holds=[];let failed=false;
  f.prepared.plan=f.prepared.plan.slice(0,1);f.prepared.results=f.prepared.results.slice(0,1);
  f.runner.acquireCarrier=async()=>async({hold})=>holds.push(hold);
  const save=f.runner.save.bind(f.runner);
  f.runner.save=()=>{
    if(!failed&&f.runner.job?.tasks?.[0]?.status==='success'){
      failed=true;throw Object.assign(new Error('模拟写盘失败'),{code:'EPERM'});
    }
    return save();
  };
  await assert.rejects(f.runner.run(f.prepared),/模拟写盘失败/);
  const saved=JSON.parse(fs.readFileSync(path.join(f.directory,'publisher-job.json'),'utf8'));
  assert.equal(saved.tasks[0].status,'watching');assert.equal(saved.tasks[0].progressId,'p1');
  assert.equal(f.stats().submits,1);assert.deepEqual(holds,[]);
});

test('释放资料后记录保存失败，已经保存的明确成功结果仍可核对',async()=>{
  const f=fixture(),holds=[];let released=false,failed=false;
  f.prepared.plan=f.prepared.plan.slice(0,1);f.prepared.results=f.prepared.results.slice(0,1);
  f.runner.acquireCarrier=async()=>async({hold})=>{holds.push(hold);released=true;};
  const save=f.runner.save.bind(f.runner);
  f.runner.save=()=>{
    if(released&&!failed){failed=true;throw Object.assign(new Error('模拟写盘失败'),{code:'EPERM'});}
    return save();
  };
  await assert.rejects(f.runner.run(f.prepared),/模拟写盘失败/);
  const saved=JSON.parse(fs.readFileSync(path.join(f.directory,'publisher-job.json'),'utf8'));
  assert.equal(saved.tasks[0].status,'success');assert.equal(saved.tasks[0].result.productId,'posted');
  assert.equal(f.stats().submits,1);assert.deepEqual(holds,[false]);
});

test('重新检查的反馈无法保存时停止，未提交商品不得自动重试',async()=>{
  const f=fixture();
  f.prepared.results[0].reports[0].version='old-version';
  f.runner.inspect=async({productId})=>({id:productId,title:'测试商品',version:'version1',issues:[],category:[{id:'11',name:'类目'}]});
  f.runner.onCheck=async()=>{throw Object.assign(new Error('上架反馈无法保存'),{code:'FEEDBACK_UNSAVED',beforeRequest:true});};
  const job=await f.runner.run(f.prepared);
  assert.equal(f.stats().writes,0);assert.equal(f.stats().submits,0);
  assert.equal(job.status,'stopped');assert.equal(job.stopReason.kind,'feedback');
  assert.ok(job.tasks.every(task=>task.status==='queued'));
});

test('桌面和 AI 都写真实逐商品回执，失联与恢复只补发回执', {timeout:30000},async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'listing-receipts-e2e-'));
  const relay=spawn('python',['-B','tests/fixtures/receipt-relay.py',path.join(root,'relay.sqlite3')],
    {windowsHide:true,stdio:['ignore','pipe','inherit']});
  const exited=once(relay,'exit');
  try{
    const connection=await new Promise((resolve,reject)=>{
      let buffer='';
      relay.stdout.setEncoding('utf8').on('data',part=>{
        buffer+=part;
        if(buffer.includes('\n'))try{resolve(JSON.parse(buffer.split('\n')[0]));}catch(error){reject(error);}
      });
      relay.once('error',reject);relay.once('exit',()=>reject(new Error('测试中转已退出')));
    });
    const base='http://127.0.0.1:'+connection.port+'/listing-api/v1';
    const token='x.'+Buffer.from(JSON.stringify({uid:'801',coId:'800'})).toString('base64url')+'.y';
    const account=identity(token).key,relayBase='https://relay.test/listing-api/v1';
    const state={vendor:{profileId:connection.profileId,secret:JSON.stringify({token})},
      remote:{base:relayBase,profileId:connection.profileId,workerId:connection.workerId,workerToken:connection.workerToken,
        accountKey:account,enabled:false}};
    const store={read:async()=>structuredClone(state),decrypt:value=>value};
    const scope=source=>receiptScope({state,accountKey:account,libraryBase:'https://example.test',source});
    const query=async()=>{
      const response=await fetch(base+'/trace/receipts?libraryBase=https%3A%2F%2Fexample.test&productId=manual%3A123456789',
        {headers:{Authorization:'Bearer '+connection.reader}});
      assert.equal(response.status,200);
      return (await response.json()).items;
    };
    const f=fixture({accountRoot:root,accountKey:account});
    f.prepared.receiptScope=scope('desktop');
    f.runner.api.progress=async(_,shop)=>{
      if(shop==='2')throw new Error('simulated progress outage');
      return {progressInfo:[{isEnd:true,exceptionStatus:false,successInfo:{productId:'3800000000000000001'}}]};
    };
    const first=await f.runner.run(f.prepared);
    assert.deepEqual(first.tasks.map(row=>row.status),['success','uncertain']);
    const directoryFor=()=>f.directory;
    const files=()=>fs.readdirSync(receiptsDirectory(f.directory));
    assert.equal(files().length,2);
    assert.ok(files().every(name=>JSON.parse(fs.readFileSync(path.join(receiptsDirectory(f.directory),name),'utf8'))
      .data.skuInputs[0].librarySkuId==='catalog-sku-1'));
    assert.equal(first.tasks[0].receiptSku,undefined);
    let lost=true;
    const clientFactory=()=>new RemoteClient(base,{allowLoopbackHttp:true,fetcher:async(...args)=>{
      const response=await fetch(...args);
      if(lost)throw new Error('test lost reply after relay commits');
      return response;
    }});
    await new ReceiptDelivery({store,directoryFor,clientFactory}).tick();
    assert.equal(files().length,2);
    let saved=await query();
    assert.equal(saved.length,2);
    assert.ok(saved.every(row=>row.outcome==='pending'&&!row.platform&&row.source==='desktop'));
    assert.equal(f.stats().submits,2);
    f.runner.api.progress=async()=>({progressInfo:[{isEnd:true,exceptionStatus:false,
      successInfo:{productId:'3800000000000000002'}}]});
    await recoverPrevious({directory:f.directory,api:f.runner.api,accountKey:account});
    assert.equal(f.stats().submits,2);
    assert.equal(files().length,3);
    lost=false;
    await new ReceiptDelivery({store,directoryFor,clientFactory}).tick();
    assert.equal(files().length,0);
    saved=await query();
    assert.equal(saved.length,2);
    assert.equal(saved.find(row=>row.jstShopId==='2').vendorProductId,'3800000000000000002');
    assert.ok(saved.every(row=>row.productVersion==='version1'&&row.outcome==='pending'));
    const response=await fetch(base+'/tasks',{method:'POST',headers:{Authorization:'Bearer '+connection.ai,
      'Content-Type':'application/json'},body:JSON.stringify({requestId:'receipt-test-task',saleType:1,
      targets:[{shopId:'1',freightId:'77',groupId:f.prepared.plan[0].groupId}]})});
    assert.equal(response.status,202);
    const {taskId}=await response.json();
    const legacyClient=new RemoteClient(base,{allowLoopbackHttp:true});
    const {task:legacyTask}=await legacyClient.claim(connection.workerToken,connection.profileId,{parallel:true});
    assert.equal(legacyTask.taskId,taskId);
    const next=fixture({accountRoot:root,accountKey:account});
    next.prepared={...next.prepared,remoteTaskId:taskId,receiptScope:scope('remote'),saleType:1,
      plan:next.prepared.plan.slice(0,1),results:next.prepared.results.slice(0,1)};
    await next.runner.run(next.prepared);
    await new ReceiptDelivery({store,directoryFor,clientFactory}).tick();
    saved=await query();
    const remote=saved.find(row=>row.listingTaskId===taskId);
    assert.equal(saved.length,3);
    assert.equal(remote.source,'remote');
    assert.equal(remote.outcome,'draft_saved');
    assert.equal(next.stats().submits,1);
    assert.equal(files().length,0);
    await legacyClient.update(connection.workerToken,taskId,{profileId:connection.profileId,lease:legacyTask.lease,
      sequence:1,status:'completed',results:[{shopId:'1',productId:'manual:123456789',status:'success'}]});

    const requestBatch=async(target,expectedVersion)=>{
      const response=await fetch(base+'/tasks/batch',{method:'POST',headers:{Authorization:'Bearer '+connection.ai,
        'Content-Type':'application/json'},body:JSON.stringify({requestId:randomUUID(),saleType:1,
        closure:{batchId:randomUUID(),libraryBase:'https://example.test'},
        targets:[{shopId:target.shop.id,freightId:target.freightId,groupId:target.groupId,products:[
          {productId:target.productIds[0],productVersion:expectedVersion,attemptId:randomUUID()}]}]})});
      assert.equal(response.status,202);
      const {tasks:[expected]}=await response.json();
      const data=await new RemoteClient(base,{allowLoopbackHttp:true}).claim(connection.workerToken,connection.profileId,
        {parallel:true,closureVersion:1});
      assert.equal(data.task.taskId,expected.taskId);
      return data.task;
    };
    const version='a'.repeat(64),changed='b'.repeat(64);
    const closed=fixture({accountRoot:root,accountKey:account,snapshotVersion:version,productId:'manual:234567890'});
    for(const [index,expected] of [[0,version],[1,changed]]){
      const target=closed.prepared.plan[index],productId=target.productIds[0],task=await requestBatch(target,expected);
      const prepared={...closed.prepared,remoteTaskId:task.taskId,receiptScope:scope('remote'),saleType:1,
        plan:[{...target,expectedVersions:{[productId]:expected}}],results:[closed.prepared.results[index]]};
      const result=await closed.runner.run(prepared);
      assert.equal(result.tasks[0].status,index?'failed':'success');
      await new ReceiptDelivery({store,directoryFor,clientFactory}).tick();
    }
    assert.equal(closed.stats().submits,1);
    const responseFeed=await fetch(base+'/closure/receipts?libraryBase=https%3A%2F%2Fexample.test',
      {headers:{Authorization:'Bearer '+connection.reader}});
    assert.equal(responseFeed.status,200);
    const {items}=await responseFeed.json();
    assert.deepEqual(items.map(row=>[row.jstShopId,row.outcome,row.submissionState,row.reasonCode]),
      [['1','draft_saved','submitted',null],['2','failed','not_submitted','product_version_changed']]);
    assert.ok(items.every(row=>row.productVersion===version));
    assert.equal(files().length,0);
  }finally{
    relay.kill();await exited;
    fs.rmSync(root,{recursive:true,force:true});
  }
});

test('多店串行发布并绑定各自店铺、运费及供货价',async()=>{
  const f=fixture();const job=await f.runner.run(f.prepared);
  assert.deepEqual(f.stats(),{writes:2,submits:2,updated:true});
  assert.deepEqual(job.tasks.map(x=>x.status),['success','success']);
  assert.equal(f.progress.filter(p=>p.completed===1).length,2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.directory,'publisher-job.json'),'utf8')).status,'finished');
});

test('旧预检之后目标店规则变化时不写入平台，并将具体规格问题回写到对应商品',async t=>{
  const f=fixture();t.after(()=>fs.rmSync(f.directory,{recursive:true,force:true}));
  f.prepared.plan=f.prepared.plan.slice(0,1);f.prepared.results=f.prepared.results.slice(0,1);
  f.runner.api.productRule=async()=>({productSpecRule:{supportPropertyDiy:false,requiredSpecDetails:[
    {sellPropertyName:'颜色分类',required:true,supportDiy:true}]}});
  const originalFetch=f.runner.fetcher;
  f.runner.fetcher=async url=>String(url).includes('getCateProperty')?
    {ok:true,json:async()=>({success:true,data:[{property_id:'42',property_name:'材质',type:'text',required:true}]})}:
    originalFetch(url);
  const job=await f.runner.run(f.prepared),task=job.tasks[0];
  assert.equal(task.status,'failed');assert.equal(f.stats().writes,0);assert.equal(f.stats().submits,0);
  assert.equal(task.issueDetails[0].code,'sku_platform_rule');
  assert.ok(task.issueDetails.some(issue=>issue.code==='missing_attribute'&&issue.fieldId==='42'));
  const group='12345678-1234-1234-1234-123456789012',version='b'.repeat(64);
  const feedback=publishReports({tasks:[{...task,productVersion:version}]},
    {results:[{shopId:'1',groupId:group,reports:[{id:task.productId,version}]}]});
  assert.equal(feedback.length,1);assert.equal(feedback[0].issues[0].tab,'sku');
  assert.equal(feedback[0].issues[0].code,'sku_platform_rule');
});

test('执行时逐店核实运费，失效模板的店不写入，其他店继续',async()=>{
  const f=fixture(),original=f.runner.fetcher;
  f.runner.fetcher=async(url,options)=>{
    if(url.includes('queryFreightTemplateList')&&new URL(url).searchParams.get('shopId')==='1')
      return {ok:true,json:async()=>({success:true,data:{defaultExpressId:'88',expressTemplateDetailVOS:[{id:'88',templateName:'其他模板'}]}})};
    return original(url,options);
  };
  const job=await f.runner.run(f.prepared);
  assert.deepEqual(job.tasks.map(row=>row.status),['failed','success']);
  assert.match(job.tasks[0].message,/运费模板已不可用/);assert.equal(f.stats().writes,1);assert.equal(f.stats().submits,1);
});

test('抖音来源从已准备资料中分配空闲资料，首次没有平台记录时使用基础资料',async()=>{
  const f=fixture(),coordinator=new PublishingCoordinator();
  f.prepared.plan=f.prepared.plan.slice(0,1);f.prepared.results=f.prepared.results.slice(0,1);
  f.prepared.carrierCandidates=[{spu:'prepared',co:'987'}];
  const detail=f.runner.cloud.detail;f.runner.cloud.detail=async(...args)=>{
    const value=await detail(...args);value.product.source_platform='douyin';return value;
  };
  f.runner.tryAcquireCarrier=(key,signal)=>coordinator.tryAcquireCarrier(key,signal);
  f.runner.acquireCarrier=(key,signal)=>coordinator.acquireCarrier(key,signal);
  let saved=false,baseReads=0,update;
  f.runner.api.platform=async carrier=>saved?{id:'new-id',itemSpuId:carrier.spu,itemCoId:carrier.co,categoryData:['11']}:null;
  f.runner.api.supplier=async()=>{baseReads++;return {id:'supplier-id'};};
  f.runner.api.upsert=async value=>{update=structuredClone(value);saved=true;};
  const job=await f.runner.run(f.prepared);
  assert.equal(job.tasks[0].status,'success');assert.deepEqual(job.tasks[0].carrier,{spu:'prepared',co:'987'});
  assert.equal(update.id,null);assert.equal(baseReads,1);assert.equal(coordinator.carriers.size,0);
});

test('资料池只有待确认的记录时暂缓，不能改写资料或提交',async()=>{
  const f=fixture(),coordinator=new PublishingCoordinator();
  f.prepared.plan=f.prepared.plan.slice(0,1);f.prepared.results=f.prepared.results.slice(0,1);
  f.prepared.carrierCandidates=[{spu:'prepared',co:'987'}];
  f.prepared.pendingLocks={unknown:false,keys:[carrierKey(f.prepared.carrierCandidates[0])]};
  const detail=f.runner.cloud.detail;f.runner.cloud.detail=async(...args)=>{
    const value=await detail(...args);value.product.source_platform='douyin';return value;
  };
  f.runner.tryAcquireCarrier=(key,signal)=>coordinator.tryAcquireCarrier(key,signal);
  f.runner.acquireCarrier=(key,signal)=>coordinator.acquireCarrier(key,signal);
  const job=await f.runner.run(f.prepared);
  assert.equal(job.tasks[0].status,'deferred');assert.equal(f.stats().writes,0);assert.equal(f.stats().submits,0);
});

test('启用资料池但当前没有候选时暂缓，不悄悄改写旧固定资料',async()=>{
  const f=fixture();f.prepared.plan=f.prepared.plan.slice(0,1);f.prepared.results=f.prepared.results.slice(0,1);
  f.prepared.requirePreparedCarriers=true;f.prepared.carrierCandidates=[];
  const detail=f.runner.cloud.detail;f.runner.cloud.detail=async(...args)=>{
    const value=await detail(...args);value.product.source_platform='douyin';return value;
  };
  const job=await f.runner.run(f.prepared);
  assert.equal(job.tasks[0].status,'deferred');assert.match(job.tasks[0].message,/没有可用的上架资料/);
  assert.equal(f.stats().writes,0);assert.equal(f.stats().submits,0);
});

test('候选资料已失效时在写入前换一条，不把商品记为失败',async()=>{
  const f=fixture(),coordinator=new PublishingCoordinator(),seen=[];
  f.prepared.plan=f.prepared.plan.slice(0,1);f.prepared.results=f.prepared.results.slice(0,1);
  f.prepared.carrierCandidates=[{spu:'one',co:'11'},{spu:'two',co:'22'}];
  const detail=f.runner.cloud.detail;f.runner.cloud.detail=async(...args)=>{
    const value=await detail(...args);value.product.source_platform='douyin';return value;
  };
  f.runner.tryAcquireCarrier=(key,signal)=>coordinator.tryAcquireCarrier(key,signal);
  f.runner.acquireCarrier=(key,signal)=>coordinator.acquireCarrier(key,signal);
  let bad='';const platform=f.runner.api.platform;
  f.runner.api.platform=async carrier=>{
    seen.push(carrier.spu);if(!bad)bad=carrier.spu;
    return carrier.spu===bad?null:platform(carrier);
  };
  f.runner.api.supplier=async()=>null;
  const job=await f.runner.run(f.prepared);
  assert.equal(job.tasks[0].status,'success');assert.notEqual(job.tasks[0].carrier.spu,bad);
  assert.equal(new Set(seen).size,2);assert.equal(f.stats().writes,1);assert.equal(f.stats().submits,1);
  assert.equal(coordinator.carriers.size,0);
});

test('原货源存在但发布资料为空时，写入前切换到其他已准备资料',async t=>{
  const f=fixture(),coordinator=new PublishingCoordinator();t.after(()=>fs.rmSync(f.directory,{recursive:true,force:true}));
  f.prepared.plan=f.prepared.plan.slice(0,1);f.prepared.results=f.prepared.results.slice(0,1);
  f.prepared.requirePreparedCarriers=true;
  f.prepared.carrierCandidates=[{spu:'source-spu',co:'123'},{spu:'prepared',co:'987'}];
  f.runner.tryAcquireCarrier=(key,signal)=>coordinator.tryAcquireCarrier(key,signal);
  f.runner.acquireCarrier=(key,signal)=>coordinator.acquireCarrier(key,signal);
  const platform=f.runner.api.platform,seen=[];
  f.runner.api.platform=async carrier=>{seen.push(carrier.spu);return carrier.spu==='source-spu'?null:platform(carrier);};
  f.runner.api.supplier=async()=>null;
  const job=await f.runner.run(f.prepared);
  assert.equal(job.tasks[0].status,'success',job.tasks[0].message);
  assert.deepEqual(job.tasks[0].carrier,{spu:'prepared',co:'987'});
  assert.equal(job.tasks[0].carrierFallback,true);
  assert.deepEqual(seen,['source-spu','prepared','prepared']);
  assert.equal(f.stats().writes,1);assert.equal(f.stats().submits,1);assert.equal(coordinator.carriers.size,0);
});

test('原货源资料不可用且资料池为空时暂缓，不使用固定资料或写入',async t=>{
  const f=fixture();t.after(()=>fs.rmSync(f.directory,{recursive:true,force:true}));
  f.prepared.plan=f.prepared.plan.slice(0,1);f.prepared.results=f.prepared.results.slice(0,1);
  f.prepared.requirePreparedCarriers=true;f.prepared.carrierCandidates=[];
  f.runner.api.platform=async()=>null;f.runner.api.supplier=async()=>null;
  const job=await f.runner.run(f.prepared);
  assert.equal(job.tasks[0].status,'deferred');assert.match(job.tasks[0].message,/原货源资料不可用/);
  assert.equal(f.stats().writes,0);assert.equal(f.stats().submits,0);
});

test('两家店同时切换原货源时独立占用资料，不混淆提交',async t=>{
  const coordinator=new PublishingCoordinator(),first=fixture(),second=fixture();
  t.after(()=>{for(const f of [first,second])fs.rmSync(f.directory,{recursive:true,force:true});});
  let entered=0,releaseBoth,failBoth;const both=new Promise((resolve,reject)=>{releaseBoth=resolve;failBoth=reject;});
  const timeout=setTimeout(()=>failBoth(new Error('两店未同时进入提交')),5000);t.after(()=>clearTimeout(timeout));
  for(const [index,f] of [first,second].entries()){
    f.prepared.plan=[f.prepared.plan[index]];f.prepared.results=[f.prepared.results[index]];
    f.prepared.requirePreparedCarriers=true;
    f.prepared.carrierCandidates=[{spu:'pool-a',co:'11'},{spu:'pool-b',co:'22'}];
    f.runner.tryAcquireCarrier=(key,signal)=>coordinator.tryAcquireCarrier(key,signal);
    f.runner.acquireCarrier=(key,signal)=>coordinator.acquireCarrier(key,signal);
    const platform=f.runner.api.platform,upsert=f.runner.api.upsert;
    f.runner.api.platform=async carrier=>carrier.spu==='source-spu'?null:platform(carrier);
    f.runner.api.supplier=async()=>null;
    f.runner.api.upsert=async value=>{if(++entered===2)releaseBoth();await both;return upsert(value);};
  }
  const [a,b]=await Promise.all([first.runner.run(first.prepared),second.runner.run(second.prepared)]);
  assert.deepEqual([a.tasks[0].status,b.tasks[0].status],['success','success']);
  assert.notEqual(a.tasks[0].carrier.spu,b.tasks[0].carrier.spu);
  assert.deepEqual([a.tasks[0].shopId,b.tasks[0].shopId],['1','2']);
  assert.equal(first.stats().submits,1);assert.equal(second.stats().submits,1);assert.equal(coordinator.carriers.size,0);
});

test('供应商禁止分销时不切换资料绕过限制',async t=>{
  const f=fixture(),coordinator=new PublishingCoordinator();t.after(()=>fs.rmSync(f.directory,{recursive:true,force:true}));
  f.prepared.plan=f.prepared.plan.slice(0,1);f.prepared.results=f.prepared.results.slice(0,1);
  f.prepared.carrierCandidates=[{spu:'prepared',co:'987'}];
  f.runner.tryAcquireCarrier=(key,signal)=>coordinator.tryAcquireCarrier(key,signal);
  f.runner.acquireCarrier=(key,signal)=>coordinator.acquireCarrier(key,signal);
  f.runner.api.findSource=async()=>{throw Object.assign(new Error('供应商已禁止分销该商品'),{code:'SOURCE_FORBIDDEN'});};
  const job=await f.runner.run(f.prepared);
  assert.equal(job.tasks[0].status,'failed');assert.match(job.tasks[0].message,/禁止分销/);
  assert.equal(f.stats().writes,0);assert.equal(f.stats().submits,0);assert.equal(coordinator.carriers.size,0);
});

test('逐件检查后立即提交，未通过的商品只记录检查失败并继续',async()=>{
  const f=fixture(),first='manual:123456789',second='manual:987654321',third='manual:111111111',order=[];
  const base=f.prepared.results[0].reports[0];
  f.prepared.plan=[{...f.prepared.plan[0],productIds:[first,second,third]}];
  f.prepared.results=[{shopId:'1',reports:[first,second,third].map(id=>({id,issues:[],pendingCheck:true}))}];
  f.prepared.streamChecks=true;
  f.runner.inspect=async({productId})=>{order.push('check:'+productId);return {...base,id:productId,
    issues:productId===second?['缺少规格']:[],issueDetails:[]};};
  const submit=f.runner.api.submit;f.runner.api.submit=async payload=>{order.push('submit');return submit(payload);};
  const reports=[];f.runner.onCheck=row=>reports.push(row);
  const job=await f.runner.run(f.prepared);
  assert.deepEqual(job.tasks.map(x=>x.status),['success','failed','success']);
  assert.equal(job.tasks[1].attempted,undefined);
  assert.deepEqual(order,['check:'+first,'submit','check:'+second,'check:'+third,'submit']);
  assert.equal(reports.length,3);assert.equal(f.stats().submits,2);
});

test('旧引擎和模板中的白底图被清空，主图保留并且写入和提交一致',async()=>{
  const f=fixture(),originalEngine=f.runner.engine,originalUpsert=f.runner.api.upsert,originalSubmit=f.runner.api.submit;
  f.prepared.saleType=1;f.prepared.plan=f.prepared.plan.slice(0,1);f.prepared.results=f.prepared.results.slice(0,1);
  f.runner.engine=async input=>{const payload=await originalEngine(input);payload.product.whiteGroundImage='https://example.test/main.jpg';
    payload.product.pic='https://example.test/main.jpg';payload.upsertDouYinData.whiteGroundImage='https://example.test/main.jpg';
    payload.upsertDouYinData.itemMainImage='https://example.test/main.jpg';return payload;};
  let update,submitted;f.runner.api.upsert=async value=>{update=structuredClone(value);return originalUpsert(value);};
  f.runner.api.submit=async value=>{submitted=structuredClone(value);return originalSubmit(value);};
  const job=await f.runner.run(f.prepared);assert.equal(job.tasks[0].status,'success');
  assert.equal(update.whiteGroundImage,'');assert.equal(submitted.product.whiteGroundImage,'');
  assert.equal(submitted.upsertDouYinData.whiteGroundImage,'');
  assert.equal(submitted.product.pic,'https://example.test/main.jpg');
  assert.equal(submitted.upsertDouYinData.itemMainImage,'https://example.test/main.jpg');
});

test('新任务保存之前的成功记录，避免下一次重试丢失',async()=>{
  const f=fixture();f.prepared.completedTasks=[{shopId:'1',productId:'older',status:'success'}];
  const job=await f.runner.run(f.prepared);
  assert.deepEqual(job.completedTasks,[{shopId:'1',productId:'older',status:'success'}]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.directory,'publisher-job.json'),'utf8')).completedTasks,job.completedTasks);
});

test('同店同类目在有效期内复用运费、类目属性和品牌',async()=>{
  const f=fixture(),counts={freight:0,properties:0,brand:0};
  const fetcher=f.runner.fetcher,brand=f.runner.api.brand;
  f.runner.fetcher=async(url,options)=>{
    if(url.includes('queryFreightTemplateList'))counts.freight++;
    if(url.includes('getCateProperty'))counts.properties++;
    return fetcher(url,options);
  };
  f.runner.api.brand=async(...args)=>{counts.brand++;return brand(...args);};
  const report=f.prepared.results[0].reports[0],second={...report,id:'manual:987654321'};
  f.prepared.plan=[{...f.prepared.plan[0],productIds:[report.id,second.id]}];
  f.prepared.results=[{shopId:'1',reports:[report,second]}];
  const job=await f.runner.run(f.prepared);
  assert.deepEqual(job.tasks.map(x=>x.status),['success','success']);
  assert.deepEqual(counts,{freight:1,properties:1,brand:1});
});

test('确定等价的属性单位同时用于实际提交转换，商品库原值不变',async()=>{
  const f=fixture(),originalDetail=f.runner.cloud.detail,originalFetch=f.runner.fetcher,originalEngine=f.runner.engine;
  f.prepared.plan=f.prepared.plan.slice(0,1);f.prepared.results=f.prepared.results.slice(0,1);
  f.runner.cloud.detail=async(...args)=>{const detail=await originalDetail(...args);
    detail.sourceAttributes.push({id:'20',name:'容量',values:['500毫升']});return detail;};
  f.runner.fetcher=async(url,options)=>url.includes('getCateProperty')?{ok:true,json:async()=>({success:true,data:[
    {property_id:'0',property_name:'品牌',required:true},
    {property_id:'20',property_name:'容量',type:'select',required:true,options:[{name:'500mL'}]}]})}:originalFetch(url,options);
  let sentValue;f.runner.engine=async input=>{sentValue=input.detail.targetAttributes.find(item=>item.id==='20').values[0];return originalEngine(input);};
  const job=await f.runner.run(f.prepared);
  assert.equal(job.tasks[0].status,'success');assert.equal(sentValue,'500mL');
  assert.equal((await f.runner.cloud.detail()).sourceAttributes.find(item=>item.id==='20').values[0],'500毫升');
});

test('数值属性规则从实际发布准备传到转换器，保留商品库原值',async t=>{
  const f=fixture();t.after(()=>fs.rmSync(f.directory,{recursive:true,force:true}));
  const originalDetail=f.runner.cloud.detail,originalFetch=f.runner.fetcher,originalEngine=f.runner.engine;
  const sample=JSON.parse(fs.readFileSync(new URL('./fixtures/category-measure.json',import.meta.url),'utf8'))[0];
  f.prepared.plan=f.prepared.plan.slice(0,1);f.prepared.results=f.prepared.results.slice(0,1);
  f.runner.cloud.detail=async(...args)=>{const detail=await originalDetail(...args);
    detail.sourceAttributes.push({id:'2458',name:'直径',values:['6.1cm']});return detail;};
  f.runner.fetcher=async(url,options)=>url.includes('getCateProperty')?{ok:true,json:async()=>({success:true,data:[
    {property_id:'0',property_name:'品牌',required:true},sample.property]})}:originalFetch(url,options);
  let captured;f.runner.engine=async input=>{captured=structuredClone(input.measurePlans);return originalEngine(input);};
  const job=await f.runner.run(f.prepared);
  assert.equal(job.tasks[0].status,'success');assert.deepEqual(captured['2458'],sample.plan);
  assert.equal((await f.runner.cloud.detail()).sourceAttributes.find(item=>item.id==='2458').values[0],'6.1cm');
});

test('平台不支持 SKU 明细图时，实际提交前清除明细图字段',async t=>{
  const f=fixture();t.after(()=>fs.rmSync(f.directory,{recursive:true,force:true}));
  f.prepared.plan=f.prepared.plan.slice(0,1);f.prepared.results=f.prepared.results.slice(0,1);
  f.runner.api.productRule=async()=>({...openSkuRule('规格'),skuRule:{skuPictureRule:{support:false}}});
  const engine=f.runner.engine,upsert=f.runner.api.upsert;
  f.runner.engine=async input=>{const payload=await engine(input);
    payload.upsertDouYinData.skuInfo.goodsSkuDetail[0].pic='https://example.test/real-sku.jpg';return payload;};
  let picture;f.runner.api.upsert=async update=>{picture=update.skuInfo.goodsSkuDetail[0].pic;return upsert(update);};
  const job=await f.runner.run(f.prepared);
  assert.equal(job.tasks[0].status,'success',job.tasks[0].message);assert.equal(picture,null);
});

test('短时间复用预检货源定位，但仍重新读取 SKU 供货价',async()=>{
  const f=fixture();let finds=0,details=0;
  const find=f.runner.api.findSource,detail=f.runner.api.detail;
  f.runner.api.findSource=async(...args)=>{finds++;return find(...args);};
  f.runner.api.detail=async(...args)=>{details++;return detail(...args);};
  f.prepared.plan=f.prepared.plan.slice(0,1);f.prepared.results=f.prepared.results.slice(0,1);
  f.prepared.results[0].reports[0].sourceEvidence={code:'资料一',carrier:{spu:'source-spu',co:'123'},foundAt:99900};
  const job=await f.runner.run(f.prepared);
  assert.equal(job.tasks[0].status,'success');assert.equal(finds,0);assert.equal(details,1);
});

test('预检货源过期或来源编码改变时重新定位货源',async()=>{
  for(const evidence of [
    {code:'资料一',carrier:{spu:'old',co:'123'},foundAt:1},
    {code:'另一件',carrier:{spu:'old',co:'123'},foundAt:99900}
  ]){
    const f=fixture();let finds=0;const find=f.runner.api.findSource;
    f.runner.api.findSource=async(...args)=>{finds++;return find(...args);};
    f.prepared.plan=f.prepared.plan.slice(0,1);f.prepared.results=f.prepared.results.slice(0,1);
    f.prepared.results[0].reports[0].sourceEvidence=evidence;
    const job=await f.runner.run(f.prepared);
    assert.equal(job.tasks[0].status,'success');assert.equal(finds,1);
    assert.equal(job.tasks[0].carrier.spu,'source-spu');
  }
});

test('多件上架保持至少十五秒的处理间隔',async()=>{
  const f=fixture(),waits=[];f.runner.sleep=async ms=>{waits.push(ms);};
  await f.runner.run(f.prepared);
  assert.ok(waits.includes(15000));
});

test('读取失败也计算间隔，不能连续请求下一件商品',async()=>{
  const f=fixture(),waits=[];let clock=100000,calls=0;
  f.runner.now=()=>clock;f.runner.sleep=async ms=>{waits.push(ms);clock+=ms;};
  const detail=f.runner.api.detail;
  f.runner.api.detail=async(...args)=>{if(++calls===1)throw new Error('读取失败');return detail(...args);};
  const job=await f.runner.run(f.prepared);
  assert.deepEqual(job.tasks.map(row=>row.status),['failed','success']);
  assert.ok(waits.includes(15000));assert.equal(f.stats().submits,1);
});

test('货源读取遇到限频后暂停，未提交的商品保持待处理',async()=>{
  const f=fixture();f.runner.api.detail=async()=>{throw Object.assign(new Error('操作过于频繁'),{code:'VENDOR_PAUSE'});};
  const job=await f.runner.run(f.prepared);
  assert.equal(job.status,'stopped');assert.deepEqual(job.tasks.map(row=>row.status),['queued','queued']);
  assert.equal(f.stats().writes,0);assert.equal(f.stats().submits,0);
});

test('货源或商品库网络暂断时，未提交商品保留排队并记录原因',async()=>{
  for(const code of ['VENDOR_NETWORK','CLOUD_NETWORK']){
    const f=fixture();f.runner.api.detail=async()=>{throw Object.assign(new Error('网络连接中断'),{code});};
    const job=await f.runner.run(f.prepared);
    assert.equal(job.status,'stopped');assert.equal(job.stopReason.kind,'network');
    assert.deepEqual(job.tasks.map(row=>row.status),['queued','queued']);
    assert.equal(f.stats().submits,0);
  }
});

test('等待下一件商品间隔时可以立即停止并保留未处理记录',async()=>{
  const f=fixture();let waiting;
  const entered=new Promise(resolve=>{waiting=resolve;});
  f.runner.sleep=(_ms,signal)=>new Promise((resolve,reject)=>{
    waiting();signal.addEventListener('abort',()=>reject(Object.assign(new Error('已停止'),{code:'STOPPED'})),{once:true});
  });
  const running=f.runner.run(f.prepared);await entered;f.runner.stop();
  const job=await running;assert.equal(job.status,'stopped');
  assert.deepEqual(job.tasks.map(row=>row.status),['success','queued']);assert.equal(f.stats().submits,1);
});

test('提前预读选中商品，提交仍按顺序进行',async()=>{
  const f=fixture();let clock=100000,reads=0,signalRead;
  const secondRead=new Promise(resolve=>{signalRead=resolve;});
  const report=f.prepared.results[0].reports[0],next={...report,id:'manual:987654321'};
  f.prepared.plan=[{...f.prepared.plan[0],productIds:[report.id,next.id]}];
  f.prepared.results=[{shopId:'1',reports:[report,next]}];
  f.runner.now=()=>clock;f.runner.sleep=async ms=>{clock+=ms;};
  const detail=f.runner.cloud.detail,submit=f.runner.api.submit;
  f.runner.cloud.detail=async(id,...args)=>{reads++;if(id===next.id)signalRead();return detail(id,...args);};
  f.runner.api.submit=async(...args)=>{const result=await submit(...args);clock+=15000;return result;};
  let checks=0;
  f.runner.api.progress=async()=>{
    if(++checks===1){await secondRead;assert.equal(f.stats().submits,1);assert.equal(f.stats().writes,1);}
    return {progressInfo:[{isEnd:true,successInfo:{productId:'posted'}}]};
  };
  const job=await f.runner.run(f.prepared);
  assert.deepEqual(job.tasks.map(x=>x.status),['success','success']);
  assert.equal(reads,2);assert.equal(f.stats().submits,2);
});

test('上一件刚提交后即可预读下一件商品库资料，不提前请求聚水潭',async()=>{
  const f=fixture();let ready;
  const secondRead=new Promise(resolve=>{ready=resolve;});
  const first=f.prepared.results[0].reports[0],next={...first,id:'manual:987654321'};
  f.prepared.plan=[{...f.prepared.plan[0],productIds:[first.id,next.id]}];
  f.prepared.results=[{shopId:'1',reports:[first,next]}];
  const read=f.runner.cloud.detail;
  f.runner.cloud.detail=async(id,...args)=>{if(id===next.id)ready();return read(id,...args);};
  let checks=0;
  f.runner.api.progress=async()=>{
    if(++checks===1){
      await Promise.race([secondRead,new Promise((_,reject)=>setTimeout(()=>reject(new Error('没有预读')),1000))]);
      assert.equal(f.stats().writes,1);assert.equal(f.stats().submits,1);
    }
    return {progressInfo:[{isEnd:true,successInfo:{productId:'posted'}}]};
  };
  const job=await f.runner.run(f.prepared);
  assert.deepEqual(job.tasks.map(row=>row.status),['success','success']);
});

test('预读之后商品版本变化会阻止后续提交',async()=>{
  const f=fixture();let clock=100000,edits=0,ready;
  const secondRead=new Promise(resolve=>{ready=resolve;});
  const report=f.prepared.results[0].reports[0],next={...report,id:'manual:987654321'};
  f.prepared.plan=[{...f.prepared.plan[0],productIds:[report.id,next.id]}];
  f.prepared.results=[{shopId:'1',reports:[report,next]}];
  f.runner.now=()=>clock;f.runner.sleep=async ms=>{clock+=ms;};
  const detail=f.runner.cloud.detail,edit=f.runner.cloud.edit,submit=f.runner.api.submit;
  f.runner.cloud.detail=async(id,...args)=>{if(id===next.id)ready();return detail(id,...args);};
  f.runner.cloud.edit=async(id,...args)=>{const data=await edit(id,...args);
    if(id===next.id && ++edits>1)data.version='changed';return data;};
  f.runner.inspect=async()=>({...next,version:'version1',issues:[]});
  f.runner.api.submit=async(...args)=>{const result=await submit(...args);clock+=15000;return result;};
  let checks=0;f.runner.api.progress=async()=>{if(++checks===1)await secondRead;
    return {progressInfo:[{isEnd:true,successInfo:{productId:'posted'}}]};};
  const job=await f.runner.run(f.prepared);
  assert.deepEqual(job.tasks.map(x=>x.status),['success','failed']);
  assert.match(job.tasks[1].message,/商品资料持续变化/);assert.equal(f.stats().submits,1);
});

test('闭环在转换期间的商品改版、移组和删除都拦在第一次写入前',async()=>{
  const version='a'.repeat(64),updated='b'.repeat(64);
  const cases=[['version','product_version_changed',updated],['group','product_group_changed',version],
    ['missing','product_not_found','']];
  for(const [change,code,observed] of cases){
    const f=fixture({snapshotVersion:version});
    const [target]=f.prepared.plan,[shop]=f.prepared.results,[report]=shop.reports;
    f.prepared.plan=[{...target,expectedVersions:{[report.id]:version}}];
    f.prepared.results=[shop];
    let converted=false;
    const {engine,cloud:{edit,detail}}=f.runner;
    f.runner.engine=async input=>{const payload=await engine(input);converted=true;return payload;};
    f.runner.cloud.edit=async id=>({...await edit(id),version:converted&&change==='version'?updated:version});
    f.runner.cloud.detail=async id=>{
      if(converted&&change==='missing')throw Object.assign(new Error('商品库请求失败（404）'),{status:404});
      const value=await detail(id);
      if(converted&&change==='group')value.product.group_id='22345678-1234-1234-1234-123456789012';
      return value;
    };
    const {tasks}=await f.runner.run(f.prepared);
    assert.equal(converted,true);
    assert.equal(tasks[0].status,'failed');
    assert.equal(tasks[0].receiptProblemCode,code);
    assert.equal(tasks[0].productVersion,observed);
    assert.deepEqual(f.stats(),{writes:0,submits:0,updated:false});
  }
});

test('商品改变后重新检查最新资料，通过且版本稳定时才继续',async()=>{
  const f=fixture(),original=f.runner.cloud.edit,report=f.prepared.results[0].reports[0];let checked=0;
  f.prepared.plan=f.prepared.plan.slice(0,1);f.prepared.results=f.prepared.results.slice(0,1);
  f.runner.cloud.edit=async(...args)=>({...await original(...args),version:'version2'});
  f.runner.inspect=async()=>{checked++;return {...report,version:'version2',issues:[]};};
  const job=await f.runner.run(f.prepared);
  assert.equal(checked,1);assert.equal(job.tasks[0].status,'success');assert.equal(job.tasks[0].productVersion,'version2');
  assert.equal(f.stats().submits,1);
});

test('商品改变后新资料缺少必填项时不提交，保留准确的商品版本和缺项',async()=>{
  const f=fixture(),original=f.runner.cloud.edit,report=f.prepared.results[0].reports[0];
  f.prepared.plan=f.prepared.plan.slice(0,1);f.prepared.results=f.prepared.results.slice(0,1);
  f.runner.cloud.edit=async(...args)=>({...await original(...args),version:'version2'});
  f.runner.inspect=async()=>({...report,version:'version2',issues:['缺少必填属性：材质'],
    issueDetails:[{kind:'product',code:'missing_attribute',message:'缺少必填属性：材质',tab:'attributes',fieldId:'20'}]});
  const job=await f.runner.run(f.prepared);
  assert.equal(job.tasks[0].status,'failed');assert.equal(job.tasks[0].productVersion,'version2');
  assert.equal(job.tasks[0].issueDetails[0].fieldId,'20');assert.equal(f.stats().submits,0);assert.equal(f.stats().writes,0);
});

test('商品库返回了其他商品的资料时，不写入聚水潭',async()=>{
  const f=fixture(),detail=f.runner.cloud.detail;
  f.prepared.plan=f.prepared.plan.slice(0,1);f.prepared.results=f.prepared.results.slice(0,1);
  f.runner.cloud.detail=async(...args)=>{const value=await detail(...args);value.product.product_id='manual:87654321';return value;};
  const job=await f.runner.run(f.prepared);
  assert.equal(job.tasks[0].status,'failed');assert.match(job.tasks[0].message,/商品资料与任务商品不一致/);
  assert.equal(f.stats().writes,0);assert.equal(f.stats().submits,0);
});

test('复用旧预检记录缺少商品名时，从已核对的商品资料填充回传名称',async()=>{
  const f=fixture();f.prepared.plan=f.prepared.plan.slice(0,1);f.prepared.results=f.prepared.results.slice(0,1);
  f.prepared.results[0].reports[0].title='';
  const job=await f.runner.run(f.prepared);
  assert.equal(job.tasks[0].status,'success');assert.equal(job.tasks[0].title,'测试商品');
});

test('逐件检查返回其他商品时，不写入聚水潭',async()=>{
  const f=fixture(),report=f.prepared.results[0].reports[0];
  f.prepared.plan=f.prepared.plan.slice(0,1);f.prepared.results=f.prepared.results.slice(0,1);
  f.prepared.streamChecks=true;report.pendingCheck=true;
  f.runner.inspect=async()=>({...report,id:'manual:87654321'});
  const job=await f.runner.run(f.prepared);
  assert.equal(job.tasks[0].status,'failed');assert.match(job.tasks[0].message,/商品检查结果与任务商品不一致/);
  assert.equal(f.stats().writes,0);assert.equal(f.stats().submits,0);
});

test('上件遇到限频时取消预读，不提交后续商品',async()=>{
  const f=fixture();let clock=100000,ready,aborted=false;
  const secondRead=new Promise(resolve=>{ready=resolve;});
  const report=f.prepared.results[0].reports[0],next={...report,id:'manual:987654321'};
  f.prepared.plan=[{...f.prepared.plan[0],productIds:[report.id,next.id]}];
  f.prepared.results=[{shopId:'1',reports:[report,next]}];
  f.runner.now=()=>clock;f.runner.sleep=async ms=>{clock+=ms;};
  const detail=f.runner.cloud.detail,submit=f.runner.api.submit;
  f.runner.cloud.detail=async(id,options)=>{
    if(id!==next.id)return detail(id,options);
    ready();return new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>{
      aborted=true;reject(Object.assign(new Error('已停止'),{code:'STOPPED'}));},{once:true}));
  };
  f.runner.api.submit=async(...args)=>{const result=await submit(...args);clock+=15000;return result;};
  f.runner.api.progress=async()=>{await secondRead;throw Object.assign(new Error('操作过于频繁'),{code:'VENDOR_PAUSE'});};
  const job=await f.runner.run(f.prepared);
  assert.equal(job.status,'stopped');assert.deepEqual(job.tasks.map(x=>x.status),['uncertain','queued']);
  assert.equal(aborted,true);assert.equal(f.stats().submits,1);
});

test('三种发布方式贯穿资料更新和最终提交',async()=>{
  for(const saleType of [0,1,2]){
    const f=fixture();f.prepared.saleType=saleType;
    f.prepared.plan=f.prepared.plan.slice(0,1);f.prepared.results=f.prepared.results.slice(0,1);
    const job=await f.runner.run(f.prepared);
    assert.equal(job.tasks[0].status,'success');assert.equal(job.saleType,saleType);
    assert.deepEqual(f.sentModes,[['update',saleType],['submit',saleType,saleType]]);
  }
});

test('没有明确选择发布方式时不调用平台',async()=>{
  const f=fixture();delete f.prepared.saleType;
  await assert.rejects(f.runner.run(f.prepared),/请选择上架方式/);
  assert.equal(f.stats().writes,0);assert.equal(f.stats().submits,0);
});

test('发布结果不明确时保留原记录，暂缓使用相同资料的后续商品',async()=>{
  const f=fixture({uncertain:true});const job=await f.runner.run(f.prepared);
  assert.equal(job.status,'finished');assert.deepEqual(job.tasks.map(x=>x.status),['uncertain','deferred']);
  assert.equal(f.stats().submits,1);assert.equal(f.stats().writes,1);
});

test('超时后只查询原任务，确认失败后释放资料并继续后续商品',async()=>{
  const f=fixture();let clock=100000,queries=0;const recovered=[];
  f.runner.now=()=>clock;f.runner.sleep=async ms=>{clock+=ms;};f.runner.onRecover=task=>recovered.push(task);
  f.runner.api.progress=async(_id,shopId)=>shopId==='1'?(++queries<=15?
    {progressInfo:[{isEnd:false,picMsg:'处理中'}]}:{progressInfo:[{isEnd:true,exceptionStatus:true,errorMsg:'图片审核未通过'}]}):
    {progressInfo:[{isEnd:true,successInfo:{productId:'posted'}}]};
  const job=await f.runner.run(f.prepared);
  assert.deepEqual(job.tasks.map(x=>x.status),['failed','success']);
  assert.match(job.tasks[0].message,/图片审核未通过/);assert.equal(recovered.length,1);
  assert.equal(f.stats().submits,2);
});

test('资料暂缓后再次只读回查，确认成功才自动处理被挡住的商品',async()=>{
  const f=fixture();let clock=100000,queries=0;
  f.runner.now=()=>clock;f.runner.sleep=async ms=>{clock+=ms;};
  f.runner.api.progress=async(_id,shopId)=>shopId==='1'?(++queries<=16?
    {progressInfo:[{isEnd:false,picMsg:'处理中'}]}:{progressInfo:[{isEnd:true,successInfo:{productId:'first-posted'}}]}):
    {progressInfo:[{isEnd:true,successInfo:{productId:'second-posted'}}]};
  const job=await f.runner.run(f.prepared);
  assert.deepEqual(job.tasks.map(x=>x.status),['success','success']);
  assert.equal(job.tasks[0].recoveredFromUnknown,true);assert.equal(f.stats().submits,2);
});

test('旧任务待确认时，使用独立资料的商品仍可上架且保留旧任务',async()=>{
  const f=fixture();f.prepared.pendingTasks=[{shopId:'1',productId:'old',status:'uncertain',progressId:'old-progress'}];
  f.prepared.pendingLocks={unknown:false,keys:[carrierKey({spu:'fallback',co:'456'})]};
  const job=await f.runner.run(f.prepared);
  assert.deepEqual(job.tasks.map(x=>x.status),['success','success']);
  assert.equal(job.pendingTasks[0].progressId,'old-progress');assert.equal(f.stats().submits,2);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.directory,'publisher-job.json'),'utf8')).pendingTasks[0].productId,'old');
  const recovered=await recoverPrevious({directory:f.directory,accountKey:'',api:{progress:async()=>({progressInfo:[
    {isEnd:true,successInfo:{productId:'old-online'}}]})}});
  assert.equal(recovered.pendingTasks[0].status,'success');assert.equal(recovered.pendingTasks[0].result.productId,'old-online');
});

test('使用待确认任务相同资料的商品不写入平台',async()=>{
  const f=fixture();f.prepared.pendingLocks={unknown:false,keys:[carrierKey({spu:'source-spu',co:'123'})]};
  const job=await f.runner.run(f.prepared);
  assert.deepEqual(job.tasks.map(x=>x.status),['deferred','deferred']);assert.equal(f.stats().writes,0);assert.equal(f.stats().submits,0);
});

test('商品来自其他聚水潭账号，找不到原货源时仍转换商品库数据',async()=>{
  const f=fixture({missingSource:true});const job=await f.runner.run(f.prepared);
  assert.deepEqual(job.tasks.map(x=>x.status),['success','success']);
  assert.equal(f.stats().submits,2);
});

test('原货源 SKU 不匹配时也使用商品库数据转换',async()=>{
  const f=fixture({missingSku:true});const job=await f.runner.run(f.prepared);
  assert.deepEqual(job.tasks.map(x=>x.status),['success','success']);assert.equal(f.stats().submits,2);
});

test('平台返回异常但 isEnd 为 false 时，立即展示失败原因并继续后续商品',async()=>{
  const f=fixture({progressResponses:[{progressInfo:[{exceptionStatus:true,isEnd:false,errorMsg:'图片宽度不足'}]}]});
  const job=await f.runner.run(f.prepared);
  assert.equal(job.status,'finished');
  assert.deepEqual(job.tasks.map(x=>x.status),['failed','success']);
  assert.match(job.tasks[0].message,/图片宽度不足/);
  assert.equal(f.stats().submits,2);
});

test('进度一直处理中但日志已失败时，尽早显示原因',async()=>{
  const f=fixture();let clock=100000,logs=0;
  f.prepared.plan=f.prepared.plan.slice(0,1);f.prepared.results=f.prepared.results.slice(0,1);
  f.runner.now=()=>clock;f.runner.sleep=async ms=>{clock+=ms;};
  f.runner.api.progress=async()=>({progressInfo:[{isEnd:false,picMsg:'正在发布'}]});
  f.runner.api.batchResult=async()=>{logs++;return {state:'failed',message:'上架失败：缺少尺码模板'};};
  const result=await f.runner.run(f.prepared);
  assert.equal(result.tasks[0].status,'failed');assert.match(result.tasks[0].message,/尺码模板/);
  assert.equal(logs,1);assert.ok(clock<145000);
});

test('平台返回安全验证时展示原因并暂停，避免反复提交',async()=>{
  const f=fixture({progressResponses:[{progressInfo:[{exceptionStatus:true,isEnd:false,errorMsg:'需要安全验证'}]}]});
  const job=await f.runner.run(f.prepared);
  assert.equal(job.status,'stopped');
  assert.deepEqual(job.tasks.map(x=>x.status),['failed','queued']);
  assert.equal(f.stats().submits,1);
});

test('店铺明确达到每日发品额度时仅暂停该店，剩余商品保持排队',async()=>{
  const f=fixture();let accountPauses=0;
  f.runner.onAccountFatal=()=>accountPauses++;
  f.runner.api.submit=async()=>{throw Object.assign(new Error('今日店铺已达到发品上限'),{code:'110102163'});};
  const job=await f.runner.run(f.prepared);
  assert.equal(job.status,'stopped');assert.equal(job.stopReason.kind,'quota');
  assert.deepEqual(job.tasks.map(item=>item.status),['failed','queued']);assert.equal(accountPauses,0);
});

test('验证等待时停止不会写入商品或继续下一家店',async()=>{
  const f=fixture();f.runner.api.detail=async()=>{throw Object.assign(new Error('已停止'),{code:'STOPPED'});};
  const job=await f.runner.run(f.prepared);
  assert.equal(job.status,'stopped');assert.deepEqual(job.tasks.map(x=>x.status),['queued','queued']);
  assert.equal(f.stats().writes,0);assert.equal(f.stats().submits,0);
});

test('提交后查询进度遇到验证时保留待确认并暂停后续商品',async()=>{
  const f=fixture();
  f.runner.api.progress=async()=>{throw Object.assign(new Error('聚水潭要求安全验证'),{code:'10209998'});};
  const job=await f.runner.run(f.prepared);
  assert.equal(job.status,'stopped');
  assert.deepEqual(job.tasks.map(item=>item.status),['uncertain','queued']);
  assert.match(job.tasks[0].message,/安全验证/);
  assert.equal(f.stats().submits,1);
});

test('构建数据出现其他店铺时，在任何写入之前拦截',async()=>{
  const f=fixture({wrongShop:true});const job=await f.runner.run(f.prepared);
  assert.deepEqual(job.tasks.map(x=>x.status),['failed','failed']);
  assert.equal(f.stats().writes,0);assert.equal(f.stats().submits,0);
});

test('图片处理失败或 SKU 组合被破坏时，不写入聚水潭商品资料',async()=>{
  const imageFailure=fixture();
  imageFailure.runner.api.copyImages=async()=>{throw new Error('原图无法下载');};
  let job=await imageFailure.runner.run(imageFailure.prepared);
  assert.deepEqual(job.tasks.map(item=>item.status),['failed','failed']);
  assert.equal(imageFailure.stats().writes,0);assert.equal(imageFailure.stats().submits,0);
  const badSku=fixture(),original=badSku.runner.engine;
  badSku.runner.engine=async input=>{const payload=await original(input);payload.upsertDouYinData.skuInfo.goodsSkuDetail[0].skus=[];return payload;};
  job=await badSku.runner.run(badSku.prepared);
  assert.deepEqual(job.tasks.map(item=>item.status),['failed','failed']);
  assert.match(job.tasks[0].message,/SKU 规格组合/);
  assert.equal(badSku.stats().writes,0);assert.equal(badSku.stats().submits,0);
});

test('上架方式不一致或旧商品视频在写入之前被拦截',async()=>{
  for(const option of [{wrongSale:true},{wrongVideo:true}]){
    const f=fixture(option);const job=await f.runner.run(f.prepared);
    assert.deepEqual(job.tasks.map(x=>x.status),['failed','failed']);
    assert.equal(f.stats().writes,0);assert.equal(f.stats().submits,0);
  }
});

// Exercises the actual Python conversion and both platform write boundaries, with no network.
async function perShopFixture(){
  const f=fixture(),{runner,prepared}=f;
  const snapshot=await runner.cloud.edit(),detail=await runner.cloud.detail();
  snapshot.costVersion=1;
  Object.assign(snapshot.skus[0],{goodsCost:'10.00',price:''});
  snapshot.skus.push({...snapshot.skus[0],skuId:'catalog-sku-2',specIds:['w'],merchantCode:'货号二',goodsCost:'17.00'});
  snapshot.specGroups[0].values.push({id:'w',name:'两件'});
  Object.assign(detail.product,{source_platform:'douyin',source_product_id:'123456789'});
  detail.transferRef={costVersion:1,draftHash:'d'.repeat(64),captureVersion:'a'.repeat(64),candidateId:randomUUID(),
    goodsCosts:{货号一:'10.00',货号二:'17.00'}};
  const expected={'1':['37.10','53.23'],'2':['25.18','37.68'],'3':['17.75','26.50']};
  const counts={},writes=[],submits=[];
  runner.cloud.edit=async()=>structuredClone(snapshot);
  runner.cloud.detail=async()=>structuredClone(detail);
  runner.cloud.skuPlan=mockSkuPlan(()=>snapshot);
  runner.cloud.listingQuote=async(id,shop)=>{
    counts[shop]=(counts[shop]||0)+1;
    return {...detail.transferRef,productId:id,jstShopId:shop,platformShopId:'9112'+shop,version:2,
      skus:snapshot.skus.map(({merchantCode,goodsCost},i)=>({merchantCode,goodsCost,quantity:i+1,shipping:'3.00',
        targetPrice:[['25.97','37.26'],['20.14','30.14'],['17.75','26.50']][Number(shop)-1][i],
        price:expected[shop][i]})).reverse()};
  };
  const target=structuredClone(prepared.plan[0]),result=structuredClone(prepared.results[0]);
  target.shop={id:'3',name:'店3'};result.shopId='3';
  prepared.plan.unshift(target);prepared.results.push(result);
  runner.engine=async data=>{
    const template=JSON.parse(fs.readFileSync('engine/shelves_target.json','utf8'));
    const output=spawnSync(process.env.PYTHON||'python',['-B','engine/worker.py'],{
      input:JSON.stringify({...data,template}),encoding:'utf8',windowsHide:true});
    if(output.status!==0)throw new Error(output.stdout||output.stderr||'转换失败');
    return JSON.parse(output.stdout).payload;
  };
  runner.api.upsert=async update=>{writes.push(structuredClone(update));};
  runner.api.submit=async data=>{submits.push(structuredClone(data));return {progressId:'p1'};};
  return {...f,expected,writes,submits,counts,snapshot};
}

test('逐店定价：三店异序、两规格倒序、同一未定价商品，真实转换和两次写入均使用对应店价',async()=>{
  const f=await perShopFixture(),job=await f.runner.run(f.prepared);
  assert.deepEqual(job.tasks.map(t=>t.status),['success','success','success'],JSON.stringify(job.tasks.map(t=>t.message)));
  assert.deepEqual(f.counts,{'1':2,'2':2,'3':2});
  for(const list of [f.writes,f.submits]){
    assert.equal(list.length,3);
    for(const data of list){
      const id=data.shopId||data.shopReleaseInfo.shopId;
      const rows=(data.upsertDouYinData||data).skuInfo.goodsSkuDetail;
      assert.deepEqual(Object.fromEntries(rows.map(row=>[row.itemNo,Number(row.price).toFixed(2)])),
        {货号一:f.expected[id][0],货号二:f.expected[id][1]});
    }
  }
  assert.deepEqual(f.snapshot.skus.map(x=>x.price),['','']);
});

test('逐店定价：模板缺失、错店、错货、缺运费、重复编码、读超时、临提交前改价或转换错价均不能误发',async()=>{
  for(const fault of ['missing','shop','product','freight','duplicate','timeout','revision','conversion','stalePrice','moved','quantity','cost','wrongCode']){
    const f=await perShopFixture(),{runner,prepared}=f;
    prepared.plan=prepared.plan.filter(x=>x.shop.id==='1');prepared.results=prepared.results.slice(0,1);
    const read=runner.cloud.listingQuote,convert=runner.engine;
    runner.cloud.listingQuote=async(id,shop)=>{
      const row=await read(id,shop);
      if(fault==='missing')throw Object.assign(new Error(),{status:409});
      if(fault==='timeout')throw new Error('timeout');
      if(fault==='shop')row.jstShopId='2';
      if(fault==='product')row.productId='manual:1';
      if(fault==='freight')row.skus[0].shipping=null;
      if(fault==='duplicate')row.skus.push(row.skus[0]);
      if(fault==='revision'&&f.counts[shop]===2)row.version++;
      if(fault==='stalePrice'&&f.counts[shop]===2)row.skus[0].price='0.01';
      if(fault==='moved'&&f.counts[shop]===2)row.platformShopId='91122';
      if(fault==='quantity')row.skus[0].quantity=0;
      if(fault==='cost')row.skus[0].goodsCost='8.50';
      if(fault==='wrongCode')row.skus[0].merchantCode='另一款';
      return row;
    };
    runner.engine=async input=>{
      const data=await convert(input);
      if(fault==='conversion')data.upsertDouYinData.skuInfo.goodsSkuDetail[0].price=10;
      return data;
    };
    const job=await runner.run(prepared);
    assert.equal(job.tasks[0].status,'failed',fault);
    assert.equal(f.writes.length+f.submits.length,0,fault);
  }
});

test('逐店定价：一店未设模板，其他两家照常使用自己的价格',async()=>{
  const f=await perShopFixture(),read=f.runner.cloud.listingQuote;
  f.runner.cloud.listingQuote=async(id,shop)=>{
    if(shop==='2')throw Object.assign(new Error(),{status:409});
    return read(id,shop);
  };
  const job=await f.runner.run(f.prepared);
  assert.deepEqual(Object.fromEntries(job.tasks.map(t=>[t.shopId,t.status])),{'1':'success','2':'failed','3':'success'});
  for(const list of [f.writes,f.submits]){
    assert.deepEqual(list.map(data=>data.shopId||data.shopReleaseInfo.shopId).sort(),['1','3']);
    for(const data of list){
      const id=data.shopId||data.shopReleaseInfo.shopId;
      const rows=(data.upsertDouYinData||data).skuInfo.goodsSkuDetail;
      assert.deepEqual(rows.map(row=>Number(row.price).toFixed(2)),f.expected[id]);
    }
  }
});


test('提交前另一窗口已提交时只跳过该店，另一店可成功且回执在途仍防重',async()=>{
  const {RemoteCarrierLock}=await import('../src/remote-carrier-lock.js');
  const f=fixture(),seen=[],releases=[];
  f.runner.cloud.base='https://library.example';
  const client={
    claimCarrier:async()=>({acquired:true,leaseId:'d'.repeat(32)}),
    markCarrierWriting:async(_,body)=>{
      seen.push(body.listing);
      return body.listing.shopId==='1'?{ok:false,existing:true}:{ok:true};
    },
    releaseCarrier:async(_,body)=>{releases.push(body);return {released:true};}
  };
  const remote=new RemoteCarrierLock({client,token:'test',profileId:'a'.repeat(32),accountKey:'b'.repeat(64),checkListing:true});
  f.runner.acquireCarrier=async key=>remote.acquire(key);
  const job=await f.runner.run(f.prepared);
  assert.deepEqual(seen.map(i=>i.shopId).sort(),['1','2']);
  assert.ok(seen.every(i=>i.libraryBase===f.runner.cloud.base&&i.productId===f.prepared.plan[0].productIds[0]&&!i.allowRepeat));
  assert.deepEqual(job.tasks.map(t=>t.status),['deferred','success']);
  assert.equal(job.tasks[0].receiptProblemCode,'existing_listing_pending');
  assert.equal(f.stats().submits,1);
  assert.equal(f.stats().writes,1);
  assert.equal(releases.filter(r=>r.succeeded===true&&r.confirmed).length,1);
});

function withBrands(t){
  const f=fixture(),{runner}=f,submitted=[],converted=[];
  t.after(()=>fs.rmSync(f.directory,{recursive:true,force:true}));
  const {engine,api}=runner,{submit,platform,upsert}=api;
  let saved;
  runner.engine=async input=>{
    const p=await engine(input),{brand,store}=input,param=p.shopShelvesParams[0];
    converted.push(input.detail.targetAttributes.filter(attr=>attr.name==='品牌').map(attr=>attr.values[0]));
    Object.assign(p,brand);Object.assign(param,brand);Object.assign(param.itemParam[0],brand);
    p.upsertDouYinData.brandList=[{shopId:store.shopId,data:brand}];
    return p;
  };
  api.upsert=async data=>{saved=data;return upsert(data);};
  api.platform=async carrier=>({...await platform(carrier),brandName:saved?.brandName,brandId:saved?.brandId});
  api.submit=async data=>{
    assert.equal(saved.brandId,data.brandId);
    if(data.brandId!=='5'){
      assert.equal(data.upsertDouYinData.brandId,saved.brandId);
      assert.equal(data.upsertDouYinData.brandName,saved.brandName);
    }
    submitted.push([data.shopShelvesParams[0].shopId,data.brandId,data.brandName]);
    return submit(data);
  };
  return {...f,converted,submitted};
}

test('同一商品上两店，甲店用默认，乙店按类目选择，核对回读且每店只提交一次',async t=>{
  const f=withBrands(t),{runner,prepared}=f;
  const prior=await runner.cloud.detail();
  prepared.plan[0].shopBrand={id:'1',name:'甲牌',byCategory:{11:{id:'2',name:'乙牌'}}};
  prepared.plan[1].shopBrand={id:'3',name:'丙牌',byCategory:{11:{id:'2',name:'乙牌'}}};
  runner.api.authorizedBrands=async(_,path)=>{
    assert.deepEqual(path,['11']);
    return [{brandId:'1',brandName:'甲牌'},{brandId:'2',brandName:'乙牌'}];
  };
  const job=await runner.run(prepared);
  assert.deepEqual(job.tasks.map(t=>t.status),['success','success'],job.tasks.map(t=>t.message).join(' '));
  assert.deepEqual(f.converted,[['甲牌'],['乙牌']]);
  assert.deepEqual(f.submitted,[['1','1','甲牌'],['2','2','乙牌']]);
  assert.deepEqual(f.stats(),{writes:2,submits:2,updated:true});
  assert.deepEqual(await runner.cloud.detail(),prior);
});

test('默认失效且多个品牌待选，只影响该店，未设默认的另一店照常使用商品品牌',async t=>{
  const f=withBrands(t);
  f.prepared.plan[0].shopBrand={id:'3',name:'丙牌'};
  f.runner.api.authorizedBrands=async()=>[{brandId:'1',brandName:'甲牌'},{brandId:'2',brandName:'乙牌'}];
  const job=await f.runner.run(f.prepared);
  assert.deepEqual(job.tasks.map(t=>t.status),['failed','success']);
  assert.match(job.tasks[0].message,/多个授权品牌/);
  assert.deepEqual(f.submitted,[['2','5','无品牌']]);
  assert.equal(f.stats().writes,1);
});

test('自动采用唯一授权品牌后出现聚水潭回读不符，不再提交或重发',async t=>{
  const f=withBrands(t);
  f.prepared.plan.pop();f.prepared.results.pop();
  f.prepared.plan[0].shopBrand={id:'3',name:'丙牌'};
  const api=f.runner.api,read=api.platform;
  api.authorizedBrands=async()=>[{brandId:'2',brandName:'乙牌'}];
  api.platform=async carrier=>({...await read(carrier),brandId:'3'});
  const job=await f.runner.run(f.prepared);
  assert.equal(job.tasks[0].status,'uncertain',job.tasks[0].message);
  assert.deepEqual(f.converted,[['乙牌']]);
  assert.deepEqual(f.stats(),{writes:1,submits:0,updated:true});
});
