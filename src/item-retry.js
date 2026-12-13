import {stopReason} from './job-stop-reason.js';

const waits=[5,10,20];

// A failed release after a read error affects only that unsubmitted item.
// Keep the original lease and retry evidence, without scheduling another write.
export function deferUnreleased(task){
  if(task.status!=='queued'||(!task.carrierReleasePending&&!task.carrierLeaseId)||
    task.progressId||task.receiptSubmittedAt)return false;
  task.status='deferred';task.carrierReleasePending=true;
  task.message='资料释放待核对，本商品未提交';
  task.receiptProblemCode='carrier_waiting';
  if(task.itemRetry){task.lastRetry=task.itemRetry;delete task.itemRetry;}
  return true;
}

// Only a terminal rejection, independently verified against the original
// single-item log, may receive one new attempt. Preserve that attempt as
// evidence and use a distinct format that older schedulers cannot replay.
export function scheduleBusyRetry(task,error,now){
  if(task.status!=='watching'||!task.progressId||task.progressId!==error?.rejectedProgressId||
    error.uncertain||task.itemRetry?.rejected||task.receipt||!task.receiptSubmittedAt||
    !/^[0-9a-f]{64}$/.test(task.productVersion))return false;
  const {shopId,productId,productVersion,progressId,receiptSubmittedAt,receiptSku,carrier}=task;
  const rejected={shopId,productId,productVersion,progressId,receiptSubmittedAt,receiptSku,carrier};
  const reason=stopReason(error);
  reason.at=new Date(now).toISOString();
  const previous=task.itemRetry;
  task.itemRetry={version:2,rejected,phase:'watching',reason,nextAt:new Date(now+20000).toISOString(),
    attempts:(previous?.attempts||0)+1,history:previous?[...previous.history,previous.reason]:[]};
  delete task.progressId;delete task.receiptSubmittedAt;delete task.receiptSku;
  task.status='queued';task.message='平台繁忙，已核实失败，稍后复核后仅重试一次';
  return true;
}

// Read errors cannot authorize a second write.
export function scheduleItemRetry(task,error,now){
  if(!['VENDOR_NETWORK','CLOUD_NETWORK'].includes(error?.code))return false;
  if(error.uncertain||task.progressId||task.receiptSubmittedAt||!['checking','preparing'].includes(task.status))return false;
  const reason=stopReason(error);
  if(reason.kind!=='network')return false;
  const previous=task.itemRetry;
  // Old journals reset attempts when the failing endpoint changed. The
  // persisted history still bounds the total, including across restarts.
  const used=previous?Math.max(previous.attempts,previous.history.length+1):0;
  if(used>=waits.length){
    task.lastRetry=previous;delete task.itemRetry;
    task.status='failed';task.receiptProblemCode='read_retries_exhausted';
    task.message='读取重试已达上限，未提交。'+reason.message;
    if(error.requestSummary)task.failedRequest=error.requestSummary;
    return true;
  }
  const attempts=used+1,seconds=waits[used];
  reason.at=new Date(now).toISOString();
  if(error.requestSummary)reason.request=error.requestSummary;
  if(error.status)reason.httpStatus=error.status;
  const history=previous?[...previous.history,previous.reason]:[];
  task.itemRetry={...previous,version:previous?.version||1,attempts,phase:task.status,reason,history,nextAt:new Date(now+seconds*1000).toISOString()};
  task.status='queued';
  task.message=reason.message+'，本商品 '+seconds+' 秒后可重试';
  return true;
}

export function retryAt(task){
  const retry=task.itemRetry;
  if(!retry)return 0; // 0.3.52 and earlier have no per-product delay.
  const at=Date.parse(retry.nextAt);
  const prior=retry.rejected;
  const busy=retry.version===2&&prior?.progressId&&prior.receiptSubmittedAt&&prior.productId===task.productId&&
    prior.shopId===task.shopId&&/^[0-9a-f]{64}$/.test(prior.productVersion);
  const read=retry.reason?.kind==='network'&&['checking','preparing'].includes(retry.phase);
  if(!(busy&&(retry.phase==='watching'||read)||retry.version===1&&!prior&&read)||
    !Number.isSafeInteger(retry.attempts)||retry.attempts<1||!Number.isFinite(at)||
    !Array.isArray(retry.history))
    throw new Error('商品重试记录无法确认，请核对原任务');
  return at;
}
