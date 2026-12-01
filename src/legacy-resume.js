import {validSaleType} from './sale-mode.js';

// Explicit one-time recovery of a known pre-0.3.16 job. An old journal did not
// save freight/profile routing, so it may only be migrated after the operator
// identifies the exact job and its current saved selections match every shop.
export function upgradeLegacyJob({job,children,profileId,selected,expectedJobId}){
  if(!job||job.id!==expectedJobId||job.status!=='stopped'||job.autoResume!==undefined||
    !/^[a-f0-9-]{36}$/i.test(String(job.id||''))||!/^[a-f0-9]{64}$/.test(String(job.accountKey||''))||
    !/^[a-f0-9]{32}$/i.test(String(profileId||''))||!validSaleType(job.saleType)||!Array.isArray(job.tasks)||
    !Array.isArray(job.workerShops)||!job.workerShops.length)throw new Error('旧任务身份或状态不符合恢复条件');
  const ids=job.workerShops.map(String),selectedIds=(selected?.shopIds||[]).map(String);
  if(new Set(ids).size!==ids.length||ids.some(id=>!/^\d{1,30}$/.test(id))||
    ids.length!==selectedIds.length||ids.some(id=>!selectedIds.includes(id)))throw new Error('旧任务店铺与当前选择不一致');
  const targets=[],seen=new Set();let queued=0;
  for(const shopId of ids){
    const settings=selected.shopSettings?.[shopId],rows=job.tasks.filter(task=>String(task.shopId)===shopId);
    const child=children?.[shopId];
    if(!rows.length||!settings||!/^\d+$/.test(String(settings.freightId||''))||
      !/^[a-f0-9-]{36}$/i.test(String(settings.groupId||''))||
      child?.parentJobId!==job.id||child.accountKey!==job.accountKey||child.status!=='stopped'||!Array.isArray(child.tasks))
      throw new Error('旧任务店铺、分组、运费或独立记录不完整');
    const productIds=[];
    for(const task of rows){
      const id=String(task.productId||''),key=JSON.stringify([shopId,id]);
      if(!/^(?:\d{8,}|[a-z][a-z0-9_-]{1,63}:\d{8,})$/i.test(id)||seen.has(key)||
        String(task.groupId||'')!==String(settings.groupId))throw new Error('旧任务商品或分组不一致');
      seen.add(key);productIds.push(id);
      if(task.status!=='queued')continue;
      queued++;
      const matches=child.tasks.filter(row=>String(row.productId)===id&&String(row.shopId)===shopId);
      if(matches.length!==1||matches[0].status!=='queued'||task.attempted||task.carrier||task.progressId||task.carrierLeaseId||
        matches[0].attempted||matches[0].carrier||matches[0].progressId||matches[0].carrierLeaseId)
        throw new Error('旧任务中有商品可能已提交，不能自动恢复');
    }
    targets.push({shopId,shopName:String(rows[0].shopName||''),groupId:String(settings.groupId),
      freightId:String(settings.freightId),productIds});
  }
  if(!queued||seen.size!==job.tasks.length)throw new Error('旧任务没有可安全继续的商品');
  const copy=structuredClone(job);
  copy.autoResume=true;copy.resumePlan={version:1,profileId,targets};
  copy.stopReason={kind:'worker',code:'LEGACY_INTERRUPTED',message:'旧版任务已中断，原停止原因未记录',at:new Date().toISOString()};
  return {job:copy,queued};
}
