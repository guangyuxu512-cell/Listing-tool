import test from 'node:test';
import assert from 'node:assert/strict';
import {autoVerificationFlow} from '../src/verification-auto.js';

function fixture({verdicts=[false,false,false],reloadResult='blocked'}={}){
  let done=false,stopped=false,attempts=0,reloads=0,alerts=0,risk=0,current={version:0,passed:null};
  const options={isDone:()=>done,isStopped:()=>stopped,hasChallenge:async()=>true,
    refresh:async()=>true,runAttempt:async()=>{current={version:current.version+1,passed:verdicts[attempts++]};},
    verdict:()=>current,risks:()=>risk,reload:async()=>{reloads++;if(reloadResult==='success')done=true;else if(reloadResult==='blocked')risk++;},
    onBlocked:async()=>{alerts++;},sleep:async()=>{}};
  return {options,stop:()=>{stopped=true},stats:()=>({attempts,reloads,alerts})};
}

test('验证明确通过后核对原商品，只尝试一次',async()=>{
  const f=fixture({verdicts:[true],reloadResult:'success'});
  await autoVerificationFlow(f.options);
  assert.deepEqual(f.stats(),{attempts:1,reloads:1,alerts:0});
});

test('三次未通过后刷新，如果商品请求成功不通知',async()=>{
  const f=fixture({reloadResult:'success'});
  await autoVerificationFlow(f.options);
  assert.deepEqual(f.stats(),{attempts:3,reloads:1,alerts:0});
});

test('三次未通过刷新后仍被拦截才通知一次',async()=>{
  const f=fixture();await autoVerificationFlow(f.options);
  assert.deepEqual(f.stats(),{attempts:3,reloads:1,alerts:1});
});

test('滑块已通过但详情仍被拦截时不重复拖动',async()=>{
  const f=fixture({verdicts:[true],reloadResult:'blocked'});
  await autoVerificationFlow(f.options);
  assert.deepEqual(f.stats(),{attempts:1,reloads:1,alerts:1});
});

test('滑块通过但页面未自动请求时，刷新后主动核对原商品',async()=>{
  const f=fixture({verdicts:[true],reloadResult:'none'});let confirmed=false,checks=0,unconfirmed=0;
  const baseDone=f.options.isDone;
  f.options.isDone=()=>confirmed||baseDone();
  f.options.recheckOriginal=async()=>{checks++;confirmed=true;};
  f.options.onUnconfirmed=async()=>{unconfirmed++;};
  await autoVerificationFlow(f.options);
  assert.deepEqual(f.stats(),{attempts:1,reloads:1,alerts:0});
  assert.equal(checks,1);assert.equal(unconfirmed,0);
});

test('拖动后滑块消失但无回执时只读核对原商品，不盲目重复拖动',async()=>{
  const f=fixture({verdicts:[false],reloadResult:'none'});let confirmed=false,checks=0,visible=true;
  const baseDone=f.options.isDone;
  f.options.isDone=()=>confirmed||baseDone();
  f.options.runAttempt=async()=>{visible=false;};
  f.options.hasChallenge=async()=>visible;
  f.options.recheckOriginal=async()=>{checks++;confirmed=true;};
  await autoVerificationFlow(f.options);
  assert.equal(checks,1);assert.equal(f.stats().reloads,0);assert.equal(f.stats().alerts,0);
});

test('没有同次回执时只读复核，仍未确认则暂停且不再拖动',async()=>{
  const f=fixture();let attempts=0,checks=0,unconfirmed=0;
  f.options.runAttempt=async()=>{attempts++;return {attempted:true};};
  f.options.recheckOriginal=async()=>{checks++;};
  f.options.onUnconfirmed=async()=>{unconfirmed++;};
  await autoVerificationFlow(f.options);
  assert.deepEqual({attempts,checks,unconfirmed,reloads:f.stats().reloads,alerts:f.stats().alerts},
    {attempts:1,checks:1,unconfirmed:1,reloads:0,alerts:0});
});

test('失败回执后的等待期间出现冲突，不再拖动并只读核对',async()=>{
  const f=fixture();let current={version:0,passed:null},attempts=0,checks=0,unconfirmed=0,waits=0;
  f.options.verdict=()=>current;
  f.options.runAttempt=async()=>{attempts++;current={version:1,passed:false};return {attempted:true};};
  f.options.sleep=async()=>{if(++waits===2)current={version:2,passed:null};};
  f.options.recheckOriginal=async()=>{checks++;};
  f.options.onUnconfirmed=async()=>{unconfirmed++;};
  await autoVerificationFlow(f.options);
  assert.deepEqual({attempts,checks,unconfirmed,reloads:f.stats().reloads},
    {attempts:1,checks:1,unconfirmed:1,reloads:0});
});

test('没有回执但原商品读取成功时继续，无需刷新或再次拖动',async()=>{
  const f=fixture();let attempts=0,checks=0,confirmed=false,unconfirmed=0;
  f.options.isDone=()=>confirmed;
  f.options.runAttempt=async()=>{attempts++;return {attempted:true};};
  f.options.recheckOriginal=async()=>{checks++;confirmed=true;};
  f.options.onUnconfirmed=async()=>{unconfirmed++;};
  await autoVerificationFlow(f.options);
  assert.deepEqual({attempts,checks,unconfirmed,reloads:f.stats().reloads},
    {attempts:1,checks:1,unconfirmed:0,reloads:0});
});

test('组件异常或未执行时只读复核一次，不重复拖动',async()=>{
  for(const mode of ['exception','not-attempted']){
    const f=fixture();let attempts=0,checks=0,unconfirmed=0;
    f.options.runAttempt=async()=>{attempts++;if(mode==='exception')throw Error('component failure');return {attempted:false};};
    f.options.recheckOriginal=async()=>{checks++;throw Error('read failure');};
    f.options.onUnconfirmed=async()=>{unconfirmed++;};
    await autoVerificationFlow(f.options);
    assert.deepEqual({attempts,checks,unconfirmed,reloads:f.stats().reloads,alerts:f.stats().alerts},
      {attempts:1,checks:1,unconfirmed:1,reloads:0,alerts:0},mode);
  }
});

test('刷新滑块失败时只读复核并暂停，不发起拖动',async()=>{
  const f=fixture();let checks=0,unconfirmed=0,refreshes=0;
  f.options.refresh=async()=>{refreshes++;return false;};
  f.options.recheckOriginal=async()=>{checks++;};
  f.options.onUnconfirmed=async()=>{unconfirmed++;};
  await autoVerificationFlow(f.options);
  assert.deepEqual({refreshes,checks,unconfirmed,...f.stats()},
    {refreshes:1,checks:1,unconfirmed:1,attempts:0,reloads:0,alerts:0});
});

test('只读复核期间停止任务不触发未确认通知',async()=>{
  const f=fixture();let attempts=0,unconfirmed=0;
  f.options.runAttempt=async()=>{attempts++;return {attempted:true};};
  f.options.recheckOriginal=async()=>{f.stop();};
  f.options.onUnconfirmed=async()=>{unconfirmed++;};
  await autoVerificationFlow(f.options);
  assert.deepEqual({attempts,unconfirmed,reloads:f.stats().reloads},
    {attempts:1,unconfirmed:0,reloads:0});
});

test('窗口任务互不影响且取消不触发通知',async()=>{
  const a=fixture(),b=fixture({verdicts:[true],reloadResult:'success'}),c=fixture();c.stop();
  await Promise.all([autoVerificationFlow(a.options),autoVerificationFlow(b.options),autoVerificationFlow(c.options)]);
  assert.deepEqual(a.stats(),{attempts:3,reloads:1,alerts:1});
  assert.deepEqual(b.stats(),{attempts:1,reloads:1,alerts:0});
  assert.deepEqual(c.stats(),{attempts:0,reloads:0,alerts:0});
});
