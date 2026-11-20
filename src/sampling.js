import {randomInt} from 'node:crypto';

// The requested amount is for this run. Previously completed or pending items
// are excluded first; they must not reduce the new-run target a second time.
export function availableSelection(all,excluded,requested,shopName='店铺'){
  const amount=requested==null || requested===''?null:Number(requested);
  if(amount!==null && (!Number.isInteger(amount)||amount<1||amount>all.length))
    throw new Error(shopName+'的发布数量超过候选商品数');
  const pool=all.filter(id=>!excluded.has(id));
  return {pool,count:amount===null?null:Math.min(amount,pool.length)};
}

function shuffle(values,rand) {
  const result=values.slice();
  for(let i=result.length-1;i>0;i--){const j=rand(i+1);[result[i],result[j]]=[result[j],result[i]];}
  return result;
}

// Draw without replacement within a store. Prefer different sets when possible.
function draw(productIds,count,seen,rand) {
  if(!Array.isArray(productIds))throw new Error('商品无效');
  const pool=[...new Set(productIds.map(String))];
  if(pool.length!==productIds.length || !pool.length)throw new Error('商品为空或重复');
  const amount=count===null||count===undefined||count===''?pool.length:Number(count);
  if(!Number.isInteger(amount)||amount<1||amount>pool.length)throw new Error('每店发布数量不能超过已选商品数');
  const sig=rows=>JSON.stringify(rows.slice().sort());
    let rows;
    for(let attempt=0;attempt<25;attempt++){
      rows=shuffle(pool,rand).slice(0,amount);
      if(!seen.has(sig(rows)))break;
    }
    if(seen.has(sig(rows)) && amount<pool.length){
      // Find another valid subset when repeated random draws happen to collide.
      const chosen=new Set(rows);
      outer:for(let i=0;i<rows.length;i++)for(const replacement of pool){
        if(chosen.has(replacement))continue;
        const candidate=rows.slice();candidate[i]=replacement;
        if(!seen.has(sig(candidate))){rows=shuffle(candidate,rand);break outer;}
      }
    }
    seen.add(sig(rows));
    return rows;
}

export function makePlan(productIds,targets,count,rand=randomInt) {
  if(!Array.isArray(targets))throw new Error('店铺无效');
  const seen=new Set();
  return targets.map(target=>({...target,productIds:draw(productIds,count,seen,rand)}));
}

// Each shop may use a different group and amount; blank amount means all.
export function makePlans(targets,rand=randomInt) {
  const seenByGroup=new Map();
  return targets.map(target=>{
    const key=String(target.groupId)+'|'+String(target.count??'');
    if(!seenByGroup.has(key))seenByGroup.set(key,new Set());
    const {pool,...rest}=target;
    return {...rest,productIds:draw(pool,target.count,seenByGroup.get(key),rand)};
  });
}
