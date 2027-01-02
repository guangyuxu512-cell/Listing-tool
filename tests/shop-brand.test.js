import test from 'node:test';
import assert from 'node:assert/strict';
import {BatchCache} from '../src/batch-cache.js';
import {brandFields,resolveShopBrand} from '../src/shop-brand.js';

const path=[{id:'1',name:'箱包'},{id:'2',name:'旅行包'}];
const choice={id:'11',name:'默认',byCategory:{2:{id:'12',name:'曾经授权'}}};
const brands=ids=>ids.map(id=>({brandId:id,brandName:'品牌'+id}));

test('同一批查品牌仅复用同店、同一类目，失效重新核验，不能复用旧授权',async()=>{
  let now=0,calls=0,ids=['11','12'];
  const cache=new BatchCache({now:()=>now,ttl:100}),api={authorizedBrands:async()=>{calls++;return brands(ids);}};
  const read=(shop='1',category=path)=>resolveShopBrand(api,cache,shop,category,choice);
  const rows=await Promise.all([read(),read()]);
  assert.deepEqual(rows.map(r=>r.brandId),['11','11']);assert.equal(calls,1);
  ids=['12','13'];
  assert.equal((await read('2')).brandId,'12');
  await assert.rejects(read('1',[{id:'3',name:'其他'}]),/多个授权品牌/);
  now+=100;
  ids=['13','14'];
  await assert.rejects(read(),/多个授权品牌/);
  ids=['15'];now+=100;
  assert.equal((await read()).brandId,'15');
  ids=[];now+=100;
  await assert.rejects(read(),/没有已授权品牌/);
  assert.equal(calls,6);
});

test('读取失败可再查，未配置默认品牌时不额外查授权，设置按值复制',async()=>{
  const cache=new BatchCache();
  assert.equal(await resolveShopBrand({},cache,'1',path,null),null);
  await assert.rejects(resolveShopBrand({authorizedBrands:async()=>{throw Error('网络错误');}},cache,'1',path,choice),/网络错误/);
  const retry=await resolveShopBrand({authorizedBrands:async()=>brands(['12','13'])},cache,'1',path,choice);
  assert.equal(retry.brandId,'12');
  const {shopBrand}=brandFields(choice);
  assert.deepEqual(shopBrand,choice);assert.notEqual(shopBrand.byCategory,choice.byCategory);
  assert.deepEqual(brandFields(undefined),{});
  assert.throws(()=>brandFields({...choice,byCategory:{bad:choice}}),/类目无效/);
});
