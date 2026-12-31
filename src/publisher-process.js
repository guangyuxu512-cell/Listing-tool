import fs from 'node:fs';
import path from 'node:path';
import {fork} from 'node:child_process';
import {JOB_FILENAME} from './account-journal.js';
import {safeMessage} from './safe-message.js';
import {mergeStoreJournals} from './recovery.js';
import {writeJournal} from './journal-store.js';
import {stopReason as describeStop} from './job-stop-reason.js';

// One publishing process per BitBrowser profile. Shared carriers are leased by
// the parent so independent processes cannot overwrite the same source data.
export class PublisherProcess {
  constructor({script,directory,acquireCarrier,tryAcquireCarrier,vendorFetch,checkImages,mayAutoVerify,onProgress,onCheck,onRecover,onJobResult,onVerification,onVerificationFailure,onRateLimited,onJournal,forkChild=fork}){
    Object.assign(this,{script,directory,acquireCarrier,tryAcquireCarrier,vendorFetch,checkImages,mayAutoVerify,onProgress,onCheck,onRecover,onJobResult,onVerification,onVerificationFailure,onRateLimited,onJournal,forkChild});
    this.stopRequested=false;this.job=null;this.child=null;
    this.pending=new Map();this.leases=new Map();this.extraJobs=new Map();
  }
  stop(){
    this.stopRequested=true;
    for(const controller of this.pending.values())controller.abort();
    if(this.child?.connected)try{this.child.send({type:'stop'},()=>{});}catch{}
  }
  stopJob(jobKey){
    if(this.child?.connected)try{this.child.send({type:'stop-job',jobKey:String(jobKey)},()=>{});}catch{}
  }
  add({jobKey,prepared,directory}){
    const key=String(jobKey||'');
    if(!/^[a-f0-9]{32}$/.test(key)||this.extraJobs.has(key)||!this.child?.connected||this.stopRequested)
      return Promise.reject(Object.assign(new Error('账号工作进程已结束，请重试'),{code:'WORKER_CLOSED',beforeRequest:true}));
    return new Promise((resolve,reject)=>{
      this.extraJobs.set(key,{resolve,reject});
      try{this.child.send({type:'append-job',jobKey:key,prepared,directory},error=>{
        if(error&&this.extraJobs.has(key)){
          this.extraJobs.delete(key);reject(Object.assign(new Error('任务交接中断，结果待确认'),{code:'WORKER_INTERRUPTED',requiresReview:true}));
        }
      });}catch{
        this.extraJobs.delete(key);reject(Object.assign(new Error('任务交接中断，结果待确认'),{code:'WORKER_INTERRUPTED',requiresReview:true}));
      }
    });
  }
  run(input){
    input={...input,checkImages:!!this.checkImages};
    if(!fs.existsSync(this.script))return Promise.reject(new Error('上架工作进程不存在'));
    const started=Date.now();
    return new Promise((resolve,reject)=>{
      let outcome=null,finished=false,exited=false,disconnected=false;
      const child=this.forkChild(this.script,[],{execPath:process.execPath,windowsHide:true,
        env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},stdio:['ignore','ignore','ignore','ipc']});
      this.child=child;
      const reply=(id,value,error)=>{
        if(!child.connected)return;
        try{child.send({type:'response',id,value,error},()=>{});}catch{}
      };
      const releaseAll=async()=>{
        for(const controller of this.pending.values())controller.abort();
        this.pending.clear();
        const releases=[...this.leases.values()];
        this.leases.clear();
        await Promise.allSettled(releases.map(release=>Promise.resolve().then(()=>release({hold:true}))));
      };
      const finish=()=>{
        if(finished)return;finished=true;this.child=null;
        for(const entry of this.extraJobs.values())entry.reject(Object.assign(
          new Error('账号工作进程中断，结果待确认'),{code:'WORKER_INTERRUPTED',requiresReview:true}));
        this.extraJobs.clear();
        void releaseAll().finally(()=>{
          if(outcome?.job){this.job=outcome.job;return resolve(outcome.job);}
          let recoveryFailed=false;
          try{
            const file=path.join(this.directory,JOB_FILENAME);
            if(fs.statSync(file).mtimeMs>=started-1000){
              this.job=JSON.parse(fs.readFileSync(file,'utf8'));
              if(mergeStoreJournals(this.directory,this.job,this.job.accountKey)){
                writeJournal(file,this.job);
              }
              if(!this.job.stopReason){
                this.job.stopReason=describeStop(Object.assign(new Error('上架工作进程意外退出'),{code:'WORKER_INTERRUPTED'}));
                writeJournal(file,this.job);
              }
            }
          }catch(error){
            if(error?.code!=='ENOENT'){
              recoveryFailed=true;
              // An unreadable store journal must never make an in-flight
              // request look unsubmitted. Keep unknown carrier IDs unknown.
              if(Array.isArray(this.job?.tasks)){
                this.job.status='stopped';
                for(const task of this.job.tasks){
                  if(['success','failed'].includes(task.status))continue;
                  task.status='uncertain';task.message='上架记录恢复失败，结果待确认';
                  if(!task.carrier?.spu||!task.carrier?.co)task.carrierUnknown=true;
                }
                try{
                  const file=path.join(this.directory,JOB_FILENAME);
                  writeJournal(file,this.job);
                }catch{}
              }
            }
          }
          const message=recoveryFailed?'上架记录恢复失败，结果待确认，请核对店铺':
            (outcome?.error?.message||'上架工作进程意外退出，请核对待确认商品');
          reject(Object.assign(new Error(message),{code:outcome?.error?.code||''}));
        });
      };
      child.on('message',message=>{
        if(message?.type==='progress')this.onProgress?.(message.data,message.jobKey);
        else if(message?.type==='journal')this.onJournal?.();
        else if(message?.type==='check'){
          Promise.resolve().then(()=>this.onCheck?.(message.row,message.jobKey)).then(()=>reply(message.id,true),error=>{
            if(message.id===undefined){this.stop();return;}
            reply(message.id,null,{code:error?.code||'FEEDBACK_UNSAVED',message:safeMessage(error).slice(0,120),beforeRequest:true});
          });
        }
        else if(message?.type==='recover'){
          Promise.resolve().then(()=>this.onRecover?.(message.task,message.jobKey)).then(value=>reply(message.id,value===true),()=>reply(message.id,false));
        }
        else if(message?.type==='job-result'){
          const error=message.error?Object.assign(new Error(message.error.message||'上架任务失败'),{
            code:message.error.code||'',beforeRequest:!!message.error.beforeRequest}):null;
          this.onJobResult?.(message.jobKey,message.job||null,error);
          const extra=this.extraJobs.get(message.jobKey);
          if(extra){this.extraJobs.delete(message.jobKey);if(error)extra.reject(error);else extra.resolve(message.job);}
        }
        else if(message?.type==='verification')this.onVerification?.(message.state);
        else if(message?.type==='verification-permission'){
          Promise.resolve().then(()=>this.mayAutoVerify?.()).then(value=>reply(message.id,value===true),()=>reply(message.id,false));
        }
        else if(message?.type==='vendor-rate-limited')this.onRateLimited?.();
        else if(message?.type==='verification-failed'){
          Promise.resolve().then(()=>this.onVerificationFailure?.(message.reason)).catch(()=>{}).finally(()=>reply(message.id,true));
        } else if(message?.type==='check-images'){
          const controller=new AbortController();this.pending.set(message.id,controller);
          Promise.resolve().then(()=>this.checkImages(message,controller.signal))
            .then(value=>reply(message.id,value),error=>reply(message.id,null,{code:error.code||'',
              message:safeMessage(error).slice(0,140),beforeRequest:true,status:error.status,requestSummary:error.requestSummary}))
            .finally(()=>this.pending.delete(message.id));
        } else if(message?.type==='vendor-fetch'){
          const controller=new AbortController();this.pending.set(message.id,controller);
          Promise.resolve().then(async()=>{
            if(typeof this.vendorFetch!=='function')throw Object.assign(new Error('聚水潭连接不可用'),{code:'AUTH',beforeRequest:true});
            const response=await this.vendorFetch(message.url,{...message.options,signal:controller.signal});
            let body,invalid=false;try{body=await response.json();}catch{invalid=true;}
            const status=Number(response.status)||(response.ok?200:500);
            return {status,body,invalid};
          }).then(value=>{this.pending.delete(message.id);reply(message.id,value);},error=>{
            this.pending.delete(message.id);
            reply(message.id,null,{code:error?.code||'',message:safeMessage(error).slice(0,120),
              uncertain:!!error?.uncertain,beforeRequest:!!error?.beforeRequest,rateLimited:!!error?.rateLimited});
            if(error?.rateLimited)this.onRateLimited?.();
          });
        } else if(message?.type==='acquire-carrier' || message?.type==='try-acquire-carrier'){
          const controller=new AbortController();this.pending.set(message.id,controller);
          const acquire=message.type==='try-acquire-carrier'?this.tryAcquireCarrier:this.acquireCarrier;
          Promise.resolve().then(()=>{
            if(typeof acquire==='function')return acquire(message.key,controller.signal);
            if(message.type==='try-acquire-carrier')return null;
            throw new Error('上架资料占用服务不可用');
          }).then(release=>{
            this.pending.delete(message.id);
            if(!release)return reply(message.id,null);
            if(this.stopRequested||controller.signal.aborted||!child.connected){
              void Promise.resolve().then(()=>release({hold:true})).catch(()=>{});
              return reply(message.id,null,{code:'STOPPED',message:'已停止'});
            }
            this.leases.set(message.id,release);reply(message.id,{id:message.id,remoteLeaseId:release.remoteLeaseId||''});
          }).catch(error=>{this.pending.delete(message.id);reply(message.id,null,{code:error?.code||'',message:String(error?.message||'货源暂不可用').slice(0,120)});});
        } else if(message?.type==='cancel-request'){
          this.pending.get(message.id)?.abort();
          const release=this.leases.get(message.id);if(release){this.leases.delete(message.id);void Promise.resolve().then(()=>release({hold:true})).catch(()=>{});}
        } else if(message?.type==='mark-carrier'){
          const release=this.leases.get(message.leaseId);
          Promise.resolve().then(()=>{if(!release)throw new Error('资料占用已失效');return release.beginWrite?.(message.listing);})
            .then(()=>reply(message.id,true),error=>reply(message.id,null,{code:error?.code||'',message:String(error?.message||'资料占用失败').slice(0,120)}));
        } else if(message?.type==='release-carrier'){
          const leaseId=message.leaseId??message.id,release=this.leases.get(leaseId);
          if(release)this.leases.delete(leaseId);
          Promise.resolve().then(()=>release?.({hold:message.hold===true,...(message.succeeded===true?{succeeded:true}:{})}))
            .then(()=>reply(message.id,true),error=>reply(message.id,null,{code:error?.code||'',message:String(error?.message||'资料释放失败').slice(0,120)}));
        } else if(message?.type==='result')outcome={job:message.job};
        else if(message?.type==='failure')outcome={error:message.error};
      });
      child.on('error',()=>{outcome||={error:{message:'无法启动上架工作进程'}};if(!child.pid)finish();});
      // IPC messages can still be delivered after exit. Wait for all process
      // channels to close before treating a missing result as a crash. Some
      // Windows/Node combinations do not emit close after an IPC disconnect;
      // both exit and disconnect together also prove there are no more IPC
      // messages, so use them as a fallback.
      const afterExitAndDisconnect=()=>{if(exited&&disconnected)finish();};
      child.on('exit',()=>{exited=true;afterExitAndDisconnect();});
      child.on('disconnect',()=>{disconnected=true;afterExitAndDisconnect();});
      child.on('close',finish);
      try{child.send({type:'start',input});if(this.stopRequested)child.send({type:'stop'});}
      catch{outcome={error:{message:'无法启动上架工作进程'}};child.kill();}
    });
  }
}
