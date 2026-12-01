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
const success=data=>new Response(JSON.stringify({success:true,data}),{status:200,headers:{'content-type':'application/json'}});

test('真实账号工作进程运行时加入另一店，店铺结果分别返回',
  {timeout:60000,skip:process.platform!=='win32'},async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'production-dynamic-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const script=path.join(directory,'publisher-child.cjs');
  esbuild.buildSync({entryPoints:['src/publisher-child.js'],bundle:true,platform:'node',format:'cjs',target:'node20',
    external:['electron','bufferutil','utf-8-validate'],outfile:script,logLevel:'silent'});
  const coordinator=new PublishingCoordinator(),saved=new Map(),progress=new Map(),submitted=[];
  let firstStarted,releaseFirst,thirdStarted,releaseThird,counter=0;
  const firstAtPlatform=new Promise(resolve=>{firstStarted=resolve;});
  const holdFirst=new Promise(resolve=>{releaseFirst=resolve;});
  const thirdAtPlatform=new Promise(resolve=>{thirdStarted=resolve;});
  const holdThird=new Promise(resolve=>{releaseThird=resolve;});
  const vendor=async(address,options={})=>{
    const url=new URL(address),body=options.body?JSON.parse(options.body):null,endpoint=url.pathname.split('/').at(-1);
    switch(endpoint){
      case 'queryFreightTemplateList':return success({defaultExpressId:'77',expressTemplateDetailVOS:[{id:'77',templateName:'运费',calculateType:2}]});
      case 'getCateProperty':return success([{property_id:'0',property_name:'品牌',required:true}]);
      case 'selectStoresInfo':return success(['1','2','3'].map(shopId=>({shopId,shopName:'店'+shopId,shopType:'头条放心购',enabled:true,supplierId:'88',sessionStatus:2})));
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
        submitted.push(shop);if(shop==='1'){firstStarted();await holdFirst;}
        if(shop==='3'){thirdStarted();await holdThird;}
        const id='p'+(++counter);progress.set(id,shop);return success({progressId:id});
      }
      case 'queryShelvesProgres':return success({progressInfo:[{isEnd:true,
        successInfo:{productId:'posted-'+progress.get(url.searchParams.get('progresId'))}}]});
      default:throw new Error('unexpected '+endpoint);
    }
  };
  const events=[],runner=new PublisherProcess({script,directory,
    acquireCarrier:(key,signal)=>coordinator.acquireCarrier(key,signal),
    tryAcquireCarrier:(key,signal)=>coordinator.tryAcquireCarrier(key,signal),
    vendorFetch:createVendorPacer({minGap:0}).wrap(vendor),onJobResult:(key,job)=>events.push({key,job})});
  const candidates=Array.from({length:20},(_,i)=>({spu:'carrier-'+i,co:'88'}));
  const prepared=id=>({saleType:1,accountKey:'a'.repeat(64),profileId:'b'.repeat(32),
    plan:[{shop:{id,name:'店'+id},groupId:'group',freightId:'77',productIds:['manual:'+id]}],
    results:[{shopId:id,shopName:'店'+id,groupId:'group',reports:[{id:'manual:'+id,title:'商品-'+id,
      version:'v1',category:[{id:'11',name:'类目'}],issues:[]}]}],carrierCandidates:candidates});
  const prior=process.env.NODE_OPTIONS;process.env.NODE_OPTIONS=(prior?prior+' ':'')+'--require='+preload;
  try{
    const input={directory,engineDirectory:path.resolve('runtime'),useParentVendor:true,
      auth:{accountKey:'a'.repeat(64),token:'test',gwfp:'test'},cloud:{base:'https://example.test',token:'test'},
      template:JSON.parse(fs.readFileSync('engine/shelves_target.json','utf8')),prepared:prepared('1')};
    const first=runner.run(input);await firstAtPlatform;
    const secondDir=path.join(directory,'remote-jobs','c'.repeat(32));
    const second=runner.add({jobKey:'c'.repeat(32),directory:secondDir,prepared:prepared('2')});
    const result=await second;
    assert.equal(result.tasks[0].status,'success');assert.equal(result.tasks[0].result.productId,'posted-2');
    assert.deepEqual(submitted,['1','2']);assert.equal(runner.child?.connected,true);
    const third=runner.add({jobKey:'d'.repeat(32),directory:path.join(directory,'remote-jobs','d'.repeat(32)),prepared:prepared('3')});
    await thirdAtPlatform;runner.stopJob('d'.repeat(32));
    const stopped=await third;
    assert.equal(stopped.autoResume,false);assert.equal(stopped.tasks[0].status,'uncertain');
    assert.equal(runner.child?.connected,true);assert.deepEqual(submitted,['1','2','3']);
    releaseFirst();const initial=await first;
    assert.equal(initial.tasks[0].status,'success');assert.equal(initial.tasks[0].result.productId,'posted-1');
    assert.deepEqual(events.map(event=>event.key),['c'.repeat(32),'d'.repeat(32),'initial']);
  }finally{releaseFirst();releaseThird();if(prior===undefined)delete process.env.NODE_OPTIONS;else process.env.NODE_OPTIONS=prior;}
});
