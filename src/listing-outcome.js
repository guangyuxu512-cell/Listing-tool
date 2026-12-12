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

// Only polls the already-submitted task. It never replays a write.
export async function waitForListingResult({api,progressId,shopId,now,sleep,onProgress}){
  const deadline=now()+45000;
  let nextLogCheck=now()+6000;
  while(now()<deadline){
    let current;
    try{current=await api.progress(progressId,shopId);}catch(error){throw uncertainResult('上架已提交，进度读取失败，请检查店铺',error);}
    const result=readProgress(current);
    if(result.state==='failed')throw rejected(result.message);
    if(result.state==='success')return result.result;
    if(typeof api.batchResult==='function' && (result.state==='unresolved'||now()>=nextLogCheck)){
      nextLogCheck=now()+10000;
      let log=null;
      try{log=await api.batchResult(progressId,shopId);}
      catch(error){if(isVendorFatal(error))throw uncertainResult('上架已提交，结果待确认',error);}
      if(log?.state==='success')return log.result;
      if(log?.state==='failed')throw rejected(log.message);
    }
    if(result.state==='unresolved')throw uncertainResult('上架已结束，但未返回商品结果，请检查店铺');
    try{onProgress(result.message);}
    catch(error){throw uncertainResult('上架已提交，但进度记录保存失败，请检查店铺',error);}
    await sleep(3000);
  }
  throw uncertainResult('上架仍在处理，请到店铺确认结果');
}
