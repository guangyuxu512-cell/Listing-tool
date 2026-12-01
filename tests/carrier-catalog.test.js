import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {CarrierCatalog,CARRIER_CACHE_MS,CARRIER_SCAN_GAP_MS} from '../src/carrier-catalog.js';

const account='a'.repeat(64);
function fixture(){
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'carrier-catalog-'));
  let clock=1_000_000, lists=0, platformReads=0, baseReads=0;const waits=[];
  const rows=[{itemSpuId:'商品一',itemCoId:'101'},
    {itemSpuId:'商品一',itemCoId:'101'},{itemSpuId:'商品二',itemCoId:'102'},
    {itemSpuId:'被禁商品',itemCoId:'103',partnerCanSee:false},
    {itemSpuId:99999999999999999999,itemCoId:'104'},
    {itemSpuId:'无资料',itemCoId:'105'}];
  const api={listSources:async()=>{lists++;return rows;},
    platform:async row=>{platformReads++;return row.spu==='商品一'?{id:'existing'}:null;},
    supplier:async row=>{baseReads++;return row.spu==='商品二'?{id:'base'}:null;}};
  const catalog=new CarrierCatalog({directory,accountKey:account,now:()=>clock,pick:()=>0,sleep:async ms=>{waits.push(ms);}});
  return {directory,catalog,api,waits,counts:()=>({lists,platformReads,baseReads}),advance:ms=>{clock+=ms;}};
}

test('后台资料准备过滤禁用、无效和重复记录，允许只有基础资料的商品',async t=>{
  const f=fixture();t.after(()=>fs.rmSync(f.directory,{recursive:true,force:true}));
  const ready=await f.catalog.refresh(f.api);
  assert.deepEqual(new Set(ready.map(row=>row.spu)),new Set(['商品一','商品二']));
  assert.deepEqual(f.counts(),{lists:1,platformReads:3,baseReads:2});
  const disk=JSON.parse(fs.readFileSync(path.join(f.directory,'carrier-catalog.json'),'utf8'));
  assert.ok(disk.items.every(row=>Object.keys(row).sort().join(',')==='checkedAt,co,listedAt,spu'));
});

test('短期内复用已核实资料；过期、换账号后不复用',async t=>{
  const f=fixture();t.after(()=>fs.rmSync(f.directory,{recursive:true,force:true}));
  await f.catalog.refresh(f.api);await f.catalog.refresh(f.api);
  assert.deepEqual(f.counts(),{lists:1,platformReads:3,baseReads:2});
  await f.catalog.refresh(f.api,{force:true});
  assert.deepEqual(f.counts(),{lists:2,platformReads:4,baseReads:3});
  const other=new CarrierCatalog({directory:f.directory,accountKey:'b'.repeat(64)});
  assert.deepEqual(other.snapshot(),[]);
  f.advance(CARRIER_CACHE_MS);assert.deepEqual(f.catalog.snapshot(),[]);
});

test('网络中断或停止准备不覆盖上次可用资料',async t=>{
  const f=fixture();t.after(()=>fs.rmSync(f.directory,{recursive:true,force:true}));
  const before=await f.catalog.refresh(f.api);
  await assert.rejects(f.catalog.refresh({...f.api,listSources:async()=>{throw new Error('断线');}},{force:true}),/断线/);
  const stop=new AbortController();stop.abort();
  await assert.rejects(f.catalog.refresh(f.api,{signal:stop.signal}),{code:'STOPPED'});
  assert.deepEqual(new Set(f.catalog.snapshot().map(x=>x.spu)),new Set(before.map(x=>x.spu)));
});

test('并发刷新合并为一次查询，筛选后已移除的货源不再出现在缓存',async t=>{
  const f=fixture();t.after(()=>fs.rmSync(f.directory,{recursive:true,force:true}));
  let unblock;const gate=new Promise(resolve=>{unblock=resolve;});
  const api={...f.api,listSources:async()=>{await gate;return [{itemSpuId:'商品一',itemCoId:'101'}];}};
  const first=f.catalog.refresh(api,{force:true}),second=f.catalog.refresh(api,{force:true});assert.equal(first,second);unblock();
  assert.deepEqual(await first,[{spu:'商品一',co:'101'}]);
  assert.deepEqual(f.catalog.snapshot(),[{spu:'商品一',co:'101'}]);
});

test('认证或平台限频错误会停止准备，不会当成单个货源不可用',async t=>{
  const f=fixture();t.after(()=>fs.rmSync(f.directory,{recursive:true,force:true}));
  const fatal=Object.assign(new Error('平台限频'),{code:'VENDOR_PAUSE'});
  await assert.rejects(f.catalog.refresh({...f.api,platform:async()=>{throw fatal;}}),/平台限频/);
  assert.ok(f.catalog.read().every(row=>row.checkedAt===0));
});

test('缓存 5000 条只需分页读取和少量后台核验，不保存图片或完整商品',async t=>{
  const f=fixture();t.after(()=>fs.rmSync(f.directory,{recursive:true,force:true}));
  let pages=0,checks=0;
  const api={listSources:async page=>{pages++;return Array.from({length:20},(_,i)=>({
    itemSpuId:String(3800000000000000000n+BigInt((page-1)*20+i)),itemCoId:'1234567890123456789',
    image:'https://example.test/never-save.jpg'}));},
    platform:async()=>{checks++;return {id:'verified'};},supplier:async()=>null};
  const rows=await f.catalog.refresh(api);
  assert.equal(rows.length,5000);assert.equal(pages,250);assert.equal(checks,20);
  assert.equal(f.waits.length,249+20);assert.ok(f.waits.every(ms=>ms===CARRIER_SCAN_GAP_MS));
  const file=path.join(f.directory,'carrier-catalog.json'),bytes=fs.readFileSync(file);
  assert.ok(bytes.length<750_000);assert.doesNotMatch(bytes.toString(),/never-save|https:/);
  t.diagnostic('5000 条模拟候选标识占用 '+bytes.length+' 字节');
});

test('后台间隔等待可立即取消，保留已保存的资料',async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'carrier-catalog-'));t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const controller=new AbortController();let entered;
  const waiting=new Promise(resolve=>{entered=resolve;});
  const catalog=new CarrierCatalog({directory,accountKey:account,sleep:async(_ms,_value,{signal})=>{
    entered();await new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true}));
  }});
  const api={listSources:async()=>Array.from({length:20},(_,i)=>({itemSpuId:String(i+1),itemCoId:'11'}))};
  const task=catalog.refresh(api,{signal:controller.signal});await waiting;controller.abort();
  await assert.rejects(task,{code:'STOPPED'});assert.equal(catalog.snapshot().length,20);
});

test('旧容量缓存升级后重新扫描，新容量完成后短期内复用',async t=>{
  const f=fixture();t.after(()=>fs.rmSync(f.directory,{recursive:true,force:true}));
  f.catalog.save([{spu:'old',co:'11',listedAt:1_000_000,checkedAt:0}],1_000_000);
  let pages=0;
  const api={listSources:async page=>{pages++;return Array.from({length:20},(_,i)=>({
    itemSpuId:String((page-1)*20+i+1),itemCoId:'11'}));},platform:async()=>({id:'ok'}),supplier:async()=>null};
  assert.equal((await f.catalog.refresh(api,{targetCount:60,maxPages:3})).length,60);
  assert.equal(pages,3);
  assert.equal((await f.catalog.refresh(api,{targetCount:60,maxPages:3})).length,60);
  assert.equal(pages,3);
});
