import {validSaleType} from './sale-mode.js';

const text=value=>String(value??'').trim();

export function validatePayload(payload,{shopId,shopBrand,freightId,carrier,category,snapshot,supplierSkus,requiresSupplier,saleType,
  threeFourImages,afterSale,sizeTemplate}){
  const param=payload?.shopShelvesParams?.[0],item=param?.itemParam?.[0],u=payload?.upsertDouYinData;
  if(shopBrand){
    const row=u?.brandList?.[0];
    if(String(row?.shopId)!==shopId||[payload,param,item,row?.data].some(part=>
      text(part?.brandId)!==shopBrand.brandId||text(part?.brandName)!==shopBrand.brandName))
      throw new Error('上架资料与所选店铺品牌不一致');
  }
  if(!validSaleType(saleType)||payload?.saleType!==saleType||u?.saleType!==saleType)throw new Error('商品上架方式检查未通过');
  if(payload?.mainVideo || u?.mainVideo)throw new Error('商品包含未核实的视频素材');
  const sizeImage=text(sizeTemplate?.type==='ITEM'?sizeTemplate.image:'');
  if(text(u?.sizeTemplateImage)!==sizeImage||text(payload?.product?.sizeTemplateImage)!==sizeImage||
      (Object.hasOwn(payload,'sizeTemplateImage')&&text(payload.sizeTemplateImage)!==sizeImage))
    throw new Error('商品尺码图与本次资料不一致');
  if(text(payload?.product?.whiteGroundImage)||text(u?.whiteGroundImage)||text(payload?.whiteGroundImage))
    throw new Error('白底图未清空，已停止提交');
  if(threeFourImages && (JSON.stringify(payload?.mainImageThreeFour)!==JSON.stringify(threeFourImages)||
      JSON.stringify(u?.mainImageThreeFour)!==JSON.stringify(threeFourImages)))throw new Error('3:4 主图检查未通过');
  if(afterSale && (JSON.stringify(payload?.product?.afterSaleService)!==JSON.stringify(afterSale)||
      JSON.stringify(u?.afterSaleService)!==JSON.stringify(afterSale)))throw new Error('售后配置检查未通过');
  if(String(param?.shopId)!==shopId||String(param?.costTemplateId)!==freightId||
      String(item?.itemSpuId)!==carrier.spu||String(payload?.coId)!==carrier.co ||
      String(payload?.shopReleaseInfo?.shopId)!==shopId || String(payload?.shopReleaseInfo?.itemSpuId)!==carrier.spu ||
      String(u?.shopShelvesFreights?.[0]?.shopId)!==shopId || String(u?.shopShelvesFreights?.[0]?.data?.id)!==freightId)
    throw new Error('店铺、运费模板或货源绑定检查未通过');
  if(JSON.stringify((payload.categoryData||[]).map(String))!==JSON.stringify(category.map(x=>String(x.id))))throw new Error('商品类目检查未通过');
  const seen=[];
  const walk=value=>{
    if(!value||typeof value!=='object')return;
    if(Array.isArray(value)){for(const item of value)walk(item);return;}
    for(const [key,item] of Object.entries(value)){
      if(key==='shopId'&&item!==null&&item!==undefined&&String(item)!=='')seen.push(String(item));
      if(key==='shopIds'&&Array.isArray(item))seen.push(...item.map(String));
      walk(item);
    }
  };
  walk(payload);
  if(seen.some(value=>value!==shopId))throw new Error('发布数据中包含其他店铺');
  const rows=u?.skuInfo?.goodsSkuDetail;
  if(!Array.isArray(rows)||rows.length!==snapshot.skus.length)throw new Error('SKU 数量检查未通过');
  const groups=snapshot.specGroups||[],dimensions=u?.skuInfo?.goodsSku;
  if(!Array.isArray(dimensions)||dimensions.length!==groups.length)throw new Error('SKU 规格维度检查未通过');
  const normal=value=>text(value).replace(/\s*[|^,]+\s*/g,'/').replace(/^\/+|\/+$/g,'');
  for(const [index,group] of groups.entries()){
    const dimension=dimensions[index],values=group.values||[];
    if(text(dimension?.label)!==normal(group.name).split('（')[0] || !Array.isArray(dimension?.value) || dimension.value.length!==values.length)
      throw new Error('SKU 规格维度检查未通过');
    for(const [valueIndex,value] of values.entries()){
      const converted=dimension.value[valueIndex];
      if(text(converted?.label)!==normal(value.name) || text(converted?.pic?.url)!==text(value.url))
        throw new Error('SKU 规格名称或图片检查未通过');
    }
  }
  for(const [index,source] of snapshot.skus.entries()){
    const sku=rows[index],code=text(source.merchantCode);
    if(!Array.isArray(sku?.skus)||sku.skus.length!==groups.length)throw new Error('SKU 规格组合检查未通过');
    for(const [dimensionIndex,group] of groups.entries()){
      const valueIndex=(group.values||[]).findIndex(value=>String(value.id)===String(source.specIds?.[dimensionIndex]));
      const dimension=dimensions[dimensionIndex],value=dimension.value[valueIndex],selected=sku.skus[dimensionIndex];
      if(valueIndex<0||String(selected?.kid)!==String(dimension.name)||String(selected?.vid)!==String(value?.value)||
        text(selected?.k)!==text(dimension.label)||text(selected?.v)!==text(value?.label))
        throw new Error('SKU 规格组合检查未通过');
    }
    if(Number(sku.price)!==Number(source.price)||Number(sku.quantity)!==Number(source.stock)||
       (code && text(sku.itemNo)!==code)||Boolean(sku.douYinSkuDetailExtra?.skuStatus)!==(source.enabled!==false))
      throw new Error('SKU 售价、库存或编码检查未通过');
    if(requiresSupplier && (!supplierSkus[code] || Number(sku.supplyPrice)!==Number(supplierSkus[code].supplyPrice)))
      throw new Error('SKU 供货价检查未通过');
  }
  return true;
}
