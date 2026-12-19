import {executionLog} from './execution-log.js';

// Match the IDs used by listing-receipts, including the parent of a shop worker.
export function listingLog(job,record){
  const executionId=job.parentJobId||job.id;
  const context={taskId:job.remoteTaskId||executionId,attemptId:executionId,
    shopId:record.shopId,productId:record.productId,windowId:job.receiptScope?.profileId};
  return (step,state,reason)=>executionLog('listing-tool',step,state,context,reason);
}

export function logSavedItem(log,record){
  if(record.status==='success')return log('listing','ok');
  if(record.status==='failed')return log('listing','failed','rejected');
  if(record.status==='queued'&&record.itemRetry)return log('listing','retry');
  return log('listing','pending','unconfirmed');
}

export function logReceipt(profileId,data,status){
  const context={windowId:profileId,taskId:data.listingTaskId||data.executionId,
    attemptId:data.executionId,shopId:data.jstShopId,productId:data.productId};
  const ack=status==='saved'||status==='duplicate';
  executionLog('listing-tool','receipt',ack?'ack':'pending',context,ack?undefined:
    status==='conflict'?'conflict':status==='invalid'?'rule':'unconfirmed');
}
