import {createHash} from 'node:crypto';

const stopped = () => Object.assign(new Error('已停止'),{code:'STOPPED'});
const pause=(ms,signal)=>new Promise((resolve,reject)=>{
  if(signal?.aborted)return reject(stopped());
  const timer=setTimeout(()=>{signal?.removeEventListener('abort',abort);resolve();},ms);
  const abort=()=>{clearTimeout(timer);signal.removeEventListener('abort',abort);reject(stopped());};
  signal?.addEventListener('abort',abort,{once:true});
});

export class RemoteCarrierLock {
  constructor({client,token,profileId,accountKey,checkListing=false,sleep=pause,heartbeatMs=120000}) {
    if(!/^[a-f0-9]{32}$/i.test(String(profileId||''))||!/^[a-f0-9]{64}$/.test(String(accountKey||''))||!token)
      throw new Error('资料协调配置无效');
    Object.assign(this,{client,token,profileId,accountKey,checkListing,sleep,heartbeatMs});
  }
  keyHash(key) { return createHash('sha256').update(String(key)).digest('hex'); }
  body(leaseId) { return {profileId:this.profileId,accountHash:this.accountKey,leaseId}; }

  async acquire(key,{signal,tryOnly=false}={}) {
    for(;;) {
      if(signal?.aborted)throw stopped();
      const response=await this.client.claimCarrier(this.token,{profileId:this.profileId,
        accountHash:this.accountKey,carrierHash:this.keyHash(key)});
      if(response?.acquired===true && /^[a-f0-9]{32}$/.test(String(response.leaseId||''))) {
        const id=response.leaseId,body=this.body(id);let finished=false,writing=false;
        const timer=setInterval(()=>{
          if(!finished&&!writing)this.client.touchCarrier(this.token,body).catch(()=>{});
        },this.heartbeatMs);
        timer.unref?.();
        const release=async({hold=false,succeeded=false}={})=>{
          if(finished)return;finished=true;clearInterval(timer);
          // A writing lease must remain on the server when the result is
          // unknown. A reserved lease can simply be discarded.
          if(hold&&writing)return;
          await this.releaseLease(id,writing&&!hold,writing&&succeeded);
        };
        release.remoteLeaseId=id;
        release.beginWrite=async listing=>{
          if(finished||signal?.aborted)throw stopped();
          const reply=await this.client.markCarrierWriting(this.token,this.checkListing?{...body,listing}:body);
          if(this.checkListing&&reply?.ok!==true){
            if(reply?.existing===true)throw Object.assign(new Error('该店已有提交，请核对原记录'),{code:'existing_listing_pending'});
            throw new Error('上架记录未核实，本次未提交');
          }
          writing=true;
        };
        if(signal?.aborted){await release();throw stopped();}
        return release;
      }
      if(response?.acquired!==false)throw new Error('资料协调服务返回格式无效');
      if(tryOnly)return null;
      await this.sleep(2000,signal);
    }
  }

  async releaseLease(leaseId,confirmed,succeeded=false){
    if(!/^[a-f0-9]{32}$/.test(String(leaseId||'')))throw new Error('资料占用编号无效');
    // The relay accepts a repeated release for the same lease, even if the
    // first response was lost. Never repeat acquire, mark-writing or submit.
    const body={...this.body(leaseId),confirmed,...(this.checkListing&&succeeded?{succeeded:true}:{})};
    const release=()=>this.client.releaseCarrier(this.token,body);
    const result=await release().catch(error=>{
      if(error.status&&error.status<500)throw error;
      return release();
    });
    if(result?.released!==true)throw new Error('上架资料结果待确认');
  }

  releaseConfirmed(leaseId,succeeded=false){return this.releaseLease(leaseId,true,succeeded);}
}
