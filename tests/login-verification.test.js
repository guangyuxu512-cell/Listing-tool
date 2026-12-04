import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyLoginChallenge} from '../src/login-verification.js';

function fixture(verdicts){
  let attempts=0,version=0,passed=null,refreshed=0,removed=0;
  const tracker={observe(){},verdict:()=>({version,passed})};
  const options={cdp:{onEvent:()=>()=>removed++,send:async()=>{}},track:()=>tracker,
    visible:async()=>true,refresh:async()=>{refreshed++;return true;},sleep:async()=>{},
    runAttempt:async()=>{const next=verdicts[attempts++];if(next!==null){version++;passed=next;}}};
  return {options,stats:()=>({attempts,refreshed,removed})};
}

test('明确通过后不重复拖动或刷新',async()=>{
  const f=fixture([true]);assert.equal(await verifyLoginChallenge(f.options),'passed');
  assert.deepEqual(f.stats(),{attempts:1,refreshed:1,removed:1});
});

test('没有拿到验证结果时不误判失败或再次拖动',async()=>{
  const f=fixture([null]);assert.equal(await verifyLoginChallenge(f.options),'unconfirmed');
  assert.deepEqual(f.stats(),{attempts:1,refreshed:1,removed:1});
});

test('只有平台明确返回失败才重试，最多三次',async()=>{
  const f=fixture([false,false,false]);assert.equal(await verifyLoginChallenge(f.options),'blocked');
  assert.deepEqual(f.stats(),{attempts:3,refreshed:3,removed:1});
});

test('取消时不触发滑块操作',async()=>{
  const f=fixture([]);f.options.isStopped=()=>true;
  assert.equal(await verifyLoginChallenge(f.options),'stopped');
  assert.deepEqual(f.stats(),{attempts:0,refreshed:0,removed:1});
});
