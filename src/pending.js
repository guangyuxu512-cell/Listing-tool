const pendingStates=new Set(['uncertain','watching','submitting','upserting']);

export function sameAccount(task,accountKey){
  return !task.accountKey || !accountKey || task.accountKey===accountKey;
}

// Preserve earlier unresolved submissions when a new job replaces the journal.
export function pendingTasks(job){
  if(!job)return [];
  const prior=Array.isArray(job.pendingTasks)?job.pendingTasks:[];
  const current=(Array.isArray(job.tasks)?job.tasks:[]).map(task=>({...task,accountKey:task.accountKey||job.accountKey||''}));
  const seen=new Set(),result=[];
  for(const task of [...prior,...current]){
    if(!pendingStates.has(task.status))continue;
    const key=JSON.stringify([task.accountKey||'',task.shopId,task.productId,task.progressId||'']);
    if(!seen.has(key)){seen.add(key);result.push({...task});}
  }
  return result;
}

export function visibleJob(job,accountKey){
  if(!job)return null;
  const prior=(job.pendingTasks||[]).filter(task=>sameAccount(task,accountKey));
  const current=(!job.accountKey||!accountKey||job.accountKey===accountKey)?(job.tasks||[]):[];
  const tasks=[...prior,...current].map(task=>({...task,
    message:typeof task.message==='string'?task.message.replace(/<[^>]*>/g,'').replace(/&nbsp;/gi,' '):task.message}));
  return tasks.length?{...job,tasks}:null;
}

export function completedProducts(job,shopId){
  return [...new Set(completedHistory([job],job?.accountKey||'')
    .filter(task=>task.shopId===shopId).map(task=>task.productId))];
}

// Keep confirmed successes when a later batch replaces the active journal.
// Unknown or pending results are intentionally excluded from this history.
export function completedHistory(jobs,accountKey=''){
  const unique=new Map();
  for(const job of jobs||[]){
    if(!job)continue;
    for(const task of [...(job.completedTasks||[]),...(job.pendingTasks||[]),...(job.tasks||[])]){
      const owner=task.accountKey||job.accountKey||'';
      if((accountKey && owner && owner!==accountKey)||task.status!=='success')continue;
      const shopId=String(task.shopId||''),productId=String(task.productId||'');
      if(!shopId||!productId)continue;
      const key=JSON.stringify([shopId,productId]);
      if(!unique.has(key))unique.set(key,{shopId,productId,status:'success'});
    }
  }
  return [...unique.values()];
}

export function excludedProducts(completed,waiting,shopId,allowRepeat=false){
  const pending=(waiting||[]).filter(task=>task.shopId===shopId).map(task=>task.productId);
  const done=allowRepeat?[]:completedProducts({completedTasks:completed},shopId);
  return new Set([...done,...pending]);
}

const carrierKey=carrier=>JSON.stringify([String(carrier?.spu||''),String(carrier?.co||'')]);
export {carrierKey};

export async function pendingLocks({tasks,cloud,template}){
  const fallback={spu:String(template?.shopShelvesParams?.[0]?.itemParam?.[0]?.itemSpuId||''),co:String(template?.coId||'')};
  const keys=new Set();let unknown=false;
  for(const task of tasks){
    if(task.carrierUnknown===true){unknown=true;continue;}
    if(task.carrier?.spu && task.carrier?.co){keys.add(carrierKey(task.carrier));continue;}
    if(!fallback.spu||!fallback.co){unknown=true;continue;}
    // Older versions did not save the carrier. Non-JST products always used
    // this fixed carrier; for other old tasks its identity cannot be proved.
    try{
      const detail=await cloud.detail(task.productId);
      const source=String(detail?.product?.source_platform||'').trim();
      if(source && source!=='jushuitan')keys.add(carrierKey(fallback));
      else unknown=true;
    }catch{unknown=true;}
  }
  return {unknown,keys:[...keys]};
}
