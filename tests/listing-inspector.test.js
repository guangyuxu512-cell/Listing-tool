import test from 'node:test';
import assert from 'node:assert/strict';
import {ListingInspector} from '../src/listing-inspector.js';
import {makeCheckCache} from '../src/check-cache.js';
import {checkReports} from '../src/listing-feedback.js';
import {SharedProductChecks} from '../src/shared-product-checks.js';
import {openSkuRule,mockSkuPlan} from './fixtures/sku-rule-test-helper.js';

const group='12345678-1234-1234-1234-123456789012',accountKey='a'.repeat(64),version='b'.repeat(64);
const ids=['manual:12345678','manual:23456789'],target={shop:{id:'101',name:'测试店'},groupId:group,productIds:ids};
const report=id=>({id,title:'测试商品',version,issues:[],issueDetails:[],warnings:[],category:[{id:'10',name:'家居'}]});
const snapshot=()=>({version,category:[{id:'10',name:'家居'}],
  specGroups:[{name:'款式',values:[{id:'a',name:'单件'}]}],skus:[{specIds:['a']}]});
const cloud={detail:async id=>({product:{product_id:id,group_id:group,title:'测试商品'}}),edit:async()=>snapshot(),
  skuPlan:mockSkuPlan(snapshot),categoryTree:async()=>({})};
const genericRule=()=>({productSpecRule:{supportPropertyDiy:true,requiredSpecDetails:['款式','规格'].map(name=>
  ({sellPropertyName:name,required:false,supportDiy:true,propertyValues:[]}))}});
const ruleVendor={productRule:async()=>genericRule()};
const catalogue=(url,props=[])=>({ok:true,json:async()=>({success:true,data:new URL(url).pathname.endsWith('/getCategory')?
  [{parent_id:'0',id:'10',name:'家居',is_leaf:true,enable:true}]:props})});
const propertyFetcher=async url=>catalogue(url);

test('复用商品库的记录，只对未命中商品执行实时检查和回写',async()=>{
  let checks=0,queries=0;const written=[];
  const row={productId:ids[0],shopId:'101',groupId:group,version,stage:'check',status:'ready',stale:false,
    observedAt:new Date().toISOString(),issues:[],checkCache:makeCheckCache(report(ids[0]),accountKey)};
  const service=new ListingInspector({cloud,auth:{accountKey,token:'x',gwfp:'y'},vendor:ruleVendor,fetcher:propertyFetcher,
    history:async()=>{queries++;return [row];},inspect:async({productId})=>{checks++;return report(productId);},
    onCheck:async item=>written.push(item)});
  assert.equal((await service.check(target,ids[0])).reusedCheck,true);
  assert.equal((await service.check(target,ids[1])).id,ids[1]);
  assert.equal(queries,1);assert.equal(checks,1);assert.equal(written.length,2);
});

test('读取不到店铺 SKU 规则时，旧通过记录不能冒充当前 SKU 已通过',async()=>{
  const written=[];
  const row={productId:ids[0],shopId:'101',groupId:group,version,stage:'check',status:'ready',stale:false,
    observedAt:new Date().toISOString(),issues:[],checkCache:makeCheckCache(report(ids[0]),accountKey)};
  const service=new ListingInspector({cloud,auth:{accountKey},vendor:{},history:async()=>[row],
    onCheck:async item=>written.push(item)});
  const result=await service.check(target,ids[0]);
  assert.equal(result.reusedCheck,false);assert.equal(result.skuCheck.status,'unknown');
  assert.equal(result.issueDetails[0].code,'sku_rule_unknown');
  const [entry]=checkReports(written,undefined,{accountKey});
  assert.equal(entry.status,'unknown');assert.equal(entry.skuCheck.status,'unknown');
});

test('跨店复用预检时仍核对目标店最新规格规则，变化时回写目标店且不污染其他店',async()=>{
  const written=[],calls=[];
  const row={productId:ids[0],shopId:'101',groupId:group,version,stage:'check',status:'ready',stale:false,
    observedAt:new Date().toISOString(),issues:[],checkCache:makeCheckCache(report(ids[0]),accountKey)};
  const snapshot={version,category:[{id:'10',name:'家居'}],
    specGroups:[{name:'款式',values:[{id:'a',name:'单件'}]}],skus:[{specIds:['a']}]};
  const vendor={productRule:async shop=>{calls.push(shop);return {productSpecRule:shop==='101'?
    genericRule().productSpecRule:
    {supportPropertyDiy:false,requiredSpecDetails:[{sellPropertyName:'颜色分类',required:true,supportDiy:true}]}};}};
  const fetcher=async url=>catalogue(url,new URL(url).searchParams.get('shopId')==='102'?
    [{property_id:'42',property_name:'材质',required:true,type:'text'}]:[]);
  const service=new ListingInspector({cloud:{...cloud,edit:async()=>structuredClone(snapshot)},auth:{accountKey,token:'x',gwfp:'y'},vendor,fetcher,
    history:async()=>[row],onCheck:async item=>written.push(item)});
  const first=await service.check(target,ids[0]);
  const other={...target,shop:{id:'102',name:'另一家店'}};
  const second=await service.check(other,ids[0]);await service.check(other,ids[0]);
  assert.deepEqual(first.issues,[]);assert.equal(first.reusedCheck,true);
  assert.match(second.issues.join(''),/缺少平台必填规格“颜色分类”/);
  assert.match(second.issues.join(''),/缺少必填属性：材质/);
  assert.equal(second.reusedCheck,false);
  assert.deepEqual(calls,['101','102']);
  const records=checkReports([written.find(item=>item.shopId==='102')],undefined,{accountKey});
  assert.equal(records.length,1);assert.equal(records[0].shopId,'102');assert.equal(records[0].status,'blocked');
  assert.equal(records[0].issues[0].code,'sku_platform_rule');
});

test('50 家店复用商品结果时各自核对并回写 SKU 规则结果',async()=>{
  const sharedChecks=new SharedProductChecks(),written=[];let checks=0,historyReads=0,ruleReads=0;
  const row={productId:ids[0],shopId:'101',groupId:group,version,stage:'check',status:'ready',stale:false,
    observedAt:new Date().toISOString(),issues:[],checkCache:makeCheckCache(report(ids[0]),accountKey)};
  const snapshot={version,category:[{id:'10',name:'家居'}],
    specGroups:[{name:'规格',values:[{id:'a',name:'单件',url:''}]}],skus:[{specIds:['a']}]};
  const sharedCloud={...cloud,edit:async()=>structuredClone(snapshot)};
  const vendor={productRule:async shop=>{ruleReads++;await new Promise(resolve=>setTimeout(resolve,Number(shop)%4));
    return {productSpecRule:Number(shop)%2?genericRule().productSpecRule:
      {supportPropertyDiy:false,requiredSpecDetails:[{sellPropertyName:'颜色分类',required:true,supportDiy:true}]}};}};
  const fetcher=propertyFetcher;
  const make=()=>new ListingInspector({cloud:sharedCloud,auth:{accountKey,token:'x',gwfp:'y'},vendor,fetcher,sharedChecks,
    history:async()=>{historyReads++;await new Promise(resolve=>setTimeout(resolve,5));return [row];},
    inspect:async()=>{checks++;throw new Error('不应重复商品预检');},onCheck:async value=>written.push(value)});
  const shops=Array.from({length:50},(_,i)=>String(101+i));
  const results=await Promise.all(shops.map(id=>make().check({...target,shop:{id,name:'店'+id}},ids[0])));
  for(let i=0;i<shops.length;i++)assert.equal(results[i].issues.length>0,Number(shops[i])%2===0,shops[i]);
  assert.equal(historyReads,1);assert.equal(checks,0);assert.equal(ruleReads,50);assert.equal(written.length,50);
  const reports=checkReports(written,undefined,{accountKey});
  assert.equal(reports.length,50);assert.equal(reports.filter(item=>item.status==='blocked').length,25);
  assert.equal(reports.filter(item=>item.status==='ready').length,25);
  assert.equal(new Set(reports.map(item=>item.shopId)).size,50);
});

test('50 家店复用旧通过记录时仅刷新一次原货源属性，避免沿用承载资料的其他商品属性',async()=>{
  const sharedChecks=new SharedProductChecks(),written=[];let sourceReads=0,platformReads=0,checks=0;
  const old={...makeCheckCache(report(ids[0]),accountKey),adapterVersion:'2026.11.24.1',
    supplierAttributes:[{id:'42',name:'材质',values:['其他商品材质']}]};
  const row={productId:ids[0],shopId:'101',groupId:group,version,stage:'check',status:'ready',stale:false,
    observedAt:new Date().toISOString(),issues:[],checkCache:old};
  const snapshot={version,category:[{id:'10',name:'家居'}],
    specGroups:[{name:'款式',values:[{id:'a',name:'单件'}]}],skus:[{specIds:['a']}]};
  const sharedCloud={...cloud,edit:async()=>structuredClone(snapshot),detail:async id=>({product:{product_id:id,
    source_platform:'jushuitan',source_product_id:'真实资料编码'},targetAttributes:[],sourceAttributes:[]})};
  const vendor={findSource:async()=>{sourceReads++;return {spu:'123',co:'456'};},
    supplier:async()=>({newProductFormat:{42:{property_id:'42',property_name:'材质',type:'text',value:'原商品材质'}}}),
    platform:async()=>{platformReads++;return {brandName:'其他商品品牌'};},
    productRule:async()=>genericRule()};
  const fetcher=async url=>catalogue(url,[{property_id:'42',property_name:'材质',required:true,type:'text'}]);
  const make=()=>new ListingInspector({cloud:sharedCloud,auth:{accountKey,token:'x',gwfp:'y'},vendor,fetcher,sharedChecks,
    history:async()=>[row],inspect:async()=>{checks++;throw new Error('不应重复商品预检');},onCheck:async value=>written.push(value)});
  const results=await Promise.all(Array.from({length:50},(_,i)=>make().check({...target,shop:{id:String(201+i)}},ids[0])));
  assert.equal(sourceReads,1);assert.equal(platformReads,0);assert.equal(checks,0);
  assert.ok(results.every(item=>item.reusedCheck&&item.issues.length===0));
  assert.ok(results.every(item=>item.supplierAttributes[0].values[0]==='原商品材质'));
  const feedback=checkReports(written,undefined,{accountKey});
  assert.equal(feedback.length,50);assert.ok(feedback.every(item=>item.status==='ready'));
  assert.ok(feedback.every(item=>item.checkCache.supplierAttributes[0].values[0]==='原商品材质'));
});

test('50 店复用旧预检时并发读取同一原货源一次，三包仍按各店规则核对',async()=>{
  const sharedChecks=new SharedProductChecks();let sourceReads=0;
  const row={productId:ids[0],shopId:'101',groupId:group,version,stage:'check',status:'ready',stale:false,
    observedAt:new Date().toISOString(),issues:[],checkCache:makeCheckCache(report(ids[0]),accountKey)};
  const sizes={version,category:[{id:'10',name:'家居'}],specGroups:[{name:'尺码',values:[{id:'s',name:'38-39'}]}],
    skus:[{specIds:['s'],merchantCode:'source-sku',price:'10',stock:3,enabled:true}]};
  const sharedCloud={...cloud,edit:async()=>structuredClone(sizes),skuPlan:mockSkuPlan(()=>sizes),detail:async id=>({
    product:{product_id:id,source_platform:'jushuitan',source_product_id:'真实资料编码'},targetAttributes:[],sourceAttributes:[]})};
  const vendor={findSource:async()=>{sourceReads++;await new Promise(resolve=>setTimeout(resolve,10));return {spu:'123',co:'456'};},
    detail:async()=>({itemSkuList:[{itemCode:'source-sku',spec:'XS码建议38-39脚'}]}),
    supplier:async()=>({categoryData:['10'],afterSaleService:{three_guarantees:{service_type:'1',duration:'90'}},
      sizeTemplateData:{specList:[{headColumn:true,labelName:'尺码',required:true},{labelName:'脚长(cm)',required:true}],
        detailList:[{'尺码':'XS码建议38-39脚','脚长(cm)':'25.8'}]}}),
    shelvesConfigs:async()=>[{shopType:'TouTiaoFXG',configTemplateList:[{id:'cfg',templateType:'shelves',content:{sizeTemplateType:'ITEM'}}]}],
    afterSaleTemplate:async()=>({afterSaleService:null}),sizeTemplates:async()=>{throw new Error('不应读取店铺尺码表');},
    productRule:async shop=>({...openSkuRule('尺码'),componentTemplateRule:{sizeTemplateIsShow:true,sizeTemplateRequired:true,
      sizeDimensions:{requiredDimension:['脚长(cm)']}},afterSaleService:{threeGuaranteesRule:{support:true,required:true,
        options:[{value:'1',optionList:[{value:Number(shop)%2?'90':'365'}]}]}}})};
  const make=()=>new ListingInspector({cloud:sharedCloud,auth:{accountKey,token:'x',gwfp:'y'},vendor,fetcher:propertyFetcher,
    sharedChecks,history:async()=>[row],inspect:async()=>{throw new Error('不应重复商品预检');}});
  const results=await Promise.all(Array.from({length:50},(_,i)=>make().check({...target,shop:{id:String(201+i)}},ids[0])));
  assert.equal(sourceReads,1);
  assert.equal(results.filter(result=>result.issues.length===0).length,25);
  assert.equal(results.filter(result=>result.issues.some(message=>message.includes('三包服务或期限不符合'))).length,25);
  assert.ok(results.every(result=>result.sizeTemplate?.data?.detailList?.[0]?.['脚长(cm)']==='25.8'));
});

test('旧的商品库通过记录在 50 家店并发时共用资料，但逐店核对 SKU 规则',async()=>{
  const sharedChecks=new SharedProductChecks();let checks=0,queries=0,edits=0;
  const row={productId:ids[0],shopId:'101',groupId:group,version,stage:'check',status:'ready',stale:false,
    observedAt:new Date().toISOString(),issues:[]};
  const sharedCloud={...cloud,edit:async()=>{edits++;return snapshot();}};
  const inspectors=Array.from({length:50},()=>new ListingInspector({cloud:sharedCloud,auth:{accountKey,token:'x',gwfp:'y'},vendor:ruleVendor,fetcher:propertyFetcher,sharedChecks,
    history:async()=>{queries++;await new Promise(resolve=>setTimeout(resolve,10));return [row];},
    inspect:async()=>{checks++;throw new Error('不应重新预检');}}));
  const results=await Promise.all(inspectors.map((inspector,index)=>
    inspector.check({...target,shop:{id:String(101+index),name:'店'+index}},ids[0])));
  assert.equal(queries,1);assert.equal(edits,50);assert.equal(checks,0);
  assert.equal(results.length,50);assert.ok(results.every(item=>item.reusedCheck&&item.version===version));
  assert.ok(results.every(item=>item.reusedFromShopId==='101'));
});

test('没有历史记录时，50 家店同时检查同商品只执行一次',async()=>{
  const sharedChecks=new SharedProductChecks();let checks=0;
  const inspectors=Array.from({length:50},()=>new ListingInspector({cloud,auth:{accountKey,token:'x',gwfp:'y'},vendor:ruleVendor,fetcher:propertyFetcher,sharedChecks,
    history:async()=>[],inspect:async({productId})=>{checks++;await new Promise(resolve=>setTimeout(resolve,10));return report(productId);}}));
  const results=await Promise.all(inspectors.map((inspector,index)=>
    inspector.check({...target,shop:{id:String(101+index),name:'店'+index}},ids[0])));
  assert.equal(checks,1);assert.equal(results.length,50);
  assert.equal(results.filter(item=>item.reusedCheck).length,49);
});

test('共用商品通过记录时，各店历史失败各自判断，不污染其他店',async()=>{
  for(const first of ['101','102']){
    const sharedChecks=new SharedProductChecks();let checks=0,queries=0;
    const ready={productId:ids[0],shopId:'101',groupId:group,version,stage:'check',status:'ready',stale:false,
      observedAt:new Date().toISOString(),issues:[]};
    const failed={productId:ids[0],shopId:'101',groupId:group,version,stage:'publish',status:'failed',stale:false,
      issues:[{kind:'platform',message:'类目属性填写不完整，请补充：生产企业名称'}]};
    const sharedCloud={...cloud,edit:async()=>snapshot()};
    const makeInspector=()=>new ListingInspector({cloud:sharedCloud,auth:{accountKey,token:'x',gwfp:'y'},vendor:ruleVendor,fetcher:propertyFetcher,sharedChecks,
      history:async()=>{queries++;await new Promise(resolve=>setTimeout(resolve,10));return [ready,failed];},
      inspect:async()=>{checks++;throw new Error('不应重新预检');}});
    const shops=first==='101'?['101','102']:['102','101'];
    const results=await Promise.all(shops.map(shopId=>makeInspector().check({...target,shop:{id:shopId,name:shopId}},ids[0])));
    const byShop=Object.fromEntries(shops.map((shopId,index)=>[shopId,results[index]]));
    assert.match(byShop['101'].issues.join(''),/生产企业名称/);
    assert.deepEqual(byShop['102'].issues,[]);
    assert.equal(queries,1);assert.equal(checks,0);
    assert.ok(results.every(item=>!Object.hasOwn(item,'_productHistory')));
  }
});

test('只共用明确的商品资料问题，店铺或类目属性失败分别检查',async()=>{
  for(const [kind,code,expected] of [['product','images',1],['shop','size_template',2],['product','missing_attribute',2]]){
    const sharedChecks=new SharedProductChecks();let checks=0;
    const makeInspector=()=>new ListingInspector({cloud,auth:{accountKey,token:'x',gwfp:'y'},vendor:ruleVendor,fetcher:propertyFetcher,sharedChecks,history:async()=>[],
      inspect:async({productId})=>{checks++;await new Promise(resolve=>setTimeout(resolve,10));
        return {...report(productId),issues:['测试问题'],issueDetails:[{kind,code,message:'测试问题'}]};}});
    const results=await Promise.all(['101','102'].map(shopId=>
      makeInspector().check({...target,shop:{id:shopId,name:shopId}},ids[0])));
    assert.equal(checks,expected,code);assert.ok(results.every(item=>item.issues.length===1));
  }
});

test('商品修改后不复用旧记录，重新检查最新版本',async()=>{
  let checks=0;
  const row={productId:ids[0],shopId:'101',groupId:group,version,stage:'check',status:'ready',stale:true,
    observedAt:new Date().toISOString(),issues:[]};
  const changed='c'.repeat(64);
  const service=new ListingInspector({cloud:{...cloud,edit:async()=>({version:changed,category:[{id:'10',name:'家居'}]})},
    auth:{accountKey},vendor:{},history:async()=>[row],inspect:async({productId})=>{checks++;return {...report(productId),version:changed};}});
  const result=await service.check(target,ids[0]);
  assert.equal(checks,1);assert.equal(result.version,changed);assert.notEqual(result.reusedCheck,true);
});

test('批量缓存期间商品被修复，旧缺项不会让商品被错误跳过',async()=>{
  const changed='c'.repeat(64);let checks=0;
  const old={detail:{product:{product_id:ids[0],group_id:group}},snapshot:{version}};
  const service=new ListingInspector({cloud:{...cloud,edit:async()=>({version:changed})},
    auth:{accountKey},vendor:{},history:async()=>[],productSnapshot:async()=>old,
    inspect:async({cloud:reader,productId})=>{
      checks++;const snapshot=await reader.edit(productId);
      return {...report(productId),version:snapshot.version,issues:snapshot.version===version?['旧缺项']:[]};
    }});
  const result=await service.check(target,ids[0]);
  assert.equal(checks,2);assert.equal(result.version,changed);assert.deepEqual(result.issues,[]);
});
test('商品库历史不可用时实时检查，但不能把不完整结果作为可复用缓存',async()=>{
  const written=[];const service=new ListingInspector({cloud,auth:{accountKey},vendor:{},fetcher:async()=>{},
    history:async()=>{throw new Error('network');},inspect:async({productId})=>report(productId),onCheck:item=>written.push(item)});
  const result=await service.check(target,ids[0]);
  assert.equal(result.cacheUnavailable,true);assert.equal(makeCheckCache(result,accountKey),null);assert.equal(written.length,1);
});

test('整组检查与逐件检查共用历史降级规则，历史不可读时不写入可复用缓存',async()=>{
  const service=new ListingInspector({cloud,auth:{accountKey},vendor:{},fetcher:async()=>{},
    history:async()=>{throw new Error('network');},inspect:async({productId})=>report(productId)});
  const past=await service.loadHistory(ids);
  const groupReport=await service.checkFresh(target,ids[0],{past,notify:false});
  const workerReport=await service.check(target,ids[1]);
  assert.ok(groupReport.warnings.includes('上次平台缺项暂时无法核对'));
  assert.equal(groupReport.cacheUnavailable,true);assert.equal(workerReport.cacheUnavailable,true);
  const records=checkReports([{shopId:'101',shopName:'测试店',groupId:group,reports:[groupReport,workerReport]}],
    undefined,{accountKey});
  assert.equal(records.length,2);assert.ok(records.every(record=>!Object.hasOwn(record,'checkCache')));
});

test('平台验证或用户停止时向调用方传递，不伪装成普通商品错误',async()=>{
  for(const code of ['VENDOR_PAUSE','STOPPED']){
    const service=new ListingInspector({cloud,auth:{accountKey},vendor:{},fetcher:async()=>{},
      inspect:async()=>{throw Object.assign(new Error('暂停'),{code});}});
    await assert.rejects(service.checkFresh(target,ids[0]),error=>error.code===code);
  }
});

test('逐店定价并发预检忽略旧的通过记录，每店单独读价，缺模板只影响该店',async()=>{
  const id=ids[0],calls=[],item=snapshot();
  item.costVersion=1;
  Object.assign(item.skus[0],{skuId:'s1',price:'',goodsCost:'10.00',stock:10,merchantCode:'M1'});
  const transferRef={costVersion:1,candidateId:group,draftHash:'d'.repeat(64),captureVersion:'a'.repeat(64),goodsCosts:{M1:'10.00'}};
  const data={...cloud,edit:async()=>item,skuPlan:mockSkuPlan(()=>item),
    detail:async()=>({transferRef,product:{product_id:id,group_id:group,title:'示例',source_platform:'douyin'},
      targetCategory:item.category,targetAttributes:[{name:'品牌',values:['无品牌']}],
      images:[0,1,2].map(i=>({image_type:'main',sort_order:i,source_url:'https://example.test/'+i+'.jpg'}))}),
    listingQuote:async(productId,shop)=>{
      calls.push(shop);
      if(shop==='102')throw Object.assign(new Error(),{status:409});
      const price=shop==='101'?'16.80':'24.00';
      return {...transferRef,productId,jstShopId:shop,platformShopId:'9'+shop,version:1,skus:[
        {merchantCode:'M1',goodsCost:'10.00',quantity:1,shipping:'0.00',targetPrice:price,price}]};
    }};
  const service=new ListingInspector({cloud:data,auth:{accountKey,token:'x',gwfp:'y'},vendor:ruleVendor,
    fetcher:async url=>catalogue(url),history:async()=>[{productId:id,shopId:'101',groupId:group,version,stage:'check',
      status:'ready',stale:false,observedAt:new Date().toISOString(),issues:[],checkCache:makeCheckCache(report(id),accountKey)}]});
  const results=await Promise.all(['101','102','103'].map(shopId=>
    service.check({...target,shop:{id:shopId,name:'同名店'}},id)));
  assert.deepEqual(calls.sort(),['101','102','103']);
  for(const result of results){
    assert.ok(result.shopPriced&&!result.reusedCheck);
    assert.equal(makeCheckCache(result,accountKey),null);
  }
  assert.deepEqual(results[0].issues,[]);
  assert.equal(results[1].issueDetails[0].code,'shop_pricing');
  assert.deepEqual(results[2].issues,[]);
  assert.equal(item.skus[0].price,'');
});
