import {safeMessage} from './safe-message.js';

// Display metadata only; the AI relay and the existing task journal remain the
// authorities for the lease, individual product results and recovery.
export class RemoteTaskView {
  constructor({store,identity,send}){Object.assign(this,{store,identity,send});}
  async record({taskId,targets,outcome,profileId,accountKey}){
    let record;
    await this.store.update(state=>{
      const remote=state.remote;if(!remote?.accountKey||remote.profileId!==state.vendor?.profileId)return;
      if(profileId!==undefined&&profileId!==remote.profileId||accountKey!==undefined&&accountKey!==remote.accountKey)return;
      const views=state.remoteTaskViews ||= {},prior=views[taskId];
      if(prior&&(prior.profileId!==remote.profileId||prior.accountKey!==remote.accountKey))return;
      const safeTargets=(targets||[]).filter(target=>/^\d{1,32}$/.test(String(target.shopId||'')))
        .map(target=>({shopId:String(target.shopId)}));
      const selected=safeTargets.length?safeTargets:(prior?.targets||[]);if(!selected.length)return;
      const rows=Array.isArray(outcome?.tasks)?outcome.tasks:[];
      const counts={};for(const row of rows){
        const shopId=String(row.shopId||'');if(!selected.some(target=>target.shopId===shopId))continue;
        counts[shopId] ||= {};const status=String(row.status||'uncertain');
        counts[shopId][status]=(counts[shopId][status]||0)+1;
      }
      let status=outcome?(outcome.requiresReview?'attention':outcome.status==='error'?'error':outcome.status==='stopped'?'stopped':'finished'):'starting';
      record=views[taskId]={taskId,accountKey:remote.accountKey,profileId:remote.profileId,targets:selected,status,counts,
        message:(outcome?.error||outcome?.message||outcome?.stopReason?.message)?safeMessage(outcome.error||outcome.message||outcome.stopReason.message):'',
        createdAt:prior?.createdAt||new Date().toISOString(),...(outcome?{finishedAt:new Date().toISOString()}:{})};
    });
    if(!record)return;
    for(const target of record.targets){
      const shopId=target.shopId,status=record.counts[shopId]?.uncertain?'attention':record.status;
      const event={id:taskId,shopId,status,message:record.message,counts:record.counts[shopId]||{},
        source:'remote',independent:record.targets.length===1,createdAt:record.createdAt,finishedAt:record.finishedAt};
      this.send('publisher:store-task',event);
      if(outcome)this.send('publisher:store-finished',{taskId,shopId,status,
        tasks:(outcome.tasks||[]).filter(row=>String(row.shopId)===shopId)});
    }
  }
  progress(taskId,value){this.send('publisher:store-progress',{...value,taskId});}
  async item(taskId){
    const [state,current]=await Promise.all([this.store.read(),this.identity()]),record=state.remoteTaskViews?.[taskId];
    if(!record||record.accountKey!==current.accountKey||record.profileId!==current.profileId)return null;
    return record;
  }
  async list(){
    const [state,current]=await Promise.all([this.store.read(),this.identity()]);
    return Object.values(state.remoteTaskViews||{}).filter(record=>record.accountKey===current.accountKey&&record.profileId===current.profileId)
      .flatMap(record=>record.targets.map(target=>({id:record.taskId,shopId:target.shopId,status:record.counts?.[target.shopId]?.uncertain?'attention':record.status,
        counts:record.counts?.[target.shopId]||{},message:record.message,source:'remote',independent:record.targets.length===1,
        createdAt:record.createdAt,finishedAt:record.finishedAt})));
  }
}
