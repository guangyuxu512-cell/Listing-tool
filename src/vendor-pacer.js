import {isVendorRateLimited,vendorRateLimitError} from './vendor-fatal.js';

export const VENDOR_REQUEST_GAP_MS=2000;
export const VENDOR_COOLDOWN_MS=60000;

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
      try{response=await fetcher(url,options);}finally{last=now();}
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
  return {wrap:fetcher=>(url,options)=>run(fetcher,url,options),blockFor,lastStartedAt:()=>last};
}
