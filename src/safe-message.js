// Keep error text safe when it crosses from a worker or service to the UI.
export const safeMessage=error=>String(typeof error==='string'?error:(error?.message||'操作失败'))
  .replace(/pdc_[A-Za-z0-9_-]+/g,'[已隐藏]').replace(/Bearer\s+\S+/gi,'[已隐藏]')
  .replace(/(?:set-)?cookie\s*[:=][^\r\n]*/gi,'[已隐藏]')
  .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,'[已隐藏]')
  .replace(/https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/\S+/g,'[已隐藏]').slice(0,180);
