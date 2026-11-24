import {inspectProducts} from './preflight-run.js';

// Used by both a group-only check and a publishing plan. Progress and feedback
// are delivered by the caller; this routine never submits a product.
export async function inspectListingSet({inspector,target,productIds,cancelled,history,onResult=()=>{},onProgress=()=>{}}){
  const previous=history===undefined?await inspector.loadHistory(productIds):history;
  if(cancelled())throw new Error('已停止');
  let passed=0,failed=0;
  const progress=completed=>onProgress({phase:'check',shopId:target.shop.id,shopName:target.shop.name,
    completed,total:productIds.length,success:passed,failed});
  progress(0);
  return inspectProducts(productIds,productId=>inspector.checkFresh(target,productId,{past:previous,notify:false}),
    {cancelled,onResult:(report,completed)=>{
      if(report.issues.length)failed++;else passed++;
      onResult(report,completed);progress(completed);
    }});
}
