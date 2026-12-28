import {identity} from './live-fetch.js';

// A token refresh keeps the revision. Changing the selected window or
// signing in to a different account creates a new revision, even on A→B→A.
export function windowBinding(state){
  return {profileId:state.vendor?.profileId||'',accountVersion:state.vendor?.revision||'',cloudBase:state.cloud?.base||''};
}
export function sameWindow(state,expected){
  const current=windowBinding(state);
  return current.profileId===expected.profileId&&current.accountVersion===expected.accountVersion&&
    (expected.cloudBase===undefined||current.cloudBase===expected.cloudBase);
}
export function assertWindow(state,expected){
  if(expected!==undefined&&!sameWindow(state,expected))throw new Error('窗口或账号已变化，请重新选择');
}
export function vendorAccountKey(store,state){
  try{return identity(JSON.parse(store.decrypt(state.vendor.secret)).token).key;}catch{return '';}
}

export function loginCheckFor(shared,profileId,accountKey){
  const active=shared.autoLogin?.[profileId];
  return !active?.accountKey||active.accountKey===accountKey?active:shared.loginChecksV1?.[profileId+'/'+accountKey];
}

// A browser number or shop name is not a platform identity. Return a label,
// never the other workspace's account key or session.
export async function duplicateLogin(peers,store,profileId,key){
  if(!key||!profileId)return '';
  for(const other of peers){
    if(other===store)continue;
    const state=await other.read();
    if(!state.vendor?.profileId||state.vendor.profileId===profileId)continue;
    if(vendorAccountKey(other,state)===key)
      return state.vendor.profileName?.match(/^\d+\s*号/)?.[0]||'其他窗口';
  }
  return '';
}
