import test from 'node:test';
import {openSkuRule} from './fixtures/sku-rule-test-helper.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {PublisherProcess} from '../src/publisher-process.js';
import {PublishingCoordinator} from '../src/coordinator.js';
import {createVendorPacer} from '../src/vendor-pacer.js';

const script=fileURLToPath(new URL('./fixtures/publisher-real-runner-child.mjs',import.meta.url));
const success=data=>new Response(JSON.stringify({success:true,data}),{status:200,headers:{'content-type':'application/json'}});

async function stress(t,shopCount,perShop,candidateCount=1000){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'parallel-real-runner-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const shops=Array.from({length:shopCount},(_,i)=>String(i+1));
  const plan=shops.map(id=>({shop:{id,name:'店'+id},groupId:'group',freightId:'77',
    productIds:Array.from({length:perShop},(_,i)=>`product-${id}-${i}`)}));
  const results=plan.map(target=>({shopId:target.shop.id,reports:target.productIds.map(id=>({id,title:id,version:'v1',
    category:[{id:'11',name:'类目'}],issues:[]}))}));
  const candidates=Array.from({length:candidateCount},(_,i)=>({spu:'carrier-'+i,co:'88'}));
  const coordinator=new PublishingCoordinator(),saved=new Map(),progress=new Map(),submitted=[];
  const pids=new Set(),startedShops=new Set();let counter=0,inFlight=0,maxInFlight=0,firstSuccessStarted=0,maxEngines=0;
  const vendor=async(address,options={})=>{
    inFlight++;maxInFlight=Math.max(maxInFlight,inFlight);
    try{
      await new Promise(resolve=>setTimeout(resolve,1));
      const url=new URL(address),body=options.body?JSON.parse(options.body):null;
      const endpoint=url.pathname.split('/').at(-1);
      switch(endpoint){
        case 'queryFreightTemplateList':return success({defaultExpressId:'77',expressTemplateDetailVOS:[{id:'77',templateName:'运费',calculateType:2}]});
        case 'getCateProperty':return success([{property_id:'0',property_name:'品牌',required:true}]);
        case 'selectStoresInfo':return success(shops.map(shopId=>({shopId,enabled:true,supplierId:'88',sessionStatus:2})));
        case 'queryPlatformData':{
          const key=JSON.stringify([body.itemSpuId,body.itemCoId]);
          return success(saved.get(key)||{id:'record-'+body.itemSpuId,itemSpuId:body.itemSpuId,itemCoId:body.itemCoId,categoryData:['11']});
        }
        case 'queryProductUpdateRule':return success(openSkuRule('规格'));
        case 'queryBrandList':return success({brandList:[{brandId:'5',brandName:'无品牌'}]});
        case 'categoryForecastDyWithNameAndMainImageV2':return success([{categoryForecastList:[{forecastCategory:[{categoryId:'11',categoryName:'类目',isLeaf:true}]}]}]);
        case 'imageResize':return success(body.map(row=>({oldUrl:row.url,newUrl:row.url+'?style=ok'})));
        case 'upsertPlatformData':{
          const key=JSON.stringify([body.itemSpuId,body.itemCoId]);
          assert.ok(coordinator.carriers.has(key),'写入时必须持有对应资料');
          assert.match(body.itemName,new RegExp('^product-'+body.shopId+'-'));
          saved.set(key,{...body,id:'record-'+body.itemSpuId});return success({});
        }
        case 'singleShelvesDouDian':{
          const shop=String(body.shopReleaseInfo.shopId),spu=String(body.shopReleaseInfo.itemSpuId);
          const record=saved.get(JSON.stringify([spu,String(body.coId)]));
          assert.equal(record.shopId,shop);assert.equal(record.itemName,body.upsertDouYinData.itemName);
          assert.match(record.itemName,new RegExp('^product-'+shop+'-'));
          const id='p'+(++counter);progress.set(id,{shop,product:record.itemName});submitted.push(record.itemName);
          return success({progressId:id});
        }
        case 'queryShelvesProgres':{
          const item=progress.get(url.searchParams.get('progresId'));
          assert.equal(item.shop,url.searchParams.get('shopId'));
          return success({progressInfo:[{isEnd:true,successInfo:{productId:'posted-'+item.product}}]});
        }
        default:throw new Error('unexpected endpoint '+endpoint);
      }
    }finally{inFlight--;}
  };
  const runner=new PublisherProcess({script,directory,
    acquireCarrier:(key,signal)=>coordinator.acquireCarrier(key,signal),
    tryAcquireCarrier:(key,signal)=>coordinator.tryAcquireCarrier(key,signal),
    vendorFetch:createVendorPacer({minGap:0}).wrap(vendor),onProgress:value=>{
      if(value.pid)pids.add(value.pid);
      if(value.shopId&&value.completed===0)startedShops.add(value.shopId);
      if(value.success>0&&!firstSuccessStarted)firstSuccessStarted=startedShops.size;
      if(value.engineActive)maxEngines=Math.max(maxEngines,value.engineActive);
    }});
  const job=await runner.run({directory,auth:{accountKey:'a'.repeat(64),token:'test',gwfp:'test'},
    prepared:{saleType:1,plan,results,carrierCandidates:candidates},template:{coId:'88',shopShelvesParams:[{itemParam:[{itemSpuId:'fallback'}]}]}});
  const total=shopCount*perShop;
  assert.equal(job.status,'finished');assert.equal(job.tasks.length,total);assert.equal(pids.size,1);
  assert.equal(startedShops.size,shopCount);assert.equal(firstSuccessStarted,shopCount);assert.ok(maxEngines>1&&maxEngines<=4);
  assert.equal(job.tasks.filter(row=>row.status==='success').length,total,
    JSON.stringify(job.tasks.filter(row=>row.status!=='success').slice(0,3).map(({status,message})=>({status,message}))));
  assert.equal(submitted.length,total);assert.equal(new Set(submitted).size,total);
  assert.ok(maxInFlight>1&&maxInFlight<=4,`平台请求并发数 ${maxInFlight}`);
  for(const row of job.tasks){assert.equal(row.result.productId,'posted-'+row.productId);assert.match(row.productId,new RegExp('^product-'+row.shopId+'-'));}
  assert.equal(coordinator.carriers.size,0);
}

test('一个比特 Worker 并发 20 家店、1000 件模拟商品，资料和结果不串用', {timeout:300000},t=>stress(t,20,50));
test('一个比特 Worker 用 5000 条候选资料并发 50 店、1000 件模拟商品', {timeout:300000},t=>stress(t,50,20,5000));

test('发送上架请求后中途停止时保留待确认，不把它当成可重试商品', {timeout:30000},async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'parallel-aborted-write-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const coordinator=new PublishingCoordinator(),saved=new Map();let reached,submits=0;
  const sent=new Promise(resolve=>{reached=resolve;});
  const vendor=async(address,options={})=>{
    const url=new URL(address),body=options.body?JSON.parse(options.body):null,endpoint=url.pathname.split('/').at(-1);
    switch(endpoint){
      case 'queryFreightTemplateList':return success({defaultExpressId:'77',expressTemplateDetailVOS:[{id:'77',templateName:'运费',calculateType:2}]});
      case 'getCateProperty':return success([{property_id:'0',property_name:'品牌',required:true}]);
      case 'selectStoresInfo':return success([{shopId:'1',enabled:true,supplierId:'88',sessionStatus:2}]);
      case 'queryPlatformData':return success(saved.get(JSON.stringify([body.itemSpuId,body.itemCoId]))||
        {id:'record-'+body.itemSpuId,itemSpuId:body.itemSpuId,itemCoId:body.itemCoId,categoryData:['11']});
      case 'queryProductUpdateRule':return success(openSkuRule('规格'));
      case 'queryBrandList':return success({brandList:[{brandId:'5',brandName:'无品牌'}]});
      case 'categoryForecastDyWithNameAndMainImageV2':return success([{categoryForecastList:[{forecastCategory:[{categoryId:'11',categoryName:'类目',isLeaf:true}]}]}]);
      case 'imageResize':return success(body.map(row=>({oldUrl:row.url,newUrl:row.url+'?style=ok'})));
      case 'upsertPlatformData':saved.set(JSON.stringify([body.itemSpuId,body.itemCoId]),{...body,id:'record-'+body.itemSpuId});return success({});
      case 'singleShelvesDouDian':
        submits++;reached();return new Promise((_,reject)=>{
          if(options.signal.aborted)return reject(Object.assign(new Error('已取消'),{code:'STOPPED'}));
          options.signal.addEventListener('abort',()=>reject(Object.assign(new Error('已取消'),{code:'STOPPED'})),{once:true});
        });
      default:throw new Error('unexpected endpoint '+endpoint);
    }
  };
  const runner=new PublisherProcess({script,directory,
    acquireCarrier:(key,signal)=>coordinator.acquireCarrier(key,signal),
    tryAcquireCarrier:(key,signal)=>coordinator.tryAcquireCarrier(key,signal),
    vendorFetch:createVendorPacer({minGap:0}).wrap(vendor)});
  const plan=[{shop:{id:'1',name:'店1'},groupId:'group',freightId:'77',productIds:['product-1-0','product-1-1']}];
  const results=[{shopId:'1',reports:plan[0].productIds.map(id=>({id,title:id,version:'v1',category:[{id:'11',name:'类目'}],issues:[]}))}];
  const running=runner.run({directory,auth:{accountKey:'a'.repeat(64),token:'test',gwfp:'test'},
    prepared:{saleType:1,plan,results,carrierCandidates:[{spu:'carrier-1',co:'88'},{spu:'carrier-2',co:'88'}]},
    template:{coId:'88',shopShelvesParams:[{itemParam:[{itemSpuId:'fallback'}]}]}});
  await sent;runner.stop();const job=await running;
  assert.equal(job.status,'stopped');assert.equal(submits,1);
  assert.deepEqual(job.tasks.map(row=>row.status),['uncertain','queued']);
});
