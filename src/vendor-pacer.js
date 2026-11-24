import {isVendorRateLimited,vendorRateLimitError} from './vendor-fatal.js';

export const VENDOR_REQUEST_GAP_MS=2000;
export const VENDOR_COOLDOWN_MS=60000;
export const VENDOR_READ_RETRIES=2;

// Only endpoints which query data may be replayed after an explicit rate
// limit. Publication, product updates, and image mutations are never replayed.
const RETRY_READ_GET=new Set([
  '/api/company/shop/queryUserAuthShops',
  '/api/goods/goods/goGoodsDouyin/queryBaseData',
  '/api/goods/goods/goGoodsDouyin/queryFreightTemplateList',
  '/api/goods/shelves/douDianShelves/getCateProperty',
  '/api/goods/shelves/douDianShelves/getCategory',
  '/api/goods/shelves/mxStoresInformation/selectStoresInfo',
  '/api/goods/goods/goGoodsDouyin/queryBrandList',
  '/api/goods/goods/goGoodsDouyin/queryProductUpdateRule',
  '/api/goods/goods/goGoodsDouyin/queryComponentTemplateList',
  '/api/goods/shelves/itemSpuShelves/queryShelvesProgres'
]);
const RETRY_READ_POST=new Set([
  '/api/goods/buyer/partnerSpu/queryChannelPartnerSpuList',
  '/api/goods/goods/queryGoodsDetail',
  '/api/goods/goChannelGoodsDouyin/queryPlatformData',
  '/api/goods/goods/goGoodsDouyin/categoryForecastDyWithNameAndMainImageV2',
  '/api/goods/goods/goShelvesBatch/listV2',
  '/api/goods/goods/goShelvesBatch/asyncLoadGoodsAndShopInfo'
]);

function retryableRead(url,options){
  let target;try{target=new URL(typeof url==='string'?url:url.url);}catch{return false;}
  if(target.origin!=='https://gyl.scm121.com')return false;
  const method=String(options?.method||'GET').toUpperCase();
  return (method==='GET'?RETRY_READ_GET:method==='POST'?RETRY_READ_POST:new Set()).has(target.pathname);
}

function cancelled(signal){
  const timeout=signal?.reason?.name==='TimeoutError';
  return Object.assign(new Error(timeout?'等待聚水潭请求超时，未发送':'已停止'),{
    code:timeout?'PRE_SEND_TIMEOUT':'STOPPED',beforeRequest:true});
}

function withSignal(promise,signal){
  if(!signal)return promise;
  if(signal.aborted)return Promise.reject(cancelled(signal));
  return new Promise((resolve,reject)=>{
    const abort=()=>{signal.removeEventListener('abort',abort);reject(cancelled(signal));};
    signal.addEventListener('abort',abort,{once:true});
    Promise.resolve(promise).then(value=>{signal.removeEventListener('abort',abort);resolve(value);},error=>{
      signal.removeEventListener('abort',abort);reject(error);
    });
  });
}

export function createVendorPacer({now=Date.now,sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),
  minGap=VENDOR_REQUEST_GAP_MS,lastStartedAt=null,onLimited=()=>{}}={}) {
  let tail=Promise.resolve(),last=Number.isFinite(lastStartedAt)?lastStartedAt:null,blockedUntil=0;
  const blockFor=(duration=VENDOR_COOLDOWN_MS)=>{blockedUntil=Math.max(blockedUntil,now()+duration);};
  function paused(beforeRequest){const error=vendorRateLimitError();error.beforeRequest=beforeRequest;return error;}
  async function run(fetcher,url,options={}) {
    let origin='';try{origin=new URL(typeof url==='string'?url:url.url).origin;}catch{}
    if(origin!=='https://gyl.scm121.com')return fetcher(url,options);
    const previous=tail;let release;
    const turn=new Promise(resolve=>{release=resolve;});
    // A cancelled waiter must not let the next request overtake its predecessor.
    tail=previous.then(()=>turn,()=>turn);
    try {
      await withSignal(previous,options.signal);
      if(blockedUntil>now())throw paused(true);
      const remaining=last===null?0:Math.max(0,last+minGap-now());
      if(remaining)await withSignal(sleep(remaining),options.signal);
      if(options.signal?.aborted)throw cancelled(options.signal);
      if(blockedUntil>now())throw paused(true);
      last=now();
      let response;
      const networkOptions={...options},timeoutMs=Number(networkOptions.networkTimeoutMs);
      delete networkOptions.networkTimeoutMs;
      if(Number.isInteger(timeoutMs)&&timeoutMs>0){
        const networkTimeout=AbortSignal.timeout(timeoutMs);
        networkOptions.signal=options.signal?AbortSignal.any([options.signal,networkTimeout]):networkTimeout;
      }
      try{response=await fetcher(url,networkOptions);}finally{last=now();}
      let body;
      if(response?.status!==429 && typeof response?.clone==='function'){
        try{body=await response.clone().json();}catch{}
      }
      if(response?.status===429 || isVendorRateLimited(body)){
        blockFor();try{onLimited();}catch{}throw paused(false);
      }
      return response;
    } finally {release();}
  }
  function wrap(fetcher,{retryReads=false,isCancelled=()=>false,onCooldown=()=>{}}={}){
    const wrapped=async (url,options={})=>{
      if(!retryReads || !retryableRead(url,options))return run(fetcher,url,options);
      let attempt=0;
      const stopped=()=>isCancelled() || (options.signal?.aborted && options.signal.reason?.name!=='TimeoutError');
      const stopError=()=>isCancelled()?cancelled():cancelled(options.signal);
      for(;;){
        if(stopped())throw stopError();
        // Per-request timeouts have expired during the cooldown. Create a new
        // network timeout, while continuing to honour explicit cancellation.
        const retrySignal=options.networkTimeoutMs?options.signal:attempt===0?options.signal:
          options.signal && !options.signal.aborted?AbortSignal.any([options.signal,AbortSignal.timeout(25000)]):AbortSignal.timeout(25000);
        try{return await run(fetcher,url,{...options,signal:retrySignal});}
        catch(error){
          if(error?.rateLimited!==true || attempt>=VENDOR_READ_RETRIES)throw error;
          const wait=Math.max(VENDOR_COOLDOWN_MS*(2**attempt),blockedUntil-now());
          attempt++;try{onCooldown({attempt,waitMs:wait});}catch{}
          for(let remaining=wait;remaining>0;remaining-=Math.min(1000,remaining)){
            if(stopped())throw stopError();
            await sleep(Math.min(1000,remaining));
          }
          if(stopped())throw stopError();
        }
      }
    };
    wrapped.deferNetworkTimeout=true;
    return wrapped;
  }
  return {wrap,blockFor,lastStartedAt:()=>last};
}
