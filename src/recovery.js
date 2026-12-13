import fs from 'node:fs';
import path from 'node:path';
import {queryTaskOutcome} from './task-outcome.js';
import {sameAccount} from './pending.js';
import {isVendorFatal} from './vendor-fatal.js';
import {JOB_FILENAME} from './account-journal.js';
import {writeJournal} from './journal-store.js';
import {deferUnreleased} from './item-retry.js';
import {stopReason as describeStop} from './job-stop-reason.js';

function safeReason(error){
  return String(error?.message||'连接失败').replace(/Bearer\s+\S+/gi,'[已隐藏]')
    .replace(/pdc_[A-Za-z0-9_-]+/g,'[已隐藏]')
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,'[已隐藏]').slice(0,150);
}

const recoveryQueues = new Map();

// A parent can be interrupted between a child journal write and the matching
// IPC notification. Recover each store from its own journal before polling
// any uncertain platform result.
export function mergeStoreJournals(directory,job,accountKey){
  if(!Array.isArray(job?.workerShops)||!job.workerShops.length)return false;
  if(job.accountKey&&accountKey&&job.accountKey!==accountKey)return false;
  if(!/^[a-f0-9-]{36}$/i.test(String(job.id||'')) ||
    job.workerShops.some(id=>!/^\d{1,32}$/.test(String(id))) ||
    new Set(job.workerShops.map(String)).size!==job.workerShops.length)throw new Error('店铺任务记录无效');
  const terminal=new Set(['success','failed']);let changed=false;
  const tasks=new Map((job.tasks||[]).map((row,index)=>[JSON.stringify([String(row.shopId),String(row.productId)]),index]));
  for(const id of job.workerShops.map(String)){
    const file=path.join(directory,'store-workers',job.id,id,JOB_FILENAME);let source;
    try{source=JSON.parse(fs.readFileSync(file,'utf8'));}
    catch(error){if(error.code==='ENOENT')continue;throw new Error('店铺上架记录无法读取');}
    if(source.parentJobId!==job.id || source.accountKey!==job.accountKey || !Array.isArray(source.tasks))
      throw new Error('店铺上架记录与任务不一致');
    const seen=new Set();
    for(const row of source.tasks){
      const key=JSON.stringify([String(row.shopId),String(row.productId)]),index=tasks.get(key),current=job.tasks[index];
      if(String(row.shopId)!==id||index===undefined||seen.has(key))throw new Error('店铺上架记录包含未知商品');
      seen.add(key);
      // A later recovery or successful release is newer than the child's last
      // on-disk snapshot and must never be reverted on a second restart.
      if(terminal.has(current.status)||(current.status==='uncertain'&&!terminal.has(row.status)))continue;
      if(current.status==='deferred'&&row.status==='queued')continue;
      job.tasks[index]={...row};changed=true;
    }
  }
  if(['running','waiting'].includes(job.status)){
    job.status='stopped';
    job.stopReason ||= job.lastPauseReason || describeStop(Object.assign(new Error('上架工作进程意外中断'),{code:'WORKER_INTERRUPTED'}));
    changed=true;
  }
  if(job.status==='stopped')for(const task of job.tasks||[]){
    if(['preparing','checking'].includes(task.status)){task.status='queued';task.message='工作进程中断，未提交';changed=true;}
    else if(['upserting','submitting','watching'].includes(task.status)){
      task.status='uncertain';task.message='工作进程中断，结果待确认';changed=true;
    }
  }
  return changed;
}
export function recoverPrevious(options){
  const key = path.resolve(options.directory);
  const result=(recoveryQueues.get(key) || Promise.resolve()).then(()=>readAndRecover(options));
  const settled=result.then(()=>{},()=>{});
  recoveryQueues.set(key, settled);
  settled.then(()=>{if (recoveryQueues.get(key) === settled) recoveryQueues.delete(key);});
  return result;
}

// Terminal results can be confirmed while a remote lock-release request is
// offline. Retry the exact saved lease before the job journal is replaced.
export async function releaseResolvedCarrierLeases({directory,job,accountKey,lock}){
  if(!job)return;
  const tasks=[...(Array.isArray(job.pendingTasks)?job.pendingTasks:[]),
    ...((!job.accountKey||job.accountKey===accountKey)&&Array.isArray(job.tasks)?job.tasks:[])];
  for(const task of tasks){
    if(!sameAccount(task,accountKey)||!task.carrierLeaseId)continue;
    const confirmed=task.status==='success'||task.status==='failed';
    if(!confirmed){
      if(task.progressId||task.receiptSubmittedAt)continue;
      if(task.status!=='queued'&&!(task.status==='deferred'&&task.carrierReleasePending))continue;
    }
    if(!lock)throw new Error('请连接原窗口的资料协调服务，恢复上次占用');
    try{
      await lock.releaseLease(task.carrierLeaseId,confirmed);
      delete task.carrierLeaseId;delete task.carrierReleasePending;
    }catch(error){
      if(confirmed)throw error;
      if(!deferUnreleased(task))continue;
    }
    writeJournal(path.join(directory,JOB_FILENAME),job);
  }
}

async function readAndRecover({directory,api,accountKey}){
  const file=path.join(directory,JOB_FILENAME);
  if(!fs.existsSync(file))return null;
  let job;
  try{job=JSON.parse(fs.readFileSync(file,'utf8'));}catch{throw new Error('上次上架记录无法读取');}
  if(!Array.isArray(job?.tasks))throw new Error('上次上架记录格式无效');
  const merged=mergeStoreJournals(directory,job,accountKey);
  if(merged)writeJournal(file,job);
  const prior=Array.isArray(job.pendingTasks)?job.pendingTasks:[];
  const current=(!job.accountKey||!accountKey||job.accountKey===accountKey)?job.tasks:[];
  const pending=[...prior.filter(task=>sameAccount(task,accountKey)),...current]
    .filter(task=>['uncertain','watching','submitting','upserting'].includes(task.status));
  if(!pending.length)return job.tasks.length||prior.length?job:null;
  for(const task of pending){
    task.status='uncertain';
    if(!task.progressId){task.message='上次提交结果待确认';continue;}
    let result=null,progressError=null;
    try{({result,error:progressError}=await queryTaskOutcome(api,task));}
    catch(error){progressError=error;}
    if(isVendorFatal(progressError)){task.message='上次结果待确认：'+safeReason(progressError);break;}
    if(!result){task.message='上次结果查询失败：'+safeReason(progressError);continue;}
    if(result.state==='success'){
      task.status='success';task.result=result.result;task.message='';task.recoveredFromUnknown=true;
    }else if(result.state==='failed'){
      task.status='failed';task.message=result.message;
    }else task.message=result.state==='pending'?'聚水潭仍在处理'+(result.message?'：'+result.message:''):
      (result.message||'上次提交结果待确认');
  }
  writeJournal(file,job);
  return job;
}
