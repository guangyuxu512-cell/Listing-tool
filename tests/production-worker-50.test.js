import test from 'node:test';
import {openSkuRule} from './fixtures/sku-rule-test-helper.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {imageNetworkError} from '../src/listing-image-reader.js';
import {PublisherProcess} from '../src/publisher-process.js';
import {PublishingCoordinator} from '../src/coordinator.js';
import {createVendorPacer} from '../src/vendor-pacer.js';
import {receiptsDirectory} from '../src/listing-receipts.js';

const macApp=process.platform==='darwin'&&process.env.LISTING_MAC_QA_APP;
const supported=process.platform==='win32'||!!macApp;
const preload=fileURLToPath(new URL('./fixtures/production-worker-cloud-mock.cjs',import.meta.url));
const engineDirectory=macApp?path.join(macApp,'engine'):path.resolve('runtime');
const templatePath=macApp?path.join(engineDirectory,'shelves_target.json'):'engine/shelves_target.json';
function childScript(directory){
  if(macApp)return path.join(macApp,'publisher-child.cjs');
  const script=path.join(directory,'publisher-child.cjs');
  createRequire(import.meta.url)('esbuild').buildSync({entryPoints:['src/publisher-child.js'],bundle:true,platform:'node',format:'cjs',target:'node20',
    external:['electron','bufferutil','utf-8-validate'],outfile:script,logLevel:'silent'});
  return script;
}
const success=data=>new Response(JSON.stringify({success:true,data}),{status:200,headers:{'content-type':'application/json'}});

test('真实账号 Worker 和转换组件并发处理 50 家模拟店铺',
  {timeout:180000,skip:!supported},async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'production-worker-50-'));
  t.diagnostic('50 店图片模拟记录 '+directory);
  const script=childScript(directory);
  const shops=Array.from({length:50},(_,i)=>String(i+1));
  const plan=shops.map(id=>({shop:{id,name:'店'+id},groupId:'group',freightId:'77',productIds:['manual:'+id]}));
  const results=plan.map(target=>({shopId:target.shop.id,reports:[{id:target.productIds[0],title:'商品-'+target.shop.id,
    version:'v1',category:[{id:'11',name:'类目'}],issues:[]}]}));
  const candidates=Array.from({length:1000},(_,i)=>({spu:'carrier-'+i,co:'88'}));
  const coordinator=new PublishingCoordinator(),saved=new Map(),progress=new Map(),submitted=[];
  let counter=0,active=0,maxActive=0;const started=new Set();let startedBeforeFirst=0;
  const vendor=async(address,options={})=>{
    const url=new URL(address),body=options.body?JSON.parse(options.body):null,endpoint=url.pathname.split('/').at(-1);
    switch(endpoint){
      case 'queryFreightTemplateList':return success({defaultExpressId:'77',expressTemplateDetailVOS:[{id:'77',templateName:'运费',calculateType:2}]});
      case 'getCateProperty':return success([{property_id:'0',property_name:'品牌',required:true}]);
      case 'selectStoresInfo':return success(shops.map(shopId=>({shopId,shopName:'店'+shopId,shopType:'头条放心购',enabled:true,supplierId:'88',sessionStatus:2})));
      case 'queryPlatformData':{
        const key=JSON.stringify([body.itemSpuId,body.itemCoId]);
        return success(saved.get(key)||{id:'321',itemSpuId:body.itemSpuId,itemCoId:body.itemCoId,categoryData:['11']});
      }
      case 'queryProductUpdateRule':return success(openSkuRule('规格'));
      case 'queryBrandList':return success({brandList:[{brandId:'5',brandName:'无品牌'}]});
      case 'categoryForecastDyWithNameAndMainImageV2':return success([{categoryForecastList:[{forecastCategory:[{categoryId:'11',categoryName:'类目',isLeaf:true,categoryRecommendId:'rec'}]}]}]);
      case 'imageResize':return success(body.map(row=>({oldUrl:row.url,newUrl:row.url+'?style=ok'})));
      case 'upsertPlatformData':{
        const key=JSON.stringify([body.itemSpuId,body.itemCoId]);
        assert.ok(coordinator.carriers.has(key));assert.equal(body.itemName,'商品-'+body.shopId);
        saved.set(key,{...body,id:'321'});return success({});
      }
      case 'singleShelvesDouDian':{
        const shop=String(body.shopReleaseInfo.shopId),spu=String(body.shopReleaseInfo.itemSpuId);
        const record=saved.get(JSON.stringify([spu,String(body.coId)]));
        assert.equal(record.shopId,shop);assert.equal(record.itemName,'商品-'+shop);
        assert.equal(body.upsertDouYinData.itemName,record.itemName);
        const id='p'+(++counter);progress.set(id,shop);submitted.push(shop);return success({progressId:id});
      }
      case 'queryShelvesProgres':{
        const shop=progress.get(url.searchParams.get('progresId'));
        assert.equal(shop,url.searchParams.get('shopId'));
        return success({progressInfo:[{isEnd:true,successInfo:{productId:'posted-'+shop}}]});
      }
      default:throw new Error('unexpected '+endpoint);
    }
  };
  const concurrentVendor=async(...args)=>{
    active++;maxActive=Math.max(maxActive,active);
    try{await new Promise(resolve=>setTimeout(resolve,5));return await vendor(...args);}
    finally{active--;}
  };
  const checked=new Map();
  const runner=new PublisherProcess({script,directory,
    checkImages:async({shopId,entries})=>{
      assert.ok(entries.every(row=>new URL(row.url).pathname.startsWith('/'+shopId+'-')));
      const count=(checked.get(shopId)||0)+1;checked.set(shopId,count);
      if(shopId==='5'&&count===1)throw imageNetworkError('imageRead',504);
      return entries.map(row=>row.url);
    },
    acquireCarrier:(key,signal)=>coordinator.acquireCarrier(key,signal),
    tryAcquireCarrier:(key,signal)=>coordinator.tryAcquireCarrier(key,signal),
    vendorFetch:createVendorPacer({minGap:0}).wrap(concurrentVendor),onProgress:value=>{
      if(value.shopId&&value.completed===0)started.add(value.shopId);
      if(value.success>0&&!startedBeforeFirst)startedBeforeFirst=started.size;
    }});
  const prior=process.env.NODE_OPTIONS;process.env.NODE_OPTIONS=(prior?prior+' ':'')+'--require='+preload;
  let job;
  try{
    job=await runner.run({directory,engineDirectory,useParentVendor:true,
      auth:{accountKey:'a'.repeat(64),token:'test',gwfp:'test'},cloud:{base:'https://example.test',token:'test'},
      prepared:{saleType:1,plan,results,carrierCandidates:candidates},
      template:JSON.parse(fs.readFileSync(templatePath,'utf8'))});
  }finally{if(prior===undefined)delete process.env.NODE_OPTIONS;else process.env.NODE_OPTIONS=prior;}
  assert.equal(job.status,'finished');assert.equal(job.tasks.length,50);assert.equal(startedBeforeFirst,50);
  assert.deepEqual(job.tasks.filter(row=>row.status!=='success').map(row=>({shop:row.shopId,status:row.status,message:row.message})),[]);
  assert.equal(new Set(submitted).size,50);assert.equal(submitted.length,50);assert.equal(coordinator.carriers.size,0);
  assert.equal(checked.size,50);assert.equal(checked.get('5'),3);
  assert.ok(submitted.indexOf('5')>0);
  assert.ok(maxActive>1&&maxActive<=4,`平台请求并发数 ${maxActive}`);
  for(const row of job.tasks)assert.equal(row.result.productId,'posted-'+row.shopId);
});

test('真实账号 Worker 让 50 店复用旧通过标记并分别提交',
  {timeout:180000,skip:!supported},async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'production-worker-shared-')),accountKey='a'.repeat(64);
  const directory=path.join(root,'account-jobs',accountKey);
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const script=childScript(root);
  const productId='manual:12345678',shops=Array.from({length:50},(_,i)=>String(i+1));
  const groupId='12345678-1234-1234-1234-123456789012';
  const plan=shops.map(id=>({shop:{id,name:'店'+id},groupId,freightId:String(Number(id)+700),productIds:[productId]}));
  const results=plan.map(target=>({shopId:target.shop.id,reports:[{id:productId,issues:[],pendingCheck:true}]}));
  const candidates=Array.from({length:1000},(_,i)=>({spu:'carrier-'+i,co:'88'}));
  const coordinator=new PublishingCoordinator(),saved=new Map(),progress=new Map(),submitted=[];
  let historyReads=0,counter=0;
  const vendor=async(address,options={})=>{
    const url=new URL(address),body=options.body?JSON.parse(options.body):null,endpoint=url.pathname.split('/').at(-1);
    switch(endpoint){
      case 'queryFreightTemplateList':{
        const freight=String(Number(url.searchParams.get('shopId'))+700);
        return success({expressTemplateDetailVOS:[{id:freight,templateName:'运费'}]});
      }
      case 'getCategory':return success([{parent_id:'0',id:'11',name:'类目',is_leaf:true,enable:true}]);
      case 'getCateProperty':return success([{property_id:'0',property_name:'品牌',required:true}]);
      case 'selectStoresInfo':return success(shops.map(shopId=>({shopId,shopName:'店'+shopId,enabled:true,supplierId:'88',sessionStatus:2})));
      case 'queryPlatformData':return success(saved.get(body.itemSpuId)||{id:'321',itemSpuId:body.itemSpuId,itemCoId:body.itemCoId,categoryData:['11']});
      case 'queryProductUpdateRule':return success(openSkuRule('规格'));
      case 'queryBrandList':return success({brandList:[{brandId:'5',brandName:'无品牌'}]});
      case 'categoryForecastDyWithNameAndMainImageV2':return success([{categoryForecastList:[{forecastCategory:[{categoryId:'11',categoryName:'类目',isLeaf:true,categoryRecommendId:'rec'}]}]}]);
      case 'imageResize':return success(body.map(row=>({oldUrl:row.url,newUrl:row.url+'?style=ok'})));
      case 'upsertPlatformData':saved.set(body.itemSpuId,{...body,id:'321'});return success({});
      case 'singleShelvesDouDian':{
        const shop=String(body.shopReleaseInfo.shopId),freight=String(Number(shop)+700);
        assert.equal(body.shopShelvesParams[0].costTemplateId,freight);
        assert.equal(body.upsertDouYinData.shopShelvesFreights[0].data.id,freight);
        const id='p'+(++counter);progress.set(id,shop);submitted.push(shop);return success({progressId:id});
      }
      case 'queryShelvesProgres':{
        const shop=progress.get(url.searchParams.get('progresId'));assert.equal(shop,url.searchParams.get('shopId'));
        return success({progressInfo:[{isEnd:true,successInfo:{productId:'posted-'+shop}}]});
      }
      default:throw new Error('不应进行重复预检: '+endpoint);
    }
  };
  const runner=new PublisherProcess({script,directory,
    acquireCarrier:(key,signal)=>coordinator.acquireCarrier(key,signal),
    tryAcquireCarrier:(key,signal)=>coordinator.tryAcquireCarrier(key,signal),
    vendorFetch:createVendorPacer({minGap:0}).wrap(vendor),onProgress:value=>{if(value.historyRead)historyReads++;}});
  const priorOptions=process.env.NODE_OPTIONS,priorShared=process.env.JST_TEST_SHARED_CHECK,priorGroup=process.env.JST_TEST_GROUP;
  process.env.NODE_OPTIONS=(priorOptions?priorOptions+' ':'')+'--require='+preload;
  process.env.JST_TEST_SHARED_CHECK='1';
  process.env.JST_TEST_GROUP=groupId;
  let job;
  try{
    job=await runner.run({directory,engineDirectory,useParentVendor:true,
      auth:{accountKey,token:'test',gwfp:'test'},cloud:{base:'https://example.test',token:'test'},
      prepared:{saleType:1,plan,results,streamChecks:true,carrierCandidates:candidates,
        receiptScope:{profileId:'b'.repeat(32),workerId:'c'.repeat(32),libraryBase:'https://example.test',
          relayBase:'https://relay.test/listing-api/v1',source:'desktop'}},
      template:JSON.parse(fs.readFileSync(templatePath,'utf8'))});
  }finally{
    if(priorOptions===undefined)delete process.env.NODE_OPTIONS;else process.env.NODE_OPTIONS=priorOptions;
    if(priorShared===undefined)delete process.env.JST_TEST_SHARED_CHECK;else process.env.JST_TEST_SHARED_CHECK=priorShared;
    if(priorGroup===undefined)delete process.env.JST_TEST_GROUP;else process.env.JST_TEST_GROUP=priorGroup;
  }
  assert.equal(job.status,'finished');assert.equal(historyReads,1);assert.equal(submitted.length,50);
  assert.equal(new Set(submitted).size,50);
  assert.deepEqual(job.tasks.filter(row=>row.status!=='success').map(row=>({shop:row.shopId,message:row.message})),[]);
  for(const row of job.tasks)assert.equal(row.result.productId,'posted-'+row.shopId);
  const outbox=receiptsDirectory(directory);
  const receipts=fs.readdirSync(outbox).map(name=>JSON.parse(fs.readFileSync(path.join(outbox,name),'utf8')).data);
  assert.equal(receipts.length,50);
  assert.equal(new Set(receipts.map(row=>row.receiptId)).size,50);
  assert.deepEqual(receipts.map(row=>row.jstShopId).sort(),shops.sort());
  assert.ok(receipts.every(row=>row.executionId===job.id&&row.productId===productId&&row.groupId===groupId&&
    row.productVersion==='a'.repeat(64)&&row.status==='vendor_success'&&row.skuCount===1));
});
