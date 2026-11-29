// The product library owns SKU matching. The listing client only supplies the
// rule returned by the current authorized platform session and uses its plan.
export async function productSkuPlan({cloud, cache, auth, shopId, shopName, categoryId, productId, snapshot, getRule}) {
  if(typeof cloud?.skuPlan!=='function' || typeof getRule!=='function' || !cache || !auth?.accountKey || !snapshot?.version)
    throw new Error('商品库 SKU 规则检查不可用');
  const request={productId:String(productId),expectedVersion:String(snapshot.version),
    accountKey:String(auth.accountKey),shopId:String(shopId),shopName:String(shopName||('店铺 '+shopId)),
    categoryId:String(categoryId)};
  const synced=await cache.get(['product-library-sku-rule',request.accountKey,request.shopId,request.categoryId],async()=>{
    // Reserve the generation before reading the platform; a slower older read
    // cannot then overwrite a newer response from another client.
    const fresh=await cloud.skuPlan({...request,refresh:true});
    if(fresh?.status!=='rule_missing'||!Number.isSafeInteger(fresh.generation))
      throw new Error('商品库规格规则版本无效');
    const rule=await getRule();
    if(!rule || typeof rule!=='object')throw new Error('读取店铺商品发布规则失败');
    const platformRule={productSpecRule:rule.productSpecRule};
    if(!platformRule.productSpecRule || typeof platformRule.productSpecRule!=='object')
      return {productId:request.productId,version:request.expectedVersion,rule,result:null};
    const result=await cloud.skuPlan({...request,generation:fresh.generation,rule:platformRule});
    return {productId:request.productId,version:request.expectedVersion,rule,result};
  });
  if(!synced.result)return {status:'rule_unavailable',rule:synced.rule};
  const result=(synced.productId===request.productId && synced.version===request.expectedVersion)?synced.result:
    synced.result.cached===true?await cloud.skuPlan(request):
      await cloud.skuPlan({...request,generation:0,rule:{productSpecRule:synced.rule.productSpecRule}});
  if(result?.status!=='checked' || result.productId!==request.productId || result.version!==request.expectedVersion ||
     result.categoryId!==request.categoryId || result.shopId!==request.shopId || !result.plan || !result.skuCheck ||
     result.plan.snapshot?.version!==request.expectedVersion || !Array.isArray(result.plan.issues) ||
     !Array.isArray(result.plan.unverified))throw new Error('商品库返回的 SKU 检查结果不匹配');
  return {...result,rule:synced.rule};
}
