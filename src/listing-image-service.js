import {createHash} from 'node:crypto';
import {ConversionQueue} from './conversion-queue.js';
import {COPY_LIMIT,IMAGE_LIMIT,readListingImage,imageType} from './listing-image-reader.js';

const probes=new ConversionQueue(16);
const conversions=new ConversionQueue(2);

// One job and shop at a time owns a batch. Do not share mutable image data,
// cancellation, or a worker's upload URL between jobs or accounts.
export function createImageCheck({encode,upload,read=readListingImage}){
  return async ({entries,verifyOnly=false},signal)=>{
    const controller=new AbortController();
    const active=signal?AbortSignal.any([signal,controller.signal]):controller.signal;
    const output=new Array(entries.length);
    let index=0;
    async function next(){
      while(index<entries.length&&!active.aborted){
        const i=index++,{url,label}=entries[i];
        try{
          const probe=await probes.run(()=>read(url,true,active),active);
          if(probe.size<=IMAGE_LIMIT){output[i]=url;continue;}
          if(verifyOnly)throw new Error('压缩转存后仍超过 5 MB');
          output[i]=await conversions.run(async()=>{
            const source=await read(url,false,active);
            if(source.size!==probe.size||source.type!==probe.type)throw new Error('下载时图片内容已变化');
            const {data,type}=await encode(source,active);
            if(!data?.length||data.length>=COPY_LIMIT||!['image/jpeg','image/png'].includes(type)||imageType(data)!==type)
              throw new Error('压缩副本大小或格式不合规');
            active.throwIfAborted();
            const result=await upload({data,type},active);
            if(result?.size!==data.length||result.sha256!==createHash('sha256').update(data).digest('hex'))
              throw new Error('压缩副本回读不一致');
            const saved=await read(result.url,true,active);
            if(saved.size!==data.length||saved.type!==type)throw new Error('压缩副本无法核实');
            return result.url;
          },active);
        }catch(error){
          if(signal?.aborted)throw Object.assign(new Error('已停止'),{code:'STOPPED'});
          if(active.aborted)return;
          controller.abort();
          error.message=label+'：'+error.message;
          throw error;
        }
      }
    }
    await Promise.all(Array.from({length:Math.min(4,entries.length)},next));
    if(signal?.aborted)throw Object.assign(new Error('已停止'),{code:'STOPPED'});
    return output;
  };
}
