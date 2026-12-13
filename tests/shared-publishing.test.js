import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ParallelStoreRunner} from '../src/parallel-store-runner.js';
import {PublisherRunner} from '../src/publisher.js';
import {PublishingCoordinator} from '../src/coordinator.js';
import {SharedProductChecks} from '../src/shared-product-checks.js';
import {openSkuRule,mockSkuPlan} from './fixtures/sku-rule-test-helper.js';

test('50 店同一已预检商品不重复预检，分别提交各店和运费', {timeout:120000},async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'shared-listing-check-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const group='12345678-1234-1234-1234-123456789012',id='manual:12345678',version='a'.repeat(64);
  const plan=Array.from({length:50},(_,i)=>({shop:{id:String(i+1),name:'店'+(i+1)},groupId:group,
    freightId:String(i+701),productIds:[id]}));
  const results=plan.map(row=>({shopId:row.shop.id,reports:[{id,issues:[],pendingCheck:true}]}));
  const prior={productId:id,shopId:'999',groupId:group,version,stage:'check',status:'ready',stale:false,
    observedAt:new Date().toISOString(),issues:[]};
  const snapshot={version,category:[{id:'11',name:'类目'}],specGroups:[{name:'规格',values:[{id:'v',name:'一件',url:''}]}],
    skus:[{specIds:['v'],price:'10',stock:4,merchantCode:'code',enabled:true}]};
  const detail={product:{product_id:id,source_platform:'douyin',source_product_id:id,group_id:group,title:'同一商品'},
    images:[0,1,2].map(i=>({image_type:'main',sort_order:i,source_url:`https://images.sursung.com/${i}.jpg`})),
    sourceAttributes:[{id:'0',name:'品牌',values:['无品牌']}],targetAttributes:[]};
  let historyReads=0,prechecks=0;
  const checkedShops=new Set();
  const cloud={request:async route=>{assert.equal(route,'/api/v1/listing-readiness/query');historyReads++;return {reports:[prior]};},
    edit:async()=>structuredClone(snapshot),detail:async()=>structuredClone(detail),skuPlan:mockSkuPlan(()=>snapshot)};
  const records=new Map(),submitted=[];
  const api={store:async(_carrier,shopId)=>({shopId,supplierId:'88'}),
    platform:async carrier=>records.get(carrier.spu)||{id:'old-'+carrier.spu,itemSpuId:carrier.spu,itemCoId:carrier.co,categoryData:['11']},
    resizeImages:async items=>items.map(item=>({oldUrl:item.url,newUrl:item.url+'?ok=1'})),
    brand:async()=>({brandId:'5',brandName:'无品牌'}),productRule:async()=>openSkuRule('规格'),
    forecast:async()=>[{categoryId:'11',categoryName:'类目',isLeaf:true}],
    upsert:async body=>{records.set(body.itemSpuId,{...body,id:'new-'+body.itemSpuId});},
    submit:async payload=>{
      const shop=payload.shopReleaseInfo.shopId,expected=String(Number(shop)+700);
      assert.equal(payload.shopShelvesParams[0].shopId,shop);
      assert.equal(payload.shopShelvesParams[0].costTemplateId,expected);
      assert.equal(payload.upsertDouYinData.shopShelvesFreights[0].data.id,expected);
      submitted.push(shop);return {progressId:'p'+shop};
    },progress:async progressId=>({progressInfo:[{isEnd:true,successInfo:{productId:'posted-'+progressId.slice(1)}}]})};
  const fetcher=async url=>{
    const parsed=new URL(url),shop=parsed.searchParams.get('shopId');
    if(parsed.pathname.endsWith('/getCategory')){
      assert.equal(parsed.searchParams.get('cid'),'0');
      checkedShops.add(shop);
      return {ok:true,json:async()=>({success:true,data:[{parent_id:'0',id:'11',name:'类目',is_leaf:true,enable:true}]})};
    }
    return {ok:true,json:async()=>url.includes('queryFreightTemplateList')?
      {success:true,data:{expressTemplateDetailVOS:[{id:String(Number(shop)+700),templateName:'运费'}]}}:
      {success:true,data:[{property_id:'0',property_name:'品牌'}]}};
  };
  const engine=async input=>({coId:input.carrier.co,categoryData:['11'],saleType:1,product:{},
    shopShelvesParams:[{shopId:input.store.shopId,costTemplateId:input.freight.id,itemParam:[{itemSpuId:input.carrier.spu}]}],
    shopReleaseInfo:{shopId:input.store.shopId,itemSpuId:input.carrier.spu},
    upsertDouYinData:{saleType:1,shopShelvesFreights:[{shopId:input.store.shopId,data:{id:input.freight.id}}],
      skuInfo:{goodsSku:[{name:1,label:'规格',value:[{value:2,label:'一件',pic:null}]}],
        goodsSkuDetail:[{price:10,quantity:4,itemNo:'code',douYinSkuDetailExtra:{skuStatus:true},
          skus:[{kid:1,k:'规格',vid:2,v:'一件'}]}]}}});
  const coordinator=new PublishingCoordinator(),sharedChecks=new SharedProductChecks();
  const manager=new ParallelStoreRunner({directory,workerFactory:options=>{
    const runner=new PublisherRunner({cloud,api,auth:{accountKey:'b'.repeat(64),token:'x',gwfp:'y'},
      template:{coId:'88',shopShelvesParams:[{itemParam:[{itemSpuId:'fallback'}]}]},engine,
      directory:options.directory,fetcher,sleep:async()=>{},sharedChecks,onJournal:options.onJournal,
      acquireCarrier:(key,signal)=>coordinator.acquireCarrier(key,signal),
      tryAcquireCarrier:(key,signal)=>coordinator.tryAcquireCarrier(key,signal),
      inspect:async()=>{prechecks++;throw new Error('不应重新预检');}});
    return {run:input=>runner.run(input.prepared),stop:()=>runner.stop()};
  }});
  const job=await manager.run({auth:{accountKey:'b'.repeat(64)},prepared:{saleType:1,plan,results,streamChecks:true,
    carrierCandidates:Array.from({length:60},(_,i)=>({spu:'carrier-'+i,co:'88'}))}});
  assert.equal(historyReads,1);assert.equal(prechecks,0);assert.equal(submitted.length,50);
  assert.deepEqual(checkedShops,new Set(plan.map(row=>row.shop.id)));
  assert.equal(new Set(submitted).size,50);
  assert.deepEqual(job.tasks.filter(row=>row.status!=='success').map(row=>row.message),[]);
  for(const row of job.tasks)assert.equal(row.result.productId,'posted-'+row.shopId);
});

test('商品在任务中变更时，同一新版本并发只重新检查一次',async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'changed-shared-check-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const sharedChecks=new SharedProductChecks();let checks=0;
  const inspect=async args=>{checks++;await new Promise(resolve=>setTimeout(resolve,10));
    return {id:args.productId,version:args.expectedVersion,category:[{id:'11',name:'类目'}],issues:[]};};
  const runners=Array.from({length:20},(_,index)=>new PublisherRunner({directory:path.join(directory,String(index)),
    sharedChecks,inspect}));
  const args={productId:'manual:12345678',groupId:'group',expectedVersion:'b'.repeat(64)};
  const reports=await Promise.all(runners.map((runner,index)=>runner.inspectChangedProduct({...args,shopId:String(index+1)})));
  assert.equal(checks,1);assert.ok(reports.every(row=>row.version===args.expectedVersion));
  await runners[0].inspectChangedProduct({...args,shopId:'1',expectedVersion:'c'.repeat(64)});
  assert.equal(checks,2);
});
