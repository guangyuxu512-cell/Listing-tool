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

