import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {JOB_FILENAME} from './account-journal.js';
import {validSaleType} from './sale-mode.js';

const idPattern=/^\d{1,32}$/;
const taskKey=task=>JSON.stringify([String(task.shopId),String(task.productId)]);
export const MAX_CONCURRENT_STORES=50;

// One BitBrowser account worker runs isolated store tasks concurrently.
// Each store has its own runner and journal; transport and locks are shared.
export class ParallelStoreRunner {
  constructor({script,directory,acquireCarrier,tryAcquireCarrier,acquireWorker=async()=>()=>{},vendorFetch,onProgress,onCheck,onRecover,onVerification,
    onVerificationFailure,onRateLimited,workerFactory,maxWorkers=MAX_CONCURRENT_STORES}){
    if(typeof workerFactory!=='function')throw new Error('店铺执行器不可用');
    Object.assign(this,{script,directory,acquireCarrier,tryAcquireCarrier,acquireWorker,vendorFetch,onProgress,onCheck,onRecover,
      onVerification,onVerificationFailure,onRateLimited,workerFactory,maxWorkers});
    this.workers=new Set();this.stopRequested=false;this.job=null;this.failure=null;
    this.persistedStates=new Map();
    this.taskIndexes=new Map();
    this.stopSignal=new AbortController();
  }

  stop(){this.stopRequested=true;this.stopSignal.abort();for(const worker of this.workers)worker.stop();}
  stopOthers(origin){this.stopRequested=true;this.stopSignal.abort();for(const worker of this.workers)if(worker!==origin)worker.stop();}

  save(){
    const file=path.join(this.directory,JOB_FILENAME),tmp=file+'.tmp';
    fs.mkdirSync(this.directory,{recursive:true});
    fs.writeFileSync(tmp,JSON.stringify(this.job,null,2),{encoding:'utf8',mode:0o600});fs.renameSync(tmp,file);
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
          row.status='failed';row.message=String(message).slice(0,240);marked=true;
        }
      }
      if(!marked){const queued=this.job.tasks.find(task=>String(task.shopId)===shopId&&task.status==='queued');
        if(queued){queued.status='failed';queued.message=String(message).slice(0,240);}}
    }
    if(mustSave)this.save();
  }

  async run(input){
    const prepared=input.prepared,{plan,results,saleType}=prepared;
    if(!validSaleType(saleType)||!Array.isArray(plan)||!plan.length||!Array.isArray(results))throw new Error('上架任务无效');
    const ids=plan.map(target=>String(target?.shop?.id||''));
    if(ids.some(id=>!idPattern.test(id))||new Set(ids).size!==ids.length)throw new Error('店铺列表无效');
    if(!Number.isInteger(this.maxWorkers)||this.maxWorkers<1||this.maxWorkers>MAX_CONCURRENT_STORES)throw new Error('店铺并发数量无效');
    const id=randomUUID();
    this.job={version:1,id,accountKey:input.auth.accountKey||'',saleType,status:'running',createdAt:new Date().toISOString(),
      ...(prepared.remoteTaskId?{remoteTaskId:prepared.remoteTaskId}:{}),
      pendingTasks:prepared.pendingTasks||[],completedTasks:prepared.completedTasks||[],tasks:[],workerShops:ids};
    for(const target of plan){
      const reports=results.find(row=>String(row.shopId)===String(target.shop.id))?.reports||[];
      for(const report of reports)this.job.tasks.push({shopId:target.shop.id,shopName:target.shop.name,groupId:target.groupId,
        productId:report.id,title:report.title,productVersion:report.version||'',status:'queued',message:''});
    }
    this.taskIndexes=new Map(this.job.tasks.map((task,index)=>[taskKey(task),index]));
    if(this.taskIndexes.size!==this.job.tasks.length)throw new Error('同店商品重复');
    this.save();
    let index=0;
    const runNext=async()=>{
      while(!this.stopRequested){
        const current=index++;if(current>=plan.length)return;
        const target=plan[current],shopId=String(target.shop.id);
        let releaseWorker;
        try{releaseWorker=await this.acquireWorker(this.stopSignal.signal);}
        catch(error){if(error?.code==='STOPPED'||this.stopRequested)return;this.failure=error;this.stop();return;}
        if(this.stopRequested){releaseWorker?.();return;}
        try{
        const workerDirectory=path.join(this.directory,'store-workers',id,shopId);
        fs.mkdirSync(workerDirectory,{recursive:true});
        const workerPrepared={...prepared,parentJobId:id,plan:[target],
          results:results.filter(row=>String(row.shopId)===shopId)};
        const notifyJournal=()=>{
          try{this.mergeWorker(shopId,workerDirectory);}catch(error){this.failure=error;this.stop();}
        };
        const worker=this.workerFactory({script:this.script,directory:workerDirectory,
          acquireCarrier:this.acquireCarrier,tryAcquireCarrier:this.tryAcquireCarrier,vendorFetch:this.vendorFetch,
          onProgress:this.onProgress,onCheck:this.onCheck,onRecover:this.onRecover,onVerification:this.onVerification,
          onVerificationFailure:this.onVerificationFailure,onJournal:notifyJournal,onRateLimited:()=>{
            // Let the originating child classify a possibly submitted write
            // before stopping the other workers for the account cooldown.
            this.onRateLimited?.();this.stopOthers(worker);
          }});
        this.workers.add(worker);
        try {
          const job=await worker.run({...input,directory:workerDirectory,prepared:workerPrepared,useParentVendor:true});
          this.mergeWorker(shopId,workerDirectory,{forceSave:true});
          if(job?.status==='stopped' && (job.tasks||[]).some(task=>/频繁|登录已失效|账号已切换|安全验证|安全认证/.test(task.message||'')))
            this.stop();
        }catch(error){
          try{this.mergeWorker(shopId,workerDirectory,{crashed:true,message:error?.message});}
          catch(mergeError){this.failure=mergeError;this.stop();}
        }finally{this.workers.delete(worker);}
        }catch(error){
          // A failure creating a store runner must not leave the other stores
          // running after the parent has already reported an error.
          this.failure=error;this.stop();
        }finally{releaseWorker?.();}
      }
    };
    await Promise.all(Array.from({length:Math.min(this.maxWorkers,plan.length)},()=>runNext()));
    this.job.status=this.stopRequested?'stopped':'finished';this.job.finishedAt=new Date().toISOString();this.save();
    if(this.failure)throw this.failure;
    return this.job;
  }
}
