import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectProducts} from '../src/preflight-run.js';
import {createVendorPacer,VENDOR_COOLDOWN_MS} from '../src/vendor-pacer.js';

test('默认逐件预检，结果按选品顺序返回',async()=>{
  let active=0,max=0;const finished=[];
  const reports=await inspectProducts(['a','b','c','d'],async id=>{
    active++;max=Math.max(max,active);
    await new Promise(resolve=>setTimeout(resolve,id==='a'?20:5));
    active--;return {id,issues:[]};
  },{onResult:(r,n)=>finished.push([r.id,n])});
  assert.equal(max,1);assert.deepEqual(reports.map(x=>x.id),['a','b','c','d']);
  assert.deepEqual(finished.map(x=>x[1]),[1,2,3,4]);
});

test('停止后等待已开始的检查结束，不再开始新商品',async()=>{
  let stop=false,active=0;const started=[];
  await assert.rejects(inspectProducts(['a','b','c','d','e'],async id=>{
    started.push(id);active++;
    if(id==='a')stop=true;
    await new Promise(resolve=>setTimeout(resolve,5));active--;
    return {id,issues:[]};
  },{cancelled:()=>stop}),/已停止/);
  assert.deepEqual(started,['a']);assert.equal(active,0);
});

test('任一预检遇到验证后等待在途请求并停止后续商品',async()=>{
  const started=[];let active=0;
  await assert.rejects(inspectProducts(['a','b','c','d','e'],async id=>{
    started.push(id);active++;
    try{await new Promise(resolve=>setTimeout(resolve,id==='a'?1:10));
      if(id==='a')throw Object.assign(new Error('需要安全验证'),{code:'10209998'});
      return {id,issues:[]};
    }finally{active--;}
  }),/需要安全验证/);
  assert.deepEqual(started,['a']);assert.equal(active,0);
});

test('128 件中第 12 件限频后等待并继续，不重做之前的商品',async()=>{
  let clock=0,limited=false;const calls=[],progress=[],waits=[];
  const gate=createVendorPacer({now:()=>clock,sleep:async ms=>{clock+=ms;}});
  const fetcher=gate.wrap(async(_url,options)=>{
    const id=JSON.parse(options.body).id;calls.push(id);
    const result=id===12&&!limited?(limited=true,{success:false,message:'操作过于频繁'}):{success:true,data:{id}};
    return {ok:true,status:200,clone:()=>({json:async()=>result}),json:async()=>result};
  },{retryReads:true,onCooldown:info=>waits.push(info.waitMs)});
  const ids=Array.from({length:128},(_,i)=>i+1);
  const result=await inspectProducts(ids,async id=>{
    const response=await fetcher('https://gyl.scm121.com/api/goods/goods/queryGoodsDetail',
      {method:'POST',body:JSON.stringify({id})});
    return {id:(await response.json()).data.id,issues:[]};
  },{onResult:(_row,completed)=>progress.push(completed)});
  assert.deepEqual(result.map(x=>x.id),ids);
  assert.equal(calls.length,129);assert.equal(calls.filter(x=>x===12).length,2);
  assert.equal(calls.filter(x=>x===11).length,1);assert.equal(progress.at(-1),128);
  assert.deepEqual(waits,[VENDOR_COOLDOWN_MS]);
});
