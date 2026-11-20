import test from 'node:test';
import assert from 'node:assert/strict';
import {makePlan,makePlans,availableSelection} from '../src/sampling.js';

test('新批次的数量从剩余商品中抽取，已上架商品不会重复扣减',()=>{
  const all=['1','2','3','4','5','6'];
  const selected=availableSelection(all,new Set(['1','2','3']),2,'店铺');
  assert.deepEqual(selected,{pool:['4','5','6'],count:2});
  assert.equal(availableSelection(all,new Set(['1','2','3']),5).count,3);
  assert.equal(availableSelection(all,new Set(['1','2','3']),null).count,null);
  assert.throws(()=>availableSelection(all,new Set(),7),/超过/);
});

test('500 个候选商品为每家店抽 300 个，店内不重复且各店集合不同',()=>{
  const pool=Array.from({length:500},(_,i)=>String(i));
  const targets=Array.from({length:4},(_,i)=>({shopId:String(i)}));
  const plans=makePlan(pool,targets,300);
  assert.equal(plans.length,4);
  for(const plan of plans){assert.equal(plan.productIds.length,300);assert.equal(new Set(plan.productIds).size,300);}
  assert.equal(new Set(plans.map(p=>JSON.stringify(p.productIds.slice().sort()))).size,4);
});

test('每家店可以独立选择分组、数量或全部商品',()=>{
  const plans=makePlans([{shopId:'a',groupId:'x',pool:['1','2','3'],count:2},
    {shopId:'b',groupId:'y',pool:['4','5'],count:null}]);
  assert.equal(plans[0].productIds.length,2);
  assert.deepEqual(new Set(plans[1].productIds),new Set(['4','5']));
});

test('数量超出候选集时阻止抽取，抽取全部时不生成重复商品',()=>{
  assert.throws(()=>makePlan(['a','b'],[{shopId:'1'}],3),/不能超过/);
  const plans=makePlan(['a','b'],[{shopId:'1'},{shopId:'2'}],2);
  for(const plan of plans)assert.deepEqual(new Set(plan.productIds),new Set(['a','b']));
});
