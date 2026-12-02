const text=value=>String(value??'').trim();
const clean=value=>text(value).replace(/\s+/g,'');

// The original supplier's data is product-specific; never accept a carrier
// or a category from a different product as proof of its measurements/service.
function originalForCategory(source,category){
  const original=source?.original,ids=original?.categoryIds;
  if(!original||!Array.isArray(ids)||!Array.isArray(category)||ids.length!==category.length||!ids.length)return null;
  return ids.every((id,index)=>text(id)===text(category[index]?.id))?original:null;
}

function sourceByCode(original){
  if(!Array.isArray(original?.skuSpecs)||!original.skuSpecs.length)return null;
  const result=new Map();
  for(const sku of original.skuSpecs){
    const code=text(sku?.code),spec=clean(sku?.spec);
    if(!code)continue;
    if(result.has(code))return null;
    result.set(code,spec);
  }
  return result.size?result:null;
}

export function originalAfterSale(source,snapshot,category){
  const original=originalForCategory(source,category),service=original?.afterSaleService;
  if(!service?.three_guarantees)return {service:null,unmatched:0};
  const codes=sourceByCode(original),active=(snapshot?.skus||[]).filter(row=>row.enabled!==false);
  if(!codes||!active.length)return {service:null,unmatched:active.length||1};
  const unmatched=active.filter(row=>!text(row.merchantCode)||!codes.has(text(row.merchantCode))).length;
  return {service:unmatched?null:service,unmatched};
}

// Relate every target SKU to its real source before using its measurements.
export function originalSizeChart(source,snapshot,category,rule){
  const original=originalForCategory(source,category),codes=sourceByCode(original);
  if(!original?.sizeTemplateData||!codes)return {chart:null,reason:''};
  let form=original.sizeTemplateData;
  if(typeof form==='string')try{form=JSON.parse(form);}catch{return {chart:null,reason:'原货源尺码表格式无效'};}
  const groups=snapshot?.specGroups||[];
  const dimensions=groups.map((group,index)=>({group,index})).filter(({group})=>/尺码|鞋码|码数/.test(text(group.name)));
  const active=(snapshot?.skus||[]).filter(row=>row.enabled!==false);
  if(dimensions.length!==1||!active.length)return {chart:null,reason:''};
  const {group,index}=dimensions[0],values=new Map((group.values||[]).map(value=>[text(value.id),clean(value.name)]));
  const required=new Set(),mapped=new Map();
  const unmatched=active.filter(sku=>!text(sku.merchantCode)||!codes.has(text(sku.merchantCode))).length;
  if(unmatched)return {chart:null,reason:'原货源尺码表有数据，但 '+unmatched+' 个 SKU 未能对应原货源'};
  for(const sku of active){
    const target=values.get(text(sku.specIds?.[index]));
    if(!target)return {chart:null,reason:'商品尺码与 SKU 对应关系不完整'};
    required.add(target);
    const spec=codes.get(text(sku.merchantCode));
    if(!spec)continue;
    if(mapped.has(target)&&mapped.get(target)!==spec)return {chart:null,reason:'同一商品尺码对应多个原货源尺码'};
    mapped.set(target,spec);
  }
  if([...required].some(size=>!mapped.has(size)))return {chart:null,reason:'部分商品尺码无法对应原货源'};
  if(new Set([...mapped.values()]).size!==mapped.size)return {chart:null,reason:'多个商品尺码对应同一原货源尺码'};
  const columns=Array.isArray(form?.specList)?form.specList:[],heads=columns.filter(col=>col?.headColumn&&text(col.labelName));
  if(heads.length!==1||!Array.isArray(form?.detailList))return {chart:null,reason:'原货源尺码表格式无效'};
  const head=text(heads[0].dataLabelName||heads[0].labelName);
  const mandatory=columns.filter(col=>!col?.headColumn&&col?.required).map(col=>text(col.dataLabelName||col.labelName)).filter(Boolean);
  if((rule?.componentTemplateRule?.sizeDimensions?.requiredDimension||[]).length&&!mandatory.length)
    return {chart:null,reason:'原货源尺码表缺少必填尺寸'};
  const rows=[];
  for(const target of required){
    const matches=form.detailList.filter(row=>clean(row?.[head])===mapped.get(target));
    if(matches.length!==1)return {chart:null,reason:'原货源尺码表与 SKU 不能唯一对应'};
    if(mandatory.some(key=>!text(matches[0]?.[key])))return {chart:null,reason:'原货源尺码表缺少必填尺寸'};
    rows.push({...structuredClone(matches[0]),[head]:target});
  }
  return {chart:{...structuredClone(form),detailList:rows},reason:''};
}
