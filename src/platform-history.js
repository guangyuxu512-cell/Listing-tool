// Reuse only specific data errors actually returned for the same shop and
// unchanged product. Network, audit and supplier failures can be transient.
export async function readPlatformHistory(cloud,productIds,{cancelled=()=>false}={}){
  const reports=[];
  for(let offset=0;offset<productIds.length;offset+=200){
    if(cancelled())throw Object.assign(new Error('已停止'),{code:'STOPPED'});
    const data=await cloud.request('/api/v1/listing-readiness/query',{productIds:productIds.slice(offset,offset+200)});
    if(cancelled())throw Object.assign(new Error('已停止'),{code:'STOPPED'});
    if(!Array.isArray(data?.reports))throw new Error('历史上架反馈格式无效');
    reports.push(...data.reports);
  }
  return reports;
}

function missingNames(message){
  const match=String(message||'').match(/类目属性填写不完整\s*[，,]?\s*请补充\s*[：:]\s*([^\r\n；;。]{1,200})/);
  if(!match)return [];
  const text=match[1].replace(/\s*FAQ\s*[:：].*$/i,'').replace(/https?:\/\/\S+.*/i,'').trim();
  return [...new Set(text.split(/[、，,]/).map(value=>value.trim()).filter(value=>value.length>0&&value.length<=50))];
}

export function applyPlatformHistory(report,history,{shopId,groupId,properties=[]}){
  if(!/^[a-f0-9]{64}$/.test(String(report?.version||'')))return report;
  const rows=(history||[]).filter(row=>row && row.stage==='publish' && row.status==='failed' &&
    row.stale===false && row.clockAdjusted!==true && String(row.productId)===String(report.id) &&
    String(row.shopId)===String(shopId) && String(row.groupId)===String(groupId) && row.version===report.version);
  const names=[...new Set(rows.flatMap(row=>(Array.isArray(row.issues)?row.issues:[])
    .flatMap(issue=>missingNames(issue?.message))))];
  const pending=names.filter(name=>!(report.issues||[]).some(issue=>String(issue).includes(name)));
  report.issues ||= [];report.issueDetails ||= [];
  if(pending.length)report.issues.push('平台上次要求补充：'+pending.join('、')+'（商品未更改）');
  for(const name of pending){
    const matches=properties.filter(p=>String(p?.property_name||'').trim()===name && /^\d+$/.test(String(p?.property_id||'')));
    report.issueDetails.push({kind:'product',code:'missing_attribute',message:'平台上次要求补充：'+name,
      tab:'attributes',...(matches.length===1?{fieldId:String(matches[0].property_id)}:{})});
  }
  const messages=rows.flatMap(row=>(Array.isArray(row.issues)?row.issues:[]).map(issue=>String(issue?.message||'')));
  const limits=[...new Set(messages.flatMap(message=>{
    const match=message.match(/各\s*SKU\s*售卖价[\s\S]{0,40}?最高价需在最低价的\s*(\d+(?:\.\d+)?)\s*倍以内/i);
    const value=match?Number(match[1]):NaN;
    return Number.isFinite(value)&&value>=1&&value<=10000?[String(value)]:[];
  }))];
  if(limits.length===1&&!report.issueDetails.some(issue=>issue.code==='sku_price_ratio')){
    const message='平台上次要求：SKU 最高价不超过最低价的 '+limits[0]+' 倍（商品未更改）';
    report.issues.push(message);report.issueDetails.push({kind:'product',code:'sku_price_ratio',tab:'sku',message});
  }
  if(messages.some(message=>/sku\s*图无法部分上传/i.test(message))&&
      !report.issueDetails.some(issue=>issue.code==='sku_images_partial')){
    const message='平台上次提示 SKU 图片不能部分上传，请核对并补齐或清空 SKU 图片（商品未更改）';
    report.issues.push(message);report.issueDetails.push({kind:'product',code:'sku_images_partial',tab:'sku',message});
  }
  return report;
}
