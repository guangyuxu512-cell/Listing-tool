import {readProgress} from './progress.js';
import {isVendorFatal} from './vendor-fatal.js';

// One read-only interpretation is shared by restart recovery and live workers.
// A missing or conflicting response never authorizes a second submission.
export async function queryTaskOutcome(api,task){
  let result=null,progressError=null;
  try{result=readProgress(await api.progress(task.progressId,task.shopId));}
  catch(error){progressError=error;}
  if(isVendorFatal(progressError))throw progressError;
  if((!result||!['success','failed'].includes(result.state))&&typeof api.batchResult==='function'){
    try{
      const log=await api.batchResult(task.progressId,task.shopId);
      if(['success','failed'].includes(log?.state))result=log;
    }catch(error){if(isVendorFatal(error))throw error;}
  }
  return {result,error:progressError};
}
