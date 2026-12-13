import {readProgress} from './progress.js';
import {isVendorFatal} from './vendor-fatal.js';

export function uncertainResult(message,cause){
  const paused=isVendorFatal(cause);
  const error=new Error(paused?message+'。'+cause.message:message);
  error.uncertain=true;
  if(cause?.requestSummary)error.requestSummary=cause.requestSummary;
  if(paused){
    error.code=cause.code;
    if(cause.rateLimited===true)error.rateLimited=true;
    if(cause.vendorCode)error.vendorCode=cause.vendorCode;
  }
  return error;
}

function rejected(message){
  const error=new Error(message);
  if(/操作过于频繁|风控|安全验证|安全认证|登录失效|授权失效/.test(message)){
    error.code='VENDOR_PAUSE';
    if(/操作过于频繁/.test(message))error.rateLimited=true;
  }
  return error;
}

// A busy message alone is not proof of rejection. batchResult only returns
// failed for a single-product, single-shop batch with one failure and no sale.
export const isBusyFailure=message=>/^上架失败[：:]\s*【抖店】平台接口服务繁忙[，,]请稍后重试(?:[，,]如果多次报错[，,]可以联系在线客服)?[。.]?$/.test(message);

export async function confirmBusyRejection(api,progressId,shopId,current){
  try{
    const data=current??await api.progress(progressId,shopId);
    const result=readProgress(data),last=data?.progressInfo?.at(-1);
    if(result.state==='success')return result;
    if(last?.isEnd!==true||result.state!=='failed'||!isBusyFailure(result.message)||!api.batchResult||
       data.progressInfo.some(row=>row?.successInfo?.productId||row?.successInfo?.link))
      return {state:'unresolved'};
    const log=await api.batchResult(progressId,shopId);
    if(log?.state==='success')return log;
    if(log?.state==='failed'&&isBusyFailure(log.message))return {state:'rejected',message:result.message};
    return {state:'unresolved'};
  }catch(error){throw uncertainResult('平台繁忙，原提交结果尚未复核',error);}
}

// Only polls the already-submitted task. It never replays a write.
export async function waitForListingResult({api,progressId,shopId,now,sleep,onProgress}){
  const deadline=now()+45000;
  let nextLogCheck=now()+6000;
  while(now()<deadline){
    let current;
    try{current=await api.progress(progressId,shopId);}catch(error){throw uncertainResult('上架已提交，进度读取失败，请检查店铺',error);}
    const result=readProgress(current);
    if(result.state==='failed'){
      if(!isBusyFailure(result.message))throw rejected(result.message);
      const verified=await confirmBusyRejection(api,progressId,shopId,current);
      if(verified.state==='success')return verified.result;
      if(verified.state==='rejected')throw Object.assign(rejected(verified.message),{rejectedProgressId:progressId});
      throw uncertainResult('平台繁忙，原提交结果尚未复核');
    }
    if(result.state==='success')return result.result;
    if(typeof api.batchResult==='function' && (result.state==='unresolved'||now()>=nextLogCheck)){
      nextLogCheck=now()+10000;
      let log=null;
      try{log=await api.batchResult(progressId,shopId);}
      catch(error){if(isVendorFatal(error))throw uncertainResult('上架已提交，结果待确认',error);}
      if(log?.state==='success')return log.result;
      if(log?.state==='failed'&&!isBusyFailure(log.message))throw rejected(log.message);
    }
    if(result.state==='unresolved')throw uncertainResult('上架已结束，但未返回商品结果，请检查店铺');
    try{onProgress(result.message);}
    catch(error){throw uncertainResult('上架已提交，但进度记录保存失败，请检查店铺',error);}
    await sleep(3000);
  }
  throw uncertainResult('上架仍在处理，请到店铺确认结果');
}
