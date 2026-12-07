import test from 'node:test';
import assert from 'node:assert/strict';
import {trackCaptchaAttemptVerdict} from '../src/captcha-verdict.js';
import {verifyLoginChallenge} from '../src/login-verification.js';

const url='https://test-verify.captcha.example/verify';
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const start=(tracker,id,timestamp=101)=>tracker.observe({method:'Network.requestWillBeSent',params:{requestId:id,timestamp,request:{url}}});
const response=(tracker,id)=>tracker.observe({method:'Network.responseReceived',params:{requestId:id,response:{url,status:200}}});
const finish=(tracker,id)=>tracker.observe({method:'Network.loadingFinished',params:{requestId:id}});
const payload=passed=>JSON.stringify({Result:{VerifyResult:passed}});

test('拖动前发出的旧验证请求晚到，不当作本次结果',async()=>{
  const tracker=trackCaptchaAttemptVerdict({send:async()=>({body:payload(false)})});
  start(tracker,'old');const version=tracker.beginAttempt();tracker.setReleaseBoundary(100);response(tracker,'old');finish(tracker,'old');await tick();
  assert.equal(tracker.verdict().version,version);assert.equal(tracker.verdict().passed,null);
});

test('旧请求读取响应体较慢时，下一次验证不接收旧结果',async()=>{
  let resolve;const delayed=new Promise(r=>{resolve=r;});
  const tracker=trackCaptchaAttemptVerdict({send:()=>delayed});tracker.beginAttempt();
  start(tracker,'old');response(tracker,'old');finish(tracker,'old');const version=tracker.beginAttempt();tracker.setReleaseBoundary(100);
  resolve({body:payload(false)});await tick();assert.equal(tracker.verdict().version,version);
});

test('新旧请求交错时仅接收本次完整请求，支持 base64 响应',async()=>{
  const tracker=trackCaptchaAttemptVerdict({send:async(_method,{requestId})=>({
    body:Buffer.from(payload(requestId==='new')).toString('base64'),base64Encoded:true})});
  start(tracker,'old');const version=tracker.beginAttempt();start(tracker,'new');tracker.setReleaseBoundary(100);
  response(tracker,'old');finish(tracker,'old');response(tracker,'new');finish(tracker,'new');await tick();
  assert.deepEqual(tracker.verdict(),{version:version+1,passed:true});assert.equal(tracker.hasPending(),false);
});

test('旧请求重定向和非验证响应不会变成本次结论',async()=>{
  const tracker=trackCaptchaAttemptVerdict({send:async()=>({body:payload(false)})});
  start(tracker,'redirect');const version=tracker.beginAttempt();tracker.setReleaseBoundary(100);
  start(tracker,'redirect');response(tracker,'redirect');finish(tracker,'redirect');
  tracker.observe({method:'Network.requestWillBeSent',params:{requestId:'other',request:{url:'https://example.test/'}}});
  tracker.observe({method:'Network.responseReceived',params:{requestId:'other',response:{url:'https://example.test/',status:200}}});
  finish(tracker,'other');await tick();assert.equal(tracker.verdict().version,version);
});

test('缺少请求起点的验证响应和完整失败并存时保持未确认',async()=>{
  const tracker=trackCaptchaAttemptVerdict({send:async()=>({body:payload(false)})});
  tracker.beginAttempt();tracker.setReleaseBoundary(100);start(tracker,'complete');
  response(tracker,'complete');finish(tracker,'complete');await tick();assert.equal(tracker.verdict().passed,false);
  response(tracker,'missing');finish(tracker,'missing');await tick();assert.equal(tracker.verdict().passed,null);
});

test('本次验证码请求跨主机跳转与完整失败并存时保持未确认',async()=>{
  const tracker=trackCaptchaAttemptVerdict({send:async()=>({body:payload(false)})});
  tracker.beginAttempt();tracker.setReleaseBoundary(100);start(tracker,'complete');start(tracker,'redirect');
  tracker.observe({method:'Network.requestWillBeSent',params:{requestId:'redirect',timestamp:102,request:{url:'https://other.example/'}}});
  tracker.observe({method:'Network.responseReceived',params:{requestId:'redirect',response:{url:'https://other.example/',status:200}}});
  finish(tracker,'redirect');response(tracker,'complete');finish(tracker,'complete');await tick();
  assert.equal(tracker.verdict().passed,null);assert.equal(tracker.hasPending(),false);
});

test('重定向到验证码主机时身份不明，不能冲掉其他结果',async()=>{
  const tracker=trackCaptchaAttemptVerdict({send:async()=>({body:payload(false)})});
  tracker.beginAttempt();tracker.setReleaseBoundary(100);start(tracker,'complete');
  tracker.observe({method:'Network.requestWillBeSent',params:{requestId:'redirect',timestamp:101,request:{url:'https://other.example/'}}});
  start(tracker,'redirect',102);response(tracker,'redirect');finish(tracker,'redirect');
  response(tracker,'complete');finish(tracker,'complete');await tick();assert.equal(tracker.verdict().passed,null);
});

test('本次多个验证回执冲突时保持未确认',async()=>{
  const tracker=trackCaptchaAttemptVerdict({send:async(_method,{requestId})=>({body:payload(requestId==='one')})});
  tracker.beginAttempt();start(tracker,'one');start(tracker,'two');tracker.setReleaseBoundary(100);assert.equal(tracker.hasPending(),true);
  response(tracker,'one');finish(tracker,'one');response(tracker,'two');finish(tracker,'two');await tick();
  assert.equal(tracker.hasPending(),false);assert.equal(tracker.verdict().passed,null);
});

test('两个窗口的请求和结果独立，不会相互覆盖',async()=>{
  const one=trackCaptchaAttemptVerdict({send:async()=>({body:payload(true)})});
  const two=trackCaptchaAttemptVerdict({send:async()=>({body:payload(false)})});
  one.beginAttempt();two.beginAttempt();one.setReleaseBoundary(100);two.setReleaseBoundary(100);
  start(one,'same');start(two,'same');response(one,'same');response(two,'same');finish(two,'same');finish(one,'same');await tick();
  assert.equal(one.verdict().passed,true);assert.equal(two.verdict().passed,false);
});

test('真实登录流程中旧失败晚到不触发再次拖动',async()=>{
  let listener,attempts=0;
  const cdp={onEvent:fn=>{listener=fn;return ()=>{};},send:async method=>method==='Network.getResponseBody'?{body:payload(false)}:{}};
  const result=await verifyLoginChallenge({cdp,visible:async()=>true,refresh:async()=>true,
    snapshot:async()=>({observed:true,visible:true,key:'same',renderReady:true}),sleep:async()=>tick(),
    runAttempt:async({beforeDispatch})=>{
      attempts++;listener({method:'Network.requestWillBeSent',params:{requestId:'old',timestamp:99,request:{url}}});
      await beforeDispatch();listener({method:'Network.responseReceived',params:{requestId:'old',response:{url,status:200}}});
      listener({method:'Network.loadingFinished',params:{requestId:'old'}});await tick();return {attempted:true,movement:{releaseCompleted:true,releaseTimestamp:100}};
    }});
  assert.equal(result.status,'unconfirmed');assert.equal(attempts,1);
});

test('真实登录流程只接收调用组件后发起的验证结果',async()=>{
  let listener,attempts=0;
  const cdp={onEvent:fn=>{listener=fn;return ()=>{};},send:async method=>method==='Network.getResponseBody'?{body:payload(true)}:{}};
  const result=await verifyLoginChallenge({cdp,visible:async()=>true,refresh:async()=>true,
    snapshot:async()=>({observed:true,visible:true,key:'same',renderReady:true}),sleep:async()=>tick(),
    runAttempt:async({beforeDispatch})=>{attempts++;await beforeDispatch();
      listener({method:'Network.requestWillBeSent',params:{requestId:'new',timestamp:101,request:{url}}});
      listener({method:'Network.responseReceived',params:{requestId:'new',response:{url,status:200}}});
      listener({method:'Network.loadingFinished',params:{requestId:'new'}});await tick();return {attempted:true,movement:{releaseCompleted:true,releaseTimestamp:100}};}});
  assert.equal(result.status,'passed');assert.equal(attempts,1);
});

test('worker 启动期间的旧请求即使事件晚到也按原始时间排除',async()=>{
  const tracker=trackCaptchaAttemptVerdict({send:async()=>({body:payload(false)})});
  const version=tracker.beginAttempt();start(tracker,'old',99);response(tracker,'old');finish(tracker,'old');await tick();
  assert.equal(tracker.setReleaseBoundary(100),true);assert.equal(tracker.verdict().version,version);
});

test('时间缺失、与松手同时或响应体不可读均为未确认',async()=>{
  for(const mode of ['missing','equal','body-failed']){
    const tracker=trackCaptchaAttemptVerdict({send:async()=>{if(mode==='body-failed')throw new Error('unavailable');return {body:payload(false)};}});
    const version=tracker.beginAttempt();start(tracker,'id',mode==='missing'?undefined:mode==='equal'?100:101);
    if(mode==='missing')tracker.observe({method:'Network.requestWillBeSent',params:{requestId:'missing-time',request:{url}}});
    const id=mode==='missing'?'missing-time':'id';response(tracker,id);finish(tracker,id);tracker.setReleaseBoundary(100);await tick();
    assert.ok(tracker.verdict().version>version,mode);assert.equal(tracker.verdict().passed,null,mode);
  }
});

test('松手时间不可用或动作未完整结束时不能认定验证结果',async()=>{
  for(const mode of ['missing-time','incomplete']){
    let listener;const cdp={onEvent:fn=>{listener=fn;return ()=>{};},send:async method=>method==='Network.getResponseBody'?{body:payload(false)}:{}};
    const result=await verifyLoginChallenge({cdp,visible:async()=>true,refresh:async()=>true,
      snapshot:async()=>({observed:true,visible:true,key:'same',renderReady:true}),sleep:async()=>tick(),
      runAttempt:async({beforeDispatch})=>{await beforeDispatch();
        listener({method:'Network.requestWillBeSent',params:{requestId:'new',timestamp:101,request:{url}}});
        listener({method:'Network.responseReceived',params:{requestId:'new',response:{url,status:200}}});
        listener({method:'Network.loadingFinished',params:{requestId:'new'}});await tick();
        return {attempted:true,movement:mode==='incomplete'?{releaseCompleted:false,releaseTimestamp:100}:{releaseCompleted:true}};}});
    assert.equal(result.status,'unconfirmed',mode);
  }
});
