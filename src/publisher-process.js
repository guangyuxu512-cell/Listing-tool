import fs from 'node:fs';
import path from 'node:path';
import {fork} from 'node:child_process';
import {JOB_FILENAME} from './account-journal.js';

// One publishing process per BitBrowser profile. Shared carriers are leased by
// the parent so independent processes cannot overwrite the same source data.
export class PublisherProcess {
  constructor({script,directory,acquireCarrier,onProgress,onCheck,onRecover,onVerification,onVerificationFailure,onRateLimited}){
    Object.assign(this,{script,directory,acquireCarrier,onProgress,onCheck,onRecover,onVerification,onVerificationFailure,onRateLimited});
    this.stopRequested=false;this.job=null;this.child=null;
    this.pending=new Map();this.leases=new Map();
  }
  stop(){
    this.stopRequested=true;
    for(const controller of this.pending.values())controller.abort();
    if(this.child?.connected)try{this.child.send({type:'stop'},()=>{});}catch{}
  }
  run(input){
    if(!fs.existsSync(this.script))return Promise.reject(new Error('上架工作进程不存在'));
    const started=Date.now();
    return new Promise((resolve,reject)=>{
      let outcome=null,finished=false;
      const child=fork(this.script,[],{execPath:process.execPath,windowsHide:true,
        env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},stdio:['ignore','ignore','ignore','ipc']});
      this.child=child;
      const reply=(id,value,error)=>{
        if(!child.connected)return;
        try{child.send({type:'response',id,value,error},()=>{});}catch{}
      };
      const releaseAll=()=>{
        for(const controller of this.pending.values())controller.abort();
        this.pending.clear();
        for(const release of this.leases.values())try{release();}catch{}
        this.leases.clear();
      };
      const finish=()=>{
        if(finished)return;finished=true;releaseAll();this.child=null;
        if(outcome?.job){this.job=outcome.job;return resolve(outcome.job);}
        try{
          const file=path.join(this.directory,JOB_FILENAME);
          if(fs.statSync(file).mtimeMs>=started-1000)this.job=JSON.parse(fs.readFileSync(file,'utf8'));
        }catch{}
        reject(Object.assign(new Error(outcome?.error?.message||'上架工作进程意外退出，请核对待确认商品'),{code:outcome?.error?.code||''}));
      };
      child.on('message',message=>{
        if(message?.type==='progress')this.onProgress?.(message.data);
        else if(message?.type==='check')this.onCheck?.(message.row);
        else if(message?.type==='recover')this.onRecover?.(message.task);
        else if(message?.type==='verification')this.onVerification?.(message.state);
        else if(message?.type==='vendor-rate-limited')this.onRateLimited?.();
        else if(message?.type==='verification-failed'){
          Promise.resolve().then(()=>this.onVerificationFailure?.(message.reason)).catch(()=>{}).finally(()=>reply(message.id,true));
        } else if(message?.type==='acquire-carrier'){
          const controller=new AbortController();this.pending.set(message.id,controller);
          Promise.resolve().then(()=>this.acquireCarrier(message.key,controller.signal)).then(release=>{
            this.pending.delete(message.id);
            if(this.stopRequested||!child.connected){release();return reply(message.id,null,{code:'STOPPED',message:'已停止'});}
            this.leases.set(message.id,release);reply(message.id,message.id);
          }).catch(error=>{this.pending.delete(message.id);reply(message.id,null,{code:error?.code||'',message:String(error?.message||'货源暂不可用').slice(0,120)});});
        } else if(message?.type==='cancel-request'){
          this.pending.get(message.id)?.abort();
          const release=this.leases.get(message.id);if(release){this.leases.delete(message.id);release();}
        } else if(message?.type==='release-carrier'){
          const release=this.leases.get(message.id);if(release){this.leases.delete(message.id);release();}
        } else if(message?.type==='result')outcome={job:message.job};
        else if(message?.type==='failure')outcome={error:message.error};
      });
      child.on('error',()=>{outcome||={error:{message:'无法启动上架工作进程'}};if(!child.pid)finish();});
      child.on('exit',finish);
      try{child.send({type:'start',input});if(this.stopRequested)child.send({type:'stop'});}
      catch{outcome={error:{message:'无法启动上架工作进程'}};child.kill();}
    });
  }
}
