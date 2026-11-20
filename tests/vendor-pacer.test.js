import test from 'node:test';
import assert from 'node:assert/strict';
import {createVendorPacer,VENDOR_REQUEST_GAP_MS,VENDOR_COOLDOWN_MS} from '../src/vendor-pacer.js';

const url='https://gyl.scm121.com/api/test';
const reply=body=>({ok:true,status:200,clone:()=>({json:async()=>body}),json:async()=>body});

test('同一窗口的平台请求串行且至少间隔两秒',async()=>{
  let clock=1000;const starts=[];
  const gate=createVendorPacer({now:()=>clock,sleep:async ms=>{clock+=ms;}});
  const fetcher=gate.wrap(async()=>{starts.push(clock);return reply({success:true});});
  await Promise.all([fetcher(url,{}),fetcher(url,{}),fetcher(url,{})]);
  assert.deepEqual(starts,[1000,1000+VENDOR_REQUEST_GAP_MS,1000+2*VENDOR_REQUEST_GAP_MS]);
});

test('收到平台限频后停止队列并通知工作区，冷却后才允许再次发送',async()=>{
  let clock=1000,calls=0,notifications=0;
  const gate=createVendorPacer({now:()=>clock,sleep:async ms=>{clock+=ms;},onLimited:()=>notifications++});
  const fetcher=gate.wrap(async()=>{calls++;return reply({success:false,message:'检测到您的操作过于频繁，请降低操作频率'});});
  const results=await Promise.allSettled([fetcher(url,{}),fetcher(url,{})]);
  assert.equal(calls,1);assert.equal(notifications,1);
  assert.equal(results[0].reason.code,'VENDOR_PAUSE');assert.equal(results[0].reason.beforeRequest,false);
  assert.equal(results[1].reason.code,'VENDOR_PAUSE');assert.equal(results[1].reason.beforeRequest,true);
  clock+=VENDOR_COOLDOWN_MS;
  await assert.rejects(fetcher(url,{}),{code:'VENDOR_PAUSE'});assert.equal(calls,2);
});

test('独立浏览器窗口各用自己的请求队列',async()=>{
  let clock=1000;const starts=[];
  const a=createVendorPacer({now:()=>clock}),b=createVendorPacer({now:()=>clock});
  const fetcher=async()=>{starts.push(clock);return reply({success:true});};
  await Promise.all([a.wrap(fetcher)(url,{}),b.wrap(fetcher)(url,{})]);
  assert.deepEqual(starts,[1000,1000]);
});

test('取消排队请求不会让后面的请求越过仍在执行的请求',async()=>{
  let clock=1000,release;const starts=[];
  const first=new Promise(resolve=>{release=resolve;});
  const gate=createVendorPacer({now:()=>clock,sleep:async ms=>{clock+=ms;}});
  const fetcher=gate.wrap(async value=>{starts.push(value);if(value===url+'?first')await first;return reply({success:true});});
  const a=fetcher(url+'?first',{});await new Promise(resolve=>setImmediate(resolve));
  const controller=new AbortController();const b=fetcher(url+'?cancel',{signal:controller.signal});
  const c=fetcher(url+'?last',{});controller.abort();
  await assert.rejects(b,error=>error.code==='STOPPED'&&error.beforeRequest);
  assert.deepEqual(starts,[url+'?first']);release();await Promise.all([a,c]);
  assert.deepEqual(starts,[url+'?first',url+'?last']);
});
