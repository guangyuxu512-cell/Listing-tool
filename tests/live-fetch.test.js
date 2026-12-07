import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {identity,liveBrowserFetch} from '../src/live-fetch.js';
import {VendorApi} from '../src/vendor-api.js';
import {createVendorFetcher} from '../src/vendor-transport.js';
import {SessionObserver} from '../src/session-observer.js';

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

test('登录更新后详情验证上报实际会话，验证期间再次换会话不误报有效',async()=>{
  for(const replaceDuringVerification of [false,true]){
    const f=challengedDetailFixture(),old=token('1','2','old'),renewed=token('1','2','new'),later=token('1','2','later');
    const profile='a'.repeat(32),accountKey=identity(old).key,rows=new Map(),observed=[];
    let savedToken=renewed;f.setToken(renewed);f.session.port=1234;f.session.close=()=>{};
    f.session.fetch=(url,options)=>liveBrowserFetch(f.session,url,options);
    const store={read:async()=>({vendor:{profileId:profile,profileName:'模拟窗口',secret:'current-binding'}})};
    const windows={register:(id,name)=>{if(!rows.has(id))rows.set(id,{name,status:'unknown'});},
      observe:(id,status,observedAt)=>rows.set(id,{...rows.get(id),status,observedAt}),remove:id=>rows.delete(id)};
    const observer=new SessionObserver({store,windows,vendorAuth:async()=>({accountKey,token:savedToken})});
    const make=createVendorFetcher({store,bitService:async()=>({ports:async()=>({[profile]:1234})}),
      vendorPacer:{wrap:fn=>fn},openSession:async()=>f.session,
      currentLogin:()=>({accountKey,token:renewed,gwfp:'new'}),
      fetchDirect:async()=>Response.json({success:false,code:'1020200'})});
    const transport=await make({accountKey,token:old,gwfp:'old'},{onVerification:(state,actual)=>{
      observed.push({state,actual});
      if(state==='waiting')void observer.observe('needs_verification',{profileId:profile,...actual});
      if(state==='resolved')void observer.observe('valid',{profileId:profile,...actual});
    }});
    const work=transport.fetcher(detailUrl,{method:'POST',body:detailBody('abc-123')});
    await f.navigated;await observer.observationTail;
    assert.equal(rows.get(profile).status,'needs_verification');
    assert.equal(observed.find(row=>row.state==='waiting').actual.token,renewed);
    if(replaceDuringVerification){savedToken=later;f.setToken(later);}
    f.confirm(detailBody('abc-123'));assert.equal((await (await work).json()).success,true);
    await observer.observationTail;
    assert.equal(rows.get(profile).status,replaceDuringVerification?'needs_verification':'valid');
    assert.equal(JSON.stringify([...rows]).includes(renewed),false);transport.close();
  }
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

test('直连和普通页面均返回 1020200 时，读取同一商品详情页并继续',async()=>{
  const f=productContextFixture();let directReads=0;
  f.session.port=1234;f.session.fetch=(url,options)=>liveBrowserFetch(f.session,url,options);
  f.session.close=()=>{};
  const create=createVendorFetcher({store:{read:async()=>({vendor:{profileId:'profile-a'}})},
    bitService:async()=>({ports:async()=>({'profile-a':1234})}),
    vendorPacer:{wrap:fetcher=>fetcher},openSession:async()=>f.session,
    fetchDirect:async()=>{directReads++;return Response.json({success:false,code:'1020200'});}});
  const notices=[],transport=await create({accountKey:f.session.account.key},{onVerification:state=>notices.push(state)});
  const response=await transport.fetcher(detailUrl,{method:'POST',body:detailBody('abc-123')});
  assert.equal((await response.json()).success,true);
  assert.equal(directReads,1);assert.equal(f.stats().opened,1);
  assert.match(f.stats().navigation,/\/channel\/goodsDetailNew\/abc-123\?itemCoId=456$/);
  assert.deepEqual(notices,[]);transport.close();
});

test('首页详情读取失败时改在后台商品页读取，并复用于后续商品',async()=>{
  const f=productContextFixture();
  assert.equal((await (await f.detail('abc-123')).json()).success,true);
  assert.equal((await (await f.detail('abc-124')).json()).success,true);
  const stats=f.stats();assert.equal(stats.homeReads,1);assert.equal(stats.detailReads,2);
  assert.equal(stats.opened,1);assert.equal(stats.closed,0);
  assert.match(stats.navigation,/\/channel\/goodsDetailNew\/abc-123\?itemCoId=456$/);
});

test('复用商品页后遇到 1020200，改用当前商品详情页并继续读取',async()=>{
  const f=sessionFixture(),navigations=[],closed=[];
  let homeReads=0,opened=0,firstPageReads=0;
  f.session.detailContextSleep=async()=>{};
  f.session.cdp.evaluate=async()=>{homeReads++;return {status:200,body:JSON.stringify({success:false,code:'1020200'})};};
  f.session.openVerificationPage=async()=>{
    const index=++opened;
    let currentUrl='';
    return {close:async()=>{closed.push(index);},cdp:{
      close:()=>{},
      send:async(method,params)=>{
        if(method==='Page.navigate'){currentUrl=params.url;navigations.push(params.url);return {};}
        if(method==='Network.getCookies')return {cookies:[{name:'DISTRYBUTION_TOKEN',value:token('1','2')}]};
        return {};
      },
      evaluate:async expression=>{
        if(expression.includes('document.readyState'))return {origin:'https://gyl.scm121.com',path:new URL(currentUrl).pathname,ready:'complete',gwfp:true};
        if(expression.includes('#aliyunCaptcha-window-popup'))return false;
        const data=index===1 && ++firstPageReads===2?{success:false,code:'1020200'}:{success:true,data:{page:index}};
        return {status:200,body:JSON.stringify(data)};
      }
    }};
  };
  const detail=id=>liveBrowserFetch(f.session,detailUrl,{method:'POST',body:detailBody(id)});
  assert.deepEqual((await (await detail('abc-123')).json()).data,{page:1});
  assert.deepEqual((await (await detail('abc-124')).json()).data,{page:2});
  assert.equal(homeReads,1);
  assert.deepEqual(closed,[1]);
  assert.equal(navigations.length,2);
  assert.match(navigations[1],/\/channel\/goodsDetailNew\/abc-124\?itemCoId=456$/);
});

test('新商品重试仍失败时保留两个未确认页面',async()=>{
  const f=sessionFixture(),closed=[];let opened=0,firstReads=0;
  f.session.detailContextSleep=async()=>{};f.session.challengeDetectionSleep=async()=>{};
  f.session.onVerification=()=>{throw Error('无滑块时不能假装进入验证');};
  f.session.cdp.evaluate=async()=>({status:200,body:JSON.stringify({success:false,code:'1020200'})});
  f.session.openVerificationPage=async()=>{
    const index=++opened;let currentUrl='';
    return {close:async()=>{closed.push(index);},cdp:{close:()=>{},send:async(method,params)=>{
      if(method==='Page.navigate'){currentUrl=params.url;return {};}
      if(method==='Network.getCookies')return {cookies:[{name:'DISTRYBUTION_TOKEN',value:token('1','2')}]};
      return {};
    },evaluate:async expression=>{
      if(expression.includes('document.readyState'))return {origin:'https://gyl.scm121.com',path:new URL(currentUrl).pathname,ready:'complete',gwfp:true};
      if(expression.includes('#aliyunCaptcha-window-popup'))return false;
      const data=index===1 && ++firstReads===1?{success:true,data:{page:1}}:{success:false,code:'1020200'};
      return {status:200,body:JSON.stringify(data)};
    }}};
  };
  const detail=id=>liveBrowserFetch(f.session,detailUrl,{method:'POST',body:detailBody(id)});
  assert.equal((await (await detail('abc-123')).json()).success,true);
  assert.equal((await (await detail('abc-124')).json()).code,'1020200');
  assert.equal(opened,2);assert.deepEqual(closed,[]);
  assert.equal(f.session.productDetailContext,null);
});

test('当前商品页返回 10209998 时复用当前页验证，不能缓存已关闭页面',async()=>{
  const f=sessionFixture();let listener,opens=0,closed=0,attempts=0,cdpClosed=false;
  f.session.detailContextSleep=async()=>{};f.session.verificationSleep=async()=>{};
  f.session.verificationTimeoutMs=2000;f.session.onVerification=()=>{};
  f.session.cdp.evaluate=async()=>({status:200,body:JSON.stringify({success:false,code:'1020200'})});
  const page={targetId:'a'.repeat(32),activate:async()=>{},close:async()=>{closed++;},cdp:{
    onEvent:fn=>{listener=fn;return ()=>{};},close:()=>{cdpClosed=true;},send:async method=>{
      if(cdpClosed)throw Error('连接已关闭');
      if(method==='Network.getCookies')return {cookies:[{name:'DISTRYBUTION_TOKEN',value:token('1','2')}]};
      if(method==='Network.getResponseBody')return {body:JSON.stringify({success:true,data:{skuCount:3}})};
      return {};
    },evaluate:async expression=>{
      if(expression.includes('document.readyState'))return {origin:'https://gyl.scm121.com',path:'/channel/goodsDetailNew/abc-123',ready:'complete',gwfp:true};
      if(expression.includes('#aliyunCaptcha-window-popup'))return true;
      if(expression.includes('b.click()'))return 'old-image';
      if(expression.includes('a.currentSrc!=='))return true;
      return {status:200,body:JSON.stringify({success:false,code:'10209998'})};
    }
  }};
  f.session.openVerificationPage=async()=>{opens++;return page;};
  f.session.runSliderAttempt=async()=>{
    attempts++;
    listener({method:'Network.requestWillBeSent',params:{requestId:'same',request:{method:'POST',url:detailUrl,postData:detailBody('abc-123')}}});
    listener({method:'Network.responseReceived',params:{requestId:'same',response:{status:200,url:detailUrl}}});
    listener({method:'Network.loadingFinished',params:{requestId:'same'}});return {attempted:true};
  };
  const response=await liveBrowserFetch(f.session,detailUrl,{method:'POST',body:detailBody('abc-123')});
  assert.equal((await response.json()).data.skuCount,3);
  assert.deepEqual({opens,closed,attempts},{opens:1,closed:1,attempts:1});
  assert.equal(f.session.productDetailContext,undefined);
});

test('后台商品页仍返回异常时保留页面，不假装成功',async()=>{
  const f=productContextFixture({pageResult:{success:false,code:'1020200',message:'trace'}});
  f.session.challengeDetectionSleep=async()=>{};
  f.session.onVerification=()=>{throw new Error('无滑块时不应进入验证');};
  const response=await f.detail('abc-123');assert.equal((await response.json()).success,false);
  assert.equal(f.stats().opened,1);assert.equal(f.stats().closed,0);
  assert.equal(f.session.productDetailContext,undefined);
});

test('没有检测到滑块时不拖动、不关闭详情页，并明确反馈未确认',async()=>{
  const f=sessionFixture(),notices=[],alerts=[];let opens=0,closed=0,attempts=0;
  f.session.detailContextSleep=async()=>{};f.session.verificationSleep=async()=>{};
  f.session.verificationTimeoutMs=2000;f.session.onVerification=state=>notices.push(state);
  f.session.onVerificationFailure=reason=>alerts.push(reason);
  f.session.runSliderAttempt=async()=>{attempts++;};
  f.session.cdp.evaluate=async()=>({status:200,body:JSON.stringify({success:false,code:'1020200'})});
  f.session.openVerificationPage=async()=>{opens++;return {targetId:'e'.repeat(32),activate:async()=>{},close:async()=>{closed++;},cdp:{
    onEvent:()=>()=>{},close:()=>{},send:async method=>method==='Network.getCookies'?
      {cookies:[{name:'DISTRYBUTION_TOKEN',value:token('1','2')}]}:{},
    evaluate:async expression=>{
      if(expression.includes('document.readyState'))return {origin:'https://gyl.scm121.com',path:'/channel/goodsDetailNew/abc-123',ready:'complete',gwfp:true};
      if(expression.includes('#aliyunCaptcha-window-popup'))return false;
      return {status:200,body:JSON.stringify({success:false,code:'1020200'})};
    }
  }};};
  await assert.rejects(liveBrowserFetch(f.session,detailUrl,{method:'POST',body:detailBody('abc-123')}),
    error=>error.code==='10209998'&&/保留详情页/.test(error.message));
  assert.deepEqual({opens,closed,attempts},{opens:1,closed:0,attempts:0});
  assert.deepEqual(notices,['checking']);assert.deepEqual(alerts,['unconfirmed']);
});

test('等待验证时页面自行读到同一商品后才关闭，不重复拖动',async()=>{
  const f=sessionFixture(),notices=[],alerts=[];let listener,closed=0,attempts=0,triggered=false;
  f.session.detailContextSleep=async()=>{};f.session.verificationSleep=()=>new Promise(resolve=>setTimeout(resolve,1));
  f.session.verificationTimeoutMs=2000;f.session.onVerification=state=>notices.push(state);
  f.session.onVerificationFailure=reason=>alerts.push(reason);
  f.session.runSliderAttempt=async()=>{attempts++;};
  f.session.cdp.evaluate=async()=>({status:200,body:JSON.stringify({success:false,code:'1020200'})});
  const page={targetId:'f'.repeat(32),activate:async()=>{},close:async()=>{closed++;},cdp:{
    onEvent:fn=>{listener=fn;return ()=>{};},close:()=>{},send:async method=>{
      if(method==='Network.getCookies')return {cookies:[{name:'DISTRYBUTION_TOKEN',value:token('1','2')}]};
      if(method==='Network.getResponseBody')return {body:JSON.stringify({success:true,data:{skuCount:2}})};
      return {};
    },evaluate:async expression=>{
      if(expression.includes('document.readyState'))return {origin:'https://gyl.scm121.com',path:'/channel/goodsDetailNew/abc-123',ready:'complete',gwfp:true};
      if(expression.includes('#aliyunCaptcha-window-popup')){
        if(!triggered){triggered=true;setTimeout(()=>{
          assert.equal(closed,0);
          listener({method:'Network.requestWillBeSent',params:{requestId:'same',request:{method:'POST',url:detailUrl,postData:detailBody('abc-123')}}});
          listener({method:'Network.responseReceived',params:{requestId:'same',response:{status:200,url:detailUrl}}});
          listener({method:'Network.loadingFinished',params:{requestId:'same'}});
        },5);}
        return false;
      }
      return {status:200,body:JSON.stringify({success:false,code:'1020200'})};
    }
  }};
  f.session.openVerificationPage=async()=>page;
  const response=await liveBrowserFetch(f.session,detailUrl,{method:'POST',body:detailBody('abc-123')});
  assert.equal((await response.json()).data.skuCount,2);
  assert.deepEqual({closed,attempts},{closed:1,attempts:0});
  assert.deepEqual(notices,['checking','resolved']);assert.deepEqual(alerts,[]);
});

test('验证后主动重读时校验页面和账号，只请求原商品',async()=>{
  for(const correctPage of [true,false]){
    const f=sessionFixture();let listener,reads=0,closed=0,alerts=0;
    f.session.verificationSleep=async()=>{};f.session.verificationTimeoutMs=2000;
    f.session.onVerification=()=>{};f.session.onVerificationFailure=()=>{alerts++;};
    f.session.cdp.evaluate=async()=>({status:200,body:JSON.stringify({success:false,code:'10209998'})});
    const page={targetId:'a'.repeat(32),activate:async()=>{},close:async()=>{closed++;},cdp:{
      onEvent:fn=>{listener=fn;return ()=>{};},close:()=>{},send:async method=>{
        if(method==='Network.getCookies')return {cookies:[{name:'DISTRYBUTION_TOKEN',value:token('1','2')}]};
        if(method==='Network.getResponseBody')return {body:JSON.stringify({Result:{VerifyResult:true}})};
        return {};
      },evaluate:async expression=>{
        if(expression.includes('#aliyunCaptcha-window-popup'))return true;
        if(expression.includes('b.click()'))return 'old-image';
        if(expression.includes('a.currentSrc!=='))return true;
        return vm.runInNewContext(expression,{
          location:{origin:'https://gyl.scm121.com',pathname:'/channel/goodsDetailNew/'+(correctPage?'abc-123':'other')},
          localStorage:{getItem:()=> 'live-fingerprint'},window:{},AbortController,setTimeout,clearTimeout,
          fetch:async(url,options)=>{
            reads++;assert.equal(url,'/api/goods/goods/queryGoodsDetail');assert.equal(options.credentials,'include');
            assert.equal(JSON.parse(options.body).itemSpuId,'abc-123');
            return {status:200,text:async()=>JSON.stringify({success:true,data:{skuCount:3}})};
          }
        });
      }
    }};
    f.session.openVerificationPage=async()=>page;
    f.session.runSliderAttempt=async()=>{
      const url='https://test-verify.captcha.example/';
      listener({method:'Network.responseReceived',params:{requestId:'v',response:{status:200,url}}});
      listener({method:'Network.loadingFinished',params:{requestId:'v'}});return {attempted:true};
    };
    const request=liveBrowserFetch(f.session,detailUrl,{method:'POST',body:detailBody('abc-123')});
    if(correctPage)assert.equal((await (await request).json()).data.skuCount,3);
    else await assert.rejects(request,error=>error.code==='10209998');
    assert.deepEqual({reads,closed,alerts},correctPage?{reads:1,closed:1,alerts:0}:{reads:0,closed:0,alerts:1});
  }
});

test('复用页报错后只在当前商品的新页面验证，等待滑块出现并确认同商品读取',async()=>{
  const f=sessionFixture(),notices=[],closed=[],navigations=[];
  let opened=0,firstPageReads=0,challengeChecks=0,attempts=0,listener;
  f.session.detailContextSleep=async()=>{};
  f.session.challengeDetectionSleep=async()=>{};
  f.session.verificationSleep=async()=>{};
  f.session.verificationTimeoutMs=2000;
  f.session.onVerification=state=>notices.push(state);
  f.session.cdp.evaluate=async()=>({status:200,body:JSON.stringify({success:false,code:'1020200'})});
  f.session.openVerificationPage=async()=>{
    const index=++opened;let currentUrl='';
    return {targetId:String(index).repeat(32),activate:async()=>{},close:async()=>{closed.push(index);},cdp:{
      onEvent:fn=>{listener=fn;return ()=>{listener=null;};},close:()=>{},
      send:async(method,params)=>{
        if(method==='Page.navigate'){currentUrl=params.url;navigations.push(params.url);return {};}
        if(method==='Network.getCookies')return {cookies:[{name:'DISTRYBUTION_TOKEN',value:token('1','2')}]};
        if(method==='Network.getResponseBody')return {body:JSON.stringify({success:true,data:{skuCount:3}})};
        return {};
      },
      evaluate:async expression=>{
        if(expression.includes('document.readyState'))return {origin:'https://gyl.scm121.com',path:new URL(currentUrl).pathname,ready:'complete',gwfp:true};
        if(expression.includes('#aliyunCaptcha-window-popup'))return index===2 && ++challengeChecks>=3;
        if(expression.includes('b.click()'))return 'old-image';
        if(expression.includes('a.currentSrc!=='))return true;
        const data=index===1 && ++firstPageReads===1?{success:true,data:{page:1}}:{success:false,code:'1020200'};
        return {status:200,body:JSON.stringify(data)};
      }
    }};
  };
  f.session.runSliderAttempt=async page=>{
    attempts++;assert.equal(page.targetId,'2'.repeat(32));
    assert.deepEqual(closed,[]);
    listener({method:'Network.requestWillBeSent',params:{requestId:'same',request:{method:'POST',url:detailUrl,postData:detailBody('abc-124')}}});
    listener({method:'Network.responseReceived',params:{requestId:'same',response:{status:200,url:detailUrl}}});
    listener({method:'Network.loadingFinished',params:{requestId:'same'}});
    return {attempted:true};
  };
  const detail=id=>liveBrowserFetch(f.session,detailUrl,{method:'POST',body:detailBody(id)});
  assert.deepEqual((await (await detail('abc-123')).json()).data,{page:1});
  assert.deepEqual((await (await detail('abc-124')).json()).data,{skuCount:3});
  assert.deepEqual(closed,[2,1]);
  assert.match(navigations[1],/\/channel\/goodsDetailNew\/abc-124\?itemCoId=456$/);
  assert.equal(attempts,1);
  assert.deepEqual(notices,['checking','automatic','resolved']);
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
  assert.deepEqual(notices,['checking','automatic','resolved']);
});

test('停止时保留未确认的后台商品页',async()=>{
  const f=productContextFixture();let loops=0;
  f.session.detailContextSleep=async()=>{loops++;};f.session.isCancelled=()=>loops>=2;
  await assert.rejects(f.detail('abc-123'),error=>error.code==='STOPPED');
  assert.equal(f.stats().detailReads,0);assert.equal(f.stats().closed,0);
});

test('连续准备 128 件时第 107 件触发验证，确认后继续处理后续商品',async()=>{
  const f=sessionFixture(),notices=[],closed=[];let listener,opens=0,firstReads=0,verified107=false,attempts=0;
  f.session.detailContextSleep=async()=>{};f.session.verificationSleep=async()=>{};
  f.session.verificationTimeoutMs=2000;f.session.onVerification=state=>notices.push(state);
  f.session.cdp.evaluate=async()=>({status:200,body:JSON.stringify({success:false,code:'1020200'})});
  f.session.openVerificationPage=async()=>{
    const index=++opens;let currentUrl='';
    return {targetId:String(index).repeat(32),activate:async()=>{},close:async()=>{
      if(index<=2)assert.equal(verified107,true);closed.push(index);
    },cdp:{
      onEvent:fn=>{listener=fn;return ()=>{};},close:()=>{},send:async(method,params)=>{
        if(method==='Page.navigate'){currentUrl=params.url;return {};}
        if(method==='Network.getCookies')return {cookies:[{name:'DISTRYBUTION_TOKEN',value:token('1','2')}]};
        if(method==='Network.getResponseBody'){verified107=true;return {body:JSON.stringify({success:true,data:{id:'item-107'}})};}
        return {};
      },evaluate:async expression=>{
        if(expression.includes('document.readyState'))return {origin:'https://gyl.scm121.com',path:new URL(currentUrl).pathname,ready:'complete',gwfp:true};
        if(expression.includes('#aliyunCaptcha-window-popup'))return index===2;
        if(expression.includes('b.click()'))return 'old-image';
        if(expression.includes('a.currentSrc!=='))return true;
        const input=JSON.parse(expression.slice(expression.lastIndexOf(')(')+2,-1));
        const id=JSON.parse(input.body).itemSpuId;
        if(index===1 && ++firstReads===107)return {status:200,body:JSON.stringify({success:false,code:'1020200'})};
        if(index===2)return {status:200,body:JSON.stringify({success:false,code:'1020200'})};
        return {status:200,body:JSON.stringify({success:true,data:{id}})};
      }
    }};
  };
  f.session.runSliderAttempt=async page=>{
    attempts++;assert.equal(page.targetId,'2'.repeat(32));assert.deepEqual(closed,[]);
    const body=detailBody('item-107');
    listener({method:'Network.requestWillBeSent',params:{requestId:'same',request:{method:'POST',url:detailUrl,postData:body}}});
    listener({method:'Network.responseReceived',params:{requestId:'same',response:{status:200,url:detailUrl}}});
    listener({method:'Network.loadingFinished',params:{requestId:'same'}});return {attempted:true};
  };
  for(let i=1;i<=128;i++){
    const response=await liveBrowserFetch(f.session,detailUrl,{method:'POST',body:detailBody('item-'+i)});
    assert.equal((await response.json()).data.id,'item-'+i);
  }
  assert.equal(attempts,1);assert.equal(opens,3);assert.deepEqual(closed,[2,1]);
  assert.deepEqual(notices,['checking','automatic','resolved']);
});

