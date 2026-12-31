import {RemoteAgent,finalReport,safeProgress} from './remote-agent.js';

const idPattern=/^[a-f0-9]{32}$/;
const leasePattern=/^lst_lease_[A-Za-z0-9_-]{32,100}$/;

// A window keeps one account connection, while separately leased AI jobs
// can run for different stores and report their results independently.
export class StoreRemoteAgent extends RemoteAgent {
  constructor(options){
    super({...options,intervalMs:options.intervalMs??3000,catalogMs:options.catalogMs??60000});
    this.executions=new Map();this.updateTails=new Map();this.heartbeats=new Map();this.controllers=new Map();
    this.canClaim=options.canClaim||(()=>true);this.busyShops=options.busyShops||(()=>[]);
    this.stopTask=options.stopTask||(()=>{});
    this.onLocalTask=options.onLocalTask||(()=>{});this.onLocalProgress=options.onLocalProgress||(()=>{});
    this.enroll=options.enroll||null;this.nextEnrollment=0;
    this.ensureInstallation=options.ensureInstallation||null;this.nextInstallation=0;this.installationInFlight=null;
    this.installationStatus='';this.onInstallationStatus=options.onInstallationStatus||(()=>{});
    this.activity=options.activity||null;
    this.onReportingIssue=options.onReportingIssue||(()=>{});
    this.missedHeartbeats=0;
    this.newTasksOnly=options.newTasksOnly===true;
    if(this.enroll)this.status='等待自动接入';
    this.quiescing=false;this.claiming=false;
  }
  requestStop(taskId,task){
    if(!task?.stopRequested)return;
    this.controllers.get(taskId)?.abort();
    this.stopTask(taskId);
  }
  setInstallationStatus(value){
    if(this.installationStatus===value)return;
    this.installationStatus=value;
    try{this.onInstallationStatus(value||this.status);}catch{}
  }
  stopByUi(taskId){
    if(!this.executions.has(taskId))return false;
    this.controllers.get(taskId)?.abort();this.stopTask(taskId);return true;
  }
  stopAllByUi(){
    this.quiescing=true;
    for(const taskId of this.executions.keys())this.stopByUi(taskId);
  }
  activeMap(remote){
    const active={...(remote.activeTasks||{})};
    if(remote.active?.taskId&&!active[remote.active.taskId])active[remote.active.taskId]=remote.active;
    return active;
  }
  async saveTask(taskId,change){
    await this.store.update(state=>{
      const remote=state.remote;
      if(remote?.active?.taskId===taskId)Object.assign(remote.active,change);
      else if(remote?.activeTasks?.[taskId])Object.assign(remote.activeTasks[taskId],change);
    });
  }
  async clearTask(taskId){
    await this.store.update(state=>{
      if(state.remote?.active?.taskId===taskId)state.remote.active=null;
      if(state.remote?.activeTasks)delete state.remote.activeTasks[taskId];
    });
    this.heartbeats.delete(taskId);
  }
  async syncTask(taskId,payload){
    const state=await this.state();if(!state)return;
    const active=this.activeMap(state.remote)[taskId];if(!active)return;
    const lease=this.store.decrypt(active.lease);
    const hb=await state.client.heartbeat(state.token,{profileId:state.remote.profileId,taskId,lease});
    this.heartbeats.set(taskId,this.now());
    this.requestStop(taskId,hb?.task);
    if(hb?.task?.status==='completed'||(hb?.task?.status==='attention'&&!hb.task.requiresReview)){
      await this.clearTask(taskId);return;
    }
    if(!Number.isInteger(hb?.sequence))throw new Error('远程任务状态无效');
    const result=await state.client.update(state.token,taskId,{profileId:state.remote.profileId,lease,
      sequence:hb.sequence+1,...payload});
    if(payload.status!=='running'&&['completed','attention'].includes(result?.status))await this.clearTask(taskId);
  }
  progressTask(taskId,value){
    if(!this.executions.has(taskId))return;
    const tail=this.updateTails.get(taskId)||Promise.resolve();
    this.updateTails.set(taskId,tail.then(()=>this.syncTask(taskId,{status:'running',progress:safeProgress(value)})).catch(()=>{}));
  }
  async finishTask(taskId,outcome){
    await this.updateTails.get(taskId);this.updateTails.delete(taskId);
    const final=finalReport(outcome);await this.saveTask(taskId,{final});
    try{
      await this.syncTask(taskId,final);this.status='已连接';
      const current=await this.state();
      return !!final.requiresReview||!current||!!this.activeMap(current.remote)[taskId];
    } catch {this.status='结果待同步';return true;}
  }
  beginTask(task,{recover=false}={}){
    const id=task.taskId;if(this.executions.has(id))return;
    const finishActivity=this.activity?.begin();
    let uncertain=true;
    this.status='远程任务执行中';
    const controller=new AbortController();this.controllers.set(id,controller);
    const targets=Array.isArray(task.payload?.targets)?task.payload.targets:(Array.isArray(task.targets)?task.targets:[]);
    const origin={profileId:task.profileId,accountKey:task.accountKey};
    // The shared publisher can outlive this execution. A later recovery of the
    // same task gets its own hooks, never the previous execution's callbacks.
    let ended=false;
    const hooks={onProgress:value=>{
      if(ended)return;
      this.progressTask(id,value);try{this.onLocalProgress(id,safeProgress(value),origin);}catch{}
    },signal:controller.signal};
    const notice=async outcome=>{
      if(outcome)ended=true;
      try{await this.onLocalTask({taskId:id,targets,outcome,recover,...origin});}catch{}
    };
    const work=Promise.resolve().then(async()=>{
      await notice(null);return recover?this.recover(id,hooks):this.execute(task,hooks);
    }).then(async outcome=>{
      const result=outcome||{status:'error',error:'窗口中断，结果待核对',requiresReview:true};
      await notice(result);return this.finishTask(id,result);
    },async error=>{
      const result={status:'error',error:error?.message||'远程任务失败',requiresReview:!!error?.requiresReview,
        ...(error?.notSubmitted===true?{notSubmitted:true}:{})};
      await notice(result);return this.finishTask(id,result);
    }).then(value=>{uncertain=!!value;},()=>{this.status='结果待同步';})
      .finally(()=>{this.executions.delete(id);this.controllers.delete(id);finishActivity?.(uncertain);});
    this.executions.set(id,work);
    // A claim may finish after window shutdown started. Save its lease, then
    // stop it through the normal result-reporting path without submitting it.
    if(this.quiescing)this.stopByUi(id);
  }
  async tick(){
    if(this.closed||this.ticking)return;
    this.ticking=true;
    try{
      let state=await this.state();
      if(!state&&this.enroll&&this.now()>=this.nextEnrollment){
        this.nextEnrollment=this.now()+30000;
        await this.enroll(this.store);
        state=await this.state();
      }
      if(!state){
        const current=await this.store.read();
        if(current.remote?.enabled&&current.remote.workerToken&&!this.quiescing)
          this.onReportingIssue('mismatch',current.vendor);
        if(this.enroll){const saved=current;
          if(saved.remote?.enabled===false)this.status='已停用';
          else if(!saved.remote?.workerToken)this.status='等待自动接入';}
        return;
      }
      const active=this.activeMap(state.remote);
      let capabilities;
      try{
        capabilities=await state.client.heartbeat(state.token,{profileId:state.remote.profileId});
      }catch(error){
        const current=await this.store.read();
        if(!this.closed&&!this.quiescing&&this.stillBound(state,current)){
          const issue=[401,403].includes(error?.status)?'unauthorized':error?.status===409?'mismatch':'offline';
          if(++this.missedHeartbeats>=2||issue!=='offline')this.onReportingIssue(issue,current.vendor);
        }
        throw error;
      }
      if(this.closed||!this.stillBound(state,await this.store.read()))return;
      // Older relays without a receipt store only implement ordinary history.
      this.historyWorker=capabilities?.listingHistoryVersion===1?state.remote.workerId:null;
      this.legacyHistoryWorker=capabilities?.closureVersion===1?null:state.remote.workerId;
      this.missedHeartbeats=0;
      this.onReportingIssue('');
      if(capabilities?.installationAdoptionVersion===1&&this.ensureInstallation&&!this.installationInFlight&&this.now()>=this.nextInstallation){
        this.nextInstallation=this.now()+60000;
        this.installationInFlight=Promise.resolve().then(()=>this.ensureInstallation(this.store))
          .then(ready=>{if(ready){this.lastCatalog=0;this.setInstallationStatus('');}})
          .catch(error=>this.setInstallationStatus(error?.status===409?'设备接入冲突，请核对原绑定':
            error?.status===401||error?.status===403?'设备授权失效，等待恢复':'设备接入暂不可用，将重试'))
          .finally(()=>{this.installationInFlight=null;});
      }
      const syncing=await Promise.allSettled(Object.entries(active).map(async([taskId,item])=>{
        if(this.executions.has(taskId)&&this.now()-(this.heartbeats.get(taskId)||0)<10000)return;
        const lease=this.store.decrypt(item.lease);
        const hb=await state.client.heartbeat(state.token,{profileId:state.remote.profileId,taskId,lease});
        this.heartbeats.set(taskId,this.now());
        if(hb?.task?.status==='completed'||(hb?.task?.status==='attention'&&!hb.task.requiresReview)){
          await this.clearTask(taskId);return;
        }
        if(!this.executions.has(taskId)){
          if(!this.stillBound(state,await this.store.read()))return;
          if(item.final)await this.syncTask(taskId,item.final);
          else this.beginTask({taskId,targets:item.targets,profileId:state.remote.profileId,accountKey:state.remote.accountKey},{recover:true});
        }
        this.requestStop(taskId,hb?.task);
      }));
      const syncFailed=syncing.some(result=>result.status==='rejected');
      if(this.quiescing||!this.canClaim())return;
      if(!await this.isReady()){this.status='聚水潭登录不可用，请重新读取登录';return;}
      if(!this.stillBound(state,await this.store.read())||this.quiescing||this.closed||!this.canClaim())return;
      if(this.catalog&&!this.catalogInFlight&&this.now()-this.lastCatalog>=this.catalogMs){
        this.lastCatalog=this.now();
        this.catalogInFlight=Promise.resolve().then(()=>this.catalog()).then(async value=>{
          if(!this.stillBound(state,await this.store.read()))
            throw new Error('浏览器账号已变化');
          const catalog=capabilities?.scopedCatalogVersion===1?value:(({libraryBase,...rest})=>rest)(value);
          return state.client.heartbeat(state.token,{profileId:state.remote.profileId,catalog});
        }).catch(()=>{this.lastCatalog=this.now()-this.catalogMs+60000;}).finally(()=>{this.catalogInFlight=null;});
      }
      // Claiming is itself a remote state change. Persist busy first, and keep
      // an ambiguous marker if the claim response or local lease save is lost.
      const finishClaim=this.activity?.begin({probe:true});let claimUncertain=true;
      this.claiming=true;
      try {
      const claimed=await state.client.claim(state.token,state.remote.profileId,
        {parallel:true,busyShops:this.busyShops(),...(capabilities?.closureVersion===1?{closureVersion:1}:{}),
          ...(capabilities?.closureVersion===1&&capabilities.listingPackageVersion===1?{listingPackageVersion:1}:{}),
          ...(capabilities?.scopedCatalogVersion===1?{scopedLibraryVersion:1}:{})});
      if(!claimed || !Object.hasOwn(claimed,'task'))throw new Error('远程任务领取结果无效');
      const task=claimed.task;
      if(task!==null){
        if(!task || typeof task!=='object' || Array.isArray(task) ||
          !idPattern.test(String(task.taskId||''))||!leasePattern.test(String(task.lease||''))||
          !task.payload||typeof task.payload!=='object')throw new Error('远程任务格式无效');
        const encrypted=this.store.encrypt(task.lease);let saved=false;
        await this.store.update(next=>{
          if(!this.stillBound(state,next)||this.newTasksOnly&&(next.remoteTaskViews?.[task.taskId]||next.localStoreTasks?.[task.taskId]))
            throw new Error('任务已有记录或绑定已变化，未重复执行');
          if(next.remote?.enabled&&next.remote.profileId===state.remote.profileId){
            next.remote.activeTasks ||= {};
            if(!next.remote.activeTasks[task.taskId]){
              const targets=Array.isArray(task.payload.targets)?task.payload.targets.map(({shopId,groupId,freightId,count})=>
                ({shopId,groupId,freightId,count})):[];
              next.remote.activeTasks[task.taskId]={taskId:task.taskId,lease:encrypted,targets};saved=true;
            }
          }
        });
        if(!saved)throw new Error('浏览器配置已变化');
        this.beginTask({...task,profileId:state.remote.profileId,accountKey:state.remote.accountKey});claimUncertain=false;if(syncFailed)this.status='结果待同步';return;
      }
      claimUncertain=false;
      this.status=syncFailed?'结果待同步':this.executions.size?'远程任务执行中':'已连接';
      } catch(error) {
        // A definite authorization/validation rejection is not a leased task.
        if([400,401,403].includes(Number(error?.status)))claimUncertain=false;
        throw error;
      } finally {this.claiming=false;finishClaim?.(claimUncertain);}
    }catch(error){this.status=error?.code==='WATCHDOG_UNAVAILABLE'?'看门狗状态无法保存，任务未启动':
      error?.status===409?'窗口或账号绑定已变化':error?.status===401?'设备授权失效':'远程接口未连接';}
    finally{this.ticking=false;}
  }
}
