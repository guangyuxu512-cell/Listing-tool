import {imageNetworkError} from './listing-image-reader.js';

export const DEFAULT_REMOTE_BASE='https://pdc.mysiyuai.top/listing-api/v1';

export function normalizeRemoteBase(value,{allowLoopbackHttp=false}={}){
  let url;try{url=new URL(String(value||'').trim());}catch{throw new Error('远程接口地址无效');}
  const local=allowLoopbackHttp&&url.protocol==='http:'&&['127.0.0.1','localhost'].includes(url.hostname);
  if((url.protocol!=='https:'&&!local)||url.username||url.password||url.search||url.hash||
    url.pathname.replace(/\/+$/,'')!=='/listing-api/v1')throw new Error('远程接口地址无效');
  return url.origin+'/listing-api/v1';
}

export class RemoteClient {
  constructor(base,{fetcher=fetch,allowLoopbackHttp=false}={}){
    this.base=normalizeRemoteBase(base,{allowLoopbackHttp});this.fetcher=fetcher;
  }
  async request(path,{body,token,timeoutMs=15000}={}){
    let response;
    try{
      response=await this.fetcher(this.base+path,{method:body===undefined?'GET':'POST',
        headers:{Accept:'application/json',...(token?{Authorization:'Bearer '+token}:{}),
          ...(body===undefined?{}:{'Content-Type':'application/json'})},
        body:body===undefined?undefined:JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(timeoutMs)});
    }catch{throw new Error('远程接口连接失败');}
    let result;try{result=await response.json();}catch{throw new Error('远程接口返回格式无效');}
    if(!response.ok){const error=new Error(String(result?.error||'远程接口请求失败').slice(0,150));error.status=response.status;throw error;}
    return result;
  }
  async uploadImageCopy(token,{data,type,libraryBase,shopId,profileId},signal){
    let response;
    try{
      response=await this.fetcher(this.base+'/worker/image-copies',{method:'POST',body:data,
        headers:{Authorization:'Bearer '+token,'Content-Type':type,'X-Library-Base':libraryBase,
          'X-Shop-Id':shopId,'X-Profile-Id':profileId},redirect:'error',
        signal:AbortSignal.any([signal,AbortSignal.timeout(25000)])});
    }catch{throw imageNetworkError('imageCopy');}
    if(response.status===507)throw new Error('上架副本临时空间不足');
    if(response.status>=500||[408,429].includes(response.status))throw imageNetworkError('imageCopy',response.status);
    if(!response.ok)throw new Error('上架副本未获接收（HTTP '+response.status+'）');
    const result=await response.json().catch(()=>null);
    const prefix=this.base+'/image-copies/';
    if(!result?.url?.startsWith(prefix)||!/^[a-f0-9]{64}\.(jpg|png)$/.test(result.url.slice(prefix.length)))
      throw new Error('上架副本地址无效');
    return result;
  }
  pair(pairCode,profileId){return this.request('/worker/pair',{body:{pairCode,profileId}});}
  bootstrapInstallation(token,body){return this.request('/worker/installation/bootstrap',{token,body});}
  registerInstallationWindow(token,body){return this.request('/worker/installation/register',{token,body});}
  adoptInstallationWindow(token,body){return this.request('/worker/installation/adopt',{token,body});}
  heartbeat(token,body){return this.request('/worker/heartbeat',{token,body});}
  claim(token,profileId,options={}){return this.request('/worker/claim',{token,body:{profileId,...options}});}
  listingHistory(token,body){return this.request('/worker/listing-history',{token,body});}
  // Receipt batches may queue behind other windows' transactional writes.
  listingReceipts(token,body){return this.request('/worker/receipts',{token,body,timeoutMs:120000});}
  storeProgress(token,body){return this.request('/worker/progress',{token,body,timeoutMs:15000});}
  claimCarrier(token,body){return this.request('/worker/carriers/claim',{token,body});}
  touchCarrier(token,body){return this.request('/worker/carriers/touch',{token,body});}
  markCarrierWriting(token,body){return this.request('/worker/carriers/writing',{token,body});}
  releaseCarrier(token,body){return this.request('/worker/carriers/release',{token,body});}
  update(token,taskId,body){return this.request('/worker/tasks/'+encodeURIComponent(taskId),
    {token,body,timeoutMs:body.status==='running'?15000:120000});}
}
