import test from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import {loginChallengeSnapshot,shouldAttemptLoginChallenge,verifyLoginChallenge} from '../src/login-verification.js';

function fixture(verdicts){
  let attempts=0,version=0,passed=null,refreshed=0,removed=0;
  const tracker={observe(){},verdict:()=>({version,passed})};
  const options={cdp:{onEvent:()=>()=>removed++,send:async()=>{}},track:()=>tracker,
    visible:async()=>true,refresh:async()=>{refreshed++;return true;},sleep:async()=>{},
    snapshot:async()=>({observed:true,visible:true,key:'image-after-'+refreshed}),
    runAttempt:async()=>{const next=verdicts[attempts++];if(next!==null){version++;passed=next;}}};
  return {options,stats:()=>({attempts,refreshed,removed})};
}

test('明确通过后不重复拖动或刷新',async()=>{
  const f=fixture([true]);assert.deepEqual(await verifyLoginChallenge(f.options),{status:'passed',key:'image-after-1'});
  assert.deepEqual(f.stats(),{attempts:1,refreshed:1,removed:1});
});

test('未确认后的单次恢复使用当前验证图，不额外刷新',async()=>{
  const f=fixture([true]);f.options.refreshBeforeAttempt=false;
  f.options.snapshot=async()=>({observed:true,visible:true,key:'current',renderReady:true});
  assert.deepEqual(await verifyLoginChallenge(f.options),{status:'passed',key:'current'});
  assert.deepEqual(f.stats(),{attempts:1,refreshed:0,removed:1});
});

test('没有拿到验证结果时不误判失败或再次拖动',async()=>{
  const f=fixture([null]);assert.deepEqual(await verifyLoginChallenge(f.options),{status:'unconfirmed',key:'image-after-1'});
  assert.deepEqual(f.stats(),{attempts:1,refreshed:1,removed:1});
});

test('只有平台明确返回失败才重试，最多三次',async()=>{
  const f=fixture([false,false,false]);assert.deepEqual(await verifyLoginChallenge(f.options),{status:'blocked',key:'image-after-3'});
  assert.deepEqual(f.stats(),{attempts:3,refreshed:3,removed:1});
});

test('组件明确未拖动时保留原因，不等待不存在的平台结果',async()=>{
  const f=fixture([]);f.options.maxAttempts=1;
  f.options.runAttempt=async()=>({attempted:false,reason:'没有适合当前滑块的原始轨迹'});
  assert.deepEqual(await verifyLoginChallenge(f.options),
    {status:'not_attempted',key:'image-after-1',reason:'没有适合当前滑块的原始轨迹'});
});

test('滑块刷新失败只重试限定次数，不执行拖动',async()=>{
  const f=fixture([]);let refreshes=0;
  f.options.refresh=async()=>{refreshes++;return false;};
  assert.deepEqual(await verifyLoginChallenge(f.options),{status:'not_attempted',key:'',reason:'滑块刷新未完成'});
  assert.equal(refreshes,3);assert.equal(f.stats().attempts,0);
});

test('调用方限制为一次时，明确失败不会在本轮重复拖动',async()=>{
  const f=fixture([false,false]);f.options.maxAttempts=1;
  assert.deepEqual(await verifyLoginChallenge(f.options),{status:'blocked',key:'image-after-1'});
  assert.equal(f.stats().attempts,1);
});

test('刷新后的图片尚未稳定时等待，始终不就绪则不调用验证组件',async()=>{
  const f=fixture([true]);let probes=0;
  f.options.snapshot=async()=>({observed:true,visible:true,key:'image-after-1',renderReady:++probes>=3});
  assert.equal((await verifyLoginChallenge(f.options)).status,'passed');
  assert.equal(probes,3);assert.equal(f.stats().attempts,1);
  const blocked=fixture([]);blocked.options.maxAttempts=1;
  blocked.options.snapshot=async()=>({observed:true,visible:true,key:'hidden',renderReady:false});
  assert.deepEqual(await verifyLoginChallenge(blocked.options),
    {status:'not_attempted',key:'hidden',reason:'验证页面尚未显示'});
  assert.equal(blocked.stats().attempts,0);
  blocked.options.snapshot=async()=>({observed:true,visible:true,key:'hidden',pageHidden:true,renderReady:true});
  assert.equal((await verifyLoginChallenge(blocked.options)).status,'not_attempted');
  assert.equal(blocked.stats().attempts,0);
});

test('取消时不触发滑块操作',async()=>{
  const f=fixture([]);f.options.isStopped=()=>true;
  assert.deepEqual(await verifyLoginChallenge(f.options),{status:'stopped',key:''});
  assert.deepEqual(f.stats(),{attempts:0,refreshed:0,removed:1});
});

test('只保存滑块指纹，区分新图片，页面无法观察时不误认弹窗消失',async()=>{
  const dom=new JSDOM('<div id="aliyunCaptcha-window-popup"><img id="aliyunCaptcha-img" src="https://example.test/secret-1"><img id="aliyunCaptcha-puzzle" src="https://example.test/piece"><div id="aliyunCaptcha-sliding-slider"></div></div>',
    {url:'https://account.scm121.com/user/login',runScripts:'outside-only'});
  const p=dom.window.document.querySelector('#aliyunCaptcha-window-popup');
  p.getBoundingClientRect=()=>({width:100,height:100});
  const cdp={evaluate:async expression=>dom.window.eval(expression)};
  const first=await loginChallengeSnapshot(cdp,{origin:'https://account.scm121.com'});
  assert.equal(first.observed,true);assert.equal(first.visible,true);assert.match(first.key,/^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(first).includes('secret-1'),false);
  dom.window.document.querySelector('#aliyunCaptcha-img').src='https://example.test/secret-2';
  assert.notEqual((await loginChallengeSnapshot(cdp,{origin:'https://account.scm121.com'})).key,first.key);
  const message=dom.window.document.createElement('span');message.id='aliyunCaptcha-sliding-text';
  message.textContent='验证超时，请关闭后重试';p.appendChild(message);
  assert.equal((await loginChallengeSnapshot(cdp,{origin:'https://account.scm121.com'})).expired,true);
  assert.deepEqual(await loginChallengeSnapshot(cdp,{origin:'https://gyl.scm121.com'}),{observed:false,visible:false,key:''});
  p.style.display='none';
  assert.deepEqual(await loginChallengeSnapshot(cdp,{origin:'https://account.scm121.com'}),{observed:true,visible:false,key:''});
  dom.window.close();
});

test('验证图须加载完成、祖先可见且有限动画结束后才标记就绪',async()=>{
  const dom=new JSDOM('<div id="parent"><div id="aliyunCaptcha-mask"></div><div id="aliyunCaptcha-window-popup">'+
    '<img id="aliyunCaptcha-img" src="https://example.test/a"><img id="aliyunCaptcha-puzzle" src="https://example.test/b">'+
    '<div id="aliyunCaptcha-sliding-body"><div id="aliyunCaptcha-sliding-slider"></div></div></div></div>',
    {url:'https://account.scm121.com/user/login',runScripts:'outside-only'});
  const w=dom.window,d=w.document,parent=d.querySelector('#parent'),handle=d.querySelector('#aliyunCaptcha-sliding-slider');
  for(const element of d.querySelectorAll('*'))element.getBoundingClientRect=()=>({width:100,height:100,x:0,y:0});
  for(const element of d.querySelectorAll('img')){
    Object.defineProperty(element,'complete',{value:true});Object.defineProperty(element,'naturalWidth',{value:100});
    element.getAnimations=()=>[];
  }
  d.elementFromPoint=()=>handle;
  const cdp={evaluate:async expression=>w.eval(expression)};
  assert.equal((await loginChallengeSnapshot(cdp,{origin:'https://account.scm121.com'})).renderReady,true);
  parent.style.opacity='0.01';assert.equal((await loginChallengeSnapshot(cdp,{origin:'https://account.scm121.com'})).renderReady,false);
  parent.style.opacity='1';d.querySelector('#aliyunCaptcha-img').getAnimations=()=>[{playState:'running',effect:{getComputedTiming:()=>({endTime:500})}}];
  assert.equal((await loginChallengeSnapshot(cdp,{origin:'https://account.scm121.com'})).renderReady,false);
  d.querySelector('#aliyunCaptcha-img').getAnimations=()=>[];
  const popup=d.querySelector('#aliyunCaptcha-window-popup');
  popup.getAnimations=()=>[{playState:'running',effect:{getComputedTiming:()=>({endTime:500})}}];
  assert.equal((await loginChallengeSnapshot(cdp,{origin:'https://account.scm121.com'})).renderReady,false);
  popup.getAnimations=()=>[{playState:'running',effect:{getComputedTiming:()=>({endTime:Infinity})}}];
  assert.equal((await loginChallengeSnapshot(cdp,{origin:'https://account.scm121.com'})).renderReady,true);
  dom.window.close();
});

test('同一道已通过或结果未知不重复拖动，确认为新一道才继续',()=>{
  const base={visible:true,key:'one',lastKey:'one',attempted:true,passed:true,hidden:false,rounds:1};
  assert.equal(shouldAttemptLoginChallenge(base),false);
  assert.equal(shouldAttemptLoginChallenge({...base,key:'two'}),true);
  assert.equal(shouldAttemptLoginChallenge({...base,hidden:true}),true);
  assert.equal(shouldAttemptLoginChallenge({...base,passed:false,key:'two'}),false);
  assert.equal(shouldAttemptLoginChallenge({...base,key:'two',rounds:3}),false);
  assert.equal(shouldAttemptLoginChallenge({...base,visible:false,key:'two'}),false);
});
