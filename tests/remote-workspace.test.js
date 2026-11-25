import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {PublishingCoordinator} from '../src/coordinator.js';
import {RemoteClient,normalizeRemoteBase} from '../src/remote-client.js';
import {identity} from '../src/live-fetch.js';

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
      async read(){return structuredClone(this.data);},async update(fn){fn(this.data);}};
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
    workspace.closeRemote();
  }finally{globalThis.fetch=originalFetch;}
});

async function relay(db){
  const child=spawn('python',['tests/fixtures/relay-test-server.py',db],{cwd:process.cwd(),windowsHide:true,stdio:['ignore','pipe','pipe']});
  const port=await new Promise((resolve,reject)=>{let buffer='';const timer=setTimeout(()=>reject(new Error('relay timeout')),10000);
    child.stdout.on('data',chunk=>{buffer+=chunk;if(buffer.includes('\n')){clearTimeout(timer);resolve(Number(buffer.trim()));}});
    child.once('error',reject);child.once('exit',code=>reject(new Error('relay exited '+code)));});
  return {child,origin:'http://127.0.0.1:'+port};
}
async function bitService(){
  const server=http.createServer((req,res)=>{req.resume();res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({success:true,data:{}}));});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));return server;
}
function dataResponse(data){return new Response(JSON.stringify(data),{status:200,headers:{'Content-Type':'application/json'}});}
const success=data=>dataResponse({success:true,data});
function fakePlatform(originalFetch,calls){
  return async(address,options={})=>{
    const url=new URL(typeof address==='string'?address:address.url);
    if(url.hostname==='127.0.0.1')return originalFetch(address,options);
    const body=options.body?JSON.parse(options.body):null;
    calls.push({origin:url.origin,path:url.pathname,method:options.method||'GET'});
    if(url.origin==='https://example.test'){
      if(url.pathname.endsWith('/listing-readiness/reports'))return dataResponse({saved:body.reports.length,stale:[],unavailable:[]});
      if(url.pathname.endsWith('/listing-readiness/query'))return dataResponse({reports:[]});
      if(url.pathname.endsWith('/product-groups'))return dataResponse({groups:[{groupId:group,name:'测试分组',productCount:1}]});
      if(url.pathname.endsWith('/products'))return dataResponse({items:[{product_id:product,title:'测试商品'}],total:1});
      if(url.pathname.endsWith('/edit'))return dataResponse({version:'a'.repeat(64),specGroups:[{name:'规格',values:[{id:'v',name:'一件'}]}],
        skus:[{specIds:['v'],price:'10.00',stock:4,merchantCode:'货号一',enabled:true}]});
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
      case 'queryPlatformData':return success({id:'321',itemSpuId:body.itemSpuId,itemCoId:body.itemCoId,categoryData:['11'],brandName:'无品牌'});
      case 'getCategory':return success([{id:'11',name:'类目',parent_id:'0',is_leaf:true,enable:true}]);
      case 'queryProductUpdateRule':return success({});
      case 'getCateProperty':return success([{property_id:'0',property_name:'品牌',required:true}]);
      case 'selectStoresInfo':return success([{shopId:'101',shopName:'测试店',enabled:true,supplierId:'88',sessionStatus:2}]);
      case 'queryBrandList':return success({brandList:[{brandId:'5',brandName:'无品牌'}]});
      case 'categoryForecastDyWithNameAndMainImageV2':return success([{categoryForecastList:[{forecastCategory:[{categoryId:'11',categoryName:'类目',isLeaf:true}]}]}]);
      case 'imageResize':return success(body.map(x=>({oldUrl:x.url,newUrl:x.url+'?style=ok'})));
      case 'upsertPlatformData':return success({});
      case 'singleShelvesDouDian':return success({progressId:'progress-1'});
      case 'queryShelvesProgres':return success({progressInfo:[{isEnd:true,successInfo:{productId:'123456789'}}]});
      default:throw new Error('unexpected fixture path '+url.pathname);
    }
  };
}
function buildPayload(input){return {coId:input.carrier.co,categoryData:['11'],saleType:input.saleType,product:{id:'321'},
  shopShelvesParams:[{shopId:input.store.shopId,costTemplateId:input.freight.id,itemParam:[{itemSpuId:input.carrier.spu}]}],
  shopReleaseInfo:{shopId:input.store.shopId,itemSpuId:input.carrier.spu},
  upsertDouYinData:{id:'321',saleType:input.saleType,newProductFormat:{},shopShelvesFreights:[{shopId:input.store.shopId,data:{id:input.freight.id}}],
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
      async read(){return structuredClone(this.data);},async update(fn){fn(this.data);}};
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
    assert.ok(calls.filter(call=>call.origin==='https://example.test'&&!/\/listing-readiness\/(reports|query)$/.test(call.path))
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
      async read(){return structuredClone(this.data);},async update(fn){fn(this.data);}};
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
      async read(){return structuredClone(this.data);},async update(fn){fn(this.data);}};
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
      async read(){return structuredClone(this.data);},async update(fn){fn(this.data);}};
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

test('AI 任务通过真实工作区流程执行，并将模拟平台结果回传', {timeout:120000},async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'listing-workspace-test-'));
  const {child,origin}=await relay(path.join(dir,'relay.sqlite3'));const bit=await bitService();
  const originalFetch=globalThis.fetch,calls=[];let workspace;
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
      async read(){return structuredClone(this.data);},async update(fn){fn(this.data);}};
    const template=path.join(dir,'shelves_target.json');fs.writeFileSync(template,JSON.stringify({coId:'456',shopShelvesParams:[{itemParam:[{itemSpuId:'fallback'}]}]}));
    const directoryFor=key=>{const folder=path.join(dir,'account-jobs',key);fs.mkdirSync(folder,{recursive:true});return folder;};
    globalThis.fetch=fakePlatform(originalFetch,calls);
    workspace=createWorkspace({store,notificationStore:store,directoryFor,boundProfile:null,openProfile:async()=>{},claimProfile:async()=>()=>{},
      publishCoordinator:new PublishingCoordinator(),templatePath:template,buildPayload,carrierPending:()=>false,
      remoteAgentOptions:{isReady:async()=>true,clientFactory:base=>new RemoteClient(base,{allowLoopbackHttp:true}),
        normalizeBase:base=>normalizeRemoteBase(base,{allowLoopbackHttp:true}),intervalMs:1000,catalogMs:Number.MAX_SAFE_INTEGER}});
    const events=[],sender={isDestroyed:()=>false,send:(name,value)=>events.push({name,value})};
    workspace.startRemote(sender);
    const base=origin+'/listing-api/v1';
    const input={requestId:'workspace-test-001',saleType:1,targets:[{shopId:'101',groupId:group,freightId:'77',count:1}]};
    const submitted=await originalFetch(base+'/tasks',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+credentials.aiToken},
      body:JSON.stringify(input)});assert.equal(submitted.status,202);const task=await submitted.json();
    await workspace.handlers.get('remote-pair')({base,pairCode:credentials.pairCode});
    let result;const end=Date.now()+105000;
    while(Date.now()<end){
      const response=await originalFetch(base+'/tasks/'+task.taskId,{headers:{Authorization:'Bearer '+credentials.aiToken}});
      result=await response.json();if(['completed','attention'].includes(result.status))break;await delay(500);
    }
    assert.equal(result.status,'completed',JSON.stringify(result));
    assert.equal(result.results.length,1);assert.equal(result.results[0].result.productId,'123456789');
    assert.ok(events.some(event=>event.name==='publisher:remote-state'&&event.value.busy));
    assert.equal(calls.filter(call=>call.path.endsWith('/singleShelvesDouDian')).length,1);
    assert.ok(calls.filter(call=>call.origin==='https://example.test'&&!/\/listing-readiness\/(reports|query)$/.test(call.path))
      .every(call=>call.method==='GET'));
  }finally{workspace?.closeRemote();globalThis.fetch=originalFetch;bit.close();child.kill();}
});
