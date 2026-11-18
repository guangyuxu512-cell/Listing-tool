const codes = new Set(['10209998','1006','401','403','AUTH','RISK','LIVE_CONTEXT','STOPPED']);

export const isVendorFatal = error => codes.has(String(error?.code || ''));

export function checkVendorResult(result) {
  const code=String(result?.code ?? '');
  if(code==='10209998')throw Object.assign(new Error('聚水潭要求安全验证，请在聚水潭页面完成验证后重试'),{code});
  if(code==='1006')throw Object.assign(new Error('聚水潭登录已失效，请重新读取登录'),{code});
  return result;
}
