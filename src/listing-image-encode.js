import {COPY_LIMIT,imageType} from './listing-image-reader.js';

// Runs in an unmounted Chromium view. Only the image bytes enter the sandbox.
// Never use the user's browser, the shop tab, a network URL, or a disk cache.
async function encodePhoto(base64,type,limit){
  const bytes=Uint8Array.from(atob(base64),char=>char.charCodeAt(0));
  const bitmap=await createImageBitmap(new Blob([bytes],{type}));
  const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d',{willReadFrequently:true});
  const width=bitmap.width,height=bitmap.height;
  try{
    if(!width||!height||width*height>40_000_000)return null;
    let transparent=false;
    for(let scale=1;scale>=0.2;scale*=0.85){
      const w=Math.round(width*scale),h=Math.round(height*scale);
      if(w<Math.min(600,width)||h<Math.min(600,height))break;
      canvas.width=w;canvas.height=h;
      ctx.imageSmoothingQuality='high';ctx.drawImage(bitmap,0,0,w,h);
      if(scale===1&&type!=='image/jpeg'){
        const pixels=ctx.getImageData(0,0,w,h).data;
        for(let i=3;i<pixels.length;i+=4)if(pixels[i]!==255){transparent=true;break;}
      }
      const format=transparent?'image/png':'image/jpeg';
      for(const quality of transparent?[1]:[0.92,0.85,0.76,0.68]){
        const blob=await new Promise(resolve=>canvas.toBlob(resolve,format,quality));
        if(!blob||!blob.size||blob.size>=limit)continue;
        return new Promise((resolve,reject)=>{
          const reader=new FileReader();
          reader.onload=()=>resolve(reader.result.split(',')[1]);
          reader.onerror=reject;reader.readAsDataURL(blob);
        });
      }
    }
    return null;
  }finally{bitmap.close();}
}

// Markers inside metadata or compressed pixels are not animation chunks.
export function animatedImage(bytes,type){
  if(type==='image/gif'||bytes.toString('ascii',4,12)==='ftypavis')return true;
  const png=type==='image/png';
  if(!png&&type!=='image/webp')return false;
  for(let pos=png?8:12;pos<bytes.length;){
    if(pos+8>bytes.length)throw new Error('图片数据不完整');
    const length=png?bytes.readUInt32BE(pos):bytes.readUInt32LE(pos+4);
    const name=bytes.toString('latin1',pos+(png?4:0),pos+(png?8:4));
    pos+=length+(png?12:8+(length%2));
    if(pos>bytes.length)throw new Error('图片数据不完整');
    if(png?name==='acTL':name==='ANIM'||name==='ANMF')return true;
    if(png&&name==='IEND')break;
  }
  return false;
}

export async function encodeListingImage(View,{bytes,type},signal){
  if(animatedImage(bytes,type))
    throw new Error('超限动图无法保留全部帧');
  const view=new View({webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,
    partition:'listing-image-copy',backgroundThrottling:false}});
  const page=view.webContents;
  const close=()=>{if(!view.webContents.isDestroyed())view.webContents.close();};
  const timer=setTimeout(close,30000);
  signal?.addEventListener('abort',close,{once:true});
  try{
    await page.loadURL('data:text/html,<meta http-equiv="Content-Security-Policy" content="default-src %27none%27">');
    const args=[bytes.toString('base64'),type,COPY_LIMIT].map(value=>JSON.stringify(value));
    const output=await page.executeJavaScript('('+encodePhoto.toString()+')('+args.join(',')+')');
    if(!output)throw new Error();
    const data=Buffer.from(output,'base64');
    return {data,type:imageType(data)};
  }catch{throw new Error('超限图片无法在保留比例和必要尺寸的情况下压缩');}
  finally{clearTimeout(timer);signal?.removeEventListener('abort',close);close();}
}
