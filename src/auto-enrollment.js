import {randomUUID} from 'node:crypto';
import {hostname} from 'node:os';
import {RemoteClient,normalizeRemoteBase} from './remote-client.js';
import {sameWindow,windowBinding,vendorAccountKey as account} from './window-binding.js';

const id=/^[a-f0-9]{32}$/;
const installationToken=/^lst_installation_[A-Za-z0-9_-]{32,100}$/;
const workerToken=/^lst_worker_[A-Za-z0-9_-]{32,100}$/;

// One trusted installation credential automatically enrolls its configured
// profiles. Existing receiver tokens and in-flight tasks are never replaced.
export class AutoEnrollment {
  constructor({rootStore,anchorStores,clientFactory=base=>new RemoteClient(base),normalizeBase=normalizeRemoteBase}){
    Object.assign(this,{rootStore,anchorStores,clientFactory,normalizeBase});this.installing=null;
  }
  async installation(){
    if(this.installing)return this.installing;
    this.installing=this._installation().finally(()=>{this.installing=null;});
    return this.installing;
  }
  async _installation(){
    let root=await this.rootStore.read(),saved=root.remoteInstallation;
    if(saved?.secret){
      const secret=this.rootStore.decrypt(saved.secret);
      if(!id.test(String(saved.id||''))||!installationToken.test(secret))throw new Error('设备凭据不可用');
      return {id:saved.id,base:this.normalizeBase(saved.base),secret};
    }
    const anchors=[];
    for(const candidate of this.anchorStores()){
      try{
        const value=await candidate.read(),remote=value.remote,profile=String(value.vendor?.profileId||'').toLowerCase();
        if(!remote?.enabled||!id.test(profile)||remote.profileId!==profile||!id.test(String(remote.workerId||''))||
          !remote.workerToken||account(candidate,value)!==remote.accountKey)continue;
        const secret=candidate.decrypt(remote.workerToken);
        if(!workerToken.test(secret))continue;
        anchors.push({workerId:remote.workerId,profileId:profile,accountKey:remote.accountKey,secret,base:this.normalizeBase(remote.base)});
      }catch{/* A damaged profile cannot prevent other profiles from being used. */}
    }
    let anchor=saved?.anchorWorkerId?anchors.find(value=>value.workerId===saved.anchorWorkerId):anchors[0];
    if(!anchor)return null;
    if(!saved?.id){
      const pending={id:randomUUID().replaceAll('-',''),anchorWorkerId:anchor.workerId,base:anchor.base};
      await this.rootStore.update(state=>{if(!state.remoteInstallation?.id)state.remoteInstallation=pending;});
      root=await this.rootStore.read();saved=root.remoteInstallation;
    }
    if(!id.test(String(saved.id||''))||saved.anchorWorkerId!==anchor.workerId||this.normalizeBase(saved.base)!==anchor.base)
      throw new Error('设备绑定不一致');
    const tried=new Set();let result;
    for(;;){
      tried.add(anchor.workerId);
      try{
        result=await this.clientFactory(anchor.base).bootstrapInstallation(anchor.secret,
          {installationId:saved.id,profileId:anchor.profileId,accountKey:anchor.accountKey});
        break;
      }catch(error){
        // Only a definite credential rejection allows trying another anchor.
        // A previous timeout may still have committed the same device ID; the
        // relay will reject a conflicting anchor and the UI must report it.
        if(error?.status!==401&&error?.status!==403)throw error;
        const next=anchors.find(value=>!tried.has(value.workerId)&&value.base===anchor.base);
        if(!next)throw error;
        await this.rootStore.update(state=>{
          if(state.remoteInstallation?.id!==saved.id||state.remoteInstallation?.anchorWorkerId!==anchor.workerId||state.remoteInstallation?.secret)
            throw new Error('设备绑定已变化');
          state.remoteInstallation.anchorWorkerId=next.workerId;
        });
        anchor=next;
      }
    }
    if(result?.installationId!==saved.id||!installationToken.test(String(result.installationToken||'')))throw new Error('设备接入结果无效');
    const encrypted=this.rootStore.encrypt(result.installationToken);
    await this.rootStore.update(state=>{
      if(state.remoteInstallation?.id!==saved.id||state.remoteInstallation?.anchorWorkerId!==anchor.workerId)
        throw new Error('设备绑定已变化');
      if(!state.remoteInstallation.secret)state.remoteInstallation.secret=encrypted;
    });
    root=await this.rootStore.read();
    return {id:saved.id,base:anchor.base,secret:this.rootStore.decrypt(root.remoteInstallation.secret)};
  }
  async enroll(store){
    const before=await store.read(),profileId=String(before.vendor?.profileId||'').toLowerCase(),owner=account(store,before);
    if(!id.test(profileId)||!owner||!before.vendor?.secret||before.remote?.workerToken||before.remote?.enabled===false||
      before.remote?.active||Object.keys(before.remote?.activeTasks||{}).length)return false;
    const install=await this.installation();if(!install)return false;
    const current=await store.read();
    if(!sameWindow(current,windowBinding(before))||account(store,current)!==owner||
       current.remote?.workerToken||current.remote?.enabled===false)return false;
    const device=String(hostname()||'设备').replace(/[\x00-\x1f\x7f]/g,' ').trim().slice(0,32)||'设备';
    const profile=String(before.vendor.profileName||'比特窗口').replace(/[\x00-\x1f\x7f]/g,' ').trim()||'比特窗口';
    const name=`${device} · ${profile}`.slice(0,80);
    const result=await this.clientFactory(install.base).registerInstallationWindow(install.secret,
      {installationId:install.id,profileId,accountKey:owner,name});
    if(result?.profileId!==profileId||!id.test(String(result.workerId||''))||!workerToken.test(String(result.workerToken||'')))
      throw new Error('窗口接入结果无效');
    const encrypted=store.encrypt(result.workerToken);let saved=false;
    await store.update(state=>{
      if(!sameWindow(state,windowBinding(before))||account(store,state)!==owner||
        state.remote?.workerToken||state.remote?.enabled===false||state.remote?.active||Object.keys(state.remote?.activeTasks||{}).length)return;
      state.remote={base:install.base,workerId:result.workerId,profileId,accountKey:owner,
        workerToken:encrypted,enabled:true,active:null};saved=true;
    });
    return saved;
  }
  async ensureBound(store){
    const before=await store.read(),remote=before.remote,profileId=String(before.vendor?.profileId||'').toLowerCase();
    const owner=account(store,before);
    if(!remote?.enabled||!remote.workerToken||!owner||remote.accountKey!==owner||remote.profileId!==profileId||!id.test(profileId))return false;
    const install=await this.installation();
    if(!install||this.normalizeBase(remote.base)!==install.base)return false;
    const current=await store.read();
    if(!sameWindow(current,windowBinding(before))||!current.remote?.enabled||
       current.remote.workerId!==remote.workerId||current.remote.workerToken!==remote.workerToken||
       current.remote?.profileId!==profileId||current.remote?.accountKey!==owner||account(store,current)!==owner)return false;
    const secret=store.decrypt(remote.workerToken);
    if(!workerToken.test(secret))throw new Error('原窗口凭据不可用');
    const result=await this.clientFactory(install.base).adoptInstallationWindow(secret,
      {installationId:install.id,installationToken:install.secret,profileId,accountKey:owner});
    if(result?.workerId!==remote.workerId||result?.profileId!==profileId)throw new Error('原窗口接入结果无效');
    return true;
  }
}
