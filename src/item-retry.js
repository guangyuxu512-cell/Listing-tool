import {stopReason} from './job-stop-reason.js';

const waits=[5,10,20,30,60];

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

// The journal owns deadlines. Only unsubmitted work may enter another round.
export function scheduleItemRetry(task,error,now){
  if(!['VENDOR_NETWORK','CLOUD_NETWORK'].includes(error?.code))return false;
  if(error.uncertain||task.progressId||task.receiptSubmittedAt||!['checking','preparing'].includes(task.status))return false;
  const reason=stopReason(error);
  if(reason.kind!=='network')return false;
  const previous=task.itemRetry;
  const sameStep=previous?.phase===task.status&&previous.reason.code===reason.code&&
    previous.reason.request?.operation===error.requestSummary?.operation;
  const attempts=sameStep?previous.attempts+1:1;
  const seconds=waits[Math.min(attempts-1,waits.length-1)];
  reason.at=new Date(now).toISOString();
  if(error.requestSummary)reason.request=error.requestSummary;
  if(error.status)reason.httpStatus=error.status;
  const history=previous?[...(previous.history||[]),previous.reason].slice(-9):[];
  task.itemRetry={version:1,attempts,phase:task.status,reason,history,nextAt:new Date(now+seconds*1000).toISOString()};
  task.status='queued';
  task.message=reason.message+'，本商品 '+seconds+' 秒后可重试';
  return true;
}

export function retryAt(task){
  const retry=task.itemRetry;
  if(!retry)return 0; // 0.3.52 and earlier have no per-product delay.
  const at=Date.parse(retry.nextAt);
  if(retry.version!==1||!Number.isSafeInteger(retry.attempts)||retry.attempts<1||
    !Number.isFinite(at)||retry.reason?.kind!=='network'||!['checking','preparing'].includes(retry.phase)||
    !Array.isArray(retry.history))
    throw new Error('商品重试记录无法确认，请核对原任务');
  return at;
}
