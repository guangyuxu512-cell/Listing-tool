// A passed product check is shared across shops and computers. The product
// version is the fence; shop-specific publishing data is never carried over.
export const CHECK_CACHE_VERSION='2026.12.13.1';
export const CHECK_CACHE_MAX_AGE_MS=7*24*60*60*1000;
const accountPattern=/^[a-f0-9]{64}$/;
const safeText=(v,max=200,allowEmpty=false)=>{
  const s=String(v??'').trim();
  return (allowEmpty||s.length>0)&&s.length<=max&&!/[\x00-\x1f]/.test(s)&&
    !/https?:\/\/|pdc_[A-Za-z0-9_-]+|Bearer\s+|\b(?:cookie|token|authorization)\s*[:=]/i.test(s);
};
const stableIssue=issue=>issue?.kind==='product'&&
  // Required category attributes may change independently of the product.
  ['product_data','images','category','sku'].includes(issue.code)&&safeText(issue.message,500);

export function makeCheckCache(report,accountKey){
  if(!accountPattern.test(String(accountKey||''))||!report||report.shopPriced||report.shopBrand||report.cacheUnavailable||!Array.isArray(report.issues))return null;
  const blocked=report.issues.length>0,details=Array.isArray(report.issueDetails)?report.issueDetails:[];
  if(blocked&&(!details.length||!details.every(stableIssue)))return null;
  const categories=Array.isArray(report.category)?report.category:[];
  if(!blocked&&(!categories.length||categories.length>4))return null;
  if(categories.some(x=>!/^\d{1,30}$/.test(String(x?.id||''))||!safeText(x?.name)))return null;
  const attrs=Array.isArray(report.supplierAttributes)?report.supplierAttributes:[];
  if(attrs.length>80||attrs.some(a=>!safeText(a?.id)||!safeText(a?.name)||!Array.isArray(a?.values)||
    a.values.length>30||a.values.some(v=>!safeText(v))))return null;
  // Product-specific size tables can be large and must be re-read for the
  // exact product/version; only a shop template identifier can be cached here.
  const template=report.sizeTemplate?.type==='ITEM'?null:report.sizeTemplate;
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

export function cachedCheck(history,{productId,shopId,groupId,accountKey,snapshot,now=Date.now()}){
  if(!accountPattern.test(String(accountKey||'')))return null;
  const rows=(history||[]).filter(row=>row&&String(row.productId)===String(productId)&&
    row.clockAdjusted!==true&&row.stage==='check'&&/^[a-f0-9]{64}$/.test(String(row.version||''))&&
    /^\d{1,30}$/.test(String(row.shopId||''))&&
    (snapshot?row.version===snapshot.version:(row.stale===false&&String(row.groupId)===String(groupId)))&&
    Number.isFinite(Date.parse(row.observedAt))&&Date.parse(row.observedAt)<=now);
  const ready=rows.filter(row=>row.status==='ready'&&Array.isArray(row.issues)&&!row.issues.length)
    .sort((a,b)=>String(b.observedAt).localeCompare(String(a.observedAt)));
  for(const check of ready){
    const cache=check.checkCache,sourceShop=String(check.shopId||'');
    const sameAccount=cache?.accountKey===accountKey;
    const safeSource=cache?.schemaVersion===1&&cache.adapterVersion===CHECK_CACHE_VERSION&&sameAccount;
    const safeCategory=cache?.schemaVersion===1&&cache.adapterVersion===CHECK_CACHE_VERSION;
    let data={id:String(productId),title:cache?.title||'',version:check.version,
      category:safeCategory?cache.category:snapshot?.category,
      supplierAttributes:safeSource?cache.supplierAttributes:[],
      sizeTemplate:sameAccount?cache.sizeTemplate:null,warnings:safeCategory?(cache?.warnings||[]):[],issues:[],issueDetails:[]};
    // Old server records contain the pass but no conversion detail. The
    // product library's current edit snapshot supplies its verified category.
    let reconstructed=!cache || !sameAccount || !safeCategory;
    if(!makeCheckCache(data,accountKey)){
      if(!snapshot || snapshot.version!==check.version)continue;
      data={...data,title:'',category:snapshot.category,supplierAttributes:[],sizeTemplate:null,warnings:[]};
      if(!makeCheckCache(data,accountKey))continue;
      reconstructed=true;
    }
    return {...data,reusedCheck:true,reusedFromShopId:sourceShop,
      sizeTemplateShopId:sourceShop,sizeTemplateAccountMatches:sameAccount,
      templateStateUnknown:reconstructed,sourceAttributesUnknown:!safeSource||reconstructed};
  }
  // A product-specific rejection may still be reused for its original shop.
  const check=rows.filter(row=>String(row.shopId)===String(shopId)&&String(row.groupId)===String(groupId)&&
    row.stale===false&&row.status==='blocked').sort((a,b)=>String(b.observedAt).localeCompare(String(a.observedAt)))[0];
  const time=Date.parse(check?.observedAt),cache=check?.checkCache,details=check?.issues;
  if(!check||!Number.isFinite(time)||now-time>CHECK_CACHE_MAX_AGE_MS||cache?.schemaVersion!==1||
    cache.adapterVersion!==CHECK_CACHE_VERSION||cache.accountKey!==accountKey||!Array.isArray(details)||
    !details.length||!details.every(stableIssue))return null;
  const report={id:String(productId),title:cache.title||'',version:check.version,category:cache.category,
    supplierAttributes:cache.supplierAttributes,sizeTemplate:cache.sizeTemplate,warnings:cache.warnings,
    issues:details.map(x=>x.message),issueDetails:details};
  return makeCheckCache(report,accountKey)?report:null;
}
