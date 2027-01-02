import {queryPaths} from './vendor-queries.js';
import {isVendorRateLimited,vendorRateLimitError} from './vendor-fatal.js';
import PQueue from 'p-queue';

export const VENDOR_REQUEST_GAP_MS=250;
export const VENDOR_REQUEST_CONCURRENCY=4;
export const VENDOR_COOLDOWN_MS=60000;
export const VENDOR_READ_RETRIES=2;
export const validVendorConcurrency=value=>Number.isInteger(value)&&value>=1&&value<=20;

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
  '/api/goods/goods/goItemShelvesTemplate/queryConfigTemplateListV2',
  '/api/goods/shelves/itemSpuShelves/queryShelvesProgres'
]);
const RETRY_READ_POST=new Set([
  queryPaths.brands,
  '/api/goods/buyer/partnerSpu/queryChannelPartnerSpuList',
  '/api/goods/goods/queryGoodsDetail',
  '/api/goods/goChannelGoodsDouyin/queryPlatformData',
  '/api/goods/goods/goGoodsDouyin/categoryForecastDyWithNameAndMainImageV2',
  '/api/goods/shelvesTemplate/matchShelvesCateTemplateByCategory',
  '/api/goods/goods/goShelvesBatch/listV2',
  '/api/goods/goods/goShelvesBatch/asyncLoadGoodsAndShopInfo'
]);

export function retryableRead(url,options){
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

export function withSignal(promise,signal){
  if(!signal)return promise;
  if(signal.aborted){Promise.resolve(promise).catch(()=>{});return Promise.reject(cancelled(signal));}
  return new Promise((resolve,reject)=>{
    const abort=()=>{signal.removeEventListener('abort',abort);reject(cancelled(signal));};
    signal.addEventListener('abort',abort,{once:true});
    Promise.resolve(promise).then(value=>{signal.removeEventListener('abort',abort);resolve(value);},error=>{
      signal.removeEventListener('abort',abort);reject(error);
    });
  });
}

// Some workspace callers stop via a callback rather than an AbortSignal.
// Stop waiting for local state reads without cancelling or replaying a write.
export async function withCancellation(promise,signal,isCancelled){
  if(typeof isCancelled!=='function')return withSignal(promise,signal);
  const controller=new AbortController();
  const check=()=>{try{if(isCancelled())controller.abort();}catch{controller.abort();}};
  check();
  const timer=setInterval(check,250);
  try{return await withSignal(promise,signal?AbortSignal.any([signal,controller.signal]):controller.signal);}
  finally{clearInterval(timer);}
}

export function createVendorPacer({now=Date.now,sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),
  minGap=VENDOR_REQUEST_GAP_MS,concurrency=VENDOR_REQUEST_CONCURRENCY,lastStartedAt=null,onLimited=()=>{}}={}) {
  if(!validVendorConcurrency(concurrency)||!Number.isFinite(minGap)||minGap<0)
    throw new Error('聚水潭请求并发设置无效');
  const queue=new PQueue({concurrency});
  let startTail=Promise.resolve(),last=Number.isFinite(lastStartedAt)?lastStartedAt:null,blockedUntil=0;
  const blockFor=(duration=VENDOR_COOLDOWN_MS)=>{blockedUntil=Math.max(blockedUntil,now()+duration);};
  function paused(beforeRequest){const error=vendorRateLimitError();error.beforeRequest=beforeRequest;return error;}
  async function startTurn(signal){
    const previous=startTail;let release;
    const turn=new Promise(resolve=>{release=resolve;});
    // Serialize start times, not the network operations themselves. A cancelled
    // waiter cannot let a later request bypass its predecessor's start slot.
    startTail=previous.then(()=>turn,()=>turn);
    try {
      await withSignal(previous,signal);
      if(blockedUntil>now())throw paused(true);
      const remaining=last===null?0:Math.max(0,last+minGap-now());
      if(remaining)await withSignal(sleep(remaining),signal);
      if(signal?.aborted)throw cancelled(signal);
      if(blockedUntil>now())throw paused(true);
      last=now();
    }finally{release();}
  }
  async function run(fetcher,url,options={}) {
    let origin='';try{origin=new URL(typeof url==='string'?url:url.url).origin;}catch{}
    if(origin!=='https://gyl.scm121.com')return fetcher(url,options);
    if(options.signal?.aborted)throw cancelled(options.signal);
    let sent=false;
    const scheduled=queue.add(async()=>{
      if(options.signal?.aborted)throw cancelled(options.signal);
      await startTurn(options.signal);
      if(options.signal?.aborted)throw cancelled(options.signal);
      sent=true;
      const networkOptions={...options},timeoutMs=Number(networkOptions.networkTimeoutMs);
      delete networkOptions.networkTimeoutMs;
      if(Number.isInteger(timeoutMs)&&timeoutMs>0){
        const networkTimeout=AbortSignal.timeout(timeoutMs);
        networkOptions.signal=options.signal?AbortSignal.any([options.signal,networkTimeout]):networkTimeout;
      }
      const response=await fetcher(url,networkOptions);
      let body;
      if(response?.status!==429 && typeof response?.clone==='function'){
        try{body=await response.clone().json();}catch{}
      }
      if(response?.status===429 || isVendorRateLimited(body)){
        const wasBlocked=blockedUntil>now();blockFor();
        if(!wasBlocked)try{onLimited();}catch{}
        throw paused(false);
      }
      return response;
    });
    // Reject a cancelled queued request promptly, while letting an already
    // sent request settle before freeing its slot and classifying its result.
    if(!options.signal)return scheduled;
    return new Promise((resolve,reject)=>{
      const abort=()=>{if(!sent)reject(cancelled(options.signal));};
      options.signal.addEventListener('abort',abort,{once:true});
      scheduled.then(resolve,reject).finally(()=>options.signal.removeEventListener('abort',abort));
      if(options.signal.aborted)abort();
    });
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
  const setConcurrency=value=>{
    if(!validVendorConcurrency(value))throw new Error('聚水潭请求并发数须为 1 至 20 的整数');
    queue.concurrency=value;
  };
  return {wrap,blockFor,setConcurrency,concurrency:()=>queue.concurrency,lastStartedAt:()=>last};
}
