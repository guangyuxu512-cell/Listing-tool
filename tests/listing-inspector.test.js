import test from 'node:test';
import assert from 'node:assert/strict';
import {ListingInspector} from '../src/listing-inspector.js';
import {makeCheckCache} from '../src/check-cache.js';
import {checkReports} from '../src/listing-feedback.js';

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
