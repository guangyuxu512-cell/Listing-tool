import test from 'node:test';
import assert from 'node:assert/strict';
import {cachedCheck,makeCheckCache,CHECK_CACHE_MAX_AGE_MS} from '../src/check-cache.js';

const now=Date.parse('2026-11-24T00:00:00Z'),account='a'.repeat(64),version='b'.repeat(64);
const group='12345678-1234-1234-1234-123456789012',id='manual:12345678',shop='100';
const ready={id,title:'测试',version,issues:[],issueDetails:[],warnings:['品牌为空，本次上架使用无品牌'],
  category:[{id:'11',name:'家居'}],supplierAttributes:[{id:'0',name:'品牌',values:['无品牌']}],sizeTemplate:null};
const context={productId:id,shopId:shop,groupId:group,accountKey:account,now};
const history=(changes={})=>({productId:id,shopId:shop,groupId:group,version,stage:'check',status:'ready',stale:false,
  observedAt:new Date(now-1000).toISOString(),issues:[],checkCache:makeCheckCache(ready,account),...changes});

test('另一台设备可复用同账号、同店铺、同版本的完整转换结果',()=>{
  const result=cachedCheck([history()],context);
  assert.equal(result.version,version);assert.deepEqual(result.category,ready.category);
  assert.deepEqual(result.supplierAttributes,ready.supplierAttributes);assert.deepEqual(result.issues,[]);
});
test('商品未变时跨店、跨账号和跨设备复用，不因时间重复预检',()=>{
  const row=history({observedAt:new Date(now-CHECK_CACHE_MAX_AGE_MS-1).toISOString()});
  const sameAccount=cachedCheck([row],{...context,shopId:'101'});
  assert.equal(sameAccount.reusedFromShopId,shop);
  assert.deepEqual(sameAccount.category,ready.category);
  const otherAccount=cachedCheck([row],{...context,shopId:'101',accountKey:'c'.repeat(64)});
  assert.deepEqual(otherAccount.category,ready.category);
  assert.deepEqual(otherAccount.supplierAttributes,[]);
  assert.equal(otherAccount.sizeTemplate,null);
});
test('旧通过标记可结合商品库快照跨店复用，变更和异常时间不能复用',()=>{
  const old=history({checkCache:undefined,groupId:'12345678-1234-1234-1234-123456789013',stale:true});
  const snapshot={version,category:ready.category};
  const shared=cachedCheck([old],{...context,shopId:'101',snapshot});
  assert.deepEqual(shared.category,ready.category);
  assert.equal(shared.templateStateUnknown,true);
  assert.equal(cachedCheck([old],{...context,snapshot:{...snapshot,version:'c'.repeat(64)}}),null);
  assert.equal(cachedCheck([old],{...context,snapshot:{...snapshot,category:[]}}),null);
  assert.equal(cachedCheck([{...old,clockAdjusted:true}],{...context,snapshot}),null);
  assert.equal(cachedCheck([history({stale:true})],context),null);
});

test('旧规则下通过的商品沿用通过状态，但不沿用可能串品的类目和货源属性',()=>{
  const old={...makeCheckCache(ready,account),adapterVersion:'2026.11.24.1',
    category:[{id:'99',name:'另一商品类目'}],supplierAttributes:[{id:'1',name:'材质',values:['另一商品材质']}]};
  const row=history({checkCache:old}),snapshot={version,category:ready.category};
  const result=cachedCheck([row],{...context,snapshot});
  assert.equal(result.reusedCheck,true);assert.deepEqual(result.category,ready.category);
  assert.deepEqual(result.supplierAttributes,[]);assert.equal(result.sourceAttributesUnknown,true);
  assert.equal(cachedCheck([row],context),null);
});
test('旧缓存损坏时仍可使用同版本商品库快照，不沿用损坏字段',()=>{
  const broken=history({checkCache:{...makeCheckCache(ready,account),category:[{id:'11',name:'https://bad'}]}});
  const result=cachedCheck([broken],{...context,snapshot:{version,category:ready.category}});
  assert.deepEqual(result.category,ready.category);
  assert.deepEqual(result.supplierAttributes,[]);
  assert.equal(result.templateStateUnknown,true);
});
test('明确缺失的商品资料可复用，类目规则与平台网络问题不能作为固定缺项缓存',()=>{
  const issue={kind:'product',code:'sku',message:'缺少 SKU 规格',tab:'sku'};
  const blocked={...ready,issues:[issue.message],issueDetails:[issue]};
  const row=history({status:'blocked',issues:[issue],checkCache:makeCheckCache(blocked,account)});
  assert.equal(cachedCheck([row],context).issues[0],issue.message);
  assert.equal(makeCheckCache({...blocked,issueDetails:[{kind:'product',code:'missing_attribute',
    message:'缺少必填属性：材质',tab:'attributes',fieldId:'12'}]},account),null);
  assert.equal(makeCheckCache({...blocked,issueDetails:[{kind:'platform',code:'check_unavailable',message:'网络错误'}]},account),null);
});
test('缓存不包含 Cookie、Token、链接或来源资料标识',()=>{
  assert.equal(makeCheckCache({...ready,supplierAttributes:[{id:'1',name:'材质',values:['Bearer secret']}]},account),null);
  const cache=makeCheckCache({...ready,sourceEvidence:{carrier:{spu:'private'},code:'private'}},account);
  assert.equal(Object.hasOwn(cache,'sourceEvidence'),false);
  assert.equal(cachedCheck([history({checkCache:{...cache,category:[{id:'11',name:'https://bad'}]}})],context),null);
});

test('含店铺品牌的检查结果不写入共享预检缓存',()=>{
  assert.equal(makeCheckCache({...ready,shopBrand:true},account),null);
  assert.ok(makeCheckCache(ready,account));
});
