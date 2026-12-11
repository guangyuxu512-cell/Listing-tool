import test from 'node:test';
import assert from 'node:assert/strict';
import {createVendorFetcher} from '../src/vendor-transport.js';

const store={read:async()=>({vendor:{profileId:'profile-a',profileName:'窗口 A'}})};
const pacer={wrap:(fetcher,options)=>{pacer.testOptions=options;return fetcher;}};
const detail='https://gyl.scm121.com/api/goods/goods/queryGoodsDetail';
const detailRead={method:'POST',body:JSON.stringify({itemSpuId:'item-a',itemCoId:'100'})};
const challenge=()=>Response.json({success:false,code:10209998});
const success=()=>Response.json({success:true,data:{}});

test('运行中的明确登录失效和网络错误分别上报，状态回调故障不影响原请求',async()=>{
  const seen=[];let call=0;
  const create=createVendorFetcher({store,vendorPacer:pacer,onSessionStatus:(status,auth)=>{
    seen.push([status,auth.accountKey]);throw new Error('status sink unavailable');},
    fetchDirect:async()=>{call++;if(call===1)return new Response('',{status:401});
      if(call===2)return new Response('',{status:403});throw new Error('network');}});
  const transport=await create({accountKey:'account'});
  assert.equal((await transport.fetcher(detail,detailRead)).status,401);
  assert.equal((await transport.fetcher(detail,detailRead)).status,403);
  await assert.rejects(transport.fetcher(detail,detailRead),/network/);
  assert.deepEqual(seen,[['expired','account'],['unknown','account'],['unknown','account']]);
});

test('普通请求及提交始终直连，详情普通报错和后台校验也不会接触比特',async()=>{
  let bitCalls=0,requests=0;
  const create=createVendorFetcher({store,vendorPacer:pacer,
    bitService:async()=>{bitCalls++;throw new Error('unexpected Bit lookup');},
    fetchDirect:async _url=>{requests++;return requests===1?success():requests===2?
      Response.json({success:false,code:1020201}):challenge();}});
  const auth={accountKey:'account'};
  const active=await create(auth,{onVerification:()=>{}});
  const idle=await create(auth);
  assert.equal((await (await active.fetcher(detail,detailRead)).json()).success,true);
  assert.equal((await (await active.fetcher(detail,detailRead)).json()).code,1020201);
  const submit='https://gyl.scm121.com/api/goods/supplier/shelves/singleShelvesDouDian';
  assert.equal((await (await active.fetcher(submit,{method:'POST'})).json()).code,10209998);
  assert.equal((await (await idle.fetcher(detail,detailRead)).json()).code,10209998);
  assert.equal(bitCalls,0);
  assert.equal(requests,4);
});

test('详情返回 1020200 时用同账号浏览器读取同一商品',async()=>{
  let opened=0,closed=0,reads=0;
  const session={account:{key:'account'},port:1234,fetch:async(url,options)=>{
    assert.equal(url,detail);assert.deepEqual(options,detailRead);reads++;return success();
  },close:()=>closed++};
  const create=createVendorFetcher({store,vendorPacer:pacer,
    bitService:async()=>({ports:async()=>({'profile-a':1234})}),
    fetchDirect:async()=>Response.json({success:false,code:1020200}),
    openSession:async()=>{opened++;return session;}});
  const transport=await create({accountKey:'account'},{onVerification:()=>{},verification:{}});
  assert.equal((await (await transport.fetcher(detail,detailRead)).json()).success,true);
  assert.equal(opened,1);assert.equal(reads,1);transport.close();assert.equal(closed,1);
});

test('登录验证未确认只暂停当前窗口的自动验证，不影响另一窗口',async()=>{
  const opened=[],states=[];
  const make=profile=>createVendorFetcher({store:{read:async()=>({vendor:{profileId:profile}})},vendorPacer:pacer,
    mayAutoVerify:async(id,account)=>id==='profile-b'&&account==='account',
    bitService:async()=>({ports:async()=>({'profile-a':1234,'profile-b':1235})}),
    fetchDirect:async()=>Response.json({success:false,code:1020200}),
    openSession:async port=>{opened.push(port);return {account:{key:'account'},port,fetch:async()=>success(),close(){}};}});
  const a=await make('profile-a')({accountKey:'account'},{onVerification:state=>states.push(state)});
  const b=await make('profile-b')({accountKey:'account'},{onVerification:()=>{}});
  await assert.rejects(a.fetcher(detail,detailRead),error=>error.code==='10209998'&&error.beforeRequest===true);
  assert.equal((await (await b.fetcher(detail,detailRead)).json()).success,true);
  assert.deepEqual(opened,[1235]);assert.deepEqual(states,['waiting']);
});

test('1020200 不会让非详情请求、无效商品参数或后台查询打开浏览器',async()=>{
  let bitCalls=0;
  const create=createVendorFetcher({store,vendorPacer:pacer,
    bitService:async()=>{bitCalls++;throw new Error('unexpected Bit lookup');},
    fetchDirect:async()=>Response.json({success:false,code:1020200})});
  const active=await create({accountKey:'account'},{onVerification:()=>{}});
  const idle=await create({accountKey:'account'});
  const other='https://gyl.scm121.com/api/goods/buyer/partnerSpu/queryChannelPartnerSpuList';
  assert.equal((await (await active.fetcher(other,detailRead)).json()).code,1020200);
  assert.equal((await (await active.fetcher(detail,{method:'POST',body:'{}'})).json()).code,1020200);
  assert.equal((await (await idle.fetcher(detail,detailRead)).json()).code,1020200);
  assert.equal(bitCalls,0);
});

test('详情 1020200 时浏览器未打开，保留原始错误等待恢复',async()=>{
  const create=createVendorFetcher({store,vendorPacer:pacer,
    bitService:async()=>({ports:async()=>({})}),
    fetchDirect:async()=>Response.json({success:false,code:1020200}),
    openSession:async()=>{throw new Error('unexpected browser connection');}});
  const transport=await create({accountKey:'account'},{onVerification:()=>{}});
  assert.equal((await (await transport.fetcher(detail,detailRead)).json()).code,1020200);
});

test('窗口未打开时详情验证临时开窗，会话结束关窗',async()=>{
  let opened=0,windowClosed=0,sessionClosed=0,reads=0;
  const session={account:{key:'account'},port:1234,fetch:async()=>{reads++;return success();},
    close:()=>sessionClosed++};
  const create=createVendorFetcher({store,vendorPacer:pacer,
    bitService:async()=>({ports:async()=>({}),
      open:async id=>{assert.equal(id,'profile-a');opened++;return 1234;},
      close:async id=>{assert.equal(id,'profile-a');windowClosed++;}}),
    fetchDirect:async()=>challenge(),
    openSession:async port=>{assert.equal(port,1234);return session;}});
  const transport=await create({accountKey:'account'},{onVerification:()=>{},verification:{}});
  assert.equal(opened,0);
  assert.equal((await (await transport.fetcher(detail,detailRead)).json()).success,true);
  assert.equal(opened,1);assert.equal(reads,1);
  transport.close();assert.equal(sessionClosed,1);
  await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(windowClosed,1);
});

test('详情需要浏览器时核对绑定账号，拒绝复用其他账号',async()=>{
  for(const code of [10209998,1020200]){
    let closed=0;
    const create=createVendorFetcher({store,bitService:async()=>({ports:async()=>({'profile-a':1234})}),vendorPacer:pacer,
      fetchDirect:async()=>Response.json({success:false,code}),
      openSession:async()=>({account:{key:'other-account'},close:()=>closed++})});
    const result=await create({accountKey:'expected-account'},{onVerification:()=>{}});
    await assert.rejects(result.fetcher(detail,detailRead),error=>error.code==='AUTH');
    assert.equal(closed,1);
  }
});

test('需要验证且比特未打开时保留平台的验证响应',async()=>{
  const create=createVendorFetcher({store,bitService:async()=>({ports:async()=>({})}),vendorPacer:pacer,
    fetchDirect:async()=>challenge(),openSession:async()=>{throw new Error('unexpected browser connection');}});
  const result=await create({accountKey:'account'},{onVerification:()=>{},verification:{used:true}});
  assert.equal((await (await result.fetcher(detail,detailRead)).json()).code,10209998);
});

test('只有商品详情明确要求验证时才复用正确账号的浏览器连接',async()=>{
  let opened=0,closed=0,reads=0,notice=null;
  const session={account:{key:'account'},port:1234,fetch:async(url,options)=>{
    assert.equal(url,detail);assert.deepEqual(options,detailRead);reads++;return success();
  },close:()=>closed++};
  const create=createVendorFetcher({store,bitService:async()=>({ports:async()=>({'profile-a':1234})}),vendorPacer:pacer,
    fetchDirect:async url=>url===detail?challenge():success(),
    openSession:async()=>{opened++;return session;},notifyVerificationFailure:async(name,reason)=>{notice={name,reason};}});
  const states=[],transport=await create({accountKey:'account'},{onVerification:state=>states.push(state),verification:{}});
  assert.equal(opened,0);
  assert.equal(pacer.testOptions.retryReads,true);
  pacer.testOptions.onCooldown();assert.deepEqual(states,['cooldown']);
  await Promise.all([transport.fetcher(detail,detailRead),transport.fetcher(detail,detailRead)]);
  assert.equal(opened,1);assert.equal(reads,2);
  await transport.fetcher('https://gyl.scm121.com/api/company/shop/queryUserAuthShops');
  assert.equal(reads,2);
  await session.onVerificationFailure('unconfirmed');
  assert.deepEqual(notice,{name:'窗口 A',reason:'unconfirmed'});
  transport.close();assert.equal(closed,1);
});

test('验证成功后存回页面新凭证并直发复核，随后关浏览器会话',async()=>{
  let closed=0,directCalls=0,saved=null;const outcomes=[];
  const storeWithSecret={read:async()=>({vendor:{profileId:'profile-a',profileName:'窗口 A',secret:'saved-secret'}})};
  const session={account:{key:'account'},port:1234,fetch:async()=>success(),close:()=>closed++,
    freshAuth:async()=>({token:'rotated-token',gwfp:'g2',accountKey:'account'})};
  const create=createVendorFetcher({store:storeWithSecret,vendorPacer:pacer,
    bitService:async()=>({ports:async()=>({'profile-a':1234})}),
    fetchDirect:async()=>{directCalls++;return directCalls===1?challenge():success();},
    openSession:async()=>session,
    saveLiveAuth:async args=>{saved=args;return args.auth;},
    recordDetailOutcome:event=>outcomes.push(event)});
  const transport=await create({accountKey:'account'},{onVerification:()=>{},verification:{}});
  assert.equal((await (await transport.fetcher(detail,detailRead)).json()).success,true);
  assert.equal(saved.profileId,'profile-a');
  assert.equal(saved.expectedSecret,'saved-secret');
  assert.equal(saved.auth.token,'rotated-token');
  assert.equal(directCalls,2);
  assert.equal(closed,1);
  assert.deepEqual(outcomes.map(item=>[item.channel,item.code]),
    [['direct','10209998'],['browser','ok'],['direct_recheck','ok']]);
});

test('直发复核仍被风控时保留浏览器成功结果',async()=>{
  let closed=0,directCalls=0;
  const storeWithSecret={read:async()=>({vendor:{profileId:'profile-a',secret:'saved-secret'}})};
  const session={account:{key:'account'},port:1234,fetch:async()=>success(),close:()=>closed++,
    freshAuth:async()=>({token:'rotated-token',gwfp:'g2',accountKey:'account'})};
  const create=createVendorFetcher({store:storeWithSecret,vendorPacer:pacer,
    bitService:async()=>({ports:async()=>({'profile-a':1234})}),
    fetchDirect:async()=>{directCalls++;return challenge();},
    openSession:async()=>session,
    saveLiveAuth:async args=>args.auth});
  const transport=await create({accountKey:'account'},{onVerification:()=>{},verification:{}});
  assert.equal((await (await transport.fetcher(detail,detailRead)).json()).success,true);
  assert.equal(directCalls,2);
  assert.equal(closed,1);
});
