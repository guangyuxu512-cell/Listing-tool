import test from 'node:test';
import assert from 'node:assert/strict';
import {ListingInspector} from '../src/listing-inspector.js';
import {makeCheckCache} from '../src/check-cache.js';

const group='12345678-1234-1234-1234-123456789012',accountKey='a'.repeat(64),version='b'.repeat(64);
const ids=['manual:12345678','manual:23456789'],target={shop:{id:'101',name:'测试店'},groupId:group,productIds:ids};
const report=id=>({id,title:'测试商品',version,issues:[],issueDetails:[],warnings:[],category:[{id:'10',name:'家居'}]});
const cloud={detail:async id=>({product:{product_id:id,group_id:group,title:'测试商品'}}),edit:async()=>({version}),categoryTree:async()=>({})};

test('复用商品库的记录，只对未命中商品执行实时检查和回写',async()=>{
  let checks=0,queries=0;const written=[];
  const row={productId:ids[0],shopId:'101',groupId:group,version,stage:'check',status:'ready',stale:false,
    observedAt:new Date().toISOString(),issues:[],checkCache:makeCheckCache(report(ids[0]),accountKey)};
  const service=new ListingInspector({cloud,auth:{accountKey},vendor:{},fetcher:async()=>{},
    history:async()=>{queries++;return [row];},inspect:async({productId})=>{checks++;return report(productId);},
    onCheck:async item=>written.push(item)});
  assert.equal((await service.check(target,ids[0])).reusedCheck,true);
  assert.equal((await service.check(target,ids[1])).id,ids[1]);
  assert.equal(queries,1);assert.equal(checks,1);assert.equal(written.length,1);
});
test('商品库历史不可用时实时检查，但不能把不完整结果作为可复用缓存',async()=>{
  const written=[];const service=new ListingInspector({cloud,auth:{accountKey},vendor:{},fetcher:async()=>{},
    history:async()=>{throw new Error('network');},inspect:async({productId})=>report(productId),onCheck:item=>written.push(item)});
  const result=await service.check(target,ids[0]);
  assert.equal(result.cacheUnavailable,true);assert.equal(makeCheckCache(result,accountKey),null);assert.equal(written.length,1);
});
