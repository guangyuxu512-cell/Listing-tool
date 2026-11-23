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
test('账号、店铺、分组、商品变更、规则过期或平台后续失败时不复用',()=>{
  assert.equal(cachedCheck([history()],{...context,accountKey:'c'.repeat(64)}),null);
  assert.equal(cachedCheck([history()],{...context,shopId:'101'}),null);
  assert.equal(cachedCheck([history()],{...context,groupId:'12345678-1234-1234-1234-123456789013'}),null);
  assert.equal(cachedCheck([history({stale:true})],context),null);
  assert.equal(cachedCheck([history({observedAt:new Date(now-CHECK_CACHE_MAX_AGE_MS-1).toISOString()})],context),null);
  assert.equal(cachedCheck([history(),{...history(),stage:'publish',status:'failed',observedAt:new Date(now).toISOString()}],context),null);
});
test('明确缺失的商品资料可复用，平台或网络暂时错误不能缓存',()=>{
  const issue={kind:'product',code:'missing_attribute',message:'缺少必填属性：材质',tab:'attributes',fieldId:'12'};
  const blocked={...ready,issues:[issue.message],issueDetails:[issue]};
  const row=history({status:'blocked',issues:[issue],checkCache:makeCheckCache(blocked,account)});
  assert.equal(cachedCheck([row],context).issues[0],issue.message);
  assert.equal(makeCheckCache({...blocked,issueDetails:[{kind:'platform',code:'check_unavailable',message:'网络错误'}]},account),null);
});
test('缓存不包含 Cookie、Token、链接或来源资料标识',()=>{
  assert.equal(makeCheckCache({...ready,supplierAttributes:[{id:'1',name:'材质',values:['Bearer secret']}]},account),null);
  const cache=makeCheckCache({...ready,sourceEvidence:{carrier:{spu:'private'},code:'private'}},account);
  assert.equal(Object.hasOwn(cache,'sourceEvidence'),false);
  assert.equal(cachedCheck([history({checkCache:{...cache,category:[{id:'11',name:'https://bad'}]}})],context),null);
});
