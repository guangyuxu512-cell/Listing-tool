import test from 'node:test';
import assert from 'node:assert/strict';
import {pendingTasks,pendingLocks,sameAccount,carrierKey,completedProducts,visibleJob} from '../src/pending.js';

const template={coId:'old-co',shopShelvesParams:[{itemParam:[{itemSpuId:'old-spu'}]}]};
test('旧版抖音商品待确认时，只占用旧版固定资料',async()=>{
  const locks=await pendingLocks({tasks:[{productId:'old'}],template,
    cloud:{detail:async()=>({product:{source_platform:'douyin'}})}});
  assert.equal(locks.unknown,false);assert.deepEqual(locks.keys,[carrierKey({spu:'old-spu',co:'old-co'})]);
  assert.equal(locks.keys.includes(carrierKey({spu:'other-spu',co:'other-co'})),false);
});
test('旧版聚水潭商品未记录资料时，不猜测它使用了哪个资料',async()=>{
  const locks=await pendingLocks({tasks:[{productId:'old'}],template,
    cloud:{detail:async()=>({product:{source_platform:'jushuitan'}})}});
  assert.equal(locks.unknown,true);
});
test('新任务携带账号隔离的待确认记录',()=>{
  const result=pendingTasks({accountKey:'a',pendingTasks:[{accountKey:'b',productId:'one',status:'uncertain'}],
    tasks:[{productId:'two',status:'watching'},{productId:'three',status:'success'}]});
  assert.deepEqual(result.map(x=>x.accountKey),['b','a']);
  assert.equal(sameAccount(result[0],'a'),false);assert.equal(sameAccount(result[1],'a'),true);
});
test('重试分组时排除同店上次已成功的商品',()=>{
  const job={tasks:[{shopId:'1',productId:'a',status:'success'},{shopId:'1',productId:'b',status:'failed'},
    {shopId:'2',productId:'c',status:'success'}]};
  assert.deepEqual(completedProducts(job,'1'),['a']);
});
test('历史失败原因显示平台链接文字而不改变原记录',()=>{
  const job={tasks:[{message:'请去<a href="https://example.test">资质中心</a>处理'}]};
  assert.equal(visibleJob(job,'').tasks[0].message,'请去资质中心处理');
  assert.match(job.tasks[0].message,/<a /);
});
