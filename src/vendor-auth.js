import {randomUUID} from 'node:crypto';
import {identity} from './live-fetch.js';
import {refreshVendorSession} from './vendor-refresh.js';
import {withSignal} from './vendor-pacer.js';
import {listShops} from './shops.js';

// A workspace can request several shops' freight templates concurrently. Share
// the live-session refresh for that workspace so its own encrypted save is
// not mistaken for a different account being selected by the user.
export function createVendorAuth({store,boundProfile,bitService,openSession,recoverLogin,activeRecovery,waitForWrite,
  verifySession=listShops}) {
  let refreshing=null;

  async function readAuth(refresh,requireUsable=false,background=false,signal) {
    if(signal?.aborted)throw Object.assign(new Error('已停止'),{code:'STOPPED',beforeRequest:true});
    const state=await withSignal(store.read(),signal);
    if(!state.vendor.secret || (boundProfile && state.vendor.profileId!==boundProfile.id))
      throw new Error('请先读取聚水潭登录');
    let saved,expires;
    try {
      saved=JSON.parse(store.decrypt(state.vendor.secret));
      const who=identity(saved.token);
      expires=who.expires;
      saved={...saved,accountKey:who.key,companyKey:who.companyKey};
    } catch { throw new Error('聚水潭登录信息无法读取，请重新获取'); }
    const usable=async value=>{
      if(requireUsable&&typeof waitForWrite==='function'){
        const binding={profileId:state.vendor.profileId,accountKey:value.accountKey,signal,background};
        for(;;){
          await waitForWrite(binding);
          if(typeof waitForWrite.checkNow!=='function')break;
          let current;
          try{
            if(!waitForWrite.checkNow(binding))continue;
            current=store.readCurrent();
          }catch(error){
            if(error?.code==='STATE_UPDATE_PENDING')continue;
            if(error?.code==='AUTH')throw error;
            throw Object.assign(new Error('聚水潭登录信息无法读取，未发送'),{code:'AUTH',beforeRequest:true,cause:error});
          }
          let latest,who;
          try{latest=JSON.parse(store.decrypt(current.vendor.secret));who=identity(latest.token);}
          catch{throw Object.assign(new Error('聚水潭登录信息无法读取'),{code:'AUTH',beforeRequest:true});}
          if(current.vendor.profileId!==binding.profileId||who.key!==binding.accountKey)
            throw Object.assign(new Error('聚水潭账号设置已变化，请核对'),{code:'AUTH',beforeRequest:true});
          return {...latest,accountKey:who.key,companyKey:who.companyKey};
        }
      }
      return value;
    };
    if(!refresh){
      const pending=requireUsable?activeRecovery?.(saved):null;
      if(pending){
        if(!background)return usable(await withSignal(pending,signal));
        throw Object.assign(new Error('聚水潭登录恢复中'),{code:'AUTH'});
      }
      if(requireUsable&&(!saved.gwfp||(Number.isFinite(expires)&&expires<=Date.now()/1000))){
        if(recoverLogin){
          const recovery=recoverLogin(saved);
          if(!background)return usable(await withSignal(recovery,signal));
          void recovery.catch(()=>{});
        }
        throw Object.assign(new Error('聚水潭登录已失效，请重新读取登录'),{code:'AUTH'});
      }
      return usable(saved);
    }
    const synced=await refreshVendorSession({saved,profileId:state.vendor.profileId,
      readPorts:async()=>(await bitService()).ports(),openSession});
    if(synced.live){
      // A browser token can exist before its login or verification succeeds.
      // Never make a replacement available to other stores without a real,
      // read-only authenticated request under that token.
      if(synced.auth.token!==saved.token)await verifySession(synced.auth);
      const encrypted=store.encrypt(JSON.stringify(synced.auth));
      await store.update(next=>{
        // A real account/profile change during this refresh must still win.
        if(next.vendor.profileId!==state.vendor.profileId || next.vendor.secret!==state.vendor.secret)
          throw new Error('账号设置已更新，请重试');
        next.vendor.secret=encrypted;
        if(synced.changed){next.vendor.revision=randomUUID();next.selected.freightByShop={};next.selected.shopSettings={};next.selected.shopIds=[];}
        else if(!next.vendor.revision)next.vendor.revision=randomUUID();
      });
    }
    return usable(synced.auth);
  }

  return function vendorAuth({refresh=false,requireUsable=false,background=false,signal}={}) {
    if(!refresh)return readAuth(false,requireUsable,background,signal);
    if(!refreshing){
      const current=readAuth(true);
      refreshing=current;
      current.then(()=>{if(refreshing===current)refreshing=null;},()=>{if(refreshing===current)refreshing=null;});
    }
    return refreshing;
  };
}
