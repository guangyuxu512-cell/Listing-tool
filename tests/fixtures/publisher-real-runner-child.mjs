import {PublisherRunner} from '../../src/publisher.js';
import {VendorApi} from '../../src/vendor-api.js';
import {ParallelStoreRunner} from '../../src/parallel-store-runner.js';
import {ConversionQueue} from '../../src/conversion-queue.js';
import {SharedProductChecks} from '../../src/shared-product-checks.js';
import {ProductBatchCache} from '../../src/product-batch-cache.js';
import {mockSkuPlan} from './sku-rule-test-helper.js';
import {sendFinalMessage} from '../../src/ipc-final-message.js';

let sequence=0,runner;
const pending=new Map();
const send=value=>{if(process.connected)process.send(value);};
function request(type,data={},signal){
  const id=++sequence;
  return new Promise((resolve,reject)=>{
    const cancel=()=>{send({type:'cancel-request',id});pending.delete(id);reject(Object.assign(new Error('已停止'),{code:'STOPPED'}));};
    if(signal?.aborted)return cancel();
    signal?.addEventListener('abort',cancel,{once:true});pending.set(id,{resolve,reject,signal,cancel});send({type,id,...data});
  });
}
const response=value=>({status:value.status,ok:value.status>=200&&value.status<300,
  json:async()=>{if(value.invalid)throw new Error('invalid');return value.body;},clone:()=>response(value)});
async function fetcher(url,options={}){
  const {signal,...rest}=options;return response(await request('vendor-fetch',{url:String(url),options:rest},signal));
}
fetcher.deferNetworkTimeout=true;
async function acquire(type,key,signal){
  const data=await request(type,{key},signal);if(!data)return null;
  const release=async({hold=false}={})=>request('release-carrier',{leaseId:data.id,hold});
  release.beginWrite=()=>request('mark-carrier',{leaseId:data.id},signal);return release;
}
function cloud(){
  const snapshot={version:'v1',specGroups:[{name:'规格',values:[{id:'v',name:'一件'}]}],
    skus:[{specIds:['v'],price:'10.00',stock:4,merchantCode:'货号',enabled:true}]};
  return {edit:async()=>structuredClone(snapshot),skuPlan:mockSkuPlan(()=>snapshot),detail:async id=>({product:{product_id:id,source_platform:'douyin',
    source_product_id:id,group_id:'group',title:id},images:[0,1,2].map(i=>({image_type:'main',sort_order:i,
    source_url:'https://images.sursung.com/'+id+'-'+i+'.jpg'})),sourceAttributes:[{name:'品牌',values:['无品牌']}],targetAttributes:[]})};
}
const engine=async input=>({coId:input.carrier.co,categoryData:['11'],saleType:input.saleType,product:{id:'321'},
  shopShelvesParams:[{shopId:input.store.shopId,costTemplateId:input.freight.id,itemParam:[{itemSpuId:input.carrier.spu}]}],
  shopReleaseInfo:{shopId:input.store.shopId,itemSpuId:input.carrier.spu},
  upsertDouYinData:{id:'321',itemName:input.detail.product.title,saleType:input.saleType,newProductFormat:{},
    shopShelvesFreights:[{shopId:input.store.shopId,data:{id:input.freight.id}}],
    skuInfo:{goodsSku:[{name:1001,label:'规格',value:[{value:1012,label:'一件',pic:null}]}],
      goodsSkuDetail:[{price:10,quantity:4,itemNo:'货号',douYinSkuDetailExtra:{skuStatus:true},
        skus:[{kid:1001,k:'规格',vid:1012,v:'一件'}]}]}}});

async function start(input){
  const auth=input.auth,slots=new ConversionQueue(4),dataCloud=cloud(),sharedChecks=new SharedProductChecks();
  const productCache=new ProductBatchCache({cloud:dataCloud,now:()=>100000});let manager;
  const workerFactory=options=>{
    let storeRunner,adapter;
    const limitedEngine=value=>slots.run(async()=>{send({type:'progress',data:{pid:process.pid,engineActive:slots.active}});
      await new Promise(resolve=>setTimeout(resolve,3));return engine(value);},storeRunner.stopSignal.signal);
    storeRunner=new PublisherRunner({cloud:dataCloud,api:new VendorApi(auth,fetcher),auth,template:input.template,
      engine:limitedEngine,directory:options.directory,fetcher,sleep:async()=>{},now:()=>100000,
      acquireCarrier:(key,signal)=>acquire('acquire-carrier',key,signal),
      tryAcquireCarrier:(key,signal)=>acquire('try-acquire-carrier',key,signal),
      onJournal:options.onJournal,onProgress:options.onProgress,onAccountFatal:()=>manager.stopOthers(adapter),sharedChecks,productCache});
    adapter={run:value=>storeRunner.run(value.prepared),stop:()=>storeRunner.stop()};return adapter;
  };
  manager=new ParallelStoreRunner({directory:input.directory,workerFactory,
    onProgress:data=>send({type:'progress',data:{...data,pid:process.pid}})});
  runner=manager;
  const job=await manager.run({auth,prepared:input.prepared,directory:input.directory});
  await sendFinalMessage(process,{type:'result',job});process.disconnect();
}
process.on('message',message=>{
  if(message.type==='start')start(message.input).catch(async error=>{
    try{await sendFinalMessage(process,{type:'failure',error:{message:error.message,code:error.code}});}catch{}
    if(process.connected)process.disconnect();
  });
  else if(message.type==='stop'){runner?.stop();for(const item of pending.values())item.cancel();}
  else if(message.type==='response'){
    const item=pending.get(message.id);if(!item)return;pending.delete(message.id);item.signal?.removeEventListener('abort',item.cancel);
    if(message.error)item.reject(Object.assign(new Error(message.error.message),message.error));else item.resolve(message.value);
  }
});
process.on('disconnect',()=>runner?.stop());
