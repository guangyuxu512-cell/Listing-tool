import test from 'node:test';
import assert from 'node:assert/strict';
import {runLoginMaintenance} from '../src/login-maintenance.js';
import {LoginRecovery} from '../src/login-recovery.js';
import {identity} from '../src/live-fetch.js';

const a='a'.repeat(32),b='b'.repeat(32);
const token=uid=>'x.'+Buffer.from(JSON.stringify({uid,coId:'company',exp:100})).toString('base64url')+'.x';
const secret=uid=>Buffer.from(JSON.stringify({token:token(uid),gwfp:'synthetic'})).toString('base64');
function store(value){let data=structuredClone(value);return {read:async()=>structuredClone(data),
  decrypt:value=>Buffer.from(value,'base64').toString(),
  update:async fn=>{const next=structuredClone(data);fn(next);data=next;}};}
const state=id=>({vendor:{profileId:id,secret:secret(id)},bit:{port:1,key:''},cloud:{base:'https://example.invalid',secret:''},
  selected:{shopIds:[]},localStoreTasks:{queued:{status:'queued'}},remote:{activeTasks:{old:{status:'running'}}}});
const legacy=id=>({enabled:true,secret:'saved',accountKey:identity(token(id)).key,submitted:true,tabId:'tab',
  challengeAttempted:true,challengePassed:false,challengeHidden:false,challengeAttempts:3,
  challengeOutcome:'not_attempted',challengeKey:'same'});

test('单窗口登录维护不创建工作区或启动排队任务，也不操作另一窗口',async()=>{
  const first=store(state(a)),root=store({...state(b),autoLogin:{[a]:legacy(a)}});
  const beforeFirst=await first.read(),beforeRoot=await root.read(),events=[];let service;
  const result=await runLoginMaintenance({profileId:a,rootStore:root,
    openProfile:async id=>{assert.equal(id,a);events.push('open-target');return first;},
    makeBitService:()=>async()=>({ports:async()=>({[a]:1234})}),
    makeRecovery:options=>{
      service=new LoginRecovery(options);
      service.run=async({profileId,auth})=>{events.push('recover-'+profileId);assert.equal(auth.accountKey,identity(token(a)).key);
        assert.equal(options.allowLegacyRenderRetry(a),true);assert.equal(options.allowLegacyRenderRetry(b),false);
        assert.equal(options.consumeLegacyRenderRetry(a),true);assert.equal(options.consumeLegacyRenderRetry(a),false);
        return {token:token(a),accountKey:identity(token(a)).key};};
      service.readCandidate=async port=>{assert.equal(port,1234);events.push('verify-shop');
        return {token:token(a),accountKey:identity(token(a)).key};};
      return service;
    },runSliderAttempt:()=>{throw new Error('unexpected slider');},
    activity:{begin:()=>{events.push('activity-begin');return ()=>events.push('activity-end');}}});
  assert.equal(result.token,token(a));assert.deepEqual(events,['open-target','activity-begin','recover-'+a,'activity-end','verify-shop']);
  assert.equal(service.closed,true);assert.deepEqual(await first.read(),beforeFirst);
  const afterRoot=await root.read();
  // The shared credential store holds target A's login settings. Its durable
  // verification fence is expected; B's account, queued work and all other
  // settings must remain unchanged.
  assert.equal(afterRoot.autoLogin[a].pendingLoginVerification,true);
  assert.match(afterRoot.autoLogin[a].pendingLoginGeneration,/^[0-9a-f-]{36}$/);
  delete afterRoot.autoLogin[a].pendingLoginVerification;
  delete afterRoot.autoLogin[a].pendingLoginVerificationAt;
  delete afterRoot.autoLogin[a].pendingLoginGeneration;
  assert.deepEqual(afterRoot,beforeRoot);
});

test('目标不存在、标识不匹配或无法解密时不运行登录',async()=>{
  for(const mode of ['invalid','missing','wrong-profile','bad-secret']){
    let made=0;const root=store(state(b));
    const target=store(mode==='wrong-profile'?state(b):{...state(a),vendor:{profileId:a,secret:'bad'}});
    const args={profileId:mode==='invalid'?'bad':a,rootStore:root,
      openProfile:async()=>{if(mode==='missing')throw new Error('not found');return target;},
      makeBitService:()=>()=>{},makeRecovery:()=>{made++;throw new Error('unexpected recovery');},runSliderAttempt:()=>{}};
    await assert.rejects(runLoginMaintenance(args));assert.equal(made,0,mode);
  }
});

test('维护入口会等待真实恢复结果，并在超时后停止而不重新提交',async()=>{
  const root=store({...state(a),autoLogin:{[a]:legacy(a)}});let attempts=0,closed=0;
  await assert.rejects(runLoginMaintenance({profileId:a,rootStore:root,openProfile:async()=>{throw new Error('unexpected');},
    makeBitService:()=>()=>{},runSliderAttempt:()=>{},timeoutMs:15,
    makeRecovery:()=>({recover:async()=>{attempts++;return await new Promise((_,reject)=>{
      setTimeout(()=>reject(Object.assign(new Error('timed out'),{code:'STOPPED'})),25);});},close:()=>{closed++;}})}),
    error=>error.code==='STOPPED');
  assert.equal(attempts,1);assert.equal(closed,2);
});

test('旧状态已变化时不创建恢复服务，也不操作浏览器',async()=>{
  for(const mode of ['missing','new-key','hidden','already-used','no-attempt','new-outcome']){
    let made=0;const row=legacy(a);
    if(mode==='new-key')row.challengeKey='';if(mode==='hidden')row.challengeHidden=true;
    if(mode==='already-used')row.legacyRenderRetryUsed=true;if(mode==='no-attempt')row.challengeAttempted=false;
    if(mode==='new-outcome')row.challengeOutcome='unconfirmed';
    const root=store({...state(a),autoLogin:mode==='missing'?{}:{[a]:row}});
    await assert.rejects(runLoginMaintenance({profileId:a,rootStore:root,openProfile:async()=>{throw new Error('unexpected');},
      makeBitService:()=>{throw new Error('unexpected');},makeRecovery:()=>{made++;},runSliderAttempt:()=>{}}),/旧验证状态已变化/);
    assert.equal(made,0,mode);
  }
});

test('维护入口不能将并发换入的新会话当作已经通过店铺认证',async()=>{
  for(const mode of ['valid','unknown','risk','mismatch','changed']){
    const root=store({...state(a),autoLogin:{[a]:legacy(a)}});let reads=0;
    const args={profileId:a,rootStore:root,openProfile:async()=>{throw new Error('unexpected');},
      makeBitService:()=>async()=>({ports:async()=>({[a]:1234})}),runSliderAttempt:()=>{},
      makeRecovery:()=>({recover:async()=>({token:token(a),accountKey:identity(token(a)).key}),close(){},
        readCandidate:async()=>{reads++;if(mode==='changed')await root.update(s=>{s.vendor.profileId=b;});
          if(mode==='unknown')return null;if(mode==='risk')return {waitReason:'risk',security:true};
          return {token:mode==='mismatch'?token(b):token(a),accountKey:identity(token(a)).key};}})};
    if(mode==='valid')assert.equal((await runLoginMaintenance(args)).token,token(a));
    else await assert.rejects(runLoginMaintenance(args),/登录状态尚未确认/);
    assert.equal(reads,1,mode);
  }
});

test('真实恢复代码遇到并发替换的同账号会话，维护入口仍须查询店铺',async()=>{
  for(const verify of ['valid','risk']){
    const root=store({...state(a),autoLogin:{[a]:legacy(a)}}),newToken='x.'+
      Buffer.from(JSON.stringify({uid:a,coId:'company',exp:200})).toString('base64url')+'.x';
    let checks=0;
    const args={profileId:a,rootStore:root,openProfile:async()=>{throw new Error('unexpected');},
      makeBitService:()=>async()=>({ports:async()=>({[a]:1234})}),runSliderAttempt:()=>{},
      makeRecovery:options=>{const recovery=new LoginRecovery(options),original=recovery.recover.bind(recovery);
        recovery.recover=async(...params)=>{await root.update(s=>{s.vendor.secret=Buffer.from(JSON.stringify({token:newToken})).toString('base64');});
          return original(...params);};
        recovery.readCandidate=async()=>{checks++;return verify==='valid'?{token:newToken,accountKey:identity(newToken).key}:
          {waitReason:'risk',security:true};};return recovery;}};
    if(verify==='valid')assert.equal((await runLoginMaintenance(args)).token,newToken);
    else await assert.rejects(runLoginMaintenance(args),/登录状态尚未确认/);
    assert.equal(checks,1,verify);
  }
});
