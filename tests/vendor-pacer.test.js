import test from 'node:test';
import assert from 'node:assert/strict';
import {createVendorPacer,VENDOR_REQUEST_GAP_MS,VENDOR_COOLDOWN_MS} from '../src/vendor-pacer.js';
import {requestTiming} from '../src/network-timeout.js';

const url='https://gyl.scm121.com/api/test';
const reply=body=>({ok:true,status:200,clone:()=>({json:async()=>body}),json:async()=>body});

test('同一窗口的平台请求限制开始间隔',async()=>{
  let clock=1000;const starts=[];
  const gate=createVendorPacer({now:()=>clock,sleep:async ms=>{clock+=ms;}});
  const fetcher=gate.wrap(async()=>{starts.push(clock);return reply({success:true});});
  await Promise.all([fetcher(url,{}),fetcher(url,{}),fetcher(url,{})]);
  assert.deepEqual(starts,[1000,1000+VENDOR_REQUEST_GAP_MS,1000+2*VENDOR_REQUEST_GAP_MS]);
});

test('多店请求排队超过网络超时时间也不会提前超时，网络计时从发送开始',async()=>{
  const gate=createVendorPacer({minGap:2});let sent=0;
  const fetcher=gate.wrap(async(_url,options)=>{sent++;assert.equal(options.signal.aborted,false);return reply({success:true});});
  const values=await Promise.all(Array.from({length:50},()=>fetcher(url,requestTiming(fetcher,20))));
  assert.equal(values.length,50);assert.equal(sent,50);
});

test('网络请求真正发出后仍受超时限制',async()=>{
  const fetcher=createVendorPacer({minGap:0}).wrap((_url,options)=>new Promise((_,reject)=>{
    options.signal.addEventListener('abort',()=>reject(options.signal.reason),{once:true});
  }));
  await assert.rejects(Promise.race([fetcher(url,requestTiming(fetcher,10)),
    new Promise((_,reject)=>setTimeout(()=>reject(new Error('超时没有触发')),100))]),{name:'TimeoutError'});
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
  const gate=createVendorPacer({concurrency:1,now:()=>clock,sleep:async ms=>{clock+=ms;}});
  const fetcher=gate.wrap(async value=>{starts.push(value);if(value===url+'?first')await first;return reply({success:true});});
  const a=fetcher(url+'?first',{});await new Promise(resolve=>setImmediate(resolve));
  const controller=new AbortController();const b=fetcher(url+'?cancel',{signal:controller.signal});
  const c=fetcher(url+'?last',{});controller.abort();
  await assert.rejects(b,error=>error.code==='STOPPED'&&error.beforeRequest);
  assert.deepEqual(starts,[url+'?first']);release();await Promise.all([a,c]);
  assert.deepEqual(starts,[url+'?first',url+'?last']);
});

test('同一比特窗口可并行请求，且不超过并发上限',async()=>{
  let active=0,maxActive=0,release,started=0,ready;
  const hold=new Promise(resolve=>{release=resolve;}),both=new Promise(resolve=>{ready=resolve;});
  const gate=createVendorPacer({concurrency:2,minGap:0});
  const fetcher=gate.wrap(async()=>{active++;started++;maxActive=Math.max(maxActive,active);
    if(started===2)ready();await hold;active--;return reply({success:true});});
  const running=Promise.all([fetcher(url+'?shop=1'),fetcher(url+'?shop=2'),fetcher(url+'?shop=3')]);
  await both;assert.equal(started,2);assert.equal(maxActive,2);
  release();await running;assert.equal(started,3);assert.equal(maxActive,2);
});

test('运行中降低并发时，已发出的请求完成后才释放新请求',async()=>{
  const releases=[],starts=[];
  const gate=createVendorPacer({concurrency:3,minGap:0});
  const fetcher=gate.wrap(async address=>{
    starts.push(address);
    await new Promise(resolve=>releases.push(resolve));
    return reply({success:true});
  });
  const jobs=Array.from({length:4},(_,i)=>fetcher(url+'?'+i));
  await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(starts.length,3);
  gate.setConcurrency(1);assert.equal(gate.concurrency(),1);
  releases[0]();releases[1]();await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(starts.length,3);
  releases[2]();await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(starts.length,4);
  releases[3]();await Promise.all(jobs);
  assert.throws(()=>gate.setConcurrency(0),/1 至 20/);
  assert.throws(()=>gate.setConcurrency(21),/1 至 20/);
  assert.equal(gate.concurrency(),1);
});

test('运行中提高并发时，只释放到新的上限',async()=>{
  const releases=[],starts=[];
  const gate=createVendorPacer({concurrency:1,minGap:0});
  const fetcher=gate.wrap(async address=>{
    starts.push(address);
    await new Promise(resolve=>releases.push(resolve));
    return reply({success:true});
  });
  const jobs=Array.from({length:3},(_,i)=>fetcher(url+'?'+i));
  await new Promise(resolve=>setTimeout(resolve,20));assert.equal(starts.length,1);
  gate.setConcurrency(2);
  await new Promise(resolve=>setTimeout(resolve,20));assert.equal(starts.length,2);
  releases[0]();await new Promise(resolve=>setTimeout(resolve,20));assert.equal(starts.length,3);
  releases[1]();releases[2]();await Promise.all(jobs);
});

test('已发送的请求取消后，仍占用并发位置直到请求真正结束',async()=>{
  let release,started=0,firstReady;
  const hold=new Promise(resolve=>{release=resolve;}),ready=new Promise(resolve=>{firstReady=resolve;});
  const gate=createVendorPacer({concurrency:1,minGap:0}),controller=new AbortController();
  const fetcher=gate.wrap(async()=>{started++;if(started===1){firstReady();await hold;}return reply({success:true});});
  const first=fetcher(url+'?first',{signal:controller.signal});await ready;controller.abort();
  const second=fetcher(url+'?second');await new Promise(resolve=>setTimeout(resolve,20));
  assert.equal(started,1);release();await Promise.all([first,second]);assert.equal(started,2);
});

test('并发请求遇到限频后不发送排队中的写入',async()=>{
  let release,started=0,ready;
  const hold=new Promise(resolve=>{release=resolve;}),both=new Promise(resolve=>{ready=resolve;});
  const gate=createVendorPacer({concurrency:2,minGap:0});
  const fetcher=gate.wrap(async address=>{started++;if(started===2)ready();await both;
    if(address.endsWith('first'))return reply({success:false,message:'请求过于频繁'});
    await hold;return reply({success:true});});
  const first=fetcher(url+'?first'),second=fetcher(url+'?second'),third=fetcher(url+'?third');
  await assert.rejects(first,error=>error.rateLimited===true&&error.beforeRequest===false);
  await assert.rejects(third,error=>error.rateLimited===true&&error.beforeRequest===true);
  assert.equal(started,2);release();await second;
});

test('只读请求遇到平台限频，冷却后继续同一请求',async()=>{
  let clock=1000,calls=0;const waits=[];
  const gate=createVendorPacer({now:()=>clock,sleep:async ms=>{clock+=ms;}});
  const fetcher=gate.wrap(async()=>{
    calls++;return reply(calls===1?{success:false,message:'操作过于频繁'}:{success:true,data:{id:'same'}});
  },{retryReads:true,onCooldown:info=>waits.push(info)});
  const result=await fetcher('https://gyl.scm121.com/api/goods/goods/queryGoodsDetail',
    {method:'POST',body:'{"itemSpuId":"same"}'});
  assert.equal((await result.json()).data.id,'same');assert.equal(calls,2);
  assert.equal(waits.length,1);assert.equal(waits[0].waitMs,VENDOR_COOLDOWN_MS);
  assert.ok(clock>=1000+VENDOR_COOLDOWN_MS);
});

test('提交和更新请求遇到限频绝不自动重发',async()=>{
  let clock=1000,calls=0;
  const gate=createVendorPacer({now:()=>clock,sleep:async ms=>{clock+=ms;}});
  const fetcher=gate.wrap(async()=>{calls++;return reply({success:false,message:'操作过于频繁'});},{retryReads:true});
  await assert.rejects(fetcher('https://gyl.scm121.com/api/goods/goChannelGoodsDouyin/upsertPlatformData',
    {method:'POST',body:'{}'}),error=>error.code==='VENDOR_PAUSE'&&error.rateLimited===true);
  assert.equal(calls,1);
});

test('只读请求连续限频最多重试两次，不无限循环',async()=>{
  let clock=1000,calls=0;const waits=[];
  const gate=createVendorPacer({now:()=>clock,sleep:async ms=>{clock+=ms;}});
  const fetcher=gate.wrap(async()=>{calls++;return reply({success:false,message:'操作过于频繁'});},
    {retryReads:true,onCooldown:info=>waits.push(info.waitMs)});
  await assert.rejects(fetcher('https://gyl.scm121.com/api/company/shop/queryUserAuthShops'),{code:'VENDOR_PAUSE'});
  assert.equal(calls,3);assert.deepEqual(waits,[VENDOR_COOLDOWN_MS,2*VENDOR_COOLDOWN_MS]);
});

test('等待限频冷却时停止，不继续请求',async()=>{
  let clock=1000,calls=0,stop=false;const controller=new AbortController();
  const gate=createVendorPacer({now:()=>clock,sleep:async ms=>{clock+=ms;stop=true;
    controller.abort(new DOMException('network timeout','TimeoutError'));}});
  const fetcher=gate.wrap(async()=>{calls++;return reply({success:false,message:'操作过于频繁'});},
    {retryReads:true,isCancelled:()=>stop});
  await assert.rejects(fetcher('https://gyl.scm121.com/api/company/shop/queryUserAuthShops',
    {signal:controller.signal}),{code:'STOPPED'});
  assert.equal(calls,1);
});

test('等待冷却导致单次网络超时后，重试使用新的网络超时',async()=>{
  let clock=1000,calls=0;const controller=new AbortController();
  const gate=createVendorPacer({now:()=>clock,sleep:async ms=>{clock+=ms;if(!controller.signal.aborted)
    controller.abort(new DOMException('network timeout','TimeoutError'));}});
  const fetcher=gate.wrap(async(_url,options)=>{
    calls++;if(calls===2)assert.equal(options.signal.aborted,false);
    return reply(calls===1?{success:false,message:'操作过于频繁'}:{success:true});
  },{retryReads:true});
  assert.equal((await (await fetcher('https://gyl.scm121.com/api/company/shop/queryUserAuthShops',
    {signal:controller.signal})).json()).success,true);
  assert.equal(calls,2);
});
