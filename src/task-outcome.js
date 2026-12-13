import {readProgress} from './progress.js';
import {isVendorFatal} from './vendor-fatal.js';
import {confirmBusyRejection,isBusyFailure} from './listing-outcome.js';

// One read-only interpretation is shared by restart recovery and live workers.
// A missing or conflicting response never authorizes a second submission.
export async function queryTaskOutcome(api,task){
  let result=null,progressError=null;
  try{
    const data=await api.progress(task.progressId,task.shopId);
    result=readProgress(data);
    if(result.state==='failed'&&isBusyFailure(result.message)){
      const evidence=await confirmBusyRejection(api,task.progressId,task.shopId,data);
      return {result:evidence.state==='rejected'?result:evidence,error:null};
    }
  }
  catch(error){progressError=error;}
  if(isVendorFatal(progressError))throw progressError;
  if((!result||!['success','failed'].includes(result.state))&&typeof api.batchResult==='function'){
    try{
      const log=await api.batchResult(task.progressId,task.shopId);
      if(log?.state==='success'||(log?.state==='failed'&&!isBusyFailure(log.message)))result=log;
    }catch(error){if(isVendorFatal(error))throw error;}
  }
  return {result,error:progressError};
}

// Retry result queries only. This function never submits a product. A task
// without a progress ID remains uncertain and continues to hold its carrier.
export async function reconcileUncertain({tasks,api,save=()=>{},onRecover=async()=>false}){
  const groups=new Map();
  for(const task of tasks||[]){
    if(task.status!=='uncertain'||!task.progressId)continue;
    const key=JSON.stringify([task.accountKey||'',task.shopId,task.productId,task.progressId,task.carrierLeaseId||'']);
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key).push(task);
  }
  for(const duplicates of groups.values()){
    const task=duplicates[0];
    const {result}=await queryTaskOutcome(api,task);
    if(!['success','failed'].includes(result?.state))continue;
    for(const item of duplicates){
      item.status=result.state;item.message=result.state==='failed'?String(result.message||'平台返回失败').slice(0,180):'';
      if(result.state==='success')item.result=result.result||{verifiedByLog:true};
      item.recoveredFromUnknown=true;
    }
    save();
    try{
      if(await onRecover({...task})===true){
        for(const item of duplicates){delete item.carrierLeaseId;delete item.carrierReleasePending;}
        save();
      }
    }catch{} // A failed lease release remains recorded for the next recovery.
  }
}
