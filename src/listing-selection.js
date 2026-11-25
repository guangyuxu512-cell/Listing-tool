import {makePlans,availableSelection} from './sampling.js';
import {excludedProducts} from './pending.js';

const groupPattern=/^[a-f0-9-]{36}$/i;
const productPattern=/^(?:\d{8,}|[a-z][a-z0-9_-]{1,63}:\d{8,})$/i;

export function validateListingTargets(targets,{freight=false}={}){
  if(!Array.isArray(targets)||!targets.length||targets.length>100||targets.some(target=>
    !/^\d+$/.test(String(target.shopId||''))||!groupPattern.test(String(target.groupId||''))||
    (freight&&!/^\d+$/.test(String(target.freightId??'')))))
    throw new Error(freight?'请为每家店选择商品库分组和运费模板':'请为每家店选择商品库分组');
  if(new Set(targets.map(target=>String(target.shopId))).size!==targets.length)throw new Error('店铺重复');
}

// Owns selection and duplicate exclusion. It does not inspect or publish.
export async function selectListingPlan({targets,candidates={},shops,cloud,readFreight,completed,relatedPending,allowRepeat,deferFreight=false,remoteHistory,ensureRunning=()=>{}}){
  const groups=await cloud.groups(),pools=new Map();ensureRunning();
  async function groupPool(groupId){
    if(pools.has(groupId))return pools.get(groupId);
    let pool;
    if(Object.hasOwn(candidates,groupId)){
      if(!Array.isArray(candidates[groupId])||!candidates[groupId].length)throw new Error('选择的候选商品为空');
      pool=[...new Set(candidates[groupId].map(String))];
      if(pool.length!==candidates[groupId].length||pool.some(id=>!productPattern.test(id)))throw new Error('选择的商品 ID 无效');
    }else{
      pool=[];let offset=0,total=null;
      for(;;){
        ensureRunning();const page=await cloud.products({groupId,offset,limit:200});ensureRunning();
        if(total===null)total=page.total;else if(total!==page.total)throw new Error('商品库分组内容发生变化，请重新检查');
        pool.push(...page.items.map(row=>row.id));
        if(!page.items.length||offset+page.items.length>=total)break;
        offset+=page.items.length;
      }
      if(new Set(pool).size!==total)throw new Error('商品库分组内容发生变化，请重新检查');
    }
    if(!pool.length)throw new Error('商品库分组没有商品');
    pools.set(groupId,pool);return pool;
  }
  const rows=[];let sharedUncertain=false;
  for(const target of targets){
    ensureRunning();const shop=shops.find(item=>item.enabled&&item.id===String(target.shopId));
    if(!shop)throw new Error('所选店铺不在当前聚水潭账号中');
    const groupId=String(target.groupId);
    if(!groups.some(item=>item.id===groupId))throw new Error(shop.name+'的商品库分组不可用');
    if(!deferFreight){
      const freight=await readFreight(shop.id);ensureRunning();
      if(!freight.items.some(item=>item.id===String(target.freightId)))throw new Error(shop.name+'的运费模板不可用');
    }
    const excluded=excludedProducts(completed,relatedPending,shop.id,allowRepeat===true);
    const groupProducts=await groupPool(groupId);
    if(remoteHistory){
      const shared=await remoteHistory(shop.id,groupProducts);ensureRunning();
      for(const item of shared){
        if(item.state==='uncertain')sharedUncertain=true;
        if(item.state==='uncertain'||(item.state==='success'&&allowRepeat!==true))excluded.add(String(item.productId));
      }
    }
    const {pool,count}=availableSelection(groupProducts,excluded,target.count,shop.name);
    if(pool.length&&count!==0)rows.push({shop,shopId:shop.id,groupId,freightId:String(target.freightId),pool,count});
  }
  if(!rows.length){
    if(relatedPending.length||sharedUncertain)return null;
    throw new Error('所选商品在上次任务中已提交');
  }
  return makePlans(rows);
}
