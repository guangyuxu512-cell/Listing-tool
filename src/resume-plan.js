import {carrierKey,pendingTasks,sameAccount} from './pending.js';
import {streamListingResults} from './listing-selection.js';

const key=(shopId,productId)=>JSON.stringify([String(shopId),String(productId)]);
const pendingState=new Set(['uncertain','watching','submitting','upserting']);
const exactSelection=target=>target.expectedVersions?{
  expectedVersions:target.expectedVersions,blockedProductIds:target.blockedProductIds||[]
}:{};

// Store only the original routing and product IDs: no session, token or
// mutable product package belongs in the recovery journal.
export function snapshotResumePlan(prepared){
  return {version:1,profileId:String(prepared.profileId||''),targets:prepared.plan.map(target=>({
    shopId:String(target.shop.id),shopName:String(target.shop.name||''),groupId:String(target.groupId||''),
    freightId:String(target.freightId||''),productIds:target.productIds.map(String),...exactSelection(target)
  }))};
}

// The parent owns the complete, stable task list. A later round is built only
// from records still queued; terminal and uncertain tasks can never be sent.
export function queuedRound(prepared,job,{excludeShops=[]}={}){
  const excluded=new Set(excludeShops.map(String));
  const queued=new Set((job.tasks||[]).filter(task=>task.status==='queued'&&!excluded.has(String(task.shopId)))
    .map(task=>key(task.shopId,task.productId)));
  const plan=[],results=[];
  for(const target of prepared.plan){
    const shopId=String(target.shop.id),items=target.productIds.filter(id=>queued.has(key(shopId,id)));
    if(!items.length)continue;
    const keep=new Set(items.map(String));
    const source=prepared.results.find(row=>String(row.shopId)===shopId);
    const reports=(source?.reports||[]).filter(row=>keep.has(String(row.id)));
    if(reports.length!==keep.size)throw new Error('未执行商品的原始任务记录不完整');
    plan.push({...target,productIds:items});results.push({...source,reports});
  }
  if(plan.reduce((n,target)=>n+target.productIds.length,0)!==queued.size)
    throw new Error('未执行商品与原始任务不一致');
  const unresolved=pendingTasks(job).filter(task=>sameAccount(task,job.accountKey));
  const locks={unknown:prepared.pendingLocks?.unknown===true,keys:[...(prepared.pendingLocks?.keys||[])]};
  for(const task of unresolved){
    if(!pendingState.has(task.status))continue;
    if(task.carrierUnknown===true||!task.carrier?.spu||!task.carrier?.co)locks.unknown=true;
    else locks.keys.push(carrierKey(task.carrier));
  }
  locks.keys=[...new Set(locks.keys)];
  return {...prepared,plan,results,pendingTasks:unresolved,pendingLocks:locks};
}

// Rebuild a streaming inspection plan after reopening the original account.
// Old journals without a captured route cannot be safely auto-replayed.
export function restoreResumePlan(job,profileId){
  const snapshot=job?.resumePlan;
  if(!job?.autoResume || snapshot?.version!==1 || !snapshot.profileId || snapshot.profileId!==profileId ||
    !Array.isArray(snapshot.targets) || !snapshot.targets.length || !Array.isArray(job.tasks))return null;
  const plan=snapshot.targets.map(target=>({shop:{id:String(target.shopId),name:String(target.shopName||''),enabled:true},
    groupId:String(target.groupId||''),freightId:String(target.freightId||''),productIds:(target.productIds||[]).map(String),
    ...exactSelection(target)}));
  const expected=new Map();
  for(const target of plan){
    if(target.expectedVersions&&(Object.keys(target.expectedVersions).length!==target.productIds.length||
      target.productIds.some(id=>!Object.hasOwn(target.expectedVersions,id)||!/^[a-f0-9]{64}$/.test(target.expectedVersions[id]))||
      !Array.isArray(target.blockedProductIds)||target.blockedProductIds.some(id=>!target.productIds.includes(id))))
      throw new Error('原闭环任务的商品版本无效');
    for(const id of target.productIds){
      const item=key(target.shop.id,id);
      if(expected.has(item))throw new Error('原任务包含重复商品');
      expected.set(item,target.groupId);
    }
  }
  const actual=new Set();
  for(const task of job.tasks){
    const item=key(task.shopId,task.productId);
    if(actual.has(item)||!expected.has(item)||String(task.groupId||'')!==expected.get(item))
      throw new Error('原任务的店铺、商品或分组不一致');
    actual.add(item);
  }
  if(actual.size!==expected.size)throw new Error('原任务的商品记录不完整');
  const results=streamListingResults(plan);
  const prepared={plan,results,saleType:job.saleType,accountKey:job.accountKey,profileId,streamChecks:true,
    pendingTasks:job.pendingTasks||[],completedTasks:job.completedTasks||[],pendingLocks:{unknown:false,keys:[]}};
  // Validate membership before any platform request can be made.
  queuedRound(prepared,job);
  return prepared;
}

// Even internal callers must use the original complete route. Checking only
// queued product IDs would still permit a different freight template.
export function validateResumeRoute(job,prepared){
  const original=restoreResumePlan(job,String(prepared?.profileId||''));
  if(!original||prepared?.accountKey!==job.accountKey||prepared?.saleType!==job.saleType)
    throw new Error('原任务的账号、窗口或上架方式不一致');
  const route=plan=>plan.map(target=>({shopId:String(target.shop.id),groupId:String(target.groupId),
    freightId:String(target.freightId),productIds:target.productIds.map(String),...exactSelection(target)}));
  if(JSON.stringify(route(original.plan))!==JSON.stringify(route(prepared.plan)))
    throw new Error('原任务的店铺、分组、运费模板或商品不一致');
  return original;
}
