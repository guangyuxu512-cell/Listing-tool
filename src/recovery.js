import fs from 'node:fs';
import path from 'node:path';
import {readProgress} from './progress.js';
import {sameAccount} from './pending.js';
import {isVendorFatal} from './vendor-fatal.js';
import {JOB_FILENAME} from './account-journal.js';

function safeReason(error){
  return String(error?.message||'连接失败').replace(/Bearer\s+\S+/gi,'[已隐藏]')
    .replace(/pdc_[A-Za-z0-9_-]+/g,'[已隐藏]')
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,'[已隐藏]').slice(0,150);
}

const recoveryQueues = new Map();
export function recoverPrevious(options){
  const key = path.resolve(options.directory);
  const result=(recoveryQueues.get(key) || Promise.resolve()).then(()=>readAndRecover(options));
  const settled=result.then(()=>{},()=>{});
  recoveryQueues.set(key, settled);
  settled.then(()=>{if (recoveryQueues.get(key) === settled) recoveryQueues.delete(key);});
  return result;
}

async function readAndRecover({directory,api,accountKey}){
  const file=path.join(directory,JOB_FILENAME);
  if(!fs.existsSync(file))return null;
  let job;
  try{job=JSON.parse(fs.readFileSync(file,'utf8'));}catch{throw new Error('上次上架记录无法读取');}
  if(!Array.isArray(job?.tasks))throw new Error('上次上架记录格式无效');
  const prior=Array.isArray(job.pendingTasks)?job.pendingTasks:[];
  const current=(!job.accountKey||!accountKey||job.accountKey===accountKey)?job.tasks:[];
  const pending=[...prior.filter(task=>sameAccount(task,accountKey)),...current]
    .filter(task=>['uncertain','watching','submitting','upserting'].includes(task.status));
  if(!pending.length)return job.tasks.length||prior.length?job:null;
  for(const task of pending){
    task.status='uncertain';
    if(!task.progressId){task.message='上次提交结果待确认';continue;}
    let result=null,progressError=null;
    try{result=readProgress(await api.progress(task.progressId,task.shopId));}
    catch(error){progressError=error;}
    if(!isVendorFatal(progressError)&&(!result||!['success','failed'].includes(result.state))&&typeof api.batchResult==='function'){
      try{
        const log=await api.batchResult(task.progressId,task.shopId);
        if(['success','failed'].includes(log?.state))result=log;
      }catch(error){if(isVendorFatal(error))progressError=error;}
    }
    if(isVendorFatal(progressError)){task.message='上次结果待确认：'+safeReason(progressError);break;}
    if(!result){task.message='上次结果查询失败：'+safeReason(progressError);continue;}
    if(result.state==='success'){
      task.status='success';task.result=result.result;task.message='';task.recoveredFromUnknown=true;
    }else if(result.state==='failed'){
      task.status='failed';task.message=result.message;
    }else task.message=result.state==='pending'?'聚水潭仍在处理'+(result.message?'：'+result.message:''):
      (result.message||'上次提交结果待确认');
  }
  const temp=file+'.tmp';fs.writeFileSync(temp,JSON.stringify(job,null,2),{encoding:'utf8',mode:0o600});fs.renameSync(temp,file);
  return job;
}
