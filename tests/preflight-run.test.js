import test from 'node:test';
import assert from 'node:assert/strict';
import {inspectProducts} from '../src/preflight-run.js';

test('预检最多三个同时进行，结果仍按选品顺序返回',async()=>{
  let active=0,max=0;const finished=[];
  const reports=await inspectProducts(['a','b','c','d'],async id=>{
    active++;max=Math.max(max,active);
    await new Promise(resolve=>setTimeout(resolve,id==='a'?20:5));
    active--;return {id,issues:[]};
  },{onResult:(r,n)=>finished.push([r.id,n])});
  assert.equal(max,3);assert.deepEqual(reports.map(x=>x.id),['a','b','c','d']);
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
  assert.deepEqual(started,['a','b','c']);assert.equal(active,0);
});
