import {CHANNEL_URL,canClosePage,pageSignature,uniquePort} from './login-window.js';

// Chromium keeps our login fragment on the final redirect. It is proof
// only on the original tab of the original Bit instance.
function ownedRedirect(p,s,instance){
  return s?.owned&&s.freshOwnedGeneration&&s.lastLoginVerified&&s.freshOwnedBrowser===instance&&
    p.id===s.tabId&&/^[0-9a-f-]{36}$/.test(s.freshOwnedNonce||'')&&
    p.url===CHANNEL_URL+'#siyu-jst-login-'+s.freshOwnedNonce;
}

// One per workspace. Only actual browser use delays cleanup. Direct API
// reads and publishing other items do not hold a browser open.
export class BitWindowRelease{
  constructor(owner){this.owner=owner;this.users=0;}
  cancel(){clearTimeout(this.timer);this.ticket=null;}
  reset(){this.cancel();this.opened=null;}
  async identify(profileId,port,opened){
    const instance=await this.owner.browserInstanceId(port);
    if(opened&&instance)this.opened={profileId,port,instance};
    return instance;
  }
  async acquire(){
    while(this.closing)await this.closing.catch(()=>{});
    this.users++;
    let held=true;
    return ()=>{
      if(!held)return;
      held=false;
      this.users--;
      if(this.users===0&&this.ticket)void this.flush();
    };
  }
  binding(id){
    const o=this.owner,v=o.store.readCurrent().vendor;
    const s=o.credentialsStore.readCurrent().autoLogin?.[id];
    if(o.closed||v?.profileId!==id||!v.secret||s?.pendingLoginVerification||s?.loginRejected||
       (s?.unconfirmedRetryUsed&&!s.unconfirmedChallengeCleared))return null;
    return {vendor:v.secret,setting:s?.secret,account:s?.accountKey,tab:s?.tabId,nonce:s?.freshOwnedNonce};
  }
  async request({profileId,port,instance,reason,onClosed}){
    try{
      const binding=this.binding(profileId);
      if(!binding||!instance||!port)return;
      const opened=this.opened?.profileId===profileId&&this.opened.port===port&&this.opened.instance===instance;
      const prior=this.ticket;
      const same=prior&&prior.instance===instance&&prior.profileId===profileId&&prior.port===port&&
        prior.binding.account===binding.account&&prior.binding.setting===binding.setting;
      if(same&&reason==='detail_verified'&&prior.binding.vendor===binding.vendor){
        prior.opened||=opened;
      }else{
        this.cancel();
        this.ticket={profileId,port,instance,reason,opened,onClosed,binding,tries:0};
      }
      await this.flush(true);
    }catch{this.owner.logEvent({event:'bit_window_close_skipped',profileId,gate:'window',status:'state_changed'});}
  }
  async flush(initial=false){
    const t=this.ticket;
    if(!t||this.checking)return;
    clearTimeout(this.timer);
    this.checking=true;
    const event=(name,status)=>this.owner.logEvent({event:'bit_window_'+name,profileId:t.profileId,gate:'window',status});
    try{
      const status=await this.tryClose(t,initial).catch(()=>'close_error');
      if(t!==this.ticket)return;
      if(status==='closed'){
        this.reset();event('closed',t.reason);
        try{await t.onClosed?.();}catch{event('close_skipped','state_changed');}
        return;
      }
      if(t.status!==status)event(status==='close_error'?'close_failed':'close_skipped',status);
      t.status=status;
      if(['changed','gone','user_page'].includes(status)||++t.tries>=10)this.cancel();
    }finally{
      this.checking=false;
      if(this.ticket&&!this.users){
        this.timer=setTimeout(()=>void this.flush(),[1000,3000,8000][this.ticket.tries-1]||15000);
        this.timer.unref?.();
      }
    }
  }
  async tryClose(t,initial){
    const o=this.owner,{profileId:id,port,instance}=t;
    const current=()=>{
      const b=this.binding(id);
      return this.ticket===t&&b&&Object.keys(t.binding).every(k=>b[k]===t.binding[k]);
    };
    const busy=()=>this.users||o.windowInUse()||o.switchingWindow||
      (o.pending&&!(initial&&t.reason==='login_recovered'));
    if(!current())return 'changed';
    if(busy())return 'in_use';
    const bit=await o.bitService();
    if(!bit?.close)return 'changed';
    const ports=()=>{bit.resetCache?.();return bit.ports();};
    const before=await ports();
    if(!before[id])return t.sent?'closed':'gone';
    if(!uniquePort(before,id,port)||await o.browserInstanceId(port)!==instance)return 'changed';
    if(t.sent&&Date.now()-t.sent<5000)return 'exiting';
    const pages=await o.pages(port),s=o.credentialsStore.readCurrent().autoLogin?.[id]||{};
    const own=p=>ownedRedirect(p,s,instance);
    if(t.reason!=='login_recovered'&&!t.opened&&!pages.some(own))return 'user_page';
    if(!pages.every(p=>canClosePage(p,s)||own(p)))return 'user_page';
    if(!await o.isSliderWorkerIdle())return 'worker_busy';
    if(!await o.challengeScopeClear(port,pages))return 'verification_pending';
    if(await o.browserInstanceId(port)!==instance||!uniquePort(await ports(),id,port)||
      pageSignature(pages)!==pageSignature(await o.pages(port))||!current())return 'changed';
    if(busy())return 'in_use';
    try{
      this.closing=(async()=>{
        t.sent=Date.now();
        try{await bit.close(id);}catch{if((await ports())[id]){t.sent=0;return 'close_error';}}
        return (await ports())[id]?'exiting':'closed';
      })();
      return await this.closing;
    }finally{this.closing=null;}
  }
}
