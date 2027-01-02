import {brandFields} from './shop-brand.js';
import {randomUUID} from 'node:crypto';
import {assertWindow} from './window-binding.js';
import {setTimeout as delay} from 'node:timers/promises';
import {safeMessage} from './safe-message.js';
import {stopReason,isAutoRetryReason} from './job-stop-reason.js';

const active=new Set(['queued','starting','running','recovering','stopping']);
const stopped=()=>Object.assign(new Error('已停止'),{code:'STOPPED'});
const taskKey=()=>randomUUID().replaceAll('-','');

// The UI and the remote receiver use the same per-account worker. This module
// only owns local task identities and routes each store to that worker.
export class LocalStoreTasks {
  constructor({store,identity,append,bootstrap,recover,stopTask,stopBootstrap,isBusy,canAppend=()=>true,send,wait=delay,
    onTask=()=>{},onProgress=()=>{},activity=null,checkOnly=null}){
    Object.assign(this,{store,identity,append,bootstrap,recover,stopTask,stopBootstrap,isBusy,canAppend,send,wait,onTask,onProgress,activity,checkOnly});
    this.controllers=new Map();this.executions=new Map();this.bootstrapTail=Promise.resolve();this.bootstrapId='';
    this.preparing=0;
  }

  get busy(){return this.preparing>0||this.executions.size>0;}

  async list(){
    const [state,current]=await Promise.all([this.store.read(),this.identity()]);
    return Object.values(state.localStoreTasks||{}).filter(row=>row.profileId===current.profileId&&row.accountKey===current.accountKey)
      .map(({id,shopId,shopName,status,message,counts,createdAt,finishedAt,checkOnly})=>
        ({id,shopId,shopName,status,message,counts,createdAt,finishedAt,...(checkOnly&&{checkOnly:true})}));
  }

  async start({targets,saleType,allowRepeat=false,windowBinding,publish=false},sender){
    // The marker must precede the durable queued tasks and any platform work.
    const finishPreparation=this.activity?.begin();
    this.preparing++;
    try {
    const {accountKey,profileId,accountVersion=''}=await this.identity();
    const accepted=[],rejected=[];
    await this.store.update(state=>{
      assertWindow(state,windowBinding);
      assertWindow(state,{profileId,accountVersion});
      const records=state.localStoreTasks ||= {};
      for(const target of targets){
        const shopId=String(target.shopId);
        if(Object.values(records).some(row=>row.profileId===profileId&&row.accountKey===accountKey&&
          row.shopId===shopId&&active.has(row.status))){
          rejected.push({shopId,error:'店铺已有进行中的任务'});continue;
        }
        const id=taskKey(),item={id,shopId,shopName:String(target.shopName||''),accountKey,profileId,
          ...(this.checkOnly&&!publish&&{checkOnly:true}),
          target:{shopId,groupId:String(target.groupId),freightId:String(target.freightId),count:target.count??'',
            ...brandFields(state.selected?.shopSettings?.[shopId]?.shopBrand)},
          saleType:Number(target.saleType??saleType),allowRepeat:allowRepeat===true,status:'queued',
          createdAt:new Date().toISOString()};
        records[id]=item;accepted.push(item);
      }
    });
    for(const item of accepted)this.launch(item,sender,false);
    return {tasks:accepted.map(({id,shopId,shopName,status,createdAt,checkOnly})=>({id,shopId,shopName,status,createdAt,...(checkOnly&&{checkOnly:true})})),rejected};
    } finally { this.preparing--;finishPreparation?.(); }
  }

  async update(id,patch,sender){
    let updated;
    await this.store.update(state=>{
      const row=state.localStoreTasks?.[id];if(!row)return;
      Object.assign(row,patch);updated=structuredClone(row);
    });
    if(updated)this.send(sender,'publisher:store-task',{
      ...(updated.checkOnly&&{checkOnly:true}),id:updated.id,shopId:updated.shopId,shopName:updated.shopName,status:updated.status,
      message:updated.message||'',counts:updated.counts||null,createdAt:updated.createdAt,finishedAt:updated.finishedAt});
    if(updated&&!updated.checkOnly)try{Promise.resolve(this.onTask(updated)).catch(()=>{});}catch{}
    return updated;
  }

  launch(item,sender,recovering,stopRequested=false){
    if(this.executions.has(item.id))return this.executions.get(item.id);
    const finishActivity=this.activity?.begin();
    const controller=new AbortController();this.controllers.set(item.id,controller);
    if(stopRequested)controller.abort();
    let uncertain=true;
    const run=this.execute(item,sender,controller.signal,recovering).then(value=>{uncertain=!!value;},()=>{}).finally(()=>{
      this.controllers.delete(item.id);this.executions.delete(item.id);
      finishActivity?.(uncertain);
    });
    this.executions.set(item.id,run);return run;
  }

  async stop(id,sender){
    const state=await this.store.read(),item=state.localStoreTasks?.[String(id||'')];
    if(!item||item.profileId!==String(state.vendor?.profileId||''))throw new Error('找不到当前窗口的店铺任务');
    const current=await this.identity();
    if(item.accountKey!==current.accountKey)throw new Error('聚水潭账号已切换');
    if(!active.has(item.status))return {stopping:false};
    await this.update(item.id,{status:'stopping',message:'正在停止'},sender);
    this.controllers.get(item.id)?.abort();
    this.stopTask(item.id);
    if(this.bootstrapId===item.id)await this.stopBootstrap();
    return {stopping:true};
  }

  async stopAll(sender){
    const state=await this.store.read(),profileId=String(state.vendor?.profileId||'');
    const ids=Object.values(state.localStoreTasks||{}).filter(row=>row.profileId===profileId&&active.has(row.status)).map(row=>row.id);
    await Promise.all(ids.map(id=>this.stop(id,sender)));
  }

  // Interrupted checks are local observations only. Do not replay a
  // previous selection or allow it to become a publishing job on upgrade.
  async finishInterrupted(sender){
    const state=await this.store.read();
    for(const item of Object.values(state.localStoreTasks||{})){
      if(item.checkOnly&&active.has(item.status)&&!this.executions.has(item.id))
        await this.update(item.id,{status:'stopped',message:'上次预检中断，未提交',finishedAt:new Date().toISOString()},sender);
    }
  }

  async resume(sender){
    const state=await this.store.read();
    let current;try{current=await this.identity();}catch{return;}
    for(const item of Object.values(state.localStoreTasks||{})){
      if(item.checkOnly||item.accountKey!==current.accountKey||item.profileId!==current.profileId||!active.has(item.status))continue;
      this.launch(item,sender,!['queued','starting'].includes(item.status),item.status==='stopping');
    }
  }

  async exclusive(fn){
    let release;const previous=this.bootstrapTail;
    this.bootstrapTail=new Promise(resolve=>{release=resolve;});
    await previous;try{return await fn();}finally{release();}
  }

  async execute(item,sender,signal,recovering){
    let resolveInitial,ended=false;const initialResult=new Promise(resolve=>{resolveInitial=resolve;});
    const proxy={isDestroyed:()=>ended||!sender||sender.isDestroyed(),send:(channel,value)=>{
      if(ended)return;
      if(channel==='publisher:finished'){ended=true;resolveInitial(value);return;}
      if(channel==='publisher:progress'){
        if(!item.checkOnly)try{Promise.resolve(this.onProgress(item.id,value,item)).catch(()=>{});}catch{}
        this.send(sender,'publisher:store-progress',{...value,taskId:item.id});return;
      }
      this.send(sender,channel,value);
    }};
    let outcome;
    try{
      if(item.checkOnly){
        if(!this.checkOnly)throw stopped();
        await this.update(item.id,{status:'running',message:''},sender);
        outcome=await this.checkOnly(item,proxy,signal);
      }else if(recovering){
        if(!signal.aborted)await this.update(item.id,{status:'recovering',message:'正在恢复任务'},sender);
        outcome=await this.recover(item.id,proxy,signal);
        if(!outcome)throw Object.assign(new Error('任务记录无法确认，请核对结果'),{requiresReview:true});
      }else{
        let beforeRequestRetries=0;
        for(;;){
          try{
          if(signal.aborted)throw stopped();
          const current=await this.identity();
          if(current.accountKey!==item.accountKey||current.profileId!==item.profileId)
            throw new Error('聚水潭账号已切换，请重新选择');
          const task={taskId:item.id,local:true,payload:{targets:[item.target],saleType:item.saleType,
            allowRepeat:item.allowRepeat,stream:true}};
          const launching=async()=>{
            if(signal.aborted)throw stopped();
            await this.update(item.id,{status:'running',message:''},sender);
            if(signal.aborted)throw stopped();
          };
          if(this.canAppend()){
            await this.update(item.id,{status:'starting',message:'正在准备'},sender);
            outcome=await this.append(task,proxy,signal,launching);
            if(outcome)break;
            if(signal.aborted)throw stopped();
            await this.update(item.id,{status:'queued',message:''},sender);
          }
          const launched=await this.exclusive(async()=>{
            if(signal.aborted)throw stopped();
            if(this.isBusy())return null;
            this.bootstrapId=item.id;
            try{
              await this.update(item.id,{status:'starting',message:'正在准备'},sender);
              return await this.bootstrap(task,proxy,signal,launching);
            }finally{this.bootstrapId='';}
          });
          if(launched){
            if(signal.aborted){await this.update(item.id,{status:'stopping',message:'正在停止'},sender);this.stopTask(item.id);}
            outcome=await initialResult;break;
          }
          if(launched===false&&!signal.aborted)await this.update(item.id,{status:'queued',message:''},sender);
          try{await this.wait(200,undefined,{signal});}catch{if(signal.aborted)throw stopped();throw new Error('任务等待失败');}
          }catch(error){
            if(signal.aborted||error?.code==='STOPPED')throw stopped();
            const reason=stopReason(error);
            if(error?.beforeRequest!==true||error?.requiresReview||!isAutoRetryReason(reason)||beforeRequestRetries>=3)throw error;
            const waitMs=Math.min(8000,1000*2**beforeRequestRetries++);
            await this.update(item.id,{status:'queued',message:reason.message+'，等待重试'},sender);
            try{await this.wait(waitMs,undefined,{signal});}catch{if(signal.aborted)throw stopped();throw new Error('任务等待失败');}
          }
        }
      }
      ended=true;
      const rows=Array.isArray(outcome?.tasks)?outcome.tasks:[];
      const counts={};for(const row of rows)counts[row.status]=(counts[row.status]||0)+1;
      const status=outcome?.requiresReview?'attention':outcome?.status==='error'?'error':signal.aborted||outcome?.status==='stopped'?'stopped':'finished';
      await this.update(item.id,{status,message:(outcome?.error||outcome?.stopReason?.message)?safeMessage(outcome?.error||outcome?.stopReason?.message):'',counts,
        finishedAt:new Date().toISOString()},sender);
      this.send(sender,'publisher:store-finished',{...outcome,taskId:item.id,shopId:item.shopId});
      return status==='attention'||rows.some(row=>['uncertain','watching','submitting','upserting'].includes(row.status));
    }catch(error){
      ended=true;
      const status=error?.requiresReview?'attention':signal.aborted||error?.code==='STOPPED'?'stopped':'error';
      const message=status==='stopped'?'已停止':safeMessage(error||new Error('任务失败'));
      await this.update(item.id,{status,message,finishedAt:new Date().toISOString()},sender);
      this.send(sender,'publisher:store-finished',{taskId:item.id,shopId:item.shopId,status,error:message,tasks:[]});
      return status==='attention'||(status==='error'&&error?.beforeRequest!==true);
    }
  }
}
