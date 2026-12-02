import test from 'node:test';
import assert from 'node:assert/strict';
import {selectionCloud} from '../src/selection-cache.js';

test('同一账号 50 店共享分组列表读取，到期后重新读取',async()=>{
  let now=0,groups=0,pages=0;
  const cloud={groups:async()=>{groups++;return [{id:'g',name:'分组'}];},
    products:async()=>{pages++;return {items:[{id:'p'}],total:1};}};
  const cached=selectionCloud(cloud,{now:()=>now,ttl:60000});
  const values=await Promise.all(Array.from({length:50},async()=>({groups:await cached.groups(),
    page:await cached.products({groupId:'g',offset:0,limit:200})})));
  assert.equal(groups,1);assert.equal(pages,1);
  values[0].page.items[0].id='changed';assert.equal(values[1].page.items[0].id,'p');
  now=60001;await cached.groups();await cached.products({groupId:'g',offset:0,limit:200});
  assert.equal(groups,2);assert.equal(pages,2);
});

test('不同账号的分组列表缓存隔离',async()=>{
  const first=selectionCloud({groups:async()=>[{id:'a'}]});
  const second=selectionCloud({groups:async()=>[{id:'b'}]});
  assert.equal((await first.groups())[0].id,'a');assert.equal((await second.groups())[0].id,'b');
});
