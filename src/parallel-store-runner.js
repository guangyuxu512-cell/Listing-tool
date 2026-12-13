import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {JOB_FILENAME} from './account-journal.js';
import {validSaleType} from './sale-mode.js';
import {writeJournal} from './journal-store.js';
import {setTimeout as delay} from 'node:timers/promises';
import {stopReason as describeStop,manualStopReason,isAutoRetryReason,isSharedAccountStop,nextQuotaReset} from './job-stop-reason.js';
import {snapshotResumePlan,queuedRound,validateResumeRoute} from './resume-plan.js';
import {deferUnreleased,retryAt} from './item-retry.js';
import {mediaCache} from './product-media.js';

const idPattern=/^\d{1,32}$/;
const taskKey=task=>JSON.stringify([String(task.shopId),String(task.productId)]);
export const MAX_CONCURRENT_STORES=50;

// One BitBrowser account worker runs isolated store tasks concurrently.
// Each store has its own runner and journal; transport and locks are shared.
export class ParallelStoreRunner {
  constructor({script,directory,acquireCarrier,tryAcquireCarrier,acquireWorker=async()=>()=>{},vendorFetch,onProgress,onCheck,onRecover,onVerification,
    onVerificationFailure,onRateLimited,workerFactory,maxWorkers=MAX_CONCURRENT_STORES,
    sleep=(ms,signal)=>delay(ms,undefined,{signal}),now=Date.now,retryBaseMs=60000,retryMaxMs=60000,retryLimit=3,reconcilePending=null}){
    if(typeof workerFactory!=='function')throw new Error('店铺执行器不可用');
    Object.assign(this,{script,directory,acquireCarrier,tryAcquireCarrier,acquireWorker,vendorFetch,onProgress,onCheck,onRecover,
      onVerification,onVerificationFailure,onRateLimited,workerFactory,maxWorkers,sleep,now,retryBaseMs,retryMaxMs,retryLimit,reconcilePending});
    this.workers=new Set();this.stopRequested=false;this.job=null;this.failure=null;
    this.persistedStates=new Map();
    this.taskIndexes=new Map();
    this.shopTaskIndexes=new Map();
    this.shopMedia=new Map();
    this.stopSignal=new AbortController();this.waitSignal=new AbortController();this.manualStop=false;this.pauseReason=null;
  }

  stop(reason){
    const info=reason?.kind?reason:(reason?describeStop(reason):manualStopReason());
    if(info.kind==='manual')this.manualStop=true;
    // A shutdown or lost parent must also wake a worker that is cooling down.
    this.waitSignal.abort();
    this.pauseReason=info;this.stopRequested=true;
    if(this.job){this.job.stopReason=info;this.save();}
    this.stopSignal.abort();for(const worker of this.workers)worker.stop(info);
  }
  stopOthers(origin,error){
    // Several stores can report the same rate limit at once. The first one
    // already stops the other workers; do not interrupt it while it records
    // whether its own write was sent.
    if(this.stopRequested)return;
    const info=error?.kind?error:describeStop(error||new Error('账号任务中断'));
    if(!this.pauseReason)this.pauseReason=info;
    this.stopRequested=true;
    if(this.job){this.job.stopReason=this.pauseReason;this.save();}
    this.stopSignal.abort();for(const worker of this.workers)if(worker!==origin)worker.stop(this.pauseReason);
  }

  save(){
    const file=path.join(this.directory,JOB_FILENAME);
    fs.mkdirSync(this.directory,{recursive:true});
    writeJournal(file,this.job);
    this.persistedStates=new Map(this.job.tasks.map(task=>[taskKey(task),task.status]));
  }

  mergeWorker(shopId,directory,{crashed=false,forceSave=false,message='上架工作进程中断'}={}){
    const file=path.join(directory,JOB_FILENAME);let source;
    try{source=JSON.parse(fs.readFileSync(file,'utf8'));}
    catch(error){if(error.code!=='ENOENT')throw new Error('店铺上架记录无法读取');}
    if(source && (source.parentJobId!==this.job.id || source.accountKey!==this.job.accountKey || !Array.isArray(source.tasks)))
      throw new Error('店铺上架记录与任务不一致');
    const tasks=this.taskIndexes;
    let mustSave=crashed||forceSave;
    const pending=new Set(['upserting','submitting','watching','uncertain']);
    for(const row of source?.tasks||[]){
      if(String(row.shopId)!==shopId || !tasks.has(taskKey(row)))throw new Error('店铺上架记录包含未知商品');
      const old=this.persistedStates.get(taskKey(row));
      if((row.status==='uncertain'&&old!=='uncertain') || (pending.has(old)&&!pending.has(row.status)))mustSave=true;
      this.job.tasks[tasks.get(taskKey(row))]={...row};
    }
    if(crashed){
      let marked=false;
      for(const row of this.job.tasks.filter(task=>String(task.shopId)===shopId)){
        if(['upserting','submitting','watching'].includes(row.status)){
          row.status='uncertain';row.message='工作进程中断，结果待确认';marked=true;
        }else if(['preparing','checking'].includes(row.status)){
          row.status='queued';row.message='工作进程中断，等待继续';marked=true;
        }
      }
      // Queued items were not proven submitted. Leave them queued for a later
      // round rather than turning an arbitrary product into a failure.
    }
    if(mustSave)this.save();
  }

  async run(input){
    const prepared=input.prepared,{plan,results,saleType}=prepared;
    if(!validSaleType(saleType)||!Array.isArray(plan)||!plan.length||!Array.isArray(results))throw new Error('上架任务无效');
    const ids=plan.map(target=>String(target?.shop?.id||''));
    if(ids.some(id=>!idPattern.test(id))||new Set(ids).size!==ids.length)throw new Error('店铺列表无效');
    if(!Number.isInteger(this.maxWorkers)||this.maxWorkers<1||this.maxWorkers>MAX_CONCURRENT_STORES)throw new Error('店铺并发数量无效');
    const previous=prepared.resumeJob;
    if(previous){
      if(previous.accountKey!==String(input.auth.accountKey||'') || previous.saleType!==saleType ||
        !Array.isArray(previous.tasks) || !/^[a-f0-9-]{36}$/i.test(String(previous.id||'')))
        throw new Error('原上架任务与当前账号不一致');
      validateResumeRoute(previous,prepared);
      this.job=structuredClone(previous);this.job.status='running';
      delete this.job.finishedAt;delete this.job.stopReason;delete this.job.nextRetryAt;
    }else{
      const id=randomUUID();
      this.job={version:1,id,accountKey:input.auth.accountKey||'',saleType,status:'running',createdAt:new Date().toISOString(),
        ...(prepared.remoteTaskId?{remoteTaskId:prepared.remoteTaskId}:{}),
        ...(prepared.receiptScope?{receiptScope:prepared.receiptScope}:{}),
        autoResume:true,resumePlan:snapshotResumePlan(prepared),
        pendingTasks:prepared.pendingTasks||[],completedTasks:prepared.completedTasks||[],tasks:[],workerShops:ids};
      for(const target of plan){
        const reports=results.find(row=>String(row.shopId)===String(target.shop.id))?.reports||[];
        for(const report of reports)this.job.tasks.push({shopId:target.shop.id,shopName:target.shop.name,groupId:target.groupId,
          productId:report.id,title:report.title,productVersion:report.version||'',status:'queued',message:''});
      }
    }
    this.taskIndexes=new Map(this.job.tasks.map((task,index)=>[taskKey(task),index]));
    if(this.taskIndexes.size!==this.job.tasks.length)throw new Error('同店商品重复');
    this.shopTaskIndexes=new Map();
    this.job.tasks.forEach((task,index)=>{
      const shop=String(task.shopId);if(!this.shopTaskIndexes.has(shop))this.shopTaskIndexes.set(shop,[]);
      this.shopTaskIndexes.get(shop).push(index);
    });
    // Verify exact membership before writing over an existing journal.
    queuedRound(prepared,this.job);
    this.save();
    let retryCount=this.job.retryCount||0;
    for(;;){
      if(this.manualStop)break;
      this.job.storePauses ||= {};
      for(const [shop,pause] of Object.entries(this.job.storePauses))
        if(Date.parse(pause.resumeAt)<=this.now())delete this.job.storePauses[shop];
      const blocked=Object.keys(this.job.storePauses);
      // Covers interrupted child workers as well as old parent journals.
      let changed=false;
      for(const task of this.job.tasks)if(deferUnreleased(task))changed=true;
      if(changed)this.save();
      const round=queuedRound(prepared,this.job,{excludeShops:blocked,now:this.now()});
      if(!round.plan.length){
        if(!this.job.tasks.some(task=>task.status==='queued'))break;
        const waiting=this.job.tasks.filter(task=>task.status==='queued').map(task=>{
          const quota=this.job.storePauses[String(task.shopId)];
          return quota?{at:Date.parse(quota.resumeAt),reason:quota.reason}:{at:retryAt(task),reason:task.itemRetry.reason};
        });
        const next=Math.min(...waiting.map(row=>row.at));
        if(!Number.isFinite(next))throw new Error('未执行任务无法匹配重试时间');
        this.pauseReason=waiting.find(row=>row.at===next).reason;
        this.job.status='waiting';this.job.lastPauseReason=this.pauseReason;this.job.nextRetryAt=new Date(next).toISOString();this.save();
        for(const target of plan){
          const quota=this.job.storePauses[String(target.shop.id)];
          const item=this.job.tasks.find(task=>task.status==='queued'&&String(task.shopId)===String(target.shop.id));
          if(item)this.progress(target,{current:quota?quota.reason.message+'，次日自动继续':item.message});
        }
        try{await this.sleep(Math.max(1,next-this.now()),this.waitSignal.signal);}catch(error){if(this.waitSignal.signal.aborted)break;throw error;}
        if(this.waitSignal.signal.aborted)break;
        this.job.status='running';delete this.job.nextRetryAt;delete this.job.stopReason;this.save();
        continue;
      }
      this.stopRequested=false;this.pauseReason=null;this.failure=null;this.stopSignal=new AbortController();
      await this.runRound(input,round);
      if(this.manualStop)break;
      if(!this.stopRequested && !this.job.tasks.some(task=>task.status==='queued'))break;
      if(!this.stopRequested&&!this.pauseReason&&this.job.tasks.filter(task=>task.status==='queued')
        .every(task=>this.job.storePauses[String(task.shopId)]||task.itemRetry))continue;
      if(!this.pauseReason){
        this.pauseReason=describeStop(Object.assign(new Error('店铺工作进程中断'),{code:'WORKER_INTERRUPTED'}));
      }
      this.job.stopReason=this.pauseReason;
      if(!isAutoRetryReason(this.pauseReason))break;
      if(!this.job.tasks.some(task=>task.status==='queued'))break;
      if(retryCount>=this.retryLimit){
        // Keep queued evidence for manual recovery. Reopening the app must
        // not silently grant another retry budget to the same stopped job.
        this.job.autoResume=false;
        break;
      }
      retryCount++;
      const waitMs=Math.min(this.retryMaxMs,this.retryBaseMs*2**Math.min(retryCount-1,10));
      this.job.status='waiting';this.job.lastPauseReason=this.pauseReason;this.job.retryCount=retryCount;
      this.job.nextRetryAt=new Date(this.now()+waitMs).toISOString();this.save();
      for(const target of plan)this.progress(target,{current:this.pauseReason.message+'，等待后自动继续'});
      try{await this.sleep(waitMs,this.waitSignal.signal);}catch(error){if(this.waitSignal.signal.aborted)break;throw error;}
      if(this.waitSignal.signal.aborted)break;
      if(this.reconcilePending){
        try{await this.reconcilePending(this.job,()=>this.save());}
        catch(error){
          const reason=describeStop(error);
          if(['authorization','verification'].includes(reason.kind)){
            this.pauseReason=reason;this.stopRequested=true;this.job.stopReason=reason;break;
          }
        }
      }
      this.job.status='running';delete this.job.nextRetryAt;delete this.job.stopReason;this.save();
    }
    this.shopMedia.clear();delete this.job.nextRetryAt;
    this.job.status=this.manualStop||this.stopRequested||this.job.tasks.some(task=>task.status==='queued')?'stopped':'finished';
    if(this.pauseReason&&this.job.status==='stopped')this.job.stopReason=this.pauseReason;
    if(this.manualStop)this.job.autoResume=false;
    this.job.finishedAt=new Date().toISOString();this.save();
    if(this.failure && !this.job.tasks.some(task=>task.status==='queued'))throw this.failure;
    return this.job;
  }

  progress(target,value={}){
    const rows=(this.shopTaskIndexes.get(String(target.shop.id))||[]).map(index=>this.job.tasks[index]);
    const count=status=>rows.filter(task=>task.status===status).length;
    this.onProgress?.({...value,phase:'publish',shopId:String(target.shop.id),shopName:target.shop.name,
      total:rows.length,completed:rows.filter(task=>['success','failed','uncertain','deferred'].includes(task.status)).length,
      success:count('success'),failed:count('failed'),uncertain:count('uncertain'),deferred:count('deferred')});
  }

  async runRound(input,prepared){
    const {plan,results}=prepared,id=this.job.id;
    let index=0;
    const runNext=async()=>{
      while(!this.stopRequested){
        const current=index++;if(current>=plan.length)return;
        const target=plan[current],shopId=String(target.shop.id);
        let releaseWorker;
        try{releaseWorker=await this.acquireWorker(this.stopSignal.signal);}
        catch(error){if(error?.code==='STOPPED'||this.stopRequested)return;this.failure=error;
          this.stopOthers(null,Object.assign(new Error('店铺工作进程无法启动'),{code:'WORKER_INTERRUPTED'}));return;}
        if(this.stopRequested){releaseWorker?.();return;}
        try{
        const workerDirectory=path.join(this.directory,'store-workers',id,shopId);
        fs.mkdirSync(workerDirectory,{recursive:true});
        const workerPrepared={...prepared,resumeJob:undefined,parentJobId:id,receiptScope:this.job.receiptScope,plan:[target],
          results:results.filter(row=>String(row.shopId)===shopId)};
        const notifyJournal=()=>{
          try{this.mergeWorker(shopId,workerDirectory);}catch(error){this.failure=error;this.stop(error);}
        };
        if(!this.shopMedia.has(shopId))this.shopMedia.set(shopId,mediaCache());
        const worker=this.workerFactory({script:this.script,directory:workerDirectory,mediaCache:this.shopMedia.get(shopId),
          acquireCarrier:this.acquireCarrier,tryAcquireCarrier:this.tryAcquireCarrier,vendorFetch:this.vendorFetch,
          onProgress:data=>this.progress(target,data),onCheck:this.onCheck,onRecover:this.onRecover,onVerification:this.onVerification,
          onVerificationFailure:this.onVerificationFailure,onJournal:notifyJournal,onRateLimited:()=>{
            // Let the originating child classify a possibly submitted write
            // before stopping the other workers for the account cooldown.
            this.onRateLimited?.();this.stopOthers(worker,Object.assign(new Error('聚水潭提示操作过于频繁'),{code:'VENDOR_PAUSE',rateLimited:true}));
          }});
        this.workers.add(worker);
        try {
          const job=await worker.run({...input,directory:workerDirectory,prepared:workerPrepared,useParentVendor:true});
          // A stopped worker must not leave an in-flight write looking queued
          // even if it exited before recording its final state.
          this.mergeWorker(shopId,workerDirectory,{crashed:job?.status==='stopped',forceSave:true});
          if(!job?.tasks?.some(row=>row.status==='queued'))this.shopMedia.delete(shopId);
          if(job?.status==='stopped'){
            const item=(job.tasks||[]).find(task=>/频繁|登录已失效|账号已切换|安全验证|安全认证/.test(task.message||''));
            if(job.stopReason?.kind==='quota'){
              this.job.storePauses ||= {};
              this.job.storePauses[shopId]={reason:job.stopReason,resumeAt:new Date(nextQuotaReset(this.now())).toISOString()};
              this.job.lastPauseReason=job.stopReason;this.save();
            }else if(!this.stopRequested&&(job.stopReason||item)){
              const reason=job.stopReason||describeStop(Object.assign(new Error(item.message),{code:'VENDOR_PAUSE'}));
              if(isSharedAccountStop(reason))this.stopOthers(null,reason);
              else if(!this.pauseReason)this.pauseReason=reason;
            }
          }
        }catch(error){
          try{this.mergeWorker(shopId,workerDirectory,{crashed:true,message:error?.message});}
          catch(mergeError){this.failure=mergeError;this.stop(mergeError);}
          if(!this.pauseReason)this.pauseReason=describeStop(Object.assign(new Error('店铺工作进程中断'),{code:'WORKER_INTERRUPTED'}));
        }finally{this.workers.delete(worker);}
        }catch(error){
          // A failure before this store starts does not stop unrelated stores.
          this.pauseReason ||= describeStop(Object.assign(new Error('店铺工作进程无法启动'),{code:'WORKER_INTERRUPTED'}));
          for(const row of this.job.tasks.filter(task=>String(task.shopId)===shopId&&task.status==='queued'))
            row.message=this.pauseReason.message;
          this.save();
        }finally{releaseWorker?.();}
      }
    };
    await Promise.all(Array.from({length:Math.min(this.maxWorkers,plan.length)},()=>runNext()));
  }
}
