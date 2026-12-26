import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createStoreChecks} from '../../src/mac/checks.mjs';
import {CloudClient} from '../../src/cloud.js';
import {LocalStoreTasks} from '../../src/local-store-tasks.js';

const productId='manual:12345678',groupId='b0106bc7-e2ac-4d5b-8eb2-08fe346e97af',version='b'.repeat(64);
const item={id:'request',profileId:'a'.repeat(32),accountKey:'allowed',shopId:'25',checkOnly:true,
  target:{shopId:'25',groupId,freightId:'1',count:'1'},saleType:2};
function scenario(){
  const dir=mkdtempSync(join(tmpdir(),'siyu-mac-only-'));
  const photos=[],unexpected=[],requests=[];
  const checks=createStoreChecks(dir,async bytes=>({changed:false,bytes:bytes.length}),{
    download:async url=>{photos.push(url);return {bytes:Buffer.alloc(21)};}});
  const vendor={
    queryUserAuthShops:[{shopId:25,shopName:'店',shopType:'TouTiaoFXG'}],
    queryFreightTemplateList:{expressTemplateDetailVOS:[{id:'1',templateName:'默认'}]},
    getCategory:[{id:'123',name:'家居',parent_id:'0',is_leaf:true}],
    getCateProperty:[],queryProductUpdateRule:{productSpecRule:{}}
  };
  const fetcher=async(url,init)=>{
    const {pathname,hostname}=new URL(url);
    const route=pathname.split('/').at(-1);
    requests.push(route);
    if(hostname==='library.example'){
      if(route==='product-groups')return Response.json({groups:[{groupId,name:'待上架',productCount:1}]});
      if(route==='products')return Response.json({items:[{product_id:productId,title:'商品'}],total:1});
      if(decodeURIComponent(route)===productId)return Response.json({
        product:{title:'商品',product_id:productId,group_id:groupId,source_platform:'douyin'},
        images:[1,2,3,4,4].map(n=>({image_type:n===4?'detail':'main',source_url:'https://example.test/'+n+'.jpg'})),
        targetCategory:[{id:'123',name:'家居'}]});
      if(route==='edit')return Response.json({specGroups:[{name:'颜色',values:[{id:'v1',name:'白',url:'https://example.test/sku.jpg'}]}],
        skus:[{price:10,stock:11,specIds:['v1']}],version});
      if(pathname.endsWith('listing-readiness/query'))return Response.json({reports:[]});
      if(pathname.endsWith('sku-rules/plan')){
        const body=JSON.parse(init.body);
        return Response.json(body.refresh?{status:'rule_missing',generation:0}:{status:'checked',productId,shopId:body.shopId,
          version,categoryId:'123',cached:false,plan:{snapshot:{version},issues:[],unverified:[]},skuCheck:{issues:[],unverified:[]}});
      }
    }else if(Object.hasOwn(vendor,route))return Response.json({success:true,data:vendor[route]});
    unexpected.push(pathname);return new Response(null,{status:403});
  };
  const cloud=new CloudClient('https://library.example','synthetic',fetcher);
  const args={item,auth:{token:'mock',gwfp:'test',accountKey:'allowed'},cloud,fetcher,signal:new AbortController().signal,onProgress:()=>{}};
  return {checks,args,photos,requests,unexpected,dir};
}
test('商品从商品库分组读取，预检复用类目和 SKU 规则，主图、详情和 SKU 按 URL 去重，结果归属当前窗口',async()=>{
  const {checks,args,photos,requests,unexpected,dir}=scenario();
  const result=await checks.run(args);
  assert.deepEqual(unexpected,[]);
  assert.ok(requests.includes('products')&&requests.includes('edit'),JSON.stringify(requests));
  assert.equal(result.tasks.length,1);
  assert.equal(result.tasks[0].status,'success',result.tasks[0].message);
  assert.match(result.tasks[0].message,/1 个 SKU · 图片检查 5\/5/);
  assert.equal(photos.length,5);
  assert.deepEqual(createStoreChecks(dir).result(item).tasks,result.tasks);
  for(const changed of [{profileId:'other'},{accountKey:'other'},{shopId:'26'},{id:'other'}])
    assert.deepEqual(checks.result({...item,...changed}).tasks,[]);
  await checks.run(args);
  assert.equal(photos.length,5);
  assert.deepEqual(unexpected,[]);
});
test('账号、店铺错配及中止的任务不发请求，失效模板不继续',async()=>{
  const {checks,args,requests,photos}=scenario();
  for(const changed of [{accountKey:'other'},{shopId:'12'},{checkOnly:false}])
    await assert.rejects(checks.run({...args,item:{...item,...changed}}),/账号/);
  await assert.rejects(checks.run({...args,signal:AbortSignal.abort()}),{code:'STOPPED'});
  assert.deepEqual(requests,[]);
  await assert.rejects(checks.run({...args,item:{...item,target:{...item.target,freightId:'33'}}}),/模板/);
  assert.deepEqual(photos,[]);
});
test('原店铺队列只做本地检查，中断后不恢复为上传任务',async()=>{
  const {profileId,accountKey}=item,accountVersion='r1';
  const state={vendor:{profileId,revision:accountVersion},localStoreTasks:{}};
  const store={read:async()=>state,update:async fn=>fn(state)};
  let checked=0,writes=0;
  const write=()=>{writes++;throw Error('unexpected business write');};
  const queue=new LocalStoreTasks({store,identity:async()=>({profileId,accountVersion,accountKey}),
    checkOnly:async row=>{checked++;assert.equal(row.checkOnly,true);return {status:'finished',tasks:[{status:'success'}]};},
    onTask:write,onProgress:write,append:write,bootstrap:write,recover:write,send:()=>{}});
  await queue.start({targets:[item.target],saleType:2,windowBinding:{profileId,accountVersion}});
  await Promise.all(queue.executions.values());
  const [saved]=Object.values(state.localStoreTasks);
  assert.equal(saved.status,'finished',saved.message);
  assert.equal(saved.counts.success,1);
  assert.equal((await queue.list())[0].checkOnly,true);
  saved.status='running';
  await queue.resume();
  await queue.finishInterrupted();
  assert.equal(saved.status,'stopped');
  assert.equal(checked,1);
  assert.equal(writes,0);
});

test('同一窗口先预检再提交，只有真实执行回传，重复点击不会再提交',async()=>{
  const {profileId,accountKey}=item,accountVersion='r1',reports=[];
  const state={vendor:{profileId,revision:accountVersion}};
  const store={read:async()=>state,update:async fn=>fn(state)};
  let submitted=0,checked=0;
  const gate=Promise.withResolvers();
  const queue=new LocalStoreTasks({store,identity:async()=>({profileId,accountVersion,accountKey}),
    checkOnly:async()=>{checked++;return {status:'finished',tasks:[{status:'success'}]};},
    onTask:row=>reports.push(row.id),send:()=>{},append:async(task,_sender,_signal,started)=>{
      await started();await gate.promise;submitted++;
      return {status:'finished',tasks:[{status:'success'}]};
    }});
  const input={targets:[item.target],saleType:2,windowBinding:{profileId,accountVersion}};
  await queue.start(input);await Promise.all(queue.executions.values());
  assert.equal(checked,1);assert.equal(reports.length,0);
  const [job]=(await queue.start({...input,publish:true})).tasks;
  assert.equal((await queue.start({...input,publish:true})).rejected.length,1);
  gate.resolve();await Promise.all(queue.executions.values());
  assert.equal(submitted,1);assert.deepEqual([...new Set(reports)],[job.id]);
  assert.equal(state.localStoreTasks[job.id].checkOnly,undefined);
});
