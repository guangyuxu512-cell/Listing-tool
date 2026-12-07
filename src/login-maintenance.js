import {identity} from './live-fetch.js';

// This entry point intentionally has no workspace, renderer, task runner,
// remote agent or feedback delivery. It operates on exactly one saved profile.
export async function runLoginMaintenance({profileId,rootStore,openProfile,makeBitService,
  makeRecovery,runSliderAttempt,activity,onStatus=()=>{},timeoutMs=180000}){
  if(!/^[a-f0-9]{32}$/.test(String(profileId||'')))throw new Error('维护窗口标识无效');
  const root=await rootStore.read();
  const store=String(root.vendor?.profileId||'').toLowerCase()===profileId?rootStore:
    await openProfile(profileId,root);
  const state=await store.read();
  if(String(state.vendor?.profileId||'').toLowerCase()!==profileId||!state.vendor?.secret)
    throw new Error('维护窗口的账号配置不匹配');
  let saved,account;
  try{saved=JSON.parse(store.decrypt(state.vendor.secret));account=identity(saved.token);}
  catch{throw new Error('维护窗口的账号配置无法读取');}
  const login=root.autoLogin?.[state.vendor.profileId];
  if(!login?.enabled||!login.secret||login.accountKey!==account.key||login.submitted!==true||
    !login.tabId||login.challengeAttempted!==true||login.challengePassed===true||login.challengeHidden===true||
    login.challengeAttempts!==3||login.challengeOutcome!=='not_attempted'||login.challengeReason||
    login.legacyRenderRetryUsed||!login.challengeKey)
    throw new Error('维护窗口的旧验证状态已变化，需要重新核对');
  let consumed=false;
  const bitService=makeBitService(store);
  const recovery=makeRecovery({store,credentialsStore:rootStore,bitService,
    runSliderAttempt,activity,boundProfileId:profileId,onStatus,requireLegacyReservation:true,
    allowLegacyRenderRetry:id=>String(id).toLowerCase()===profileId&&!consumed,
    consumeLegacyRenderRetry:id=>{
      if(String(id).toLowerCase()!==profileId||consumed)return false;
      consumed=true;return true;
    }});
  let timedOut=false;
  const timer=setTimeout(()=>{timedOut=true;recovery.close();},timeoutMs);
  try{
    const result=await recovery.recover({...saved,accountKey:account.key,companyKey:account.companyKey},
      {profileId:state.vendor.profileId,secret:state.vendor.secret});
    // A concurrently replaced token can make recover() return early. Verify
    // the current same-account browser session against the shop API instead
    // of interpreting that early return or a passed challenge as login.
    const current=await store.read();
    if(current.vendor?.profileId!==state.vendor.profileId||!current.vendor?.secret)
      throw new Error('维护窗口的账号配置已变化');
    let candidate,owner;
    try{candidate=JSON.parse(store.decrypt(current.vendor.secret));owner=identity(candidate.token);}
    catch{throw new Error('维护窗口的会话无法读取');}
    if(owner.key!==account.key||result?.token!==candidate.token)throw new Error('维护窗口的会话已变化');
    const bit=await bitService(),port=(await bit.ports())[profileId];
    if(!port)throw new Error('维护窗口未连接');
    const verified=await recovery.readCandidate(port,{...candidate,accountKey:owner.key,companyKey:owner.companyKey});
    const after=await store.read();
    if(timedOut||!verified?.token||verified.waitReason||verified.token!==candidate.token||verified.accountKey!==owner.key||
      after.vendor?.profileId!==state.vendor.profileId||after.vendor?.secret!==current.vendor.secret)
      throw new Error('维护窗口的登录状态尚未确认');
    return verified;
  }finally{clearTimeout(timer);recovery.close();}
}
