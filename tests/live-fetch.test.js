import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {identity,liveBrowserFetch} from '../src/live-fetch.js';
import {VendorApi} from '../src/vendor-api.js';

const token=(coId,uid,nonce='')=>'x.'+Buffer.from(JSON.stringify({coId,uid,nonce})).toString('base64url')+'.x';

function sessionFixture(){
  let currentToken=token('1','2','old'),calls=[];
  const session={account:identity(currentToken),env:{version:'test'},cdp:{
    send:async()=>({cookies:[{name:'DISTRYBUTION_TOKEN',value:currentToken}]}),
    evaluate:async expression=>vm.runInNewContext(expression,{
      location:{origin:'https://gyl.scm121.com'},localStorage:{getItem:()=> 'live-fingerprint'},window:{},
      AbortController,setTimeout,clearTimeout,
      fetch:async (url,options)=>{calls.push({url,options});return {status:200,text:async()=>JSON.stringify({success:true,data:{ok:true}})};}
    })
  }};
  return {session,calls,setToken:value=>{currentToken=value;}};
}

test('使用选中浏览器当前登录状态和同源 Cookie 发送请求',async()=>{
  const f=sessionFixture(),renewed=token('1','2','renewed');f.setToken(renewed);
  const response=await liveBrowserFetch(f.session,'https://gyl.scm121.com/api/goods/goods/queryGoodsDetail',
    {method:'POST',body:'{"itemSpuId":"1"}'});
  assert.deepEqual(await response.json(),{success:true,data:{ok:true}});
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].options.credentials,'include');
  assert.equal(f.calls[0].options.headers.Authorization,renewed);
  assert.equal(f.calls[0].options.headers.gwfp,'live-fingerprint');
});

test('账号切换或未知地址在发送前被阻止',async()=>{
  const f=sessionFixture();f.setToken(token('different','2'));
  await assert.rejects(liveBrowserFetch(f.session,'https://gyl.scm121.com/api/goods/goods/queryGoodsDetail',
    {method:'POST'}),error=>error.code==='AUTH' && error.beforeRequest);
  await assert.rejects(liveBrowserFetch(f.session,'https://example.test/api/goods/goods/queryGoodsDetail',
    {method:'POST'}),error=>error.code==='LIVE_CONTEXT' && error.beforeRequest);
  assert.equal(f.calls.length,0);
});

test('写入请求连接中断时保留结果待确认，避免自动重复提交',async()=>{
  const api=new VendorApi({token:'x',gwfp:'y'},async()=>{throw new Error('connection lost');});
  await assert.rejects(api.submit({}),error=>error.uncertain===true);
});

const detailUrl='https://gyl.scm121.com/api/goods/goods/queryGoodsDetail';
const detailBody=id=>JSON.stringify({itemSpuId:id,itemCoId:'456'});

function challengedDetailFixture(){
  const f=sessionFixture();
  let reads=0,opens=0,listener,onNavigate;
  const navigated=new Promise(resolve=>{onNavigate=resolve;});
  const notices=[];
  f.session.verificationTimeoutMs=1500;
  f.session.onVerification=state=>notices.push(state);
  f.session.cdp.evaluate=async()=>{
    reads++;
    return {status:200,body:JSON.stringify({success:false,code:'10209998'})};
  };
  f.session.openVerificationPage=async()=>{
    opens++;
    return {activate:async()=>{},close:async()=>{},cdp:{
      onEvent:fn=>{listener=fn;return ()=>{listener=null;};},close:()=>{},
      send:async method=>{
        if(method==='Page.navigate')onNavigate();
        if(method==='Network.getResponseBody')return {body:JSON.stringify({success:true,data:{skuCount:3}})};
        return {};
      }
    }};
  };
  return {...f,navigated,notices,stats:()=>({reads,opens}),
    confirm(body){
      listener({method:'Network.requestWillBeSent',params:{requestId:'1',request:{method:'POST',url:detailUrl,postData:body}}});
      listener({method:'Network.responseReceived',params:{requestId:'1',response:{status:200,url:detailUrl}}});
      listener({method:'Network.loadingFinished',params:{requestId:'1'}});
    },
    detail(id){return liveBrowserFetch(f.session,detailUrl,{method:'POST',body:detailBody(id)});}
  };
}

test('验证页读成功后使用该响应，准备和发布间同商品不重发',async()=>{
  const f=challengedDetailFixture(),read=f.detail('abc-123');
  await f.navigated;
  f.confirm(detailBody('abc-123'));
  const expected={success:true,data:{skuCount:3}};
  assert.deepEqual(await (await read).json(),expected);
  const publishSession={...f.session,detailQueue:undefined};
  const response=await liveBrowserFetch(publishSession,detailUrl,{method:'POST',body:detailBody('abc-123')});
  assert.deepEqual(await response.json(),expected);
  assert.deepEqual(f.stats(),{reads:1,opens:1});
  assert.deepEqual(f.notices,['waiting','resolved']);
  f.setToken(token('1','another-account'));
  await assert.rejects(liveBrowserFetch(publishSession,detailUrl,{method:'POST',body:detailBody('abc-123')}),{code:'AUTH'});
});

test('等待验证时其他详情排队，后续商品可独立处理新验证',async()=>{
  const f=challengedDetailFixture(),a=f.detail('abc-123'),b=f.detail('abc-124');
  await f.navigated;
  assert.deepEqual(f.stats(),{reads:1,opens:1});
  f.confirm(detailBody('abc-123'));
  assert.equal((await (await a).json()).data.skuCount,3);
  for(let i=0;i<20&&f.stats().opens<2;i++)await new Promise(resolve=>setTimeout(resolve,0));
  assert.deepEqual(f.stats(),{reads:2,opens:2});
  f.confirm(detailBody('abc-124'));
  assert.equal((await (await b).json()).data.skuCount,3);
});

function productContextFixture({pageResult={success:true,data:{itemSkuList:[{}]}}}={}){
  const f=sessionFixture();let homeReads=0,detailReads=0,opened=0,closed=0,navigation='';
  f.session.detailContextSleep=async()=>{};
  f.session.cdp.evaluate=async()=>{homeReads++;return {status:200,body:JSON.stringify({success:false,code:'1020200'})};};
  f.session.openVerificationPage=async()=>{
    opened++;
    return {close:async()=>{closed++;},cdp:{
      close:()=>{},
      send:async(method,params)=>{
        if(method==='Page.navigate'){navigation=params.url;return {};}
        if(method==='Network.getCookies')return {cookies:[{name:'DISTRYBUTION_TOKEN',value:token('1','2')}]};
        return {};
      },
      evaluate:async expression=>{
        if(expression.includes('document.readyState'))return {origin:'https://gyl.scm121.com',path:'/channel/goodsDetailNew/abc-123',ready:'complete',gwfp:true};
        if(expression.includes('#aliyunCaptcha-window-popup'))return false;
        detailReads++;return {status:200,body:JSON.stringify(pageResult)};
      }
    }};
  };
  return {...f,stats:()=>({homeReads,detailReads,opened,closed,navigation}),
    detail:id=>liveBrowserFetch(f.session,detailUrl,{method:'POST',body:detailBody(id)})};
}

test('首页详情读取失败时改在后台商品页读取，并复用于后续商品',async()=>{
  const f=productContextFixture();
  assert.equal((await (await f.detail('abc-123')).json()).success,true);
  assert.equal((await (await f.detail('abc-124')).json()).success,true);
  const stats=f.stats();assert.equal(stats.homeReads,1);assert.equal(stats.detailReads,2);
  assert.equal(stats.opened,1);assert.equal(stats.closed,0);
  assert.match(stats.navigation,/\/channel\/goodsDetailNew\/abc-123\?itemCoId=456$/);
});

test('后台商品页仍返回异常时关闭临时页面，不假装成功',async()=>{
  const f=productContextFixture({pageResult:{success:false,code:'1020200',message:'trace'}});
  f.session.onVerification=()=>{throw new Error('无滑块时不应进入验证');};
  const response=await f.detail('abc-123');assert.equal((await response.json()).success,false);
  assert.equal(f.stats().opened,1);assert.equal(f.stats().closed,1);
  assert.equal(f.session.productDetailContext,undefined);
});

test('1020200 且详情页显示滑块时复用页面验证，只有同商品读取成功才继续',async()=>{
  const f=sessionFixture(),notices=[];let listener,opens=0,closed=0,attempts=0,navigations=0;
  f.session.detailContextSleep=async()=>{};
  f.session.verificationSleep=async()=>{};
  f.session.verificationTimeoutMs=2000;
  f.session.onVerification=state=>notices.push(state);
  f.session.cdp.evaluate=async()=>({status:200,body:JSON.stringify({success:false,code:'1020200'})});
  const page={targetId:'a'.repeat(32),activate:async()=>{},close:async()=>{closed++;},cdp:{
    onEvent:fn=>{listener=fn;return ()=>{listener=null;};},close:()=>{},
    send:async(method)=>{
      if(method==='Page.navigate'){navigations++;return {};}
      if(method==='Network.getCookies')return {cookies:[{name:'DISTRYBUTION_TOKEN',value:token('1','2')}]};
      if(method==='Network.getResponseBody')return {body:JSON.stringify({success:true,data:{skuCount:3}})};
      return {};
    },
    evaluate:async expression=>{
      if(expression.includes('document.readyState'))return {origin:'https://gyl.scm121.com',path:'/channel/goodsDetailNew/abc-123',ready:'complete',gwfp:true};
      if(expression.includes('#aliyunCaptcha-window-popup'))return true;
      if(expression.includes('b.click()'))return 'old-image';
      if(expression.includes('a.currentSrc!=='))return true;
      return {status:200,body:JSON.stringify({success:false,code:'1020200'})};
    }
  }};
  f.session.openVerificationPage=async()=>{opens++;return page;};
  f.session.runSliderAttempt=async()=>{
    attempts++;
    listener({method:'Network.requestWillBeSent',params:{requestId:'same',request:{method:'POST',url:detailUrl,postData:detailBody('abc-123')}}});
    listener({method:'Network.responseReceived',params:{requestId:'same',response:{status:200,url:detailUrl}}});
    listener({method:'Network.loadingFinished',params:{requestId:'same'}});
    return {attempted:true};
  };
  const read=()=>liveBrowserFetch(f.session,detailUrl,{method:'POST',body:detailBody('abc-123')});
  assert.deepEqual(await (await read()).json(),{success:true,data:{skuCount:3}});
  assert.deepEqual(await (await read()).json(),{success:true,data:{skuCount:3}});
  assert.deepEqual({opens,closed,attempts,navigations},{opens:1,closed:1,attempts:1,navigations:1});
  assert.deepEqual(notices,['automatic','resolved']);
});

test('停止时关闭尚未使用的后台商品页',async()=>{
  const f=productContextFixture();let loops=0;
  f.session.detailContextSleep=async()=>{loops++;};f.session.isCancelled=()=>loops>=2;
  await assert.rejects(f.detail('abc-123'),error=>error.code==='STOPPED');
  assert.equal(f.stats().detailReads,0);assert.equal(f.stats().closed,1);
});

