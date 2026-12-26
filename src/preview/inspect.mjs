import {IMAGE_LIMIT,COPY_LIMIT,imageType,readListingImage} from '../listing-image-reader.js';
import {encodeListingImage} from '../listing-image-encode.js';

export function photoPipeline({nativeImage,WebContentsView}) {
  return async (bytes,signal)=>{
    const type=imageType(bytes);
    const changed=bytes.length>IMAGE_LIMIT;
    const data=changed?(await encodeListingImage(WebContentsView,{bytes,type},signal)).data:bytes;
    if(!data?.length || (changed?data.length>=COPY_LIMIT:data.length>IMAGE_LIMIT))throw new Error('处理后文件体积不符合要求');
    const image=nativeImage.createFromBuffer(data);
    if(image.isEmpty())throw new Error('图片解码失败');
    const {width,height}=image.getSize();
    return {changed,original:bytes.length,bytes:data.length,type:imageType(data),width,height};
  };
}
export async function checkImages(urls,processPhoto,signal,download=readListingImage){
  const unique=[...new Set(urls)],errors=[],photos=[];
  let cursor=0;
  async function worker(){
    while(cursor<unique.length){
      signal?.throwIfAborted();
      const i=cursor++;
      try{
        const {bytes}=await download(unique[i],false,signal);
        photos[i]=await processPhoto(bytes,signal);
      } catch(error){
        signal?.throwIfAborted();
        errors.push({index:i+1,reason:error.code==='CLOUD_NETWORK'?'网络暂时不可用':'图片无法读取、解码或压缩'});
      }
    }
  }
  await Promise.all([worker(),worker()]);
  const ok=photos.filter(Boolean);
  return {total:unique.length,verified:ok.length,changed:ok.filter(p=>p.changed).length,
    largest:Math.max(0,...ok.map(p=>p.bytes)),errors:errors.sort((a,b)=>a.index-b.index)};
}
