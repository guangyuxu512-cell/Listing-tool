import {safeMessage} from './safe-message.js';

export function isShopDailyQuota(error){
  const code=String(error?.code||''),message=String(error?.message||'');
  return ['110102160','110102163'].includes(code)||/11010216[03]|今日.{0,30}(发品|新增|发布).{0,30}上限|今日.{0,20}发品.{0,20}额度.{0,15}(用完|上限)/.test(message);
}

// Platform day boundaries are China time, regardless of the PC timezone.
export function nextQuotaReset(now=Date.now()){
  const day=86400000,offset=8*3600000;
  return (Math.floor((now+offset)/day)+1)*day-offset+30000;
}

// Persist only a short, sanitised reason. Credentials and request payloads
// must never be copied into task journals, UI messages or remote reports.
export function stopReason(error, fallback='上架任务中断') {
  const code=String(error?.code||'').replace(/[^A-Za-z0-9_-]/g,'').slice(0,60);
  const vendorCode=String(error?.vendorCode||'').replace(/[^A-Za-z0-9_-]/g,'').slice(0,60);
  const message=safeMessage(error||new Error(fallback))
    .replace(/(?:set-)?cookie\s*[:=][^\r\n]*/gi,'[已隐藏]')
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,'[已隐藏]')
    .slice(0,180)||fallback;
  const kind=code==='USER_STOP'?'manual':isShopDailyQuota(error)?'quota':
    error?.rateLimited===true?'rate_limit':
      ['10209998','RISK'].includes(code)||/安全验证|安全认证|风控/.test(message)?'verification':
        ['1006','401','403','AUTH','CLOUD_AUTH','LIVE_CONTEXT'].includes(code)||/登录失效|授权失效|账号已切换/.test(message)?'authorization':
          ['VENDOR_NETWORK','CLOUD_NETWORK'].includes(code)?'network':
          code==='FEEDBACK_UNSAVED'?'feedback':code==='WORKER_INTERRUPTED'?'worker':
            code==='VENDOR_PAUSE'?'platform':'unexpected';
  return {kind,code,message,...(vendorCode?{vendorCode}:{}),at:new Date().toISOString()};
}

export function manualStopReason(){
  return stopReason(Object.assign(new Error('手动停止任务'),{code:'USER_STOP'}));
}

export function isAutoRetryReason(reason){
  return ['rate_limit','platform','network','worker'].includes(reason?.kind);
}

export function isSharedAccountStop(error){
  const reason=error?.kind?error:stopReason(error);
  return ['verification','authorization','rate_limit','feedback'].includes(reason.kind);
}
