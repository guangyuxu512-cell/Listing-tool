import {brandFields} from './shop-brand.js';
import {makePlans,availableSelection} from './sampling.js';
import {excludedProducts} from './pending.js';
import {readListingPackage} from './listing-package.js';
import {validListingShopId,validListingProductId} from './listing-identifiers.js';

const groupPattern=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const versionPattern=/^[a-f0-9]{64}$/;

export function assertClosureSource(closure,cloud){
  if(closure&&closure.libraryBase!==cloud.base)throw new Error('闭环任务与当前商品库地址不一致');
}

export function assertExpectedLibrary(expected,cloud){
  if(expected&&expected!==cloud.base)throw new Error('商品库已变更，任务未提交');
}

export function streamListingResults(plan){
  return plan.map(target=>({shopId:target.shop.id,shopName:target.shop.name,groupId:target.groupId,
    reports:target.productIds.map(id=>({id,title:'',issues:[],pendingCheck:true}))}));
}

export function validateListingTargets(targets,{freight=false}={}){
  if(!Array.isArray(targets)||!targets.length||targets.length>100||targets.some(target=>
    !validListingShopId(target.shopId)||!groupPattern.test(String(target.groupId||''))||
    (freight&&!/^\d+$/.test(String(target.freightId??'')))))
    throw new Error(freight?'请为每家店选择商品库分组和运费模板':'请为每家店选择商品库分组');
  if(new Set(targets.map(target=>String(target.shopId))).size!==targets.length)throw new Error('店铺重复');
}

// Use one rule at selection, at the handoff after inspection and when resuming.
// An intentional repeat only applies to confirmed ordinary assignments.
function blocksSubmission(row, repeat) {
  return row.state==='uncertain'||(row.state==='success'&&!repeat);
}

export async function refreshListingHistory(prepared,remoteHistory){
  if(!remoteHistory)return;
  for(const target of prepared.plan){
    const blocked=new Set();
    const repeat=!target.expectedVersions&&prepared.allowRepeat===true;
    for(const row of await remoteHistory(target.shop.id,target.productIds)){
      if(blocksSubmission(row,repeat))blocked.add(row.productId);
    }
    target.sharedBlockedProductIds=[...blocked];
  }
}

// Owns selection and duplicate exclusion. It does not inspect or publish.
export async function selectListingPlan({targets,shopSettings,candidates={},closure,shops,cloud,readFreight,completed,relatedPending,allowRepeat,deferFreight=false,remoteHistory,ensureRunning=()=>{}}){
  assertClosureSource(closure,cloud);
  const groups=await cloud.groups(),pools=new Map();ensureRunning();
  async function groupPool(groupId){
    if(pools.has(groupId))return pools.get(groupId);
    let pool;
    if(Object.hasOwn(candidates,groupId)){
      if(!Array.isArray(candidates[groupId])||!candidates[groupId].length)throw new Error('选择的候选商品为空');
      pool=[...new Set(candidates[groupId].map(String))];
      if(pool.length!==candidates[groupId].length||pool.some(id=>!validListingProductId(id)))throw new Error('选择的商品 ID 无效');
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
    if(pool.some(id=>!validListingProductId(id)))throw new Error('商品库分组包含无法记录回执的商品 ID，请核查');
    pools.set(groupId,pool);return pool;
  }
  const rows=[];let sharedUncertain=false;
  for(const target of targets){
    ensureRunning();const shop=shops.find(item=>item.enabled&&item.id===String(target.shopId));
    if(!shop)throw new Error('所选店铺不在当前聚水潭账号中');
    const groupId=String(target.groupId);
    // Desktop queue entries already hold a snapshot. AI orders only inherit the current shop setting.
    const brand=brandFields((shopSettings?shopSettings[shop.id]:target)?.shopBrand);
    if(!groups.some(item=>item.id===groupId))throw new Error(shop.name+'的商品库分组不可用');
    if(!deferFreight){
      const freight=await readFreight(shop.id);ensureRunning();
      if(!freight.items.some(item=>item.id===String(target.freightId)))throw new Error(shop.name+'的运费模板不可用');
    }
    const repeat=!closure&&allowRepeat===true;
    const excluded=excludedProducts(completed,relatedPending,shop.id,repeat);
    const selected=target.products;
    if(closure&&(!Array.isArray(selected)||!selected.length||selected.length>1000||selected.some(item=>
      !validListingProductId(item?.productId)||!versionPattern.test(item?.productVersion||''))||
      new Set(selected.map(item=>item.productId)).size!==selected.length))throw new Error('闭环派单商品或版本无效');
    const groupProducts=closure?selected.map(item=>item.productId):await groupPool(groupId);
    if(remoteHistory){
      const shared=await remoteHistory(shop.id,groupProducts);ensureRunning();
      for(const item of shared){
        if(item.state==='uncertain')sharedUncertain=true;
        if(blocksSubmission(item,repeat))excluded.add(String(item.productId));
      }
    }
    if(closure){
      const packets=selected.map(item=>readListingPackage(item,target,closure)).filter(Boolean);
      rows.push({shop,shopId:shop.id,groupId,...brand,freightId:String(target.freightId),productIds:groupProducts,
        expectedVersions:Object.fromEntries(selected.map(item=>[item.productId,item.productVersion])),
        blockedProductIds:groupProducts.filter(id=>excluded.has(id)),
        ...(packets.length?{listingPackages:Object.fromEntries(packets.map(packet=>[packet.productId,packet]))}:{})});
      continue;
    }
    const {pool,count}=availableSelection(groupProducts,excluded,target.count,shop.name);
    if(pool.length&&count!==0)rows.push({shop,shopId:shop.id,groupId,...brand,freightId:String(target.freightId),pool,count});
  }
  if(!rows.length){
    if(relatedPending.length||sharedUncertain)return null;
    throw new Error('所选商品在上次任务中已提交');
  }
  return closure?rows:makePlans(rows);
}
