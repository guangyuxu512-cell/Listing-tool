import {createHash} from 'node:crypto';
import {listFreight,listShops} from '../shops.js';
import {VendorApi} from '../vendor-api.js';
import {ListingInspector} from '../listing-inspector.js';
import {selectListingPlan} from '../listing-selection.js';
import {inspectListingSet} from '../listing-checks.js';
import {withRequestSignal} from '../cloud.js';
import {detailImagePlan,selectMainImages} from '../product-images.js';
import {safeMessage} from '../safe-message.js';
import {checkImages} from '../preview/inspect.mjs';
import {LocalBook} from '../preview/ledger.mjs';

const binding=item=>createHash('sha256').update(JSON.stringify([item.profileId,item.accountKey])).digest('hex');
function row(shopId,{product,report:r}){
  if(!r?.photos)throw new Error('原预检未取得完整结果，请重新预检。未提交商品');
  const {verified,total,changed}=r.photos;
  const lines=[...r.issues,`${r.skuCount} 个 SKU · 图片检查 ${verified}/${total} · 压缩 ${changed} 张`,...r.warnings];
  return {shopId,productId:product,title:r.title,status:r.issues.length?'failed':'success',
    message:lines.join('\n').replaceAll('聚水潭','上架平台')};
}

// Mac exercises the normal store task, group sampling, history, SKU, category
// and image checks. Its output is a local inspection, never a sales receipt.
export function createStoreChecks(directory,processPhoto,{download}={}){
  const book=new LocalBook(directory);
  return {
    result(item){
      const tasks=book.history(binding(item),item.shopId)
        .filter(r=>r.request===item.id&&r.type==='preview').reverse().map(r=>row(item.shopId,r));
      return {status:item.status,error:item.message||'',tasks};
    },
    async run({item,auth,cloud,fetcher,signal,onProgress,completed=[],relatedPending=[],remoteHistory}){
      const ensureRunning=()=>{if(signal.aborted)throw Object.assign(new Error('已停止'),{code:'STOPPED'});};
      ensureRunning();
      if(!item.checkOnly||auth.accountKey!==item.accountKey||item.shopId!==item.target.shopId)
        throw new Error('店铺或账号发生变化');
      cloud=withRequestSignal(cloud,signal);
      const shops=await listShops(auth,fetcher);
      const plan=await selectListingPlan({targets:[item.target],shops,cloud,completed,relatedPending,remoteHistory,
        readFreight:id=>listFreight(auth,id,fetcher),allowRepeat:item.allowRepeat,ensureRunning});
      if(!plan)throw new Error('该店已有未确认的提交，请先核实原任务');
      const [target]=plan;
      const inspector=new ListingInspector({cloud,auth,vendor:new VendorApi(auth,fetcher,undefined,{readOnly:true}),fetcher,signal,cancelled:()=>signal.aborted});
      const tasks=[];
      async function check(target,product,options){
        const receipt=await book.perform({type:'preview',binding:binding(item),account:item.accountKey,
          shop:item.shopId,product,request:item.id},{run:async intent=>{
          ensureRunning();
          const report=await inspector.checkFresh(target,product,options);
          const photos={total:0,verified:0,changed:0,errors:[]};
          try{
            const [detail,snapshot]=await Promise.all([inspector.cachedCloud.detail(product),inspector.cachedCloud.edit(product)]);
            if(detail?.product?.product_id!==product||detail.product.group_id!==target.groupId)throw new Error('商品或分组已变化');
            const media=[...selectMainImages(detail.images),...detailImagePlan(detail.images).unique];
            const sku=(snapshot.specGroups||[]).flatMap(group=>(group.values||[]).map(v=>v.url));
            const urls=[...media.map(image=>image.source_url),...sku].filter(Boolean);
            Object.assign(photos,await checkImages(urls,processPhoto,signal,download));
            if(photos.errors.length)report.issues.push(photos.errors.length+' 张图片未通过本机检查');
          }catch(error){ensureRunning();report.issues.push(safeMessage(error));}
          ensureRunning();
          return {...intent,state:'checked',report:{title:report.title||product,issues:report.issues.map(safeMessage),
            warnings:(report.warnings||[]).map(safeMessage),skuCount:report.skuCount||0,photos,submitted:false,
            groupId:target.groupId,freightId:target.freightId,saleType:item.saleType}};
        }});
        tasks.push(row(item.shopId,receipt));
        return receipt.report;
      }
      await inspectListingSet({inspector:{check},target,productIds:target.productIds,history:await inspector.loadHistory(target.productIds),
        cancelled:()=>signal.aborted,onProgress});
      return {status:'finished',tasks};
    }
  };
}
