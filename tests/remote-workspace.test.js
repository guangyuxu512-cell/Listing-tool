import test from 'node:test';
import {openSkuRule,mockSkuPlan} from './fixtures/sku-rule-test-helper.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {relay,relayGreeting} from './fixtures/local-relay.js';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {PublishingCoordinator} from '../src/coordinator.js';
import {createVendorPacer} from '../src/vendor-pacer.js';
import {RemoteClient,normalizeRemoteBase} from '../src/remote-client.js';
import {identity} from '../src/live-fetch.js';
import {WatchdogActivity} from '../src/watchdog-activity.js';

const require=createRequire(import.meta.url);
const depsRoot=process.env.JST_DEPS_ROOT || process.cwd();
const dependencies=createRequire(path.join(depsRoot,'package.json'));
const group='12345678-1234-1234-1234-123456789012',product='jushuitan:10000001',profile='a'.repeat(32);
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));

test('程序重新打开时恢复原窗口的排队任务，并先只读确认已提交结果', {timeout:40000},async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'listing-resume-workspace-')),bit=await bitService();
  t.after(()=>{bit.close();fs.rmSync(dir,{recursive:true,force:true});});
  const originalFetch=globalThis.fetch,calls=[];
  try{
    const esbuild=dependencies('esbuild'),bundle=path.join(dir,'workspace.cjs');
    esbuild.buildSync({entryPoints:['src/workspace.js'],bundle:true,platform:'node',format:'cjs',target:'node20',
      nodePaths:[path.join(depsRoot,'node_modules')],external:['electron','bufferutil','utf-8-validate'],outfile:bundle});
    const {createWorkspace}=require(bundle),jwt='x.'+Buffer.from(JSON.stringify({uid:'22',coId:'100'})).toString('base64url')+'.y';
    const accountKey=identity(jwt).key,template=path.join(dir,'template.json');
    fs.writeFileSync(template,JSON.stringify({coId:'88',shopShelvesParams:[{itemParam:[{itemSpuId:'fallback'}]}]}));
    const store={data:{bit:{port:bit.address().port,key:''},cloud:{base:'https://example.test',secret:'enc:cloud-token'},
      vendor:{profileId:profile,profileName:'窗口 A',secret:'enc:'+JSON.stringify({token:jwt,gwfp:'gwfp'})},
      selected:{shopIds:['101'],shopSettings:{},freightByShop:{}}},encrypt:v=>'enc:'+v,decrypt:v=>String(v).replace(/^enc:/,''),
      readCurrent(){return structuredClone(this.data);},async read(){return structuredClone(this.data);},async update(fn){fn(this.data);}};
    const directoryFor=key=>{const folder=path.join(dir,'jobs',key);fs.mkdirSync(folder,{recursive:true});return folder;};
    const job={version:1,id:'11111111-1111-4111-8111-111111111111',accountKey,saleType:2,status:'stopped',autoResume:true,
      stopReason:{kind:'worker',message:'工作进程中断'},resumePlan:{version:1,profileId:profile,
        targets:[{shopId:'101',shopName:'测试店',groupId:group,freightId:'77',productIds:[product,'jushuitan:10000002']}]},
      pendingTasks:[],completedTasks:[],tasks:[{shopId:'101',shopName:'测试店',groupId:group,productId:product,status:'queued'},
        {shopId:'101',shopName:'测试店',groupId:group,productId:'jushuitan:10000002',status:'uncertain',progressId:'p1',carrier:{spu:'spu',co:'88'}}]};
    fs.writeFileSync(path.join(directoryFor(accountKey),'publisher-job.json'),JSON.stringify(job));
    globalThis.fetch=fakePlatform(originalFetch,calls);
    const workspace=createWorkspace({store,notificationStore:store,directoryFor,boundProfile:{id:profile,name:'窗口 A'},
      openProfile:async()=>{},claimProfile:async()=>()=>{},publishCoordinator:new PublishingCoordinator(),templatePath:template,
      buildPayload,carrierPending:()=>false,publisherScript:path.resolve('tests/fixtures/resume-workspace-child.cjs'),engineDirectory:dir});
    const events=[],sender={isDestroyed:()=>false,send:(name,value)=>events.push({name,value})};
    workspace.startRemote(sender);
    const deadline=Date.now()+35000;while(Date.now()<deadline&&!events.some(e=>e.name==='publisher:finished'))await delay(25);
    const finished=events.find(e=>e.name==='publisher:finished');assert.ok(finished,JSON.stringify(events));
    assert.deepEqual(finished.value.tasks.map(row=>row.status),['success','success']);
    assert.equal(finished.value.tasks[0].result.productId,'continued-'+product);
    assert.equal(finished.value.tasks[1].result.productId,'123456789');
    assert.ok(calls.some(call=>call.path.endsWith('/queryShelvesProgres')));
    assert.ok(!calls.some(call=>/singleShelvesDouDian|upsertPlatformData/.test(call.path)));
    await workspace.closeRemote();
  }finally{globalThis.fetch=originalFetch;}
});

async function bitService(){
  const server=http.createServer((req,res)=>{req.resume();res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({success:true,data:{}}));});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));return server;
}

test('AI 任务中断重开后只恢复未执行商品，待确认商品不重发', {timeout:60000},async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'listing-remote-recovery-'));
  const {child,origin}=await relay(path.join(dir,'relay.sqlite3'));const bit=await bitService();
  const originalFetch=globalThis.fetch,calls=[];let workspace;
  try{
    const bundle=path.join(dir,'workspace.cjs');
    dependencies('esbuild').buildSync({entryPoints:['src/workspace.js'],bundle:true,platform:'node',format:'cjs',target:'node20',
      nodePaths:[path.join(depsRoot,'node_modules')],external:['electron','bufferutil','utf-8-validate'],outfile:bundle});
    const {createWorkspace}=require(bundle);
    const admin=await originalFetch(origin+'/listing/admin/workers',{method:'POST',headers:{'Content-Type':'application/json',
      'X-Listing-Admin-Key':'local-test-proxy-secret-'+'x'.repeat(32),Origin:origin},body:JSON.stringify({name:'恢复窗口'})});
    const credentials=await admin.json(),base=origin+'/listing-api/v1',client=new RemoteClient(base,{allowLoopbackHttp:true});
    const paired=await client.pair(credentials.pairCode,profile);
    const submit=async requestId=>{
      const response=await originalFetch(base+'/tasks',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+credentials.aiToken},
        body:JSON.stringify({requestId,saleType:2,targets:[{shopId:'101',groupId:group,freightId:'77',count:2}],
          candidates:{[group]:[product,'jushuitan:10000002']}})});return response.json();
    };
    const task=await submit('crash-task-0001'),claimed=await client.claim(paired.workerToken,profile,{parallel:true,busyShops:[]});
    assert.equal(claimed.task.taskId,task.taskId);
    const jwt='x.'+Buffer.from(JSON.stringify({uid:'22',coId:'100'})).toString('base64url')+'.y',accountKey=identity(jwt).key;
    const store={data:{bit:{port:bit.address().port,key:''},cloud:{base:'https://example.test',secret:'enc:cloud-token'},
      vendor:{profileId:profile,profileName:'恢复窗口',secret:'enc:'+JSON.stringify({token:jwt,gwfp:'gwfp'})},
      remote:{base,workerId:credentials.workerId,profileId:profile,accountKey,workerToken:'enc:'+paired.workerToken,enabled:true,
        activeTasks:{[task.taskId]:{taskId:task.taskId,lease:'enc:'+claimed.task.lease}}},
      selected:{shopIds:[],shopSettings:{},freightByShop:{}}},encrypt:v=>'enc:'+v,decrypt:v=>String(v).replace(/^enc:/,''),
      readCurrent(){return structuredClone(this.data);},async read(){return structuredClone(this.data);},async update(fn){fn(this.data);}};
    const directoryFor=key=>{const folder=path.join(dir,'jobs',key);fs.mkdirSync(folder,{recursive:true});return folder;};
    const folder=path.join(directoryFor(accountKey),'remote-jobs',task.taskId);fs.mkdirSync(folder,{recursive:true});
    const job={version:1,id:'11111111-1111-4111-8111-111111111111',accountKey,saleType:2,status:'stopped',autoResume:true,
      remoteTaskId:task.taskId,stopReason:{kind:'worker',message:'工作进程中断'},resumePlan:{version:1,profileId:profile,
        targets:[{shopId:'101',shopName:'测试店',groupId:group,freightId:'77',productIds:[product,'jushuitan:10000002']}]},
      pendingTasks:[],completedTasks:[],tasks:[{shopId:'101',shopName:'测试店',groupId:group,productId:product,status:'queued'},
        {shopId:'101',shopName:'测试店',groupId:group,productId:'jushuitan:10000002',status:'uncertain',progressId:'p1',carrier:{spu:'spu',co:'88'}}]};
    fs.writeFileSync(path.join(folder,'publisher-job.json'),JSON.stringify(job));
    const stale=path.join(directoryFor(accountKey),'publisher-job.json');
    const old=JSON.stringify({...job,status:'running',remoteTaskId:'9'.repeat(32),
      receiptScope:{source:'remote',profileId:profile,workerId:credentials.workerId,libraryBase:'https://example.test'}});
    fs.writeFileSync(stale,old);
    const mock=fakePlatform(originalFetch,calls);
    globalThis.fetch=async(address,options={})=>{
      const url=new URL(typeof address==='string'?address:address.url);
      if(url.origin==='https://gyl.scm121.com'&&url.pathname.endsWith('/queryShelvesProgres')){
        calls.push({origin:url.origin,path:url.pathname,method:options.method||'GET'});return success({progressInfo:[{isEnd:false}]});
      }
      return mock(address,options);
    };
    const template=path.join(dir,'template.json');fs.writeFileSync(template,JSON.stringify({coId:'88',shopShelvesParams:[{itemParam:[{itemSpuId:'fallback'}]}]}));
    workspace=createWorkspace({store,notificationStore:store,directoryFor,boundProfile:{id:profile,name:'恢复窗口'},
      openProfile:async()=>{},claimProfile:async()=>()=>{},publishCoordinator:new PublishingCoordinator(),templatePath:template,
      buildPayload,carrierPending:()=>false,publisherScript:path.resolve('tests/fixtures/resume-workspace-child.cjs'),engineDirectory:dir,
      remoteAgentOptions:{isReady:async()=>true,clientFactory:base=>new RemoteClient(base,{allowLoopbackHttp:true}),
        normalizeBase:base=>normalizeRemoteBase(base,{allowLoopbackHttp:true}),intervalMs:200,catalogMs:Number.MAX_SAFE_INTEGER}});
    workspace.startRemote({isDestroyed:()=>false,send:()=>{}});
    const get=async id=>await (await originalFetch(base+'/tasks/'+id,{headers:{Authorization:'Bearer '+credentials.aiToken}})).json();
    let result;const end=Date.now()+45000;
    while(Date.now()<end){result=await get(task.taskId);if(result.status==='attention')break;await delay(100);}
    assert.equal(result.status,'attention',JSON.stringify(result));assert.equal(result.requiresReview,false);
    assert.deepEqual(result.results.map(row=>row.status),['success','uncertain']);
    assert.equal(result.results[0].result.productId,'continued-'+product);
    assert.equal(fs.readFileSync(stale,'utf8'),old,'未登记的远程旧主任务不能在启动时自行恢复');
    assert.ok(calls.some(call=>call.path.endsWith('/queryShelvesProgres')));
    assert.ok(!calls.some(call=>/singleShelvesDouDian|upsertPlatformData/.test(call.path)));
    const next=await submit('crash-task-0002');
    let followup;
    while(Date.now()<end){
      followup=await get(next.taskId);
      if(followup.status==='attention')break;
      await delay(100);
    }
    assert.equal(followup.status,'attention',JSON.stringify(followup));
    assert.ok(!calls.some(call=>/singleShelvesDouDian|upsertPlatformData/.test(call.path)));
  }finally{await workspace?.closeRemote();globalThis.fetch=originalFetch;bit.close();child.kill();}
});
function dataResponse(data){return new Response(JSON.stringify(data),{status:200,headers:{'Content-Type':'application/json'}});}
const success=data=>dataResponse({success:true,data});
function fakePlatform(originalFetch,calls){
  let brand;
  const snapshot={version:'a'.repeat(64),specGroups:[{name:'规格',values:[{id:'v',name:'一件'}]}],
    skus:[{specIds:['v'],price:'10.00',stock:4,merchantCode:'货号一',enabled:true}]};
  const skuPlan=mockSkuPlan(()=>snapshot);
  return async(address,options={})=>{
    const url=new URL(typeof address==='string'?address:address.url);
    if(url.hostname==='127.0.0.1')return originalFetch(address,options);
    const body=options.body?JSON.parse(options.body):null;
    calls.push({origin:url.origin,path:url.pathname,method:options.method||'GET',brand:body?.brandName});
    if(url.origin==='https://example.test'){
      if(url.pathname.endsWith('/sku-rules/plan'))return dataResponse(await skuPlan(body));
      if(url.pathname.endsWith('/listing-readiness/reports'))return dataResponse({saved:body.reports.length,stale:[],unavailable:[]});
      if(url.pathname.endsWith('/listing-readiness/query'))return dataResponse({reports:[]});
      if(url.pathname.endsWith('/product-groups'))return dataResponse({groups:[{groupId:group,name:'测试分组',productCount:1}]});
      if(url.pathname.endsWith('/products'))return dataResponse({items:[{product_id:product,title:'测试商品'}],total:1});
      if(url.pathname.endsWith('/edit'))return dataResponse(snapshot);
      return dataResponse({product:{product_id:product,source_platform:'jushuitan',source_product_id:'资料一',group_id:group,title:'测试商品'},
        images:[0,1,2].map(i=>({image_type:'main',sort_order:i,source_url:'https://images.sursung.com/'+i+'.jpg'})),
        targetCategory:[{id:'11',name:'类目'}],sourceAttributes:[{id:'0',name:'品牌',values:['无品牌']}]});
    }
    assert.equal(url.origin,'https://gyl.scm121.com');
    switch(url.pathname.split('/').at(-1)){
      case 'queryUserAuthShops':return success([{shopId:'101',shopName:'测试店',shopType:'TouTiaoFXG',enabled:true}]);
      case 'queryFreightTemplateList':return success({defaultExpressId:'77',expressTemplateDetailVOS:[{id:'77',templateName:'运费',calculateType:2}]});
      case 'queryChannelPartnerSpuList':return success([{styleCode:'资料一',itemSpuId:'source-spu',itemCoId:'88',partnerCanSee:true}]);
      case 'queryGoodsDetail':return success({brandName:'无品牌',itemSkuList:[{itemCode:'货号一',supplyPrice:'3.12'}]});
      case 'queryBaseData':return success({id:'321',itemSpuId:'source-spu',itemCoId:'88',categoryData:['11'],brandName:'无品牌'});
      case 'queryPlatformData':return success({id:'321',itemSpuId:body.itemSpuId,itemCoId:body.itemCoId,categoryData:['11'],brandName:brand||'无品牌'});
      case 'getCategory':return success([{id:'11',name:'类目',parent_id:'0',is_leaf:true,enable:true}]);
      case 'queryProductUpdateRule':return success(openSkuRule('规格'));
      case 'getCateProperty':return success([{property_id:'0',property_name:'品牌',required:true}]);
      case 'selectStoresInfo':return success([{shopId:'101',shopName:'测试店',enabled:true,supplierId:'88',sessionStatus:2}]);
      case 'queryBrandList':return success({brandList:[{brandId:'5',brandName:'无品牌'}]});
      case 'queryBrandListV2':
        assert.equal(body.shopId,'101');
        assert.equal(body.leafCategoryId,'11');
        assert.deepEqual(body.categoryData,['11']);
        return success({authRequired:true,brandList:[{brandId:'5',brandName:'无品牌',haveAuthorized:false},
          {brandId:'6',brandName:'模拟甲牌',haveAuthorized:true}]});
      case 'categoryForecastDyWithNameAndMainImageV2':return success([{categoryForecastList:[{forecastCategory:[{categoryId:'11',categoryName:'类目',isLeaf:true}]}]}]);
      case 'imageResize':return success(body.map(x=>({oldUrl:x.url,newUrl:x.url+'?style=ok'})));
      case 'upsertPlatformData':brand=body.brandName;return success({});
      case 'singleShelvesDouDian':return success({progressId:'progress-1'});
      case 'queryShelvesProgres':return success({progressInfo:[{isEnd:true,successInfo:{productId:'123456789'}}]});
      default:throw new Error('unexpected fixture path '+url.pathname);
    }
  };
}
function buildPayload(input){
  const {brand,store}=input;
  const images=kind=>input.detail.images.filter(item=>item.image_type===kind).map(item=>item.source_url).join('|');
  return {...brand,coId:input.carrier.co,categoryData:['11'],saleType:input.saleType,product:{id:'321',pic:images('main'),description:images('detail')},
  shopShelvesParams:[{...brand,shopId:store.shopId,costTemplateId:input.freight.id,itemParam:[{...brand,itemSpuId:input.carrier.spu}]}],
  shopReleaseInfo:{shopId:input.store.shopId,itemSpuId:input.carrier.spu},
  upsertDouYinData:{brandList:[{shopId:store.shopId,data:brand}],id:'321',saleType:input.saleType,itemMainImage:images('main'),newProductFormat:{},
    shopShelvesFreights:[{shopId:input.store.shopId,data:{id:input.freight.id}}],
    skuInfo:{goodsSku:[{name:1001,label:'规格',value:[{value:1012,label:'一件',pic:null}]}],
      goodsSkuDetail:[{price:10,quantity:4,itemNo:'货号一',supplyPrice:3.12,douYinSkuDetailExtra:{skuStatus:true},
        skus:[{kid:1001,k:'规格',vid:1012,v:'一件'}]}]}}};}

test('单独检查整组并回传反馈，不提交上架或修改商品', {timeout:60000},async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'listing-check-test-')),bit=await bitService();
  const originalFetch=globalThis.fetch,calls=[];
  try{
    const esbuild=dependencies('esbuild'),bundle=path.join(dir,'workspace.cjs');
    esbuild.buildSync({entryPoints:['src/workspace.js'],bundle:true,platform:'node',format:'cjs',target:'node20',
      nodePaths:[path.join(depsRoot,'node_modules')],external:['electron','bufferutil','utf-8-validate'],outfile:bundle});
    const {createWorkspace}=require(bundle);
    const jwt='x.'+Buffer.from(JSON.stringify({uid:'22',coId:'100'})).toString('base64url')+'.y';
    const store={data:{bit:{port:bit.address().port,key:''},cloud:{base:'https://example.test',secret:'enc:cloud-token'},
      vendor:{profileId:profile,profileName:'窗口 A',secret:'enc:'+JSON.stringify({token:jwt,gwfp:'gwfp'})},
      selected:{shopIds:[],shopSettings:{},freightByShop:{}}},encrypt:v=>'enc:'+v,decrypt:v=>String(v).replace(/^enc:/,''),
      readCurrent(){return structuredClone(this.data);},async read(){return structuredClone(this.data);},async update(fn){fn(this.data);}};
    const directoryFor=key=>{const folder=path.join(dir,'jobs',key);fs.mkdirSync(folder,{recursive:true});return folder;};
    const opened=[];globalThis.fetch=fakePlatform(originalFetch,calls);
    const workspace=createWorkspace({store,notificationStore:store,directoryFor,boundProfile:null,openProfile:async()=>{},
      openExternal:async url=>opened.push(url),claimProfile:async()=>()=>{},publishCoordinator:new PublishingCoordinator(),
      templatePath:path.join(dir,'unused.json'),buildPayload,carrierPending:()=>false});
    const events=[],sender={isDestroyed:()=>false,send:(name,value)=>events.push({name,value})};
    const output=await workspace.handlers.get('check-group')({targets:[{shopId:'101',groupId:group,count:0}]},{sender});
    assert.equal(output.results[0].reports.length,1);assert.equal(output.results[0].reports[0].id,product);
    await workspace.handlers.get('open-product')({productId:product},{sender});
    assert.equal(opened[0],'https://example.test/#/products?productId=jushuitan%3A10000001');
    const deadline=Date.now()+3000;while(Date.now()<deadline&&!events.some(e=>e.name==='publisher:feedback'))await delay(20);
    assert.ok(calls.some(call=>call.path.endsWith('/listing-readiness/reports')&&call.method==='POST'));
    assert.ok(!calls.some(call=>/singleShelvesDouDian|upsertPlatformData/.test(call.path)));
    assert.ok(calls.filter(call=>call.origin==='https://example.test'&&!/\/(?:listing-readiness\/(?:reports|query)|sku-rules\/plan)$/.test(call.path))
      .every(call=>call.method==='GET'));
  }finally{globalThis.fetch=originalFetch;bit.close();}
});

test('检查阶段出现异常时，整组检查和上架前检查都回传已有版本和错误', {timeout:60000},async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'listing-check-failure-test-')),bit=await bitService();
  const originalFetch=globalThis.fetch,calls=[],posted=[];
  try{
    const esbuild=dependencies('esbuild'),bundle=path.join(dir,'workspace.cjs');
    esbuild.buildSync({entryPoints:['src/workspace.js'],bundle:true,platform:'node',format:'cjs',target:'node20',
      nodePaths:[path.join(depsRoot,'node_modules')],external:['electron','bufferutil','utf-8-validate'],outfile:bundle});
    const {createWorkspace}=require(bundle),jwt='x.'+Buffer.from(JSON.stringify({uid:'22',coId:'100'})).toString('base64url')+'.y';
    const store={data:{bit:{port:bit.address().port,key:''},cloud:{base:'https://example.test',secret:'enc:cloud-token'},
      vendor:{profileId:profile,profileName:'窗口 A',secret:'enc:'+JSON.stringify({token:jwt,gwfp:'gwfp'})},
      selected:{shopIds:[],shopSettings:{},freightByShop:{}}},encrypt:v=>'enc:'+v,decrypt:v=>String(v).replace(/^enc:/,''),
      readCurrent(){return structuredClone(this.data);},async read(){return structuredClone(this.data);},async update(fn){fn(this.data);}};
    const directoryFor=key=>{const folder=path.join(dir,'jobs',key);fs.mkdirSync(folder,{recursive:true});return folder;};
    const mock=fakePlatform(originalFetch,calls);
    globalThis.fetch=async(address,options={})=>{
      const url=new URL(typeof address==='string'?address:address.url);
      if(url.origin==='https://example.test' && url.pathname.endsWith('/edit'))
        return dataResponse({version:'a'.repeat(64),specGroups:[{name:'规格',values:[null]}],skus:[]});
      if(url.origin==='https://example.test' && url.pathname.endsWith('/listing-readiness/reports'))
        posted.push(...JSON.parse(options.body).reports);
      return mock(address,options);
    };
    const workspace=createWorkspace({store,notificationStore:store,directoryFor,boundProfile:null,openProfile:async()=>{},
      openExternal:async()=>{},claimProfile:async()=>()=>{},publishCoordinator:new PublishingCoordinator(),
      templatePath:path.join(dir,'unused.json'),buildPayload,carrierPending:()=>false});
    const sender={isDestroyed:()=>false,send:()=>{}};
    const check=await workspace.handlers.get('check-group')({targets:[{shopId:'101',groupId:group}]},{sender});
    assert.equal(check.results[0].reports[0].version,'a'.repeat(64));
    assert.equal(check.results[0].reports[0].title,'测试商品');
    const prepared=await workspace.handlers.get('preflight')({targets:[{shopId:'101',groupId:group,freightId:'77'}],
      saleType:2,allowRepeat:false},{sender});
    assert.equal(prepared.results[0].reports[0].version,'a'.repeat(64));
    const deadline=Date.now()+3000;while(Date.now()<deadline&&posted.length<2)await delay(20);
    assert.equal(posted.length,2);assert.ok(posted.every(row=>row.version==='a'.repeat(64) && row.status==='blocked' && row.issues.length));
    assert.ok(!calls.some(call=>/singleShelvesDouDian|upsertPlatformData/.test(call.path)));
  }finally{globalThis.fetch=originalFetch;bit.close();}
});

test('上架前检查中途被平台暂停时，已完成商品的反馈仍会回传', {timeout:60000},async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'listing-check-interrupted-test-')),bit=await bitService();
  const originalFetch=globalThis.fetch,calls=[],posted=[];
  try{
    const esbuild=dependencies('esbuild'),bundle=path.join(dir,'workspace.cjs');
    esbuild.buildSync({entryPoints:['src/workspace.js'],bundle:true,platform:'node',format:'cjs',target:'node20',
      nodePaths:[path.join(depsRoot,'node_modules')],external:['electron','bufferutil','utf-8-validate'],outfile:bundle});
    const {createWorkspace}=require(bundle),jwt='x.'+Buffer.from(JSON.stringify({uid:'22',coId:'100'})).toString('base64url')+'.y';
    const store={data:{bit:{port:bit.address().port,key:''},cloud:{base:'https://example.test',secret:'enc:cloud-token'},
      vendor:{profileId:profile,profileName:'窗口 A',secret:'enc:'+JSON.stringify({token:jwt,gwfp:'gwfp'})},
      selected:{shopIds:[],shopSettings:{},freightByShop:{}}},encrypt:v=>'enc:'+v,decrypt:v=>String(v).replace(/^enc:/,''),
      readCurrent(){return structuredClone(this.data);},async read(){return structuredClone(this.data);},async update(fn){fn(this.data);}};
    const directoryFor=key=>{const folder=path.join(dir,'jobs',key);fs.mkdirSync(folder,{recursive:true});return folder;};
    const mock=fakePlatform(originalFetch,calls),ids=[product,'jushuitan:10000002'];let details=0;
    globalThis.fetch=async(address,options={})=>{
      const url=new URL(typeof address==='string'?address:address.url);
      if(url.origin==='https://example.test' && url.pathname==='/api/v1/products')
        return dataResponse({items:ids.map(id=>({product_id:id,title:'测试商品'})),total:2});
      if(url.origin==='https://example.test' && /\/products\//.test(url.pathname) && !url.pathname.endsWith('/edit')){
        const id=decodeURIComponent(url.pathname.split('/').at(-1));
        return dataResponse({product:{product_id:id,source_platform:'jushuitan',source_product_id:id,group_id:group,title:'测试商品'},
          images:[0,1,2].map(i=>({image_type:'main',sort_order:i,source_url:'https://images.sursung.com/'+i+'.jpg'})),
          targetCategory:[{id:'11',name:'类目'}],sourceAttributes:[{id:'0',name:'品牌',values:['无品牌']}]});
      }
      if(url.origin==='https://gyl.scm121.com' && url.pathname.endsWith('/queryChannelPartnerSpuList')){
        const code=JSON.parse(options.body).styleCodes;
        return success([{styleCode:code,itemSpuId:'source-'+code,itemCoId:'88',partnerCanSee:true}]);
      }
      if(url.origin==='https://gyl.scm121.com' && url.pathname.endsWith('/queryGoodsDetail') && ++details===2)
        return dataResponse({success:false,code:'1020200'});
      if(url.origin==='https://example.test' && url.pathname.endsWith('/listing-readiness/reports'))
        posted.push(...JSON.parse(options.body).reports);
      return mock(address,options);
    };
    const workspace=createWorkspace({store,notificationStore:store,directoryFor,boundProfile:null,openProfile:async()=>{},
      openExternal:async()=>{},claimProfile:async()=>()=>{},publishCoordinator:new PublishingCoordinator(),
      templatePath:path.join(dir,'unused.json'),buildPayload,carrierPending:()=>false});
    const sender={isDestroyed:()=>false,send:()=>{}};
    await assert.rejects(workspace.handlers.get('preflight')({targets:[{shopId:'101',groupId:group,freightId:'77'}],
      saleType:2,allowRepeat:false},{sender}),/1020200/);
    const deadline=Date.now()+3000;while(Date.now()<deadline&&!posted.length)await delay(20);
    assert.equal(posted.length,1);assert.ok(ids.includes(posted[0].productId));assert.equal(posted[0].stage,'check');
    assert.ok(!calls.some(call=>/singleShelvesDouDian|upsertPlatformData/.test(call.path)));
  }finally{globalThis.fetch=originalFetch;bit.close();}
});

test('真实平台缺项在商品未改动时被两种检查发现并反馈，不触发上架', {timeout:60000},async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'listing-history-test-')),bit=await bitService();
  const originalFetch=globalThis.fetch,calls=[],posted=[];
  try{
    const esbuild=dependencies('esbuild'),bundle=path.join(dir,'workspace.cjs');
    esbuild.buildSync({entryPoints:['src/workspace.js'],bundle:true,platform:'node',format:'cjs',target:'node20',
      nodePaths:[path.join(depsRoot,'node_modules')],external:['electron','bufferutil','utf-8-validate'],outfile:bundle});
    const {createWorkspace}=require(bundle),jwt='x.'+Buffer.from(JSON.stringify({uid:'22',coId:'100'})).toString('base64url')+'.y';
    const store={data:{bit:{port:bit.address().port,key:''},cloud:{base:'https://example.test',secret:'enc:cloud-token'},
      vendor:{profileId:profile,profileName:'窗口 A',secret:'enc:'+JSON.stringify({token:jwt,gwfp:'gwfp'})},
      selected:{shopIds:[],shopSettings:{},freightByShop:{}}},encrypt:v=>'enc:'+v,decrypt:v=>String(v).replace(/^enc:/,''),
      readCurrent(){return structuredClone(this.data);},async read(){return structuredClone(this.data);},async update(fn){fn(this.data);}};
    const directoryFor=key=>{const folder=path.join(dir,'jobs',key);fs.mkdirSync(folder,{recursive:true});return folder;};
    const mock=fakePlatform(originalFetch,calls),prior={productId:product,shopId:'101',groupId:group,version:'a'.repeat(64),
      stage:'publish',status:'failed',stale:false,issues:[{message:'类目属性填写不完整，请补充：生产企业名称 FAQ: [链接已隐藏]'}]};
    globalThis.fetch=async(address,options={})=>{
      const url=new URL(typeof address==='string'?address:address.url);
      if(url.origin==='https://example.test'&&url.pathname.endsWith('/listing-readiness/query'))return dataResponse({reports:[prior]});
      if(url.origin==='https://example.test'&&url.pathname.endsWith('/listing-readiness/reports'))posted.push(...JSON.parse(options.body).reports);
      if(url.origin==='https://gyl.scm121.com'&&url.pathname.endsWith('/getCateProperty'))return success([
        {property_id:'0',property_name:'品牌',required:true},
        {property_id:'2685',property_name:'生产企业名称',required:false,type:'text'}]);
      return mock(address,options);
    };
    const workspace=createWorkspace({store,notificationStore:store,directoryFor,boundProfile:null,openProfile:async()=>{},
      openExternal:async()=>{},claimProfile:async()=>()=>{},publishCoordinator:new PublishingCoordinator(),
      templatePath:path.join(dir,'unused.json'),buildPayload,carrierPending:()=>false});
    const sender={isDestroyed:()=>false,send:()=>{}};
    const first=await workspace.handlers.get('check-group')({targets:[{shopId:'101',groupId:group}]},{sender});
    const second=await workspace.handlers.get('preflight')({targets:[{shopId:'101',groupId:group,freightId:'77'}],
      saleType:2,allowRepeat:false},{sender});
    for(const output of [first,second]){
      const report=output.results[0].reports[0];assert.match(report.issues.join(''),/生产企业名称/);
      assert.ok(report.issueDetails.some(issue=>issue.fieldId==='2685'&&issue.tab==='attributes'));
    }
    const deadline=Date.now()+3000;while(Date.now()<deadline&&posted.length<2)await delay(20);
    assert.equal(posted.length,2);assert.ok(posted.every(row=>row.status==='blocked'&&row.issues[0].fieldId==='2685'));
    assert.ok(!calls.some(call=>/singleShelvesDouDian|upsertPlatformData/.test(call.path)));
  }finally{globalThis.fetch=originalFetch;bit.close();}
});

for(const mac of [false,true])test(mac?'Mac 商品库连接、独立配对、AI 领取及回传，重复任务不再提交':
  '比特关闭时仍通过实际工作区刷新目录、领取 AI 任务并回传模拟结果', {timeout:120000},async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'listing-workspace-test-'));
  const {child,origin}=await relay(path.join(dir,'relay.sqlite3'));const bit=await bitService();
  const originalFetch=globalThis.fetch,calls=[];let workspace;
  let bitRequests=0;bit.on('request',()=>bitRequests++);
  try{
    const admin=await originalFetch(origin+'/listing/admin/workers',{method:'POST',headers:{'Content-Type':'application/json',
      'X-Listing-Admin-Key':'local-test-proxy-secret-'+'x'.repeat(32),Origin:origin},body:JSON.stringify({name:'窗口 A'})});
    assert.equal(admin.status,201);const credentials=await admin.json();
    const esbuild=dependencies('esbuild');
    const bundle=path.join(dir,'workspace.cjs');
    esbuild.buildSync({entryPoints:['src/workspace.js'],bundle:true,platform:'node',format:'cjs',target:'node20',
      nodePaths:[path.join(depsRoot,'node_modules')],external:['electron','bufferutil','utf-8-validate'],outfile:bundle});
    const {createWorkspace}=require(bundle);
    const jwt='x.'+Buffer.from(JSON.stringify({uid:'22',coId:'100'})).toString('base64url')+'.y';
    const store={data:{bit:{port:bit.address().port,key:''},cloud:{base:'https://example.test',secret:'enc:cloud-token'},
      vendor:{profileId:profile,profileName:'窗口 A',secret:'enc:'+JSON.stringify({token:jwt,gwfp:'gwfp'})},
      selected:{shopIds:[],shopSettings:{},freightByShop:{}}},encrypt:v=>'enc:'+v,decrypt:v=>String(v).replace(/^enc:/,''),
      readCurrent(){return structuredClone(this.data);},async read(){return structuredClone(this.data);},async update(fn){fn(this.data);}};
    const template=path.join(dir,'shelves_target.json');fs.writeFileSync(template,JSON.stringify({coId:'456',shopShelvesParams:[{itemParam:[{itemSpuId:'fallback'}]}]}));
    const directoryFor=key=>{const folder=path.join(dir,'account-jobs',key);fs.mkdirSync(folder,{recursive:true});return folder;};
    globalThis.fetch=fakePlatform(originalFetch,calls);
    const base=origin+'/listing-api/v1';
    if(mac)store.data.cloud.secret='';
    const storeChecks=mac?{run:async()=>{throw new Error('AI 误走本机预检');}}:null;
    workspace=createWorkspace({store,notificationStore:store,directoryFor,boundProfile:null,openProfile:async()=>{},claimProfile:async()=>()=>{},
      publishCoordinator:new PublishingCoordinator(),templatePath:template,buildPayload,carrierPending:()=>false,storeChecks,
      remoteAgentOptions:{clientFactory:url=>new RemoteClient(url,{allowLoopbackHttp:true}),
        normalizeBase:url=>normalizeRemoteBase(mac?base:url,{allowLoopbackHttp:true}),intervalMs:1000}});
    const events=[],sender={isDestroyed:()=>false,send:(name,value)=>events.push({name,value})};
    const pair=workspace.handlers.get('remote-pair');
    const binding={profileId:profile,accountVersion:'',cloudBase:store.data.cloud.base};
    const inputPair={base,pairCode:credentials.pairCode,windowBinding:binding};
    if(mac){
      await assert.rejects(pair(inputPair),/先连接商品库/);
      const connected=await workspace.handlers.get('cloud-connect')({base:binding.cloudBase,token:'synthetic'});
      assert.equal(connected.groups[0].id,group);
      const options=workspace.handlers.get('brand-options'),shop={shopId:'101',windowBinding:binding};
      const [leaf]=await options(shop);
      assert.equal(leaf.isLeaf,true);
      const list=await options({...shop,categoryData:[leaf.id],leaf:true});
      assert.deepEqual(list,[{id:'6',name:'模拟甲牌'}]);
      await assert.rejects(options({...shop,shopId:'999'}),/可用店铺/);
      await assert.rejects(options({...shop,windowBinding:{...binding,accountVersion:'old'}}),/已变化/);
      const settings=workspace.handlers.get('shop-settings');
      await settings({...shop,shopBrand:list[0]});
      await settings({...shop,shopBrand:null});
      assert.equal((await store.read()).selected.shopSettings['101'].shopBrand,undefined);
      await settings({...shop,shopBrand:list[0]});
      await settings({...shop,groupId:group,freightId:'77'});
      await assert.rejects(pair({...inputPair,windowBinding:{...binding,profileId:'b'.repeat(32)}}),/窗口或账号已变化/);
      await assert.rejects(workspace.handlers.get('cloud-connect')({base:'https://other.test'}),/地址已变化/);
      assert.equal(store.data.remote,undefined);
    }
    const paired=await pair(inputPair);
    assert.equal(paired.remote.paired,true);
    if(mac){
      await assert.rejects(pair(inputPair),/已有配对/);
      assert.equal(JSON.stringify(paired).includes(credentials.pairCode),false);
    }
    const firstPairingRequests=bitRequests;
    workspace.startRemote(sender);
    const headers={Authorization:'Bearer '+credentials.aiToken};
    let catalog;
    for(let check=0;check<20;check++){
      const response=await originalFetch(base+'/catalog',{headers});
      catalog=(await response.json()).catalog;
      if(catalog?.shops?.length)break;
      await delay(250);
    }
    assert.equal(catalog?.shops?.[0]?.id,'101');
    assert.equal(catalog?.freights?.['101']?.[0]?.id,'77');
    const input={requestId:'workspace-test-001',saleType:1,targets:[{shopId:'101',groupId:group,freightId:'77',count:1}]};
    const submitted=await originalFetch(base+'/tasks',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+credentials.aiToken},
      body:JSON.stringify(input)});assert.equal(submitted.status,202);const task=await submitted.json();
    let result;const end=Date.now()+105000;
    while(Date.now()<end){
      const response=await originalFetch(base+'/tasks/'+task.taskId,{headers:{Authorization:'Bearer '+credentials.aiToken}});
      result=await response.json();if(['completed','attention'].includes(result.status))break;await delay(500);
    }
    assert.equal(result.status,'completed',JSON.stringify(result));
    assert.equal(result.results.length,1);assert.equal(result.results[0].result.productId,'123456789');
    if(mac){
      const duplicate=await originalFetch(base+'/tasks',{method:'POST',headers:{...headers,'Content-Type':'application/json'},body:JSON.stringify(input)});
      assert.equal(duplicate.status,200);assert.equal((await duplicate.json()).taskId,task.taskId);
      const summary=await workspace.handlers.get('store-result')({taskId:task.taskId});
      assert.equal(summary.tasks.length,1);assert.equal(summary.tasks[0].status,'success');
    }
    assert.ok(events.some(event=>event.name==='publisher:remote-state'&&event.value.busy));
    assert.equal(calls.filter(call=>call.path.endsWith('/singleShelvesDouDian')).length,1);
    for(const endpoint of ['/singleShelvesDouDian','/upsertPlatformData']){
      assert.deepEqual(calls.filter(call=>call.path.endsWith(endpoint)).map(x=>x.brand),[mac?'模拟甲牌':'无品牌']);
    }
    assert.equal(bitRequests,firstPairingRequests);
    assert.ok(calls.filter(call=>call.origin==='https://example.test'&&!/\/(?:listing-readiness\/(?:reports|query)|sku-rules\/plan)$/.test(call.path))
      .every(call=>call.method==='GET'));
  }finally{await workspace?.closeRemote();globalThis.fetch=originalFetch;bit.close();child.kill();}
});

for(const packaged of [false,true])test(packaged?'真实工作区按店使用已准备资料包，从首图到方图和 3:4 保持顺序':
  '闭环通过实际工作区领取，版本变化及未授权店铺各自回传，已选店继续', {timeout:95000},async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'listing-closure-workspace-'));
  const shopIds=packaged?['101','102','103','104','105','106']:['101','102','103'];
  const child=spawn('python',['-B','tests/fixtures/receipt-relay.py',path.join(dir,'relay.sqlite3'),...shopIds],
    {windowsHide:true,stdio:['ignore','pipe','inherit']});
  const exited=once(child,'exit'),bit=await bitService();
  const originalFetch=globalThis.fetch,calls=[];let workspace;
  try{
    const connection=JSON.parse(await relayGreeting(child));
    const base='http://127.0.0.1:'+connection.port+'/listing-api/v1',libraryBase='https://example.test';
    const savedRelay='https://relay.test/listing-api/v1';
    const bundle=path.join(dir,'workspace.cjs'),template=path.join(dir,'template.json');
    await dependencies('esbuild').build({entryPoints:['src/workspace.js'],bundle:true,platform:'node',format:'cjs',target:'node20',
      nodePaths:[path.join(depsRoot,'node_modules')],external:['electron','bufferutil','utf-8-validate'],outfile:bundle,
      plugins:packaged?[{name:'isolated-media-dns',setup(build){
        build.onResolve({filter:/^node:dns\/promises$/},()=>({path:'lookup',namespace:'isolated-media'}));
        build.onLoad({filter:/./,namespace:'isolated-media'},()=>({contents:
          "export async function lookup(){return [{address:'93.184.216.34',family:4}];}"}));
      }}]:[]});
    fs.writeFileSync(template,JSON.stringify({coId:'456',shopShelvesParams:[{itemParam:[{itemSpuId:'fallback'}]}]}));
    const {createWorkspace}=require(bundle),jwt='x.'+Buffer.from(JSON.stringify({uid:'22',coId:'100'})).toString('base64url')+'.y';
    const store={data:{bit:{port:bit.address().port,key:''},cloud:{base:libraryBase,secret:'enc:cloud-token'},
      vendor:{profileId:profile,profileName:'窗口 A',secret:'enc:'+JSON.stringify({token:jwt,gwfp:'gwfp'})},
      selected:{shopIds:[],shopSettings:{},freightByShop:{}},remote:{base:savedRelay,workerId:connection.workerId,profileId:profile,
        accountKey:identity(jwt).key,workerToken:'enc:'+connection.workerToken,enabled:true}},
      encrypt:v=>'enc:'+v,decrypt:v=>String(v).replace(/^enc:/,''),readCurrent(){return structuredClone(this.data);},async read(){return structuredClone(this.data);},
      async update(fn){fn(this.data);}};
    const directoryFor=key=>{const folder=path.join(dir,'account-jobs',key);fs.mkdirSync(folder,{recursive:true});return folder;};
    const mock=fakePlatform(originalFetch,calls),stores=(packaged?shopIds:['101','102']).map(shopId=>({shopId,shopName:'店'+shopId,
      shopType:'TouTiaoFXG',enabled:true,supplierId:'88',sessionStatus:2}));
    const main=['https://images.sursung.com/0.jpg','https://images.sursung.com/1.jpg'];
    const detailImage='https://images.sursung.com/detail.jpg',skuImage='https://images.sursung.com/sku.jpg';
    const converted=url=>url.startsWith('https://images.sursung.com/')?url:'https://images.sursung.com/copy/'+encodeURIComponent(url);
    const submissions=[],forecasts=new Map(),mediaReads=[],batchId=randomUUID(),aiHeaders={Authorization:'Bearer '+connection.ai};
    globalThis.fetch=async(address,options)=>{
      const url=new URL(typeof address==='string'?address:address.url);
      if(url.origin==='https://relay.test')return originalFetch(new URL(url.pathname+url.search,base),options);
      if(url.origin==='https://gyl.scm121.com'&&/\/(queryUserAuthShops|selectStoresInfo)$/.test(url.pathname))return success(stores);
      if(packaged&&url.origin===libraryBase&&url.pathname==='/api/v1/products/'+encodeURIComponent(product)){
        const detail=await (await mock(address,options)).json();
        detail.images.splice(2,1,{image_type:'detail',sort_order:0,source_url:detailImage},
          {image_type:'sku',sort_order:0,source_url:skuImage});
        return dataResponse(detail);
      }
      if(packaged&&url.origin==='https://gyl.scm121.com'){
        if(url.pathname.endsWith('/queryProductUpdateRule'))return success({...openSkuRule('规格'),mainImageThreeFourRule:{required:true}});
        if(url.pathname.endsWith('/imageToOss')){
          const uploaded=await Promise.all(JSON.parse(options.body).imageList.map(async sourceImage=>{
            const source=new URL(sourceImage),status=source.hostname==='relay.test'?
              (await originalFetch(new URL(source.pathname,base))).status:200;
            mediaReads.push({sourceImage,status});
            return status===200?{sourceImage,ossImage:converted(sourceImage)}:null;
          }));
          return success(uploaded.filter(Boolean).reverse());
        }
        if(url.pathname.endsWith('/imageResize'))return success(JSON.parse(options.body).reverse()
          .map(item=>({oldUrl:item.url,newUrl:item.url+'?style='+encodeURIComponent(item.styleType)})));
        if(url.pathname.endsWith('/categoryForecastDyWithNameAndMainImageV2')){
          const {shopId,spuList}=JSON.parse(options.body);forecasts.set(shopId,spuList[0].firstMainImage);
        }
        if(url.pathname.endsWith('/singleShelvesDouDian'))submissions.push(JSON.parse(options.body));
      }
      return mock(address,options);
    };
    workspace=createWorkspace({store,notificationStore:store,directoryFor,boundProfile:null,openProfile:async()=>{},claimProfile:async()=>()=>{},
      publishCoordinator:new PublishingCoordinator(),templatePath:template,buildPayload,carrierPending:()=>false,
      vendorPacerFactory:()=>createVendorPacer({minGap:0}),
      remoteAgentOptions:{isReady:async()=>true,clientFactory:()=>new RemoteClient(base,{allowLoopbackHttp:true}),
        normalizeBase:address=>normalizeRemoteBase(address,{allowLoopbackHttp:true}),intervalMs:70,catalogMs:Number.MAX_SAFE_INTEGER}});
    let packages;
    if(packaged){
      const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0JcAAAAASUVORK5CYII=','base64');
      const upload=async body=>{
        const response=await originalFetch(base+'/assets',{method:'POST',headers:{...aiHeaders,'Content-Type':'image/png','X-Library-Base':libraryBase},body});
        assert.equal(response.status,201);
        return response.json();
      };
      const live=await upload(png),expired=await upload(Buffer.concat([png,Buffer.from([1])]));
      const orders=[[...main,live.url],[live.url,main[1],main[0]],[main[1],'https://generated.example/new.png',main[0]],
        [expired.url,...main],[live.url,...main],[live.url,...main]];
      const response=await originalFetch(base+'/packages',{method:'POST',headers:{...aiHeaders,'Content-Type':'application/json'},
        body:JSON.stringify({batchId,libraryBase,packages:shopIds.map((shopId,index)=>({shopId,groupId:group,productId:product,
          productVersion:(index===5?'b':'a').repeat(64),sourcePlatform:'jushuitan',sourceProductId:index===4?'wrong':'资料一',
          mainImageUrls:orders[index]}))})});
      assert.equal(response.status,200);
      ({packages}=await response.json());
      assert.match(expired.assetId,/^[a-f0-9]{32}\.png$/);
      fs.unlinkSync(path.join(dir,'relay.assets',expired.assetId));
    }
    workspace.startRemote({isDestroyed:()=>false,send:()=>{}});
    const response=await originalFetch(base+'/tasks/batch',{method:'POST',headers:{Authorization:'Bearer '+connection.ai,
      'Content-Type':'application/json'},body:JSON.stringify({requestId:randomUUID(),saleType:1,
      closure:{batchId,libraryBase},targets:shopIds.map((shopId,index)=>({shopId,groupId:group,
        freightId:'77',products:[{attemptId:randomUUID(),...(packaged?{packageId:packages[index].packageId}:
          {productId:product,productVersion:(index===1?'b':'a').repeat(64)})}]}))})});
    assert.equal(response.status,202);
    const end=Date.now()+(packaged?80000:38000);let rows=[];
    while(Date.now()<end){
      const feed=await originalFetch(base+'/closure/receipts?libraryBase=https%3A%2F%2Fexample.test',
        {headers:{Authorization:'Bearer '+connection.reader}});
      assert.equal(feed.status,200);
      const {items}=await feed.json();
      rows=[...new Map(items.map(row=>[row.jstShopId,row])).values()].sort((a,b)=>a.jstShopId.localeCompare(b.jstShopId));
      if(rows.length===shopIds.length&&rows.every(row=>row.outcome!=='pending'))break;
      await delay(200);
    }
    if(packaged){
      assert.deepEqual(rows.map(row=>[row.jstShopId,row.outcome,row.reasonCode]),
        [['101','draft_saved',null],['102','draft_saved',null],['103','draft_saved',null],['104','failed','main_image_unavailable'],
          ['105','failed','package_source_changed'],['106','failed','product_version_changed']]);
      assert.ok(rows.every(row=>row.productId===product));
      assert.ok(mediaReads.some(read=>read.status===404));
      assert.equal(submissions.length,3);
      for(const payload of submissions){
        const packet=packages.find(item=>item.shopId===payload.shopReleaseInfo.shopId);
        const actual=payload.product.pic.split('|'),expected=packet.mainImageUrls.map(converted);
        assert.deepEqual(actual.map(image=>image.split('?')[0]),expected);
        assert.deepEqual(payload.mainImageThreeFour.map(image=>image.split('?')[0]),expected);
        assert.ok(payload.mainImageThreeFour.every(url=>url.includes('w_1200%2Ch_1600')));
        assert.equal(forecasts.get(packet.shopId),actual[0]);
        assert.equal(payload.product.description,detailImage);
        assert.equal(payload.upsertDouYinData.skuInfo.goodsSkuDetail[0].itemNo,'货号一');
        assert.equal(payload.upsertDouYinData.skuInfo.goodsSkuDetail[0].price,10);
      }
    }else{
      assert.deepEqual(rows.map(row=>[row.jstShopId,row.outcome,row.reasonCode]),
        [['101','draft_saved',null],['102','failed','product_version_changed'],['103','not_submitted','preparation_not_started']]);
      assert.equal(calls.filter(call=>call.path.endsWith('/singleShelvesDouDian')).length,1);
    }
    assert.ok(!calls.some(call=>call.path==='/api/v1/products'));
  }finally{
    await workspace?.closeRemote();globalThis.fetch=originalFetch;bit.close();child.kill();await exited;
    const root=fs.realpathSync(os.tmpdir()),target=fs.realpathSync(dir);
    if(path.dirname(target)===root&&path.basename(target).startsWith('listing-closure-workspace-'))
      fs.rmSync(target,{recursive:true,force:true});
  }
});

test('AI 批量加店后每店独立执行、单独停止并回传', {timeout:120000,skip:process.platform!=='win32'},async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'listing-dynamic-workspace-'));
  const {child,origin}=await relay(path.join(dir,'relay.sqlite3'));const bit=await bitService();
  t.after(()=>{
    if(!fs.existsSync(dir))return;
    const target=fs.realpathSync(dir),root=fs.realpathSync(os.tmpdir());
    if(path.dirname(target)!==root||!path.basename(target).startsWith('listing-dynamic-workspace-'))throw new Error('测试目录不匹配');
    fs.rmSync(target,{recursive:true,force:true});
  });
  const originalFetch=globalThis.fetch,calls=[],feedback=[],events=[];let workspace,releaseFirst,releaseThird;
  const beforeOptions=process.env.NODE_OPTIONS,beforeGroup=process.env.JST_TEST_GROUP,beforeVersion=process.env.JST_TEST_VERSION;
  try{
    const admin=await originalFetch(origin+'/listing/admin/workers',{method:'POST',headers:{'Content-Type':'application/json',
      'X-Listing-Admin-Key':'local-test-proxy-secret-'+'x'.repeat(32),Origin:origin},body:JSON.stringify({name:'窗口 A'})});
    const credentials=await admin.json(),esbuild=dependencies('esbuild'),bundle=path.join(dir,'workspace.cjs'),script=path.join(dir,'publisher-child.cjs');
    for(const [entry,outfile] of [['src/workspace.js',bundle],['src/publisher-child.js',script]])
      esbuild.buildSync({entryPoints:[entry],bundle:true,platform:'node',format:'cjs',target:'node20',
        nodePaths:[path.join(depsRoot,'node_modules')],external:['electron','bufferutil','utf-8-validate'],outfile});
    const {createWorkspace}=require(bundle),jwt='x.'+Buffer.from(JSON.stringify({uid:'22',coId:'100'})).toString('base64url')+'.y';
    const accountKey=identity(jwt).key,template=path.join(dir,'shelves_target.json');
    fs.copyFileSync('engine/shelves_target.json',template);
    const store={data:{bit:{port:bit.address().port,key:''},cloud:{base:'https://example.test',secret:'enc:cloud-token'},
      vendor:{profileId:profile,profileName:'窗口 A',secret:'enc:'+JSON.stringify({token:jwt,gwfp:'gwfp'})},
      selected:{shopIds:[],shopSettings:{},freightByShop:{}}},encrypt:v=>'enc:'+v,decrypt:v=>String(v).replace(/^enc:/,''),
      readCurrent(){return structuredClone(this.data);},async read(){return structuredClone(this.data);},async update(fn){fn(this.data);}};
    const directoryFor=key=>{const folder=path.join(dir,'account-jobs',key);fs.mkdirSync(folder,{recursive:true});return folder;};
    const carrierIds=Array.from({length:20},(_,i)=>'carrier-'+i);
    fs.writeFileSync(path.join(directoryFor(accountKey),'carrier-catalog.json'),JSON.stringify({version:1,accountKey,
      items:carrierIds.map(spu=>({spu,co:'88',listedAt:Date.now()}))}));
    const baseFake=fakePlatform(originalFetch,calls),saved=new Map(),progress=new Map();let firstStarted,thirdStarted,counter=0;
    const reached=new Promise(resolve=>{firstStarted=resolve;}),hold=new Promise(resolve=>{releaseFirst=resolve;});
    const thirdReached=new Promise(resolve=>{thirdStarted=resolve;}),thirdHold=new Promise(resolve=>{releaseThird=resolve;});
    globalThis.fetch=async(address,options={})=>{
      const url=new URL(typeof address==='string'?address:address.url);
      if(url.origin==='https://example.test'&&url.pathname.endsWith('/listing-readiness/reports'))
        feedback.push(...JSON.parse(options.body).reports);
      if(url.origin==='https://example.test'&&url.pathname==='/api/v1/products')
        return dataResponse({items:[{product_id:'manual:10000004',title:'测试商品'}],total:1});
      if(url.origin!=='https://gyl.scm121.com')return baseFake(address,options);
      const endpoint=url.pathname.split('/').at(-1),body=options.body?JSON.parse(options.body):null;
      switch(endpoint){
        case 'queryUserAuthShops':return success(['10000001','10000002','10000003','10000004'].map(shopId=>({shopId,shopName:'店'+shopId,shopType:'TouTiaoFXG',enabled:true})));
        case 'selectStoresInfo':return success(['10000001','10000002','10000003','10000004'].map(shopId=>({shopId,shopName:'店'+shopId,shopType:'头条放心购',enabled:true,supplierId:'88',sessionStatus:2})));
        case 'queryChannelPartnerSpuList':
          if(body.styleCodes)return baseFake(address,options);
          return success(body.pageNum===1?carrierIds.map(spu=>({itemSpuId:spu,itemCoId:'88',partnerCanSee:true})):[]);
        case 'queryPlatformData':return success(saved.get(JSON.stringify([body.itemSpuId,body.itemCoId]))||
          {id:'321',itemSpuId:body.itemSpuId,itemCoId:body.itemCoId,categoryData:['11']});
        case 'upsertPlatformData':saved.set(JSON.stringify([body.itemSpuId,body.itemCoId]),{...body,id:'321'});return success({});
        case 'singleShelvesDouDian':{
          const shop=String(body.shopReleaseInfo.shopId),source=saved.get(JSON.stringify([String(body.shopReleaseInfo.itemSpuId),String(body.coId)]));
          assert.equal(source.shopId,shop);assert.equal(source.itemName,body.upsertDouYinData.itemName);
          if(shop==='10000001'){firstStarted();await hold;}
          if(shop==='10000003'){thirdStarted();await thirdHold;}
          const id='progress-'+(++counter);progress.set(id,shop);return success({progressId:id});
        }
        case 'queryShelvesProgres':return success({progressInfo:[{isEnd:true,
          successInfo:{productId:'posted-'+progress.get(url.searchParams.get('progresId'))}}]});
        default:return baseFake(address,options);
      }
    };
    process.env.NODE_OPTIONS=(beforeOptions?beforeOptions+' ':'')+'--require='+path.resolve('tests/fixtures/production-worker-cloud-mock.cjs');
    process.env.JST_TEST_GROUP=group;
    process.env.JST_TEST_VERSION='a'.repeat(64);
    workspace=createWorkspace({store,notificationStore:store,directoryFor,boundProfile:null,openProfile:async()=>{},claimProfile:async()=>()=>{},
      publishCoordinator:new PublishingCoordinator(),templatePath:template,buildPayload,carrierPending:()=>false,
      publisherScript:script,engineDirectory:path.resolve('runtime'),carrierPreparationEnabled:true,
      remoteAgentOptions:{isReady:async()=>true,clientFactory:base=>new RemoteClient(base,{allowLoopbackHttp:true}),
        normalizeBase:base=>normalizeRemoteBase(base,{allowLoopbackHttp:true}),intervalMs:500,catalogMs:Number.MAX_SAFE_INTEGER}});
    const sender={isDestroyed:()=>false,send:(name,value)=>events.push({name,value})},base=origin+'/listing-api/v1';
    await workspace.handlers.get('remote-pair')({base,pairCode:credentials.pairCode});workspace.startRemote(sender);
    const submit=async(shop,request,productId='manual:'+shop)=>{
      const input={requestId:request,saleType:1,targets:[{shopId:shop,groupId:group,freightId:'77',count:1}],
        candidates:{[group]:[productId]}};
      const response=await originalFetch(base+'/tasks',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+credentials.aiToken},body:JSON.stringify(input)});
      assert.equal(response.status,202);return response.json();
    };
    const first=await submit('10000001','dynamic-first-001');
    await Promise.race([reached,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(new Error('第一店未提交')),45000);timer.unref();})]);
    const firstView=(await workspace.handlers.get('store-tasks')()).find(row=>row.id===first.taskId);
    assert.equal(firstView?.shopId,'10000001');assert.equal(firstView?.source,'remote');assert.equal(firstView?.independent,true);
    const batchRequest={requestId:'dynamic-batch-001',saleType:1,targets:['10000002','10000003'].map(shopId=>
      ({shopId,groupId:group,freightId:'77',count:1})),candidates:{[group]:['manual:10000002']}};
    const batchResponse=await originalFetch(base+'/tasks/batch',{method:'POST',headers:{'Content-Type':'application/json',
      Authorization:'Bearer '+credentials.aiToken},body:JSON.stringify(batchRequest)});
    assert.equal(batchResponse.status,202);const batch=await batchResponse.json();
    const second=batch.tasks.find(task=>task.targets[0].shopId==='10000002');
    const third=batch.tasks.find(task=>task.targets[0].shopId==='10000003');
    assert.ok(second?.taskId&&third?.taskId);assert.notEqual(second.taskId,third.taskId);
    const get=async id=>await (await originalFetch(base+'/tasks/'+id,{headers:{Authorization:'Bearer '+credentials.aiToken}})).json();
    let secondResult;const deadline=Date.now()+45000;
    while(Date.now()<deadline){secondResult=await get(second.taskId);if(['completed','attention'].includes(secondResult.status))break;await delay(200);}
    assert.equal(secondResult.status,'completed',JSON.stringify(secondResult));
    assert.equal((await get(first.taskId)).status,'running');
    assert.equal(secondResult.results[0].result.productId,'posted-10000002');
    const secondView=await workspace.handlers.get('store-result')({taskId:second.taskId});
    assert.equal(secondView.tasks[0].shopId,'10000002');assert.equal(secondView.tasks[0].status,'success');
    const local=await workspace.handlers.get('store-start')({targets:[{shopId:'10000004',shopName:'店10000004',
      groupId:group,freightId:'77',count:'1',saleType:'1'}]},{sender});
    let localResult;const localDeadline=Date.now()+45000;
    while(Date.now()<localDeadline){localResult=events.find(event=>event.name==='publisher:store-finished'&&
      event.value.taskId===local.tasks[0].id);if(localResult)break;await delay(100);}
    assert.equal(localResult?.value.tasks[0].status,'success',JSON.stringify(localResult));
    assert.equal(localResult.value.tasks[0].shopId,'10000004');assert.equal((await get(first.taskId)).status,'running');
    const repeat=await submit('10000002','dynamic-repeat-01');let repeatResult;
    while(Date.now()<deadline){repeatResult=await get(repeat.taskId);if(['completed','attention'].includes(repeatResult.status))break;await delay(200);}
    assert.equal(repeatResult.status,'attention');assert.match(repeatResult.message,/已提交/);
    const next=await submit('10000002','dynamic-next-0001','manual:10000003');let nextResult;
    while(Date.now()<deadline){nextResult=await get(next.taskId);if(['completed','attention'].includes(nextResult.status))break;await delay(200);}
    assert.equal(nextResult.status,'completed',JSON.stringify(nextResult));
    assert.equal((await get(first.taskId)).status,'running');
    await Promise.race([thirdReached,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(new Error('第三店未提交')),30000);timer.unref();})]);
    const stop=await workspace.handlers.get('store-stop')({taskId:third.taskId},{sender});
    assert.equal(stop.stopping,true);
    let thirdResult;const stopDeadline=Date.now()+25000;
    while(Date.now()<stopDeadline){thirdResult=await get(third.taskId);if(thirdResult.status==='attention')break;await delay(200);}
    assert.equal(thirdResult.status,'attention',JSON.stringify(thirdResult));
    assert.equal(thirdResult.results[0].status,'uncertain');assert.equal(thirdResult.requiresReview,false);
    assert.equal((await get(first.taskId)).status,'running');
    releaseFirst();let firstResult;
    while(Date.now()<deadline){firstResult=await get(first.taskId);if(['completed','attention'].includes(firstResult.status))break;await delay(200);}
    assert.equal(firstResult.status,'completed',JSON.stringify(firstResult));
    assert.equal(firstResult.results[0].result.productId,'posted-10000001');
    const feedbackDeadline=Date.now()+5000;
    while(Date.now()<feedbackDeadline&&feedback.filter(row=>row.stage==='publish').length<5)await delay(50);
    const published=feedback.filter(row=>row.stage==='publish').map(row=>[row.shopId,row.productId,row.status]).sort();
    assert.deepEqual(published,[['10000001','manual:10000001','success'],['10000002','manual:10000002','success'],
      ['10000002','manual:10000003','success'],['10000003','manual:10000002','unknown'],['10000004','manual:10000004','success']]);
  }finally{
    releaseFirst?.();releaseThird?.();await workspace?.closeRemote();globalThis.fetch=originalFetch;bit.close();
    if(child.exitCode===null&&child.signalCode===null){
      const exited=new Promise(resolve=>child.once('exit',resolve));child.kill();await Promise.race([exited,delay(3000)]);
    }
    if(beforeOptions===undefined)delete process.env.NODE_OPTIONS;else process.env.NODE_OPTIONS=beforeOptions;
    if(beforeGroup===undefined)delete process.env.JST_TEST_GROUP;else process.env.JST_TEST_GROUP=beforeGroup;
    if(beforeVersion===undefined)delete process.env.JST_TEST_VERSION;else process.env.JST_TEST_VERSION=beforeVersion;
  }
});

test('本地批量入口分成单店任务，运行中加店和停止只影响指定店', {timeout:180000,skip:process.platform!=='win32'},async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'listing-local-stores-')),bit=await bitService();
  const originalFetch=globalThis.fetch,calls=[],events=[],saved=new Map(),progress=new Map();
  const beforeOptions=process.env.NODE_OPTIONS,beforeGroup=process.env.JST_TEST_GROUP,beforeVersion=process.env.JST_TEST_VERSION;
  let workspace,releaseFirst,releaseThird,firstStarted,thirdStarted,counter=0;
  const firstReached=new Promise(resolve=>{firstStarted=resolve;}),firstHold=new Promise(resolve=>{releaseFirst=resolve;});
  const thirdReached=new Promise(resolve=>{thirdStarted=resolve;}),thirdHold=new Promise(resolve=>{releaseThird=resolve;});
  t.after(()=>{
    const target=path.resolve(dir),root=path.resolve(os.tmpdir());
    if(path.dirname(target)!==root||!path.basename(target).startsWith('listing-local-stores-'))throw new Error('测试目录不匹配');
    fs.rmSync(target,{recursive:true,force:true});
  });
  try{
    const esbuild=dependencies('esbuild'),bundle=path.join(dir,'workspace.cjs'),script=path.join(dir,'publisher-child.cjs');
    for(const [entry,outfile] of [['src/workspace.js',bundle],['src/publisher-child.js',script]])
      esbuild.buildSync({entryPoints:[entry],bundle:true,platform:'node',format:'cjs',target:'node20',
        nodePaths:[path.join(depsRoot,'node_modules')],external:['electron','bufferutil','utf-8-validate'],outfile});
    const {createWorkspace}=require(bundle),jwt='x.'+Buffer.from(JSON.stringify({uid:'22',coId:'100'})).toString('base64url')+'.y';
    const accountKey=identity(jwt).key,template=path.join(dir,'shelves_target.json');
    fs.copyFileSync('engine/shelves_target.json',template);
    const store={data:{bit:{port:bit.address().port,key:''},cloud:{base:'https://example.test',secret:'enc:cloud-token'},
      vendor:{profileId:profile,profileName:'窗口 A',secret:'enc:'+JSON.stringify({token:jwt,gwfp:'gwfp'})},
      selected:{shopIds:[],shopSettings:{},freightByShop:{}}},encrypt:v=>'enc:'+v,decrypt:v=>String(v).replace(/^enc:/,''),
      readCurrent(){return structuredClone(this.data);},async read(){return structuredClone(this.data);},async update(fn){fn(this.data);}};
    const directoryFor=key=>{const folder=path.join(dir,'account-jobs',key);fs.mkdirSync(folder,{recursive:true});return folder;};
    fs.writeFileSync(path.join(directoryFor(accountKey),'carrier-catalog.json'),JSON.stringify({version:1,accountKey,
      items:Array.from({length:20},(_,i)=>({spu:'carrier-'+i,co:'88',listedAt:Date.now()}))}));
    const baseFake=fakePlatform(originalFetch,calls),shopIds=['10000001','10000002','10000003'];
    globalThis.fetch=async(address,options={})=>{
      const url=new URL(typeof address==='string'?address:address.url),body=options.body?JSON.parse(options.body):null;
      if(url.origin==='https://example.test'&&url.pathname==='/api/v1/products')
        return dataResponse({items:[{product_id:'manual:10000001',title:'测试商品'}],total:1});
      if(url.origin!=='https://gyl.scm121.com')return baseFake(address,options);
      switch(url.pathname.split('/').at(-1)){
        case 'queryUserAuthShops':return success(shopIds.map(shopId=>({shopId,shopName:'店'+shopId,shopType:'TouTiaoFXG',enabled:true})));
        case 'selectStoresInfo':return success(shopIds.map(shopId=>({shopId,shopName:'店'+shopId,shopType:'头条放心购',enabled:true,supplierId:'88',sessionStatus:2})));
        case 'queryPlatformData':return success(saved.get(JSON.stringify([body.itemSpuId,body.itemCoId]))||
          {id:'321',itemSpuId:body.itemSpuId,itemCoId:body.itemCoId,categoryData:['11']});
        case 'upsertPlatformData':saved.set(JSON.stringify([body.itemSpuId,body.itemCoId]),{...body,id:'321'});return success({});
        case 'singleShelvesDouDian':{
          const shop=String(body.shopReleaseInfo.shopId),source=saved.get(JSON.stringify([String(body.shopReleaseInfo.itemSpuId),String(body.coId)]));
          assert.equal(source.shopId,shop);assert.equal(source.itemName,body.upsertDouYinData.itemName);
          if(shop===shopIds[0]){firstStarted();await firstHold;}
          if(shop===shopIds[2]){thirdStarted();await thirdHold;}
          const id='progress-'+(++counter);progress.set(id,shop);return success({progressId:id});
        }
        case 'queryShelvesProgres':return success({progressInfo:[{isEnd:true,
          successInfo:{productId:'posted-'+progress.get(url.searchParams.get('progresId'))}}]});
        default:return baseFake(address,options);
      }
    };
    process.env.NODE_OPTIONS=(beforeOptions?beforeOptions+' ':'')+'--require='+path.resolve('tests/fixtures/production-worker-cloud-mock.cjs');
    process.env.JST_TEST_GROUP=group;process.env.JST_TEST_VERSION='a'.repeat(64);
    workspace=createWorkspace({store,notificationStore:store,directoryFor,boundProfile:null,openProfile:async()=>{},claimProfile:async()=>()=>{},
      publishCoordinator:new PublishingCoordinator(),templatePath:template,buildPayload,carrierPending:()=>false,
      publisherScript:script,engineDirectory:path.resolve('runtime'),carrierPreparationEnabled:true,
      remoteAgentOptions:{isReady:async()=>true,intervalMs:500,catalogMs:Number.MAX_SAFE_INTEGER}});
    const sender={isDestroyed:()=>false,send:(name,value)=>events.push({name,value})};workspace.startRemote(sender);
    const target=shopId=>({shopId,shopName:'店'+shopId,groupId:group,freightId:'77',count:'1',saleType:'1'});
    const first=await workspace.handlers.get('store-start')({targets:shopIds.slice(0,2).map(target)},{sender});
    assert.equal(first.tasks.length,2);assert.notEqual(first.tasks[0].id,first.tasks[1].id);
    const bounded=(promise,message)=>Promise.race([promise,new Promise((_,reject)=>{
      const timer=setTimeout(()=>reject(new Error(message)),90000);timer.unref();})]);
    const waitEvent=async predicate=>{const deadline=Date.now()+90000;while(Date.now()<deadline){const value=events.find(predicate);if(value)return value;await delay(50);}
      throw new Error('未收到店铺任务结果：'+JSON.stringify(events.slice(-5)));};
    await bounded(firstReached,'第一店未提交');
    const second=await waitEvent(event=>event.name==='publisher:store-finished'&&event.value.shopId===shopIds[1]);
    assert.equal(second.value.tasks[0].status,'success');assert.equal(second.value.tasks[0].shopId,shopIds[1]);
    const added=await workspace.handlers.get('store-start')({targets:[target(shopIds[2])]},{sender});
    await bounded(thirdReached,'第三店未提交');
    await workspace.handlers.get('store-stop')({taskId:added.tasks[0].id},{sender});
    const third=await waitEvent(event=>event.name==='publisher:store-finished'&&event.value.shopId===shopIds[2]);
    assert.equal(third.value.tasks[0].status,'uncertain');
    assert.ok(!events.some(event=>event.name==='publisher:store-finished'&&event.value.shopId===shopIds[0]));
    releaseFirst();const one=await waitEvent(event=>event.name==='publisher:store-finished'&&event.value.shopId===shopIds[0]);
    assert.equal(one.value.tasks[0].status,'success');assert.equal(one.value.tasks[0].shopId,shopIds[0]);
    for(const task of [...first.tasks,...added.tasks]){
      const file=path.join(directoryFor(accountKey),'remote-jobs',task.id,'publisher-job.json');
      const job=JSON.parse(fs.readFileSync(file,'utf8'));
      assert.equal(job.remoteTaskId,task.id);assert.ok(job.tasks.every(row=>row.shopId===task.shopId));
    }
    const progressDir=path.join(directoryFor(accountKey),'store-progress'),items=[...first.tasks,...added.tasks];
    const deadline=Date.now()+5000;let snapshots=[];
    while(Date.now()<deadline){
      snapshots=items.map(task=>{try{return JSON.parse(fs.readFileSync(path.join(progressDir,`${profile}-${task.id}-${task.shopId}.json`),'utf8'));}catch{return null;}});
      if(snapshots.every((row,index)=>row?.last?.status===(index===2?'paused':'completed')))break;
      await delay(20);
    }
    for(const [index,row] of snapshots.entries()){
      assert.equal(row?.last?.status,index===2?'paused':'completed');
      assert.equal(row.pending.shopId,items[index].shopId);
      assert.equal(row.last.shopName,'店'+items[index].shopId);
      assert.equal(row.last.totalCount,1);
    }
  }finally{
    releaseFirst?.();releaseThird?.();if(workspace){await workspace.stop();await workspace.closeRemote();}
    globalThis.fetch=originalFetch;bit.close();
    if(beforeOptions===undefined)delete process.env.NODE_OPTIONS;else process.env.NODE_OPTIONS=beforeOptions;
    if(beforeGroup===undefined)delete process.env.JST_TEST_GROUP;else process.env.JST_TEST_GROUP=beforeGroup;
    if(beforeVersion===undefined)delete process.env.JST_TEST_VERSION;else process.env.JST_TEST_VERSION=beforeVersion;
  }
});

test('两个比特窗口模拟：换包后未开远程接单的一号 20 店后加 30 店，二号多店独立运行', {timeout:180000,skip:process.platform!=='win32'},async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'listing-local-load-')),bit=await bitService();
  const originalFetch=globalThis.fetch,calls=[],eventsA=[],eventsB=[],saved=new Map(),progress=new Map(),feedback=[];
  const beforeOptions=process.env.NODE_OPTIONS,beforeGroup=process.env.JST_TEST_GROUP,beforeVersion=process.env.JST_TEST_VERSION;
  const idsA=Array.from({length:50},(_,i)=>String(10000000+i)),idsB=Array.from({length:3},(_,i)=>String(20000000+i));
  const jwt=uid=>'x.'+Buffer.from(JSON.stringify({uid,coId:'co-'+uid})).toString('base64url')+'.y';
  const tokenA=jwt('22'),tokenB=jwt('33');let a,b,releaseFirst,releaseStopped,firstStarted,stoppedStarted,counter=0;
  const firstReached=new Promise(resolve=>{firstStarted=resolve;}),firstHold=new Promise(resolve=>{releaseFirst=resolve;});
  const stoppedReached=new Promise(resolve=>{stoppedStarted=resolve;}),stoppedHold=new Promise(resolve=>{releaseStopped=resolve;});
  t.after(()=>{
    const target=path.resolve(dir),root=path.resolve(os.tmpdir());
    if(path.dirname(target)!==root||!path.basename(target).startsWith('listing-local-load-'))throw new Error('测试目录不匹配');
    fs.rmSync(target,{recursive:true,force:true});
  });
  try{
    const esbuild=dependencies('esbuild'),bundle=path.join(dir,'workspace.cjs'),script=path.join(dir,'publisher-child.cjs');
    for(const [entry,outfile] of [['src/workspace.js',bundle],['src/publisher-child.js',script]])
      esbuild.buildSync({entryPoints:[entry],bundle:true,platform:'node',format:'cjs',target:'node20',
        nodePaths:[path.join(depsRoot,'node_modules')],external:['electron','bufferutil','utf-8-validate'],outfile});
    const {createWorkspace}=require(bundle),template=path.join(dir,'shelves_target.json');fs.copyFileSync('engine/shelves_target.json',template);
    const directoryFor=key=>{const folder=path.join(dir,'account-jobs',key);fs.mkdirSync(folder,{recursive:true});return folder;};
    const makeStore=(id,token)=>({data:{bit:{port:bit.address().port,key:''},cloud:{base:'https://example.test',secret:'enc:cloud-token'},
      vendor:{profileId:id,profileName:'窗口 '+id[0],secret:'enc:'+JSON.stringify({token,gwfp:'gwfp'})},
      selected:{shopIds:[],shopSettings:{},freightByShop:{}}},encrypt:v=>'enc:'+v,decrypt:v=>String(v).replace(/^enc:/,''),
      readCurrent(){return structuredClone(this.data);},async read(){return structuredClone(this.data);},async update(fn){fn(this.data);}});
    const stateA=makeStore('a'.repeat(32),tokenA),stateB=makeStore('b'.repeat(32),tokenB);
    for(const [token,prefix] of [[tokenA,'a'],[tokenB,'b']]){
      const accountKey=identity(token).key;
      fs.writeFileSync(path.join(directoryFor(accountKey),'carrier-catalog.json'),JSON.stringify({version:1,accountKey,
        items:Array.from({length:120},(_,i)=>({spu:prefix+'-carrier-'+i,co:'88',listedAt:Date.now()}))}));
    }
    const baseFake=fakePlatform(originalFetch,calls);
    globalThis.fetch=async(address,options={})=>{
      const url=new URL(typeof address==='string'?address:address.url),body=options.body?JSON.parse(options.body):null;
      if(url.origin==='https://example.test'&&url.pathname==='/api/v1/products')
        return dataResponse({items:[{product_id:'manual:99999999',title:'测试商品'}],total:1});
      if(url.origin==='https://example.test'&&url.pathname.endsWith('/listing-readiness/reports'))
        feedback.push(...body.reports);
      if(url.origin!=='https://gyl.scm121.com')return baseFake(address,options);
      const shopIds=options.headers?.Authorization===tokenB?idsB:idsA;
      switch(url.pathname.split('/').at(-1)){
        case 'queryUserAuthShops':return success(shopIds.map(shopId=>({shopId,shopName:'店'+shopId,shopType:'TouTiaoFXG',enabled:true})));
        case 'selectStoresInfo':return success(shopIds.map(shopId=>({shopId,shopName:'店'+shopId,shopType:'头条放心购',enabled:true,supplierId:'88',sessionStatus:2})));
        case 'queryPlatformData':return success(saved.get(JSON.stringify([body.itemSpuId,body.itemCoId]))||
          {id:'321',itemSpuId:body.itemSpuId,itemCoId:body.itemCoId,categoryData:['11']});
        case 'upsertPlatformData':saved.set(JSON.stringify([body.itemSpuId,body.itemCoId]),{...body,id:'321'});return success({});
        case 'singleShelvesDouDian':{
          const shop=String(body.shopReleaseInfo.shopId),source=saved.get(JSON.stringify([String(body.shopReleaseInfo.itemSpuId),String(body.coId)]));
          assert.equal(source.shopId,shop);assert.equal(source.itemName,body.upsertDouYinData.itemName);
          if(shop===idsA[0]){firstStarted();await firstHold;}
          if(shop===idsA[2]){stoppedStarted();await stoppedHold;}
          if(shop===idsA[4])return dataResponse({success:false,code:'TEST_SHOP_ERROR',message:'该店模拟失败'});
          const id='progress-'+(++counter);progress.set(id,shop);return success({progressId:id});
        }
        case 'queryShelvesProgres':return success({progressInfo:[{isEnd:true,
          successInfo:{productId:'posted-'+progress.get(url.searchParams.get('progresId'))}}]});
        default:return baseFake(address,options);
      }
    };
    process.env.NODE_OPTIONS=(beforeOptions?beforeOptions+' ':'')+'--require='+path.resolve('tests/fixtures/production-worker-cloud-mock.cjs');
    process.env.JST_TEST_GROUP=group;process.env.JST_TEST_VERSION='a'.repeat(64);
    let watchdogSnapshot;
    const activity=new WatchdogActivity({directory:dir,processId:123,processStartedAt:1700000000,
      executablePath:path.resolve('test-app.exe'),appVersion:'0.3.44',executableSha256:'a'.repeat(64),appTreeSha256:'b'.repeat(64),
      read:()=>{throw Object.assign(new Error('missing'),{code:'ENOENT'});},
      write:(_file,data)=>{watchdogSnapshot=JSON.parse(data);}});
    const coordinator=new PublishingCoordinator({activity});
    const makeWorkspace=store=>createWorkspace({store,notificationStore:store,directoryFor,boundProfile:null,openProfile:async()=>{},claimProfile:async()=>()=>{},
      publishCoordinator:coordinator,templatePath:template,buildPayload,carrierPending:()=>false,publisherScript:script,
      watchdogActivity:activity,reviewMode:store===stateA&&{nonce:'d'.repeat(32),confirmed:new Set()},
      engineDirectory:path.resolve('runtime'),carrierPreparationEnabled:true,vendorPacerFactory:()=>createVendorPacer({minGap:0}),
      remoteAgentOptions:{isReady:async()=>true,intervalMs:500,catalogMs:Number.MAX_SAFE_INTEGER}});
    a=makeWorkspace(stateA);b=makeWorkspace(stateB);
    const senderA={isDestroyed:()=>false,send:(name,value)=>eventsA.push({name,value})};
    const senderB={isDestroyed:()=>false,send:(name,value)=>eventsB.push({name,value})};
    a.startRemote(senderA);b.startRemote(senderB);
    assert.equal((await a.handlers.get('config')()).awaitingRemote,true);
    assert.equal((await b.handlers.get('config')()).awaitingRemote,false);
    const target=shopId=>({shopId,shopName:'店'+shopId,groupId:group,freightId:'77',count:'1',saleType:String(Number(shopId)%3)});
    const batch1=await a.handlers.get('store-start')({targets:idsA.slice(0,20).map(target)},{sender:senderA});
    const batchB=await b.handlers.get('store-start')({targets:idsB.map(target)},{sender:senderB});
    const bounded=(promise,message)=>Promise.race([promise,new Promise((_,reject)=>{
      const timer=setTimeout(()=>reject(new Error(message)),120000);timer.unref();})]);
    await bounded(firstReached,'第一家店未提交');
    const batch2=await a.handlers.get('store-start')({targets:idsA.slice(20).map(target)},{sender:senderA});
    assert.equal(batch1.tasks.length,20);assert.equal(batch2.tasks.length,30);assert.equal(batchB.tasks.length,3);
    assert.ok(watchdogSnapshot.activeCount>0,'多窗口任务运行时不得标为空闲');
    await bounded(stoppedReached,'待停止店铺未提交');
    const stopId=batch1.tasks.find(row=>row.shopId===idsA[2]).id;
    await a.handlers.get('store-stop')({taskId:stopId},{sender:senderA});
    const waitCount=async(events,count)=>{const end=Date.now()+120000;while(Date.now()<end){
      if(events.filter(event=>event.name==='publisher:store-finished').length>=count)return;await delay(50);}
      throw new Error('店铺结果不足：'+JSON.stringify(events.filter(event=>event.name==='publisher:store-finished').slice(-4)));};
    await Promise.all([waitCount(eventsA,49),waitCount(eventsB,3)]);
    assert.ok(watchdogSnapshot.activeCount>0,'其他窗口完成后，仍在运行的店铺必须保持忙碌');
    assert.ok(!eventsA.some(event=>event.name==='publisher:store-finished'&&event.value.shopId===idsA[0]));
    const stopped=eventsA.find(event=>event.name==='publisher:store-finished'&&event.value.taskId===stopId);
    assert.equal(stopped.value.tasks[0].status,'uncertain');
    assert.equal(eventsA.find(event=>event.name==='publisher:store-finished'&&event.value.shopId===idsA[4]).value.tasks[0].status,'failed');
    for(const event of eventsB.filter(event=>event.name==='publisher:store-finished')){
      assert.ok(idsB.includes(event.value.shopId));assert.equal(event.value.tasks[0].status,'success');
      assert.equal(event.value.tasks[0].shopId,event.value.shopId);
    }
    releaseFirst();await waitCount(eventsA,50);
    const all=eventsA.filter(event=>event.name==='publisher:store-finished');
    assert.equal(new Set(all.map(event=>event.value.taskId)).size,50);
    for(const event of all)assert.equal(event.value.tasks[0].shopId,event.value.shopId);
    const deadline=Date.now()+5000;while(Date.now()<deadline&&feedback.filter(row=>row.stage==='publish').length<53)await delay(50);
    const published=feedback.filter(row=>row.stage==='publish');
    assert.equal(a.confirmedBinding,'');
    assert.equal(published.length,53);assert.equal(new Set(published.map(row=>row.shopId)).size,53);
    assert.ok(published.some(row=>row.shopId===idsA[2]&&row.status==='unknown'));
    const watchdogDeadline=Date.now()+5000;while(Date.now()<watchdogDeadline&&activity.active)await delay(20);
    assert.equal(watchdogSnapshot.activeCount,0);
    assert.equal(watchdogSnapshot.uncertain,true,'待确认结果不能因其他店铺成功而清空');
  }finally{
    releaseFirst?.();releaseStopped?.();if(a){await a.stop();await a.closeRemote();}if(b){await b.stop();await b.closeRemote();}
    globalThis.fetch=originalFetch;bit.close();
    if(beforeOptions===undefined)delete process.env.NODE_OPTIONS;else process.env.NODE_OPTIONS=beforeOptions;
    if(beforeGroup===undefined)delete process.env.JST_TEST_GROUP;else process.env.JST_TEST_GROUP=beforeGroup;
    if(beforeVersion===undefined)delete process.env.JST_TEST_VERSION;else process.env.JST_TEST_VERSION=beforeVersion;
  }
});
