import test from 'node:test';
import assert from 'node:assert/strict';
import {createVendorAuth} from '../src/vendor-auth.js';
import {identity} from '../src/live-fetch.js';

const token=(uid,nonce)=>'x.'+Buffer.from(JSON.stringify({uid,coId:'company',nonce})).toString('base64url')+'.x';
const deferred=()=>{let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};};

function fixture(){
  const old=token('user','old'),next=token('user','new'),profileId='a'.repeat(32);
  let state={vendor:{profileId,secret:JSON.stringify({token:old,gwfp:'g'}),revision:'r'},
    selected:{shopIds:['1'],freightByShop:{},shopSettings:{}}}, candidate=next,verify=async()=>[];
  const store={read:async()=>structuredClone(state),decrypt:x=>x,encrypt:x=>x,
    update:async fn=>{const nextState=structuredClone(state);await fn(nextState);state=nextState;}};
  const auth=createVendorAuth({store,bitService:async()=>({ports:async()=>({[profileId]:1234})}),
    openSession:async()=>({token:candidate,env:{gwfp:'g'},account:identity(candidate),close(){}}),
    verifySession:value=>verify(value)});
  return {old,next,store,auth,setCandidate:x=>{candidate=x;},setVerify:x=>{verify=x;}};
}

test('浏览器返回新登录信息后，店铺只读认证通过才保存',async()=>{
  const f=fixture();let calls=0;
  f.setVerify(async value=>{calls++;assert.equal(value.token,f.next);return [];});
  const result=await f.auth({refresh:true});
  assert.equal(calls,1);assert.equal(result.token,f.next);
  assert.equal(JSON.parse((await f.store.read()).vendor.secret).token,f.next);
});

test('新登录信息认证失败或网络失败，不替换原会话',async()=>{
  for(const code of ['401','1006','VENDOR_NETWORK']){
    const f=fixture();f.setVerify(async()=>{throw Object.assign(new Error('read failed'),{code});});
    await assert.rejects(f.auth({refresh:true}),error=>error.code===code);
    assert.equal(JSON.parse((await f.store.read()).vendor.secret).token,f.old);
  }
});

test('认证期间窗口或账号已变化，不覆盖新绑定',async()=>{
  const f=fixture(),entered=deferred(),finish=deferred();
  f.setVerify(async()=>{entered.resolve();await finish.promise;});
  const work=f.auth({refresh:true});await entered.promise;
  await f.store.update(s=>{s.vendor.profileId='b'.repeat(32);});finish.resolve();
  await assert.rejects(work,/账号设置已更新/);
  assert.equal((await f.store.read()).vendor.profileId,'b'.repeat(32));
});

test('读取到同一个 Token 不重复做新会话认证',async()=>{
  const f=fixture();f.setCandidate(f.old);f.setVerify(async()=>{throw Error('unexpected');});
  assert.equal((await f.auth({refresh:true})).token,f.old);
});
