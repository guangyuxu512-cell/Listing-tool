import test from 'node:test';
import assert from 'node:assert/strict';
import {BatchCache} from '../src/batch-cache.js';
import {productSkuPlan} from '../src/sku-rule-client.js';

const version='a'.repeat(64),accountKey='b'.repeat(64);
const rule={productSpecRule:{supportPropertyDiy:false,requiredSpecDetails:[]}};
function input(cloud,cache,productId='manual:12345678'){
  return {cloud,cache,auth:{accountKey},shopId:'101',shopName:'测试店',categoryId:'1000008509',
    productId,snapshot:{version,category:[{id:'1000008509',name:'围裙'}],specGroups:[],skus:[]},getRule:async()=>rule};
}
function answer(body,cached=true){return {status:'checked',productId:body.productId,version:body.expectedVersion,
  categoryId:body.categoryId,shopId:body.shopId,cached,skuCheck:{status:'unknown'},
  plan:{snapshot:{version:body.expectedVersion},issues:[],unverified:['规则不完整']}};}

test('仅由商品库计算，各商品复用同店类目规则并保留各自版本',async()=>{
  const calls=[],order=[],cloud={skuPlan:async body=>{calls.push(structuredClone(body));order.push(body.refresh?'generation':'plan');
    return body.refresh?{status:'rule_missing',generation:3}:answer(body);}};
  const cache=new BatchCache(),first=input(cloud,cache),original=structuredClone(first.snapshot);
  first.getRule=async()=>{order.push('platform');return rule;};
  const one=await productSkuPlan(first);
  const two=await productSkuPlan(input(cloud,cache,'manual:12345679'));
  assert.equal(one.productId,'manual:12345678');assert.equal(two.productId,'manual:12345679');
  assert.deepEqual(first.snapshot,original);
  assert.equal(calls.length,3);assert.equal(calls[0].refresh,true);
  assert.deepEqual(order.slice(0,3),['generation','platform','plan']);
  assert.deepEqual(calls[1].rule,rule);assert.equal(calls[1].generation,3);
  assert.equal(calls[2].rule,undefined);assert.equal(calls[2].productId,'manual:12345679');
});

test('按店铺隔离规则；不可共享缓存时仍由商品库逐件判断',async()=>{
  const calls=[],cloud={skuPlan:async body=>{calls.push(structuredClone(body));
    return body.refresh?{status:'rule_missing',generation:0}:answer(body,false);}};
  const cache=new BatchCache();
  await productSkuPlan(input(cloud,cache));
  await productSkuPlan(input(cloud,cache,'manual:12345679'));
  const other=input(cloud,cache);other.shopId='102';await productSkuPlan(other);
  assert.equal(calls.filter(call=>call.refresh).length,2);
  assert.ok(calls.filter(call=>!call.refresh).every(call=>call.rule));
});

test('商品库不可用、版本不一致或平台未给规则时停止，不能本地猜测通过',async()=>{
  const cache=new BatchCache();
  await assert.rejects(productSkuPlan({...input({},cache)}),/商品库 SKU 规则检查不可用/);
  const cloud={skuPlan:async body=>body.refresh?{status:'rule_missing',generation:0}:
    {...answer(body),version:'c'.repeat(64)}};
  await assert.rejects(productSkuPlan(input(cloud,cache)),/结果不匹配/);
  assert.equal((await productSkuPlan({...input(cloud,new BatchCache()),getRule:async()=>({})})).status,'rule_unavailable');
});
