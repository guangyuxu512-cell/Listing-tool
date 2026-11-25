import test from 'node:test';
import assert from 'node:assert/strict';
import {ProductBatchCache} from '../src/product-batch-cache.js';
import {loadCheckedProduct} from '../src/product-snapshot.js';

const tick=()=>new Promise(resolve=>setImmediate(resolve));

test('从 1000 件中选择 300 件，只读取所选商品并限制商品库读取并发',async()=>{
  let active=0,peak=0;const edits=[],details=[];
  const cloud={
    edit:async id=>{active++;peak=Math.max(peak,active);edits.push(id);await tick();active--;return {version:'v1'};},
    detail:async id=>{active++;peak=Math.max(peak,active);details.push(id);await tick();active--;return {product:{product_id:id}};}
  };
  const candidates=Array.from({length:1000},(_,i)=>String(i));
  const selected=candidates.filter((_,i)=>i%3===0).slice(0,300);
  const cache=new ProductBatchCache({cloud,concurrency:4}),batch=cache.reserve(selected);
  await cache.queue.onIdle();
  assert.equal(peak,4);assert.equal(edits.length,300);assert.equal(details.length,300);
  assert.deepEqual(new Set(edits),new Set(selected));assert.deepEqual(new Set(details),new Set(selected));
  assert.equal(await batch.get(candidates[1]),null);
  batch.close();assert.equal(cache.items.size,0);
});

test('多店共享同一商品读取和快照，停止一家不影响另一家',async()=>{
  let release;const gate=new Promise(resolve=>{release=resolve;});const reads=[];
  const cloud={edit:async id=>{reads.push('e'+id);if(id==='shared')await gate;return {version:'v1'};},
    detail:async id=>{reads.push('d'+id);return {product:{product_id:id,title:'原商品'}};}};
  const cache=new ProductBatchCache({cloud,concurrency:1}),one=new AbortController(),two=new AbortController();
  const first=cache.reserve(['shared','only-first'],one.signal),second=cache.reserve(['shared','only-second'],two.signal);
  const waiting=first.get('shared');one.abort();first.close();
  await assert.rejects(waiting,{code:'STOPPED'});release();
  const value=await second.get('shared');value.detail.product.title='更改副本';
  assert.equal((await second.get('shared')).detail.product.title,'原商品');
  assert.equal((await second.get('only-second')).detail.product.product_id,'only-second');
  assert.equal(reads.filter(x=>x==='eshared').length,1);
  assert.equal(reads.filter(x=>x==='dshared').length,1);assert.ok(!reads.includes('eonly-first'));
  second.close();await cache.queue.onIdle();assert.equal(cache.items.size,0);
});

test('后来加入的店铺优先读取当前商品，不等待前店全部缓存完成',async()=>{
  let release;const gate=new Promise(resolve=>{release=resolve;});const order=[];
  const cloud={edit:async id=>{order.push(id);if(id==='first')await gate;return {version:'v1'};},
    detail:async id=>({product:{product_id:id}})};
  const cache=new ProductBatchCache({cloud,concurrency:1});
  const first=cache.reserve(['first',...Array.from({length:300},(_,i)=>'old-'+i)]);
  const later=cache.reserve(['later']);const result=later.get('later');release();
  assert.equal((await result).detail.product.product_id,'later');
  assert.deepEqual(order.slice(0,2),['first','later']);first.close();later.close();await cache.queue.onIdle();
});

test('商品缓存经过一小时仍可用，但上架前读取最新版本',async()=>{
  let details=0,edits=0;
  const id='manual:12345678',group='group';
  const snapshot={version:'v1',specGroups:[{name:'规格',values:[{id:'v',name:'一件'}]}],
    skus:[{specIds:['v'],price:'10',stock:1,enabled:true}]};
  const detail={product:{product_id:id,group_id:group,title:'商品'},images:[1,2,3].map(i=>({image_type:'main',source_url:`https://example.test/${i}`}))};
  const cloud={edit:async()=>{edits++;return structuredClone(snapshot);},detail:async()=>{details++;return structuredClone(detail);}};
  const cache=new ProductBatchCache({cloud,now:()=>0}),batch=cache.reserve([id]);await cache.queue.onIdle();
  const result=await loadCheckedProduct({cloud,now:()=>3600000,target:{shop:{id:'1'},groupId:group},
    report:{id,version:'v1',issues:[]},record:{},prefetch:batch.get(id)});
  assert.equal(result.detail.product.product_id,id);assert.equal(details,1);assert.equal(edits,2);
  batch.close();
});

test('50 店每店 300 件不同商品，批量读取后数据独立且全部释放', {timeout:120000},async t=>{
  let reads=0,active=0,peak=0;
  const cloud={edit:async id=>{active++;peak=Math.max(peak,active);await Promise.resolve();active--;return {version:id};},
    detail:async id=>{reads++;return JSON.parse(JSON.stringify({product:{product_id:id,title:'商品 '+id},
      images:[{source_url:'https://example.test/'+id}],description:('资料-'+id).padEnd(8192,'图')}));}};
  const cache=new ProductBatchCache({cloud,concurrency:4});
  const stores=Array.from({length:50},(_,shop)=>cache.reserve(Array.from({length:300},(_,i)=>`shop${shop}-item${i}`)));
  await cache.queue.onIdle();assert.equal(reads,15000);assert.ok(peak<=4);assert.equal(cache.items.size,15000);
  for(let shop=0;shop<50;shop++){
    const id=`shop${shop}-item${shop}`;
    assert.equal((await stores[shop].get(id)).detail.product.product_id,id);
  }
  t.diagnostic(`50 店、15000 个商品库资料，读取并发峰值 ${peak}，进程堆内存 ${Math.round(process.memoryUsage().heapUsed/1024/1024)} MiB`);
  for(const store of stores)store.close();assert.equal(cache.items.size,0);
});
