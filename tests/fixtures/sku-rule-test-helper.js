// An explicit, self-contained rule for tests unrelated to SKU validation.
// The production implementation still requires the platform's actual rules.
import {planSkuRules,skuCheckResult} from './legacy-sku-rule-planner.js';

export const openSkuRule=(...names)=>({productSpecRule:{supportPropertyDiy:true,
  requiredSpecDetails:names.map(sellPropertyName=>({sellPropertyName,required:false,
    supportDiy:true,propertyValues:[]}))}});

// A fake product-library endpoint for the listing tool's unrelated unit tests.
// Production always calls the actual server; no client-side fallback is used.
export function mockSkuPlan(snapshotFor){
  const rules=new Map();
  return async body=>{
    const key=JSON.stringify([body.accountKey,body.shopId,body.categoryId]);
    if(body.refresh)return {status:'rule_missing',generation:0};
    if(body.rule)rules.set(key,body.rule);
    const snapshot=structuredClone(await snapshotFor(body.productId));
    snapshot.version=body.expectedVersion;
    const plan=planSkuRules(snapshot,rules.get(key));
    return {status:'checked',productId:body.productId,version:body.expectedVersion,shopId:body.shopId,
      categoryId:body.categoryId,cached:true,plan,skuCheck:skuCheckResult(plan,body.categoryId)};
  };
}
