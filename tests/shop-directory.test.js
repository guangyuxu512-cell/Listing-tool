import test from 'node:test';
import assert from 'node:assert/strict';
import {ShopDirectory} from '../src/shop-directory.js';

test('运行中绑定新店时，多个任务共用一次刷新且不同账号不串店',async()=>{
  const rows={a:[{id:'1',name:'店 1'}],b:[{id:'3',name:'店 3'}]};let reads=0;
  const directory=new ShopDirectory({load:async auth=>{reads++;await new Promise(r=>setImmediate(r));return structuredClone(rows[auth.accountKey]);}});
  const a={accountKey:'a'},b={accountKey:'b'};
  assert.deepEqual(await directory.get(a),rows.a);
  assert.deepEqual(await directory.get(b),rows.b);
  rows.a.push({id:'2',name:'新店'});
  const results=await Promise.all(Array.from({length:20},()=>directory.get(a,null,{required:['2']})));
  assert.ok(results.every(shops=>shops.some(shop=>shop.id==='2')));
  assert.equal(reads,3);assert.deepEqual(await directory.get(b),rows.b);
});

test('主动刷新获取新店，保留旧账号原有店铺数据',async()=>{
  let shops=[{id:'1',name:'旧店'}];
  const directory=new ShopDirectory({load:async()=>structuredClone(shops)}),auth={accountKey:'a'};
  await directory.get(auth);shops=[...shops,{id:'2',name:'新店'}];
  assert.deepEqual((await directory.get(auth)).map(row=>row.id),['1']);
  assert.deepEqual((await directory.get(auth,null,{force:true})).map(row=>row.id),['1','2']);
});
