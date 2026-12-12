import https from 'node:https';
import {BatchCache} from './batch-cache.js';
import {checkPackageImageHosts} from './package-image-links.js';

export const IMAGE_LIMIT=5_000_000;
export const COPY_LIMIT=4_800_000;
const MAX_DOWNLOAD=32*1024*1024;
const PROBE_BYTES=32;
const dns=new BatchCache({limit:128});
const agent=new https.Agent({keepAlive:true,maxSockets:12,maxFreeSockets:4,timeout:15000});

export function imageNetworkError(operation,status=0){
  return Object.assign(new Error('图片服务暂时不可用'+(status?'（HTTP '+status+'）':'')),
    {code:'CLOUD_NETWORK',beforeRequest:true,status,requestSummary:{operation,httpStatus:status}});
}
export function imageType(data){
  if(data[0]===255&&data[1]===216&&data[2]===255)return 'image/jpeg';
  if(data.subarray(0,8).toString('hex')==='89504e470d0a1a0a')return 'image/png';
  if(data.toString('ascii',0,4)==='RIFF'&&data.toString('ascii',8,12)==='WEBP')return 'image/webp';
  if(['GIF87a','GIF89a'].includes(data.toString('ascii',0,6)))return 'image/gif';
  if(['ftypavif','ftypavis'].includes(data.toString('ascii',4,12)))return 'image/avif';
  throw new Error('链接未返回可识别图片');
}

// Only anonymous public GETs. Pin the checked answers to this connection;
// never use the browser session, vendor fetcher, or follow a redirected URL.
async function anonymousGet(url,probe,signal){
  const target=new URL(url);
  if(target.protocol!=='https:'||target.username||target.password||target.port)
    throw new Error('需要公开 HTTPS 图片地址');
  let answers;
  try{answers=(await checkPackageImageHosts([url],dns)).get(target.hostname);}
  catch(error){
    if(error.code==='main_image_unavailable')throw imageNetworkError('imageDns');
    throw new Error('图片地址无法确认为公网地址');
  }
  const lookup=(_,options,done)=>options.all?done(null,answers):done(null,answers[0].address,answers[0].family);
  return new Promise((resolve,reject)=>{
    const request=https.get(target,{agent,lookup,signal,headers:{'Accept-Encoding':'identity',
      ...(probe?{Range:'bytes=0-'+(PROBE_BYTES-1)}:{})}},resolve);
    request.on('error',()=>reject(imageNetworkError('imageRead')));
  });
}

export async function readListingImage(url,probe,signal,get=anonymousGet){
  const timeout=AbortSignal.timeout(probe?8000:25000);
  const deadline=signal?AbortSignal.any([signal,timeout]):timeout;
  let response;
  try{
    response=await get(url,probe,deadline);
    if(probe&&[400,405,416].includes(response.statusCode)){
      response.destroy();response=await get(url,false,deadline);
    }
    const {headers,statusCode:status}=response;
    if(status>=500||[408,429].includes(status))throw imageNetworkError('imageRead',status);
    if(status!==200&&!(status===206&&probe))throw new Error('图片读取失败（HTTP '+status+'）');
    if(headers['content-encoding']&&headers['content-encoding']!=='identity')throw new Error('无法核实图片字节数');
    const range=status===206&&/^bytes 0-(\d+)\/(\d+)$/.exec(headers['content-range']||'');
    if(status===206&&!range)throw new Error('图片分段长度无效');
    const expected=range?Number(range[1])+1:Number(headers['content-length']||0);
    const total=range?Number(range[2]):expected;
    if(!Number.isSafeInteger(total)||total<expected||total>MAX_DOWNLOAD)throw new Error('图片过大或长度异常，无法安全处理');
    const chunks=[];let size=0;
    for await(const chunk of response){
      size+=chunk.length;
      if(size>MAX_DOWNLOAD)throw new Error('图片超过 32 MiB，无法安全处理');
      chunks.push(chunk);
      if(probe&&status===200&&total&&size>=PROBE_BYTES)break;
    }
    if(!size||(expected&&size!==expected&&!(probe&&status===200&&size>=PROBE_BYTES&&size<expected)))
      throw new Error('图片数据不完整');
    const bytes=Buffer.concat(chunks),type=imageType(bytes);
    return {size:total||size,type,...(probe?{}:{bytes})};
  }catch(error){
    if(signal?.aborted)throw Object.assign(new Error('已停止'),{code:'STOPPED'});
    if(timeout.aborted||['ECONNRESET','ERR_STREAM_PREMATURE_CLOSE'].includes(error.code))throw imageNetworkError('imageRead');
    throw error;
  }finally{response?.destroy();}
}
