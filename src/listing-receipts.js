import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {DEFAULT_REMOTE_BASE,normalizeRemoteBase} from './remote-client.js';
import {validSaleType} from './sale-mode.js';
import {classifyListingIssue} from './listing-feedback.js';
import {validListingShopId,validListingProductId} from './listing-identifiers.js';

const hash=value=>createHash('sha256').update(value).digest('hex');
const rowId=/^[0-9a-f]{64}$/;
const taskId=/^[0-9a-f]{32}$/;
const jobId=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const numericId=/^[1-9]\d{0,31}$/;
const clean=(value,max=200)=>typeof value==='string'&&value.length>0&&value.length<=max&&
  !/[\u0000-\u001f\u007f]/.test(value)?value:'';

export function receiptScope({state,accountKey,libraryBase,source}){
  const profileId=String(state.vendor?.profileId||'');
  if(!taskId.test(profileId)||!rowId.test(accountKey)||typeof libraryBase!=='string')return undefined;
  const remote=state.remote;
  const paired=remote?.profileId===profileId&&remote.accountKey===accountKey&&taskId.test(remote.workerId);
  try{
    return {profileId,libraryBase,source,
      relayBase:paired?normalizeRemoteBase(remote.base||DEFAULT_REMOTE_BASE):DEFAULT_REMOTE_BASE,
      workerId:paired?remote.workerId:''};
  }catch{return undefined;}
}

export function assertReceiptLibrary(job,cloud){
  if((job.receiptScope&&job.receiptScope.libraryBase!==cloud.base)||
    (job.resumePlan?.version===2&&job.resumePlan.libraryBase!==cloud.base))
    throw new Error('商品库地址已变化，请连接原商品库后恢复任务');
}

export function receiptsDirectory(accountDirectory){
  return path.join(accountDirectory,'listing-receipts');
}

function accountDirectory(file,accountKey){
  if(!rowId.test(accountKey))return null;
  for(let dir=path.dirname(file);dir!==path.dirname(dir);dir=path.dirname(dir)){
    if(path.basename(dir)===accountKey&&path.basename(path.dirname(dir))==='account-jobs')return dir;
  }
  return null;
}

function frequencies(values){
  const counts=new Map();
  for(const value of values)counts.set(value,(counts.get(value)||0)+1);
  return counts;
}

// validatePayload has already checked each outgoing row against its converted
// spec IDs. Match those IDs back to the original snapshot, including plans
// that remove a singleton dimension. An ambiguous row stays unlinked.
export function captureSkuInputs(original,converted,payload){
  const originalRows=original?.skus,convertedRows=converted?.skus;
  const outgoing=payload?.upsertDouYinData?.skuInfo?.goodsSkuDetail;
  const skuCount=Array.isArray(originalRows)&&originalRows.length<=1000?originalRows.length:0;
  if(!skuCount||convertedRows?.length!==skuCount||outgoing?.length!==skuCount)return {skuCount,skuInputs:[]};
  const specs=row=>Array.isArray(row?.specIds)&&row.specIds.length>=1&&row.specIds.length<=3&&
    row.specIds.every(id=>clean(id))&&new Set(row.specIds).size===row.specIds.length?row.specIds:[];
  const keys=new Map();
  for(const row of originalRows){
    const ids=specs(row);
    // A rule can omit an axis. There are at most seven nonempty subsets.
    for(let mask=1;mask<2**ids.length;mask++){
      const key=JSON.stringify(ids.filter((_,index)=>mask&(1<<index)).sort());
      if(keys.has(key))keys.set(key,null);
      else keys.set(key,row);
    }
  }
  const matches=convertedRows.map(row=>keys.get(JSON.stringify([...specs(row)].sort())));
  const matchCounts=frequencies(matches);
  const librarySkuIds=frequencies(originalRows.map(row=>clean(row.skuId)));
  const codes=outgoing.map(row=>clean(row?.itemNo));
  const codeCounts=frequencies(codes),skuInputs=[];
  for(const [index,source] of matches.entries()){
    const code=codes[index];
    if(!source||matchCounts.get(source)!==1||!code||codeCounts.get(code)!==1)continue;
    const librarySkuId=clean(source.skuId);
    skuInputs.push({specIds:specs(source),librarySkuId:librarySkuIds.get(librarySkuId)===1?librarySkuId:'',
      merchantCodeDigest:hash(code)});
  }
  return {skuCount,skuInputs};
}

function snapshot(task,job,scope,executionId,kind,now){
  const {libraryBase,source}=scope;
  const shop=String(task.shopId||''),product=String(task.productId||'');
  if(!validSaleType(job.saleType)||!jobId.test(executionId)||!numericId.test(shop)||
    !validListingProductId(product))return null;
  const receiptId=hash([executionId,libraryBase,shop,product].join('\0'));
  const rev=kind==='unconfirmed'?1:2;
  const sku=task.receiptSku||{skuCount:0,skuInputs:[]};
  const candidate=clean(task.result?.productId,32);
  const explicitIssue=task.issueDetails?.find(item=>typeof item?.code==='string')?.code;
  const classified=kind==='failed'&&!explicitIssue&&task.message?classifyListingIssue(task.message).code:'';
  const issue=explicitIssue||(['missing_attribute','attribute_unmatched'].includes(classified)?classified:'')||
    task.receiptProblemCode||'';
  const reasonCode=kind==='vendor_success'?'':/^[a-z][a-z0-9_.-]{0,63}$/i.test(issue)?issue.toLowerCase():
    task.status==='deferred'?'carrier_waiting':kind==='unconfirmed'?'result_uncertain':
      task.receiptSubmittedAt?'listing_rejected':'listing_precheck_failed';
  return {receiptId,revision:rev,executionId,libraryBase,source,
    listingTaskId:taskId.test(job.remoteTaskId||'')?job.remoteTaskId:'',
    productId:product,productVersion:clean(task.productVersion),jstShopId:shop,
    groupId:clean(task.groupId,36),saleType:job.saleType,status:kind,
    observedAt:new Date(now()).toISOString(),submittedAt:task.receiptSubmittedAt||null,reasonCode,
    vendorProgressId:clean(task.progressId,128),vendorProductId:kind==='vendor_success'&&!task.result?.verifiedByLog&&numericId.test(candidate)?candidate:'',
    vendorEvidence:kind==='vendor_success'?(task.result?.verifiedByLog?'batch_log':'progress'):'',
    ...sku};
}

// Only compact the task after the saved receipt is suitable for the relay.
// Keep all original task evidence if a field cannot be established.
function completeReceipt(data){
  if(!data||!rowId.test(data.receiptId)||!jobId.test(data.executionId)||!validListingShopId(data.jstShopId)||
    !validListingProductId(data.productId)||!validSaleType(data.saleType)||
    !['desktop','remote'].includes(data.source)||
    (data.listingTaskId!==''&&!taskId.test(data.listingTaskId))||
    (data.source==='remote'&&!taskId.test(data.listingTaskId))||
    (data.groupId!==''&&!jobId.test(data.groupId))||
    (data.productVersion!==''&&!/^[a-zA-Z0-9._-]{1,200}$/.test(data.productVersion))||
    (data.reasonCode!==''&&!/^[a-z][a-z0-9_.-]{0,63}$/.test(data.reasonCode))||
    !['unconfirmed','failed','vendor_success'].includes(data.status)||
    data.revision!==(data.status==='unconfirmed'?1:2))return false;
  try{
    const url=new URL(data.libraryBase);
    if(url.protocol!=='https:'||!url.hostname||url.username||url.password||url.search||url.hash||
      data.libraryBase.endsWith('/')||data.libraryBase.length>300||/[^\x21-\x7e]|\\/.test(data.libraryBase))return false;
  }catch{return false;}
  const stamp=value=>typeof value==='string'&&/(?:Z|[+-]\d\d:\d\d)$/.test(value)&&Number.isFinite(Date.parse(value));
  if(!stamp(data.observedAt)||(data.submittedAt!==null&&(!stamp(data.submittedAt)||
      Date.parse(data.submittedAt)>Date.parse(data.observedAt))))return false;
  if(data.vendorProgressId!==''&&!/^[A-Za-z0-9_.:-]{1,128}$/.test(data.vendorProgressId))return false;
  if(data.vendorProductId!==''&&!numericId.test(data.vendorProductId))return false;
  if(data.status==='vendor_success'){
    if(!data.submittedAt||!data.vendorProgressId||!['progress','batch_log'].includes(data.vendorEvidence)||
      (data.vendorEvidence==='batch_log'&&data.vendorProductId))return false;
  }else if(data.vendorEvidence||data.vendorProductId)return false;
  if(!Number.isInteger(data.skuCount)||data.skuCount<0||data.skuCount>1000||!Array.isArray(data.skuInputs)||
    data.skuInputs.length>data.skuCount)return false;
  const specs=new Set(),codes=new Set(),skus=new Set();
  for(const row of data.skuInputs){
    if(!row||!isDeepStrictEqual(Object.keys(row).sort(),['librarySkuId','merchantCodeDigest','specIds'])||
      !Array.isArray(row.specIds)||row.specIds.length<1||row.specIds.length>3||
      row.specIds.some(id=>!clean(id))||new Set(row.specIds).size!==row.specIds.length||
      !(row.librarySkuId===''||clean(row.librarySkuId))||!rowId.test(row.merchantCodeDigest))return false;
    const key=JSON.stringify(row.specIds);
    if(specs.has(key)||codes.has(row.merchantCodeDigest)||(row.librarySkuId&&skus.has(row.librarySkuId)))return false;
    specs.add(key);codes.add(row.merchantCodeDigest);if(row.librarySkuId)skus.add(row.librarySkuId);
  }
  return true;
}

function stage(directory,task,job,scope,executionId,now){
  const kind={success:'vendor_success',failed:'failed',uncertain:'unconfirmed'}[task.status]||
    (task.status==='deferred'&&['finished','stopped'].includes(job.status)?'unconfirmed':'');
  if(!kind)return;
  const revision=kind==='unconfirmed'?1:2;
  if(task.receipt?.staged>=revision)return;
  const data=snapshot(task,job,scope,executionId,kind,now);
  if(!data)return;
  task.receipt={scope,data,staged:task.receipt?.staged||0};
  const file=path.join(directory,data.receiptId+'-'+data.revision+'.json');
  try{
    if(!completeReceipt(data))throw new Error('回执资料不完整');
    fs.mkdirSync(directory,{recursive:true});
    // Exclusive creation prevents a second worker from replacing evidence
    // that it has not yet compared. A partial write remains for review.
    try{
      const fd=fs.openSync(file,'wx',0o600);
      try{fs.writeFileSync(fd,JSON.stringify({scope,data}),{encoding:'utf8'});fs.fsyncSync(fd);}
      finally{fs.closeSync(fd);}
    }catch(error){if(error?.code!=='EEXIST')throw error;}
    const stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.isSymbolicLink())throw new Error('回执文件无效');
    const saved=JSON.parse(fs.readFileSync(file,'utf8'));
    if(!completeReceipt(saved?.data)||!isDeepStrictEqual(saved.scope,scope)||
      !isDeepStrictEqual({...saved.data,observedAt:data.observedAt},data))throw new Error('回执内容不一致');
    task.receipt.data=saved.data;
    if(revision===2){
      task.receipt={staged:revision};
      delete task.receiptSku;
    }else{
      // Only unresolved tasks still need their original submitted SKU data.
      const {skuInputs,...identity}=task.receipt.data;
      task.receipt={scope,data:identity,staged:revision};
    }
  }catch{
    // The original job still records both the outcome and the delivery data.
    // A later journal write can retry staging without invoking the publisher.
  }
}

// Stage before replacing the job journal. This survives a process exit before
// the UI gets its final event, or before a subsequent job replaces the journal.
export function stageJournalReceipts(file,job,now=Date.now){
  const root=accountDirectory(file,job.accountKey);
  if(!root)return;
  const directory=receiptsDirectory(root);
  const executionId=job.parentJobId||job.id;
  if(job.receiptScope)for(const task of job.tasks||[]){
    if(task.accountKey&&task.accountKey!==job.accountKey)continue;
    stage(directory,task,job,job.receiptScope,executionId,now);
  }
  for(const task of job.pendingTasks||[]){
    if(task.accountKey&&task.accountKey!==job.accountKey)continue;
    const old=task.receipt;
    if(!old?.scope||!old.data)continue;
    const originalJob={remoteTaskId:old.data.listingTaskId,saleType:old.data.saleType};
    stage(directory,task,originalJob,old.scope,old.data.executionId,now);
  }
}
