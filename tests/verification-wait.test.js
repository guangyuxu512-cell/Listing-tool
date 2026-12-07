import test from 'node:test';
import assert from 'node:assert/strict';
import {waitForVerifiedDetail} from '../src/verification-wait.js';

const body=JSON.stringify({itemSpuId:'abc-123',itemCoId:'456'});
function fixture({matching=true,success=true,status=200}={}){
  let listener,opens=0,closed=0;const notices=[],commands=[];
  const page={activate:async()=>commands.push('activate'),close:async()=>{closed++;},cdp:{
    onEvent:fn=>{listener=fn;return ()=>{listener=null;};},close:()=>{},
    send:async(method,params)=>{
      commands.push(method);
      if(method==='Page.navigate')setTimeout(()=>{
        const payload=matching?body:JSON.stringify({itemSpuId:'other',itemCoId:'456'});
        const url='https://gyl.scm121.com/api/goods/goods/queryGoodsDetail';
        listener?.({method:'Network.requestWillBeSent',params:{requestId:'1',request:{method:'POST',url,postData:payload}}});
        listener?.({method:'Network.responseReceived',params:{requestId:'1',response:{status,url}}});
        listener?.({method:'Network.loadingFinished',params:{requestId:'1'}});
      },0);
      if(method==='Network.getResponseBody')return {body:JSON.stringify({success,data:success?{skuCount:1}:null})};
      return {};
    }
  }};
  const session={openVerificationPage:async()=>{opens++;return page;},onVerification:state=>notices.push(state),verificationTimeoutMs:60};
  return {session,commands,notices,stats:()=>({opens,closed})};
}

test('同窗口登录验证结果待确认时，不打开详情验证页',async()=>{
  const f=fixture();f.session.canAutomateVerification=async()=>false;
  await assert.rejects(waitForVerifiedDetail(f.session,body),error=>error.code==='10209998'&&error.beforeRequest===true);
  assert.deepEqual(f.stats(),{opens:0,closed:0});assert.deepEqual(f.commands,[]);
});

test('返回平台验证页成功读取的同一商品详情',async()=>{
  const f=fixture();
  const response=await waitForVerifiedDetail(f.session,body);
  assert.deepEqual(response,{status:200,body:JSON.stringify({success:true,data:{skuCount:1}})});
  assert.deepEqual(f.stats(),{opens:1,closed:1});
  assert.deepEqual(f.notices,['waiting']);
  assert.ok(f.commands.includes('Page.navigate'));assert.ok(f.commands.includes('Network.getResponseBody'));
});

test('其他商品或未成功的响应不能当成验证成功',async()=>{
  for(const option of [{matching:false},{success:false},{status:403}]){
    const f=fixture(option);
    await assert.rejects(waitForVerifiedDetail(f.session,body),error=>error.code==='10209998' && /超时/.test(error.message));
    assert.deepEqual(f.stats(),{opens:1,closed:0});assert.deepEqual(f.notices,['waiting']);
  }
});

test('用户停止时不打开验证页面',async()=>{
  const f=fixture();f.session.isCancelled=()=>true;
  await assert.rejects(waitForVerifiedDetail(f.session,body),error=>error.code==='STOPPED');
  assert.deepEqual(f.stats(),{opens:0,closed:0});
});

test('等待验证时停止任务，保留验证页且不继续',async()=>{
  const f=fixture({matching:false});let stop=false;
  f.session.verificationTimeoutMs=2000;f.session.isCancelled=()=>stop;
  setTimeout(()=>{stop=true;},10);
  await assert.rejects(waitForVerifiedDetail(f.session,body),error=>error.code==='STOPPED');
  assert.deepEqual(f.stats(),{opens:1,closed:0});
});

test('自动拖动后只用同一商品的成功响应继续，不重复验证',async()=>{
  let listener,attempts=0,reloads=0,closed=0,alerts=0;
  const url='https://gyl.scm121.com/api/goods/goods/queryGoodsDetail';
  const page={targetId:'a'.repeat(32),activate:async()=>{},close:async()=>{closed++;},cdp:{
    onEvent:fn=>{listener=fn;return ()=>{};},close:()=>{},
    evaluate:async expression=>expression.includes('b.click()')?'old-image':true,
    send:async(method)=>{
      if(method==='Page.reload')reloads++;
      if(method==='Network.getResponseBody')return {body:JSON.stringify({success:true,data:{skuCount:2}})};
      return {};
    }
  }};
  const session={openVerificationPage:async()=>page,onVerification:()=>{},verificationTimeoutMs:2000,
    onVerificationFailure:()=>{alerts++;},runSliderAttempt:async()=>{
      attempts++;
      listener({method:'Network.requestWillBeSent',params:{requestId:'matched',request:{method:'POST',url,postData:body}}});
      listener({method:'Network.responseReceived',params:{requestId:'matched',response:{status:200,url}}});
      listener({method:'Network.loadingFinished',params:{requestId:'matched'}});
      return {attempted:true};
    }};
  const result=await waitForVerifiedDetail(session,body);
  assert.equal(JSON.parse(result.body).data.skuCount,2);
  assert.deepEqual({attempts,reloads,closed,alerts},{attempts:1,reloads:0,closed:1,alerts:0});
});

test('平台验证通过但没有自动重发时，重新读取原商品成功才关闭页面',async()=>{
  let listener,attempts=0,reloads=0,closed=0,alerts=0,checks=0;
  const page={targetId:'c'.repeat(32),activate:async()=>{},close:async()=>{closed++;},cdp:{
    onEvent:fn=>{listener=fn;return ()=>{};},close:()=>{},
    evaluate:async expression=>expression.includes('b.click()')?'old-image':true,
    send:async(method)=>{
      if(method==='Page.reload')reloads++;
      if(method==='Network.getResponseBody')return {body:JSON.stringify({Result:{VerifyResult:true}})};
      return {};
    }
  }};
  const session={openVerificationPage:async()=>page,onVerification:()=>{},verificationTimeoutMs:2000,verificationSleep:async()=>{},
    onVerificationFailure:()=>{alerts++;},runSliderAttempt:async()=>{
      const id='provider'+(++attempts),url='https://test-verify.captcha.example/';
      listener({method:'Network.requestWillBeSent',params:{requestId:id,timestamp:101,request:{method:'POST',url}}});
      listener({method:'Network.responseReceived',params:{requestId:id,response:{status:200,url}}});
      listener({method:'Network.loadingFinished',params:{requestId:id}});
      return {attempted:true,movement:{releaseCompleted:true,releaseTimestamp:100}};
    }};
  const result=await waitForVerifiedDetail(session,body,{retryOriginal:async current=>{
    assert.equal(current,page);assert.equal(closed,0);checks++;
    return {status:200,body:JSON.stringify({success:true,data:{skuCount:3}})};
  }});
  assert.equal(JSON.parse(result.body).data.skuCount,3);
  assert.deepEqual({attempts,reloads,closed,alerts,checks},{attempts:1,reloads:1,closed:1,alerts:0,checks:1});
});

test('验证后重新读取仍失败时保留页面，不当成成功',async()=>{
  let listener,closed=0,checks=0,alerts=0;
  const page={targetId:'d'.repeat(32),activate:async()=>{},close:async()=>{closed++;},cdp:{
    onEvent:fn=>{listener=fn;return ()=>{};},close:()=>{},
    evaluate:async expression=>expression.includes('b.click()')?'old-image':true,
    send:async method=>method==='Network.getResponseBody'?{body:JSON.stringify({Result:{VerifyResult:true}})}:{}
  }};
  const session={openVerificationPage:async()=>page,onVerification:()=>{},verificationTimeoutMs:2000,verificationSleep:async()=>{},
    onVerificationFailure:()=>{alerts++;},runSliderAttempt:async()=>{
      const url='https://test-verify.captcha.example/';
      listener({method:'Network.requestWillBeSent',params:{requestId:'v',timestamp:101,request:{method:'POST',url}}});
      listener({method:'Network.responseReceived',params:{requestId:'v',response:{status:200,url}}});
      listener({method:'Network.loadingFinished',params:{requestId:'v'}});return {attempted:true,movement:{releaseCompleted:true,releaseTimestamp:100}};
    }};
  await assert.rejects(waitForVerifiedDetail(session,body,{retryOriginal:async()=>{
    checks++;return {status:200,body:JSON.stringify({success:false,code:'1020200'})};
  }}),error=>error.code==='10209998');
  assert.deepEqual({closed,checks,alerts},{closed:0,checks:1,alerts:1});
});

test('无验证回执时只读核对同一商品，未确认则保留页面',async()=>{
  for(const success of [true,false]){
    let attempts=0,reloads=0,closed=0,checks=0;const alerts=[];
    const page={targetId:'f'.repeat(32),activate:async()=>{},close:async()=>{closed++;},cdp:{
      onEvent:()=>()=>{},close:()=>{},
      evaluate:async expression=>expression.includes('b.click()')?'old-image':true,
      send:async method=>{if(method==='Page.reload')reloads++;return {};}
    }};
    const session={openVerificationPage:async()=>page,onVerification:()=>{},verificationTimeoutMs:2000,
      verificationSleep:async()=>{},onVerificationFailure:reason=>alerts.push(reason),
      runSliderAttempt:async()=>{attempts++;return {attempted:true};}};
    const work=waitForVerifiedDetail(session,body,{retryOriginal:async current=>{
      assert.equal(current,page);checks++;
      return {status:200,body:JSON.stringify(success?{success:true,data:{skuCount:4}}:{success:false,code:'1020200'})};
    }});
    if(success)assert.equal(JSON.parse((await work).body).data.skuCount,4);
    else await assert.rejects(work,error=>error.code==='10209998'&&/无法确认/.test(error.message));
    assert.deepEqual({attempts,reloads,closed,checks,alerts},
      {attempts:1,reloads:0,closed:success?1:0,checks:1,alerts:success?[]:['unconfirmed']});
  }
});

test('商品详情旧验证失败回执晚到，不重复拖动',async()=>{
  let listener,attempts=0,checks=0,reloads=0;const alerts=[],url='https://test-verify.captcha.example/';
  const page={targetId:'f'.repeat(32),activate:async()=>{},close:async()=>{},cdp:{
    onEvent:fn=>{listener=fn;return ()=>{};},close:()=>{},
    evaluate:async expression=>{if(expression.includes('b.click()')){
      listener({method:'Network.requestWillBeSent',params:{requestId:'old',timestamp:99,request:{method:'POST',url}}});
      return 'old-image';}return true;},
    send:async method=>{if(method==='Page.reload')reloads++;
      return method==='Network.getResponseBody'?{body:JSON.stringify({Result:{VerifyResult:false}})}:{};}
  }};
  const session={openVerificationPage:async()=>page,onVerification:()=>{},verificationTimeoutMs:2000,
    verificationSleep:async()=>{},onVerificationFailure:reason=>alerts.push(reason),
    runSliderAttempt:async()=>{attempts++;
      listener({method:'Network.responseReceived',params:{requestId:'old',response:{status:200,url}}});
      listener({method:'Network.loadingFinished',params:{requestId:'old'}});return {attempted:true,movement:{releaseCompleted:true,releaseTimestamp:100}};}};
  await assert.rejects(waitForVerifiedDetail(session,body,{retryOriginal:async()=>{
    checks++;return {status:200,body:JSON.stringify({success:false,code:'1020200'})};
  }}),error=>error.code==='10209998'&&/无法确认/.test(error.message));
  assert.deepEqual({attempts,checks,reloads,alerts},{attempts:1,checks:1,reloads:0,alerts:['unconfirmed']});
});

test('自动验证组件异常及时结束并保留页面，不再空等三分钟',async()=>{
  let closed=0;const alerts=[];
  const page={targetId:'e'.repeat(32),activate:async()=>{},close:async()=>{closed++;},cdp:{
    onEvent:()=>()=>{},close:()=>{},evaluate:async()=>{throw Error('CDP error');},send:async()=>({})
  }};
  const session={openVerificationPage:async()=>page,onVerification:()=>{},verificationTimeoutMs:2000,
    onVerificationFailure:reason=>alerts.push(reason),runSliderAttempt:async()=>({attempted:true})};
  await assert.rejects(waitForVerifiedDetail(session,body),error=>error.code==='10209998'&&/自动验证过程异常/.test(error.message));
  assert.equal(closed,0);assert.deepEqual(alerts,['unconfirmed']);
});

test('三次拖动失败后刷新，以实际商品请求结果决定是否通知',async()=>{
  for(const afterReload of ['success','blocked']){
    let listener,attempts=0,reloads=0,alerts=0;
    const detailUrl='https://gyl.scm121.com/api/goods/goods/queryGoodsDetail';
    const page={targetId:'b'.repeat(32),activate:async()=>{},close:async()=>{},cdp:{
      onEvent:fn=>{listener=fn;return ()=>{};},close:()=>{},
      evaluate:async expression=>expression.includes('b.click()')?'old-image':true,
      send:async(method,params={})=>{
        if(method==='Page.reload'){
          reloads++;
          listener({method:'Network.requestWillBeSent',params:{requestId:'detail',request:{method:'POST',url:detailUrl,postData:body}}});
          listener({method:'Network.responseReceived',params:{requestId:'detail',response:{status:200,url:detailUrl}}});
          listener({method:'Network.loadingFinished',params:{requestId:'detail'}});
        }
        if(method==='Network.getResponseBody')return {body:JSON.stringify(params.requestId==='detail'?
          (afterReload==='success'?{success:true,data:{skuCount:1}}:{success:false,code:'10209998'}):
          {Result:{VerifyResult:false}})};
        return {};
      }
    }};
    const session={openVerificationPage:async()=>page,onVerification:()=>{},verificationTimeoutMs:2000,verificationSleep:async()=>{},
      onVerificationFailure:()=>{alerts++;},runSliderAttempt:async()=>{
        const id='verify'+(++attempts),url='https://test-verify.captcha.example/';
        listener({method:'Network.requestWillBeSent',params:{requestId:id,timestamp:101,request:{method:'POST',url}}});
        listener({method:'Network.responseReceived',params:{requestId:id,response:{status:200,url}}});
        listener({method:'Network.loadingFinished',params:{requestId:id}});
        return {attempted:true,movement:{releaseCompleted:true,releaseTimestamp:100}};
      }};
    if(afterReload==='success')assert.equal(JSON.parse((await waitForVerifiedDetail(session,body)).body).data.skuCount,1);
    else await assert.rejects(waitForVerifiedDetail(session,body),error=>error.code==='10209998'&&/仍被聚水潭拦截/.test(error.message));
    assert.deepEqual({attempts,reloads,alerts},{attempts:3,reloads:1,alerts:afterReload==='blocked'?1:0});
  }
});
