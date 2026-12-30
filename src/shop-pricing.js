// Never write a shop price into the product or the cross-shop prefetch cache.
const amount=value=>typeof value==='string' && /^\d+\.\d{2}$/.test(value);
const invalid=message=>Object.assign(new Error(message),{code:'SHOP_PRICING'});

export function applyQuote(snapshot,quote){
  if(!quote)return snapshot;
  const rows=new Map(quote.skus.map(item=>[item.merchantCode,item]));
  const skus=snapshot.skus.map(sku=>{
    const item=rows.get(sku.merchantCode);
    if(!item || item.skuId!==sku.skuId || item.goodsCost!==sku.goodsCost)
      throw invalid('上架规格与原货款不一致，请核对商家编码');
    rows.delete(sku.merchantCode);
    return {...sku,price:item.price};
  });
  if(rows.size)throw invalid('上架规格缺失，请核对商品');
  return {...snapshot,skus};
}

export async function readShopPricing({cloud,detail,snapshot,shopId,signal}){
  const ref=detail?.transferRef;
  if(snapshot?.costVersion==null && ref?.costVersion==null && !ref?.goodsCosts)return null;
  const id=detail?.product?.product_id;
  if(snapshot?.costVersion!==1 || ref?.costVersion!==1 || !ref.goodsCosts || !id || !snapshot.skus?.length)
    throw invalid('商品货款版本不一致，请重新读取');
  let result;
  try{result=await cloud.listingQuote(id,String(shopId),{signal});}
  catch(error){
    if(error?.code==='STOPPED')throw error;
    throw invalid(error?.status===409?'请核对抖店绑定、定价公式和实际运费':'未能读取当前店铺定价，未提交商品');
  }
  if(result?.productId!==id || result.jstShopId!==String(shopId) || !/^[1-9][0-9]{0,31}$/.test(result.platformShopId) ||
    typeof result.platformShopId!=='string' || !Number.isSafeInteger(result.version) || result.version<1 ||
    !ref.draftHash || !ref.candidateId || !ref.captureVersion || result.candidateId!==ref.candidateId ||
    result.draftHash!==ref.draftHash || result.captureVersion!==ref.captureVersion || !Array.isArray(result.skus))
    throw invalid('店铺或商品报价来源不匹配，未提交商品');
  const costs=new Map(result.skus.map(item=>[item.merchantCode,item]));
  if(costs.size!==result.skus.length)throw invalid('店铺报价存在重复商家编码');
  // A deleted library SKU may remain in the immutable transfer, but no foreign SKU can appear.
  if(costs.size!==Object.keys(ref.goodsCosts).length ||
      result.skus.some(row=>row.goodsCost!==ref.goodsCosts[row.merchantCode]))
    throw invalid('货款与原转入记录不一致');
  const skus=snapshot.skus.map(row=>{
    const code=row.merchantCode,item=costs.get(code);
    if(!row.skuId || !code || !item || !amount(item.price) || Number(item.price)<=0 ||
      !Number.isSafeInteger(Number(item.price.replace('.',''))) || !amount(item.goodsCost) ||
      item.goodsCost!==ref.goodsCosts[code] || item.goodsCost!==row.goodsCost || !amount(item.shipping) ||
      !Number.isSafeInteger(item.quantity) || item.quantity<1 || !(typeof item.targetPrice==='string' && /^-?\d+\.\d{2}$/.test(item.targetPrice)))
      throw invalid('店铺报价缺项或与商品规格不匹配，未提交商品');
    costs.delete(code);
    return {skuId:row.skuId,merchantCode:code,goodsCost:item.goodsCost,quantity:item.quantity,shipping:item.shipping,
      targetPrice:item.targetPrice,price:item.price};
  });
  return {productId:id,productVersion:snapshot.version,jstShopId:String(shopId),platformShopId:result.platformShopId,
    version:result.version,draftHash:ref.draftHash,skus};
}

export function verifyPreparedPrices(payload,quote){
  if(!quote)return;
  const rows=payload?.upsertDouYinData?.skuInfo?.goodsSkuDetail;
  const prices=new Map(quote.skus.map(item=>[item.merchantCode,item.price]));
  if(!Array.isArray(rows)||rows.length!==prices.size||rows.some(row=>{
    const price=prices.get(row.itemNo);
    prices.delete(row.itemNo);
    return !price || Number(row.price)!==Number(price);
  }))throw invalid('待提交的 SKU 售价与本店报价不一致');
}
