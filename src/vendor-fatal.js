const codes = new Set(['10209998','1006','401','403','AUTH','RISK','LIVE_CONTEXT','STOPPED','VENDOR_PAUSE',
  'VENDOR_NETWORK','CLOUD_NETWORK','CLOUD_AUTH','FEEDBACK_UNSAVED']);

export const isVendorFatal = error => codes.has(String(error?.code || ''));

export function isVendorRateLimited(result) {
  if(!result || result.success===true)return false;
  const code=String(result.code??'');
  const message=String(result.message||result.msg||'');
  return code==='429' || /操作.{0,6}频繁|请求.{0,6}频繁|访问.{0,6}频繁|频率.{0,6}(?:高|限制)|too many requests|rate.?limit/i.test(message);
}

export function vendorRateLimitError() {
  return Object.assign(new Error('聚水潭提示操作过于频繁，任务已暂停，请稍后重试'),{code:'VENDOR_PAUSE',rateLimited:true});
}

export function checkVendorResult(result) {
  const code=String(result?.code ?? '');
  if(isVendorRateLimited(result))throw vendorRateLimitError();
  if(code==='10209998')throw Object.assign(new Error('聚水潭要求安全验证，请在聚水潭页面完成验证后重试'),{code});
  if(code==='1006')throw Object.assign(new Error('聚水潭登录已失效，请重新读取登录'),{code});
  return result;
}
