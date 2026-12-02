import {isVendorFatal} from './vendor-fatal.js';
const text=value=>String(value??'').trim();
const nonempty=attr=>Array.isArray(attr?.values)&&attr.values.some(value=>text(value)) ||
  Array.isArray(attr?.valueItems)&&attr.valueItems.some(value=>text(value?.name));

function selectedName(value,options){
  if(value&&typeof value==='object'&&!Array.isArray(value))return text(value.label||value.name);
  const selected=text(value);
  const option=options.find(item=>text(item?.value??item?.value_id)===selected);
  return text(option?.name||option?.label||(!/^\d+$/.test(selected)?selected:''));
}

export function platformAttributes(data){
  let format=data?.newProductFormat;
  if((!format||typeof format!=='object')&&typeof data?.categoryPropStr==='string'){
    try{format=JSON.parse(data.categoryPropStr);}catch{format=null;}
  }
  const attrs=[];
  for(const [key,item] of Object.entries(format||{})){
    if(!item||typeof item!=='object')continue;
    const name=text(item.property_name),id=text(item.property_id??key),options=Array.isArray(item.options)?item.options:[];
    if(!name||!id)continue;
    let values=[];
    if(item.type==='text')values=[text(item.value)];
    else if(item.type==='select')values=[selectedName(item.value,options)];
    else if(item.type==='multi_select')values=(Array.isArray(item.value)?item.value:[]).map(value=>selectedName(value,options));
    else if(['measure','multi_value_measure','multi_value'].includes(item.type))values=(Array.isArray(item.value)?item.value:[])
      .map(value=>text(value?.material)+text(value?.unitValue)+text(value?.unit?.label));
    values=[...new Set(values.filter(Boolean))];
    if(values.length)attrs.push({id,name,values});
  }
  if(text(data?.brandName))attrs.push({id:'0',name:'品牌',values:[text(data.brandName)]});
  return attrs;
}

export function mergePlatformAttributes(detail,extra){
  const target=Array.isArray(detail.targetAttributes)?detail.targetAttributes:[];
  const source=Array.isArray(detail.sourceAttributes)?detail.sourceAttributes:[];
  const merged=target.map(item=>({...item}));
  for(const incoming of [...source,...(extra||[])]){
    const index=merged.findIndex(item=>(text(item.id)&&text(item.id)===text(incoming.id)) ||
      (text(item.name)&&text(item.name)===text(incoming.name)));
    if(index<0)merged.push({...incoming});
    else if(!nonempty(merged[index])&&nonempty(incoming))merged[index]={...merged[index],
      ...(Array.isArray(incoming.values)?{values:[...incoming.values]}:{}),
      ...(Array.isArray(incoming.valueItems)?{valueItems:incoming.valueItems.map(item=>({...item}))}:{})};
  }
  return {...detail,targetAttributes:merged};
}

export function platformCategoryIds(data){
  const ids=Array.isArray(data?.categoryData)?data.categoryData.map(text):[];
  return ids.length>0 && ids.length<=4 && ids.every(id=>/^\d+$/.test(id)&&!/^0+$/.test(id))?ids:[];
}

export async function sourcePlatformData(vendor,code,cache=new Map()){
  if(!vendor||!text(code))return null;
  const key=text(code);
  const load=async()=>{
    try{
      const carrier=await vendor.findSource(key),foundAt=Date.now();
      // 品牌有时只保存在原商品详情中。
      // Check the original detail first so a verification is resolved before
      // requesting the remaining platform data for the same product.
      const [detailResult]=await Promise.allSettled([typeof vendor.detail==='function'?vendor.detail(carrier):Promise.resolve(null)]);
      let fatal=[detailResult].find(result=>result.status==='rejected' && isVendorFatal(result.reason));
      if(fatal)throw fatal.reason;
      // 平台资料可能是已被其他商品复用和覆盖的承载资料：即使商品 ID
      // 一样，内容也未必属于原货源。只从原货源接口和原详情读取。
      const results=await Promise.allSettled([vendor.supplier(carrier)]);
      results.push(detailResult);
      fatal=results.find(result=>result.status==='rejected' && isVendorFatal(result.reason));
      if(fatal)throw fatal.reason;
      const records=results.filter(result=>result.status==='fulfilled'&&result.value&&typeof result.value==='object').map(result=>result.value);
      if(!records.length)return null;
      let merged={targetAttributes:[]};
      for(const record of records)merged=mergePlatformAttributes(merged,platformAttributes(record));
      // Only queryBaseData is original supplier data. queryPlatformData is a
      // mutable publishing carrier and must never be treated as source proof.
      const original=results[0].status==='fulfilled'?results[0].value:null;
      const sourceDetail=detailResult.status==='fulfilled'?detailResult.value:null;
      return {carrier,sourceEvidence:{code:key,carrier:{spu:carrier.spu,co:carrier.co},foundAt},
        attributes:merged.targetAttributes,categoryIds:records.map(platformCategoryIds).find(ids=>ids.length)||[],
        original:original&&typeof original==='object'?{
          categoryIds:platformCategoryIds(original),sizeTemplateData:original.sizeTemplateData||null,
          sizeTemplateImage:text(original.sizeTemplateImage),
          afterSaleService:original.afterSaleService||null,
          skuSpecs:(Array.isArray(sourceDetail?.itemSkuList)?sourceDetail.itemSkuList:[])
            .map(sku=>({code:text(sku?.itemCode),spec:text(sku?.spec)}))
        }:null};
    }catch(error){if(isVendorFatal(error)||error?.code==='SOURCE_FORBIDDEN')throw error;return null;}
  };
  if(!(cache instanceof Map))return cache.get(['original-source',key],load);
  if(!cache.has(key))cache.set(key,load());
  return cache.get(key);
}
