import {setTimeout as delay} from 'node:timers/promises';
import {identity} from './live-fetch.js';
import {hasPendingLoginVerification,isInMemoryLoginPending} from './login-recovery.js';
import {loginCheckFor} from './window-binding.js';
import {withCancellation} from './vendor-pacer.js';
import {LOGIN_IDLE_MS} from './login-round.js';

const stopped=signal=>Object.assign(new Error(signal?.reason?.name==='TimeoutError'?'等待验证超时，未发送':'已停止'),
  {code:signal?.reason?.name==='TimeoutError'?'PRE_SEND_TIMEOUT':'STOPPED',beforeRequest:true});

// This gate is local to one workspace/profile. It never submits or retries a
// platform request; the login service has its own read-only confirmation path.
export function createLoginWriteGate({store,credentialsStore,requestProbe=()=>{},sleep=delay}){
  const checkNow=({profileId,accountKey})=>{
    let state,shared;
    try{state=store.readCurrent();shared=credentialsStore.readCurrent();}
    catch(error){
      if(error?.code==='STATE_UPDATE_PENDING')throw error;
      throw Object.assign(new Error('登录验证状态暂时无法读取，未发送'),{code:'AUTH',beforeRequest:true,cause:error});
    }
    if(!state||typeof state!=='object'||!shared||typeof shared!=='object')
      throw Object.assign(new Error('登录验证状态暂时无法读取，未发送'),{code:'AUTH',beforeRequest:true});
    let account,token;
    try{token=JSON.parse(store.decrypt(state.vendor?.secret||'')).token;account=identity(token).key;}catch{}
    if(!profileId||state.vendor?.profileId!==profileId||!accountKey||account!==accountKey)
      throw Object.assign(new Error('聚水潭账号设置已变化，请核对'),{code:'AUTH',beforeRequest:true});
    const login=loginCheckFor(shared,profileId,accountKey);
    return !isInMemoryLoginPending(profileId,accountKey,state.vendor.secret,token)&&!hasPendingLoginVerification(login);
  };
  const wait=async({profileId,accountKey,signal,isCancelled=()=>false,background=false})=>{
    const deadline=AbortSignal.timeout(LOGIN_IDLE_MS);
    signal=signal?AbortSignal.any([signal,deadline]):deadline;
    for(;;){
      if(signal?.aborted||isCancelled())throw stopped(signal);
      try{await withCancellation(store.read(),signal,isCancelled);await withCancellation(credentialsStore.read(),signal,isCancelled);}
      catch(error){
        if(error?.code==='STOPPED'||error?.code==='PRE_SEND_TIMEOUT')throw error;
        throw Object.assign(new Error('登录验证状态暂时无法读取'),{code:'AUTH',beforeRequest:true,cause:error});
      }
      let ready;
      try{ready=checkNow({profileId,accountKey});}
      catch(error){
        if(error?.code!=='STATE_UPDATE_PENDING')throw error;
        try{await sleep(250,undefined,{signal});}catch{throw stopped(signal);}
        continue;
      }
      if(signal?.aborted||isCancelled())throw stopped(signal);
      if(ready)return;
      if(background)throw Object.assign(new Error('登录验证结果待确认'),{code:'AUTH',beforeRequest:true});
      try{Promise.resolve(requestProbe()).catch(()=>{});}catch{}
      try{await sleep(1000,undefined,{signal});}catch{throw stopped(signal);}
    }
  };
  wait.checkNow=checkNow;
  return wait;
}
