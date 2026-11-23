// A cache entry is useful across computers, but only for the same account,
// shop, product version and conversion rules. No credentials or URLs are kept.
export const CHECK_CACHE_VERSION='2026.11.24.1';
export const CHECK_CACHE_MAX_AGE_MS=7*24*60*60*1000;
const accountPattern=/^[a-f0-9]{64}$/;
const safeText=(v,max=200,allowEmpty=false)=>{
  const s=String(v??'').trim();
  return (allowEmpty||s.length>0)&&s.length<=max&&!/[\x00-\x1f]/.test(s)&&
    !/https?:\/\/|pdc_[A-Za-z0-9_-]+|Bearer\s+|\b(?:cookie|token|authorization)\s*[:=]/i.test(s);
};
const stableIssue=issue=>issue?.kind==='product'&&
  ['product_data','images','category','sku','missing_attribute'].includes(issue.code)&&safeText(issue.message,500);

export function makeCheckCache(report,accountKey){
  if(!accountPattern.test(String(accountKey||''))||!report||report.cacheUnavailable||!Array.isArray(report.issues))return null;
  const blocked=report.issues.length>0,details=Array.isArray(report.issueDetails)?report.issueDetails:[];
  if(blocked&&(!details.length||!details.every(stableIssue)))return null;
  const categories=Array.isArray(report.category)?report.category:[];
  if(!blocked&&(!categories.length||categories.length>4))return null;
  if(categories.some(x=>!/^\d{1,30}$/.test(String(x?.id||''))||!safeText(x?.name)))return null;
  const attrs=Array.isArray(report.supplierAttributes)?report.supplierAttributes:[];
  if(attrs.length>80||attrs.some(a=>!safeText(a?.id)||!safeText(a?.name)||!Array.isArray(a?.values)||
    a.values.length>30||a.values.some(v=>!safeText(v))))return null;
  const template=report.sizeTemplate;
  if(template&&(!safeText(template.id)||!safeText(template.name,200,true)))return null;
  const warnings=Array.isArray(report.warnings)?report.warnings:[];
  if(warnings.length>20||warnings.some(x=>!safeText(x)))return null;
  const title=String(report.title||'').trim().slice(0,200);
  if(!safeText(title,200,true))return null;
  return {schemaVersion:1,adapterVersion:CHECK_CACHE_VERSION,accountKey:String(accountKey),title,
    category:categories.map(x=>({id:String(x.id),name:String(x.name).trim()})),
    supplierAttributes:attrs.map(a=>({id:String(a.id).trim(),name:String(a.name).trim(),values:a.values.map(v=>String(v).trim())})),
    sizeTemplate:template?{id:String(template.id).trim(),name:String(template.name||'').trim()}:null,
    warnings:warnings.map(x=>String(x).trim())};
}

export function cachedCheck(history,{productId,shopId,groupId,accountKey,now=Date.now()}){
  if(!accountPattern.test(String(accountKey||'')))return null;
  const rows=(history||[]).filter(row=>row&&String(row.productId)===String(productId)&&
    String(row.shopId)===String(shopId)&&String(row.groupId)===String(groupId)&&row.stale===false&&row.clockAdjusted!==true);
  const check=rows.filter(row=>row.stage==='check'&&['ready','blocked'].includes(row.status))
    .sort((a,b)=>String(b.observedAt).localeCompare(String(a.observedAt)))[0];
  if(!check||!/^([a-f0-9]{64})$/.test(String(check.version||'')))return null;
  const time=Date.parse(check.observedAt),age=now-time,cache=check.checkCache;
  if(!Number.isFinite(time)||age<0||age>CHECK_CACHE_MAX_AGE_MS||cache?.schemaVersion!==1||
    cache.adapterVersion!==CHECK_CACHE_VERSION||cache.accountKey!==accountKey)return null;
  if(rows.some(row=>row.stage==='publish'&&['failed','unknown'].includes(row.status)&&row.version===check.version&&
    Date.parse(row.observedAt)>=time))return null;
  const details=Array.isArray(check.issues)?check.issues:[];
  if(check.status==='ready'&&details.length)return null;
  if(check.status==='blocked'&&(!details.length||!details.every(stableIssue)))return null;
  const report={id:String(productId),title:cache.title||'',version:check.version,
    category:cache.category,supplierAttributes:cache.supplierAttributes,sizeTemplate:cache.sizeTemplate,
    warnings:cache.warnings,issues:details.map(x=>x.message),issueDetails:details};
  // Validate data received from the service again before using it to publish.
  if(!makeCheckCache(report,accountKey))return null;
  return report;
}
