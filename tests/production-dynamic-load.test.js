import test from 'node:test';
import {openSkuRule} from './fixtures/sku-rule-test-helper.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {PublisherProcess} from '../src/publisher-process.js';
import {PublishingCoordinator} from '../src/coordinator.js';
import {createVendorPacer} from '../src/vendor-pacer.js';

const require=createRequire(import.meta.url),esbuild=require('esbuild');
const preload=fileURLToPath(new URL('./fixtures/production-worker-cloud-mock.cjs',import.meta.url));
const response=data=>new Response(JSON.stringify(data),{status:200,headers:{'content-type':'application/json'}});
const success=data=>response({success:true,data});

test('一个账号分两轮动态加入 20 店和 50 店，单店失败或结果不明不串店',
  {timeout:180000,skip:process.platform!=='win32'},async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'production-dynamic-load-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const script=path.join(directory,'publisher-child.cjs');
  esbuild.buildSync({entryPoints:['src/publisher-child.js'],bundle:true,platform:'node',format:'cjs',target:'node20',
    external:['electron','bufferutil','utf-8-validate'],outfile:script,logLevel:'silent'});
  const coordinator=new PublishingCoordinator(),saved=new Map(),progress=new Map(),submits=new Map(),events=[];
  const shops=Array.from({length:71},(_,i)=>String(10000000+i)),failureShops=new Set([shops[5],shops[26]]),unknownShops=new Set([shops[6],shops[27]]);
  let firstStarted,releaseFirst,counter=0,inFlight=0,maxInFlight=0;
  const firstAtPlatform=new Promise(resolve=>{firstStarted=resolve;}),holdFirst=new Promise(resolve=>{releaseFirst=resolve;});
  const vendor=async(address,options={})=>{
    inFlight++;maxInFlight=Math.max(maxInFlight,inFlight);
    try{
      await new Promise(resolve=>setTimeout(resolve,2));
      const url=new URL(address),body=options.body?JSON.parse(options.body):null,endpoint=url.pathname.split('/').at(-1);
      switch(endpoint){
        case 'queryFreightTemplateList':return success({defaultExpressId:'77',expressTemplateDetailVOS:[{id:'77',templateName:'运费',calculateType:2}]});
        case 'getCateProperty':return success([{property_id:'0',property_name:'品牌',required:true}]);
        case 'selectStoresInfo':return success(shops.map(shopId=>({shopId,shopName:'店'+shopId,shopType:'头条放心购',enabled:true,supplierId:'88',sessionStatus:2})));
        case 'queryPlatformData':return success(saved.get(JSON.stringify([body.itemSpuId,body.itemCoId]))||
          {id:'321',itemSpuId:body.itemSpuId,itemCoId:body.itemCoId,categoryData:['11']});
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
          assert.equal(body.saleType,Number(shop)%3);assert.equal(body.upsertDouYinData.saleType,Number(shop)%3);
          submits.set(shop,(submits.get(shop)||0)+1);
          if(shop===shops[0]){firstStarted();await holdFirst;}
          if(failureShops.has(shop))return response({success:false,code:'TEST_SHOP_ERROR',message:'该店模拟失败'});
          if(unknownShops.has(shop))throw new Error('模拟提交后连接中断');
          const id='p'+(++counter);progress.set(id,shop);return success({progressId:id});
        }
        case 'queryShelvesProgres':{
          const shop=progress.get(url.searchParams.get('progresId'));assert.equal(shop,url.searchParams.get('shopId'));
          return success({progressInfo:[{isEnd:true,successInfo:{productId:'posted-'+shop}}]});
        }
        default:throw new Error('unexpected '+endpoint);
      }
    }finally{inFlight--;}
  };
  const runner=new PublisherProcess({script,directory,
    acquireCarrier:(key,signal)=>coordinator.acquireCarrier(key,signal),
    tryAcquireCarrier:(key,signal)=>coordinator.tryAcquireCarrier(key,signal),
    vendorFetch:createVendorPacer({minGap:0}).wrap(vendor),onJobResult:(key,job)=>events.push({key,job})});
  const candidates=Array.from({length:120},(_,i)=>({spu:'carrier-'+i,co:'88'}));
  const prepared=shop=>({saleType:Number(shop)%3,accountKey:'a'.repeat(64),profileId:'b'.repeat(32),
    plan:[{shop:{id:shop,name:'店'+shop},groupId:'group',freightId:'77',productIds:['manual:'+shop]}],
    results:[{shopId:shop,shopName:'店'+shop,groupId:'group',reports:[{id:'manual:'+shop,title:'商品-'+shop,
      version:'v1',category:[{id:'11',name:'类目'}],issues:[]}]}],carrierCandidates:candidates});
  const prior=process.env.NODE_OPTIONS;process.env.NODE_OPTIONS=(prior?prior+' ':'')+'--require='+preload;
  try{
    const first=runner.run({directory,engineDirectory:path.resolve('runtime'),useParentVendor:true,
      auth:{accountKey:'a'.repeat(64),token:'test',gwfp:'test'},cloud:{base:'https://example.test',token:'test'},
      template:JSON.parse(fs.readFileSync('engine/shelves_target.json','utf8')),prepared:prepared(shops[0])});
    await firstAtPlatform;
    for(const [start,end] of [[1,21],[21,71]]){
      const jobs=[];
      for(let i=start;i<end;i++){
        const key=i.toString(16).padStart(32,'0');
        jobs.push({shop:shops[i],key,promise:runner.add({jobKey:key,
          directory:path.join(directory,'remote-jobs',key),prepared:prepared(shops[i])})});
        if(i%7===0)await new Promise(resolve=>setTimeout(resolve,5));
      }
      const results=await Promise.all(jobs.map(row=>row.promise));
      for(let i=0;i<jobs.length;i++){
        const {shop,key}=jobs[i],job=results[i],task=job.tasks[0];
        assert.equal(task.shopId,shop);assert.equal(task.productId,'manual:'+shop);
        assert.equal(task.status,failureShops.has(shop)?'failed':unknownShops.has(shop)?'uncertain':'success');
        if(task.status==='success')assert.equal(task.result.productId,'posted-'+shop);
        assert.equal(submits.get(shop),1);assert.ok(events.some(event=>event.key===key));
      }
      assert.equal(runner.child?.connected,true,'首店仍运行，其余店不能中断账号工作进程');
    }
    assert.ok(maxInFlight>1&&maxInFlight<=4,`平台请求并发数 ${maxInFlight}`);
    releaseFirst();const initial=await first;
    assert.equal(initial.tasks[0].status,'success');assert.equal(submits.get(shops[0]),1);
    assert.equal(events.length,71);
  }finally{
    releaseFirst();runner.stop();if(prior===undefined)delete process.env.NODE_OPTIONS;else process.env.NODE_OPTIONS=prior;
  }
});
