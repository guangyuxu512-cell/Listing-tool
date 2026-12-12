import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {VendorSession} from '../src/vendor.js';

function jwt(coId,uid){
  const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({alg:'none'})}.${encode({coId,uid})}.sig`;
}
const accountKey=createHash('sha256').update('100\n200').digest('hex');
const companyKey=createHash('sha256').update('100').digest('hex');

function fakeCdp({token=jwt(100,200),origin='https://gyl.scm121.com',gwfp='gwfp-1'}={}){
  const sent=[];
  return {sent,
    send:async(method,params)=>{
      sent.push([method,params]);
      if(method==='Network.getCookies')return {cookies:token?[{name:'DISTRYBUTION_TOKEN',value:token}]:[]};
      return {};
    },
    evaluate:async()=>({origin,gwfp,version:'v1'}),
    close(){this.closed=true;}};
}

test('登录恢复只观察现有页面，空白窗口与未加载的渠道页不再触发临时建页',async()=>{
  let created=0;
  const cdp=fakeCdp();cdp.evaluate=async()=>false;
  for(const pages of [[],[{webSocketDebuggerUrl:'test'}]]){
    await assert.rejects(VendorSession.open(1234,{existingOnly:true,listPages:async()=>pages,
      createPage:async()=>{created++;},connect:async()=>cdp}),/分销商品页|尚未准备好/);
  }
  assert.equal(created,0);assert.equal(cdp.sent.length,0);assert.equal(cdp.closed,true);
});

test('窗口没有聚水潭页时临时建页，关会话时关掉自建页',async()=>{
  const cdp=fakeCdp();
  let createdUrl='';
  const session=await VendorSession.open(1234,{
    listPages:async()=>[],
    createPage:async(port,url)=>{createdUrl=url;return {cdp,targetId:'temp-1'};},
    connect:async()=>cdp,
    sleep:async()=>{}
  });
  assert.match(createdUrl,/gyl\.scm121\.com/);
  assert.equal(session.token,jwt(100,200));
  assert.equal(session.account.key,accountKey);
  assert.equal(session.createdTargetId,'temp-1');
  session.close();await new Promise(resolve=>setImmediate(resolve));
  assert.ok(cdp.sent.some(([method,params])=>method==='Target.closeTarget'&&params.targetId==='temp-1'));
  assert.equal(cdp.closed,true);
});

test('窗口有现成聚水潭页时附着，关会话不关页面',async()=>{
  const cdp=fakeCdp();
  const session=await VendorSession.open(1234,{
    listPages:async()=>[{id:'page-1',url:'https://gyl.scm121.com/channel/my/myGoods/alreadyReleaseGoods/index',
      webSocketDebuggerUrl:'ws://page'}],
    createPage:async()=>{throw new Error('不应建页');},
    connect:async()=>cdp,
    sleep:async()=>{}
  });
  assert.equal(session.createdTargetId,'');
  session.close();
  assert.ok(!cdp.sent.some(([method])=>method==='Target.closeTarget'));
});

test('临时页被重定向到登录页时按登录失效处理并关掉自建页',async()=>{
  const cdp=fakeCdp({token:'',origin:'https://account.scm121.com',gwfp:''});
  await assert.rejects(VendorSession.open(1234,{
    listPages:async()=>[],
    createPage:async()=>({cdp,targetId:'temp-2'}),
    connect:async()=>cdp,
    sleep:async()=>{}
  }),error=>error.code==='AUTH');
  assert.ok(cdp.sent.some(([method,params])=>method==='Target.closeTarget'&&params.targetId==='temp-2'));
});

test('freshAuth 重读页面当前登录，账号变化时拒绝',async()=>{
  const cdp=fakeCdp();
  const session=await VendorSession.open(1234,{
    listPages:async()=>[{id:'page-1',url:'https://gyl.scm121.com/',webSocketDebuggerUrl:'ws://page'}],
    createPage:async()=>{throw new Error('不应建页');},
    connect:async()=>cdp,
    sleep:async()=>{}
  });
  assert.deepEqual(await session.freshAuth(),{token:jwt(100,200),gwfp:'gwfp-1',version:'v1',
    accountKey,companyKey});
  cdp.send=async(method,params)=>{
    cdp.sent.push([method,params]);
    if(method==='Network.getCookies')return {cookies:[{name:'DISTRYBUTION_TOKEN',value:jwt(300,400)}]};
    return {};
  };
  await assert.rejects(session.freshAuth(),error=>error.code==='AUTH');
  session.close();
});
