const {app,WebContentsView}=require('electron');
const fs=require('node:fs');
const assert=require('node:assert/strict');
const {encodeListingImage}=require('../../src/listing-image-encode.js');

app.setPath('userData',process.env.JST_IMAGE_TEST_ROOT);
async function makeImage(type,alpha){
  const canvas=document.createElement('canvas');
  canvas.width=2200;canvas.height=2000;
  const ctx=canvas.getContext('2d'),pixels=ctx.createImageData(canvas.width,canvas.height);
  let seed=13;
  for(let i=0;i<pixels.data.length;i++){
    seed=(1664525*seed+1013904223)>>>0;
    pixels.data[i]=i%4===3&&!alpha?255:seed>>>24;
  }
  ctx.putImageData(pixels,0,0);
  return canvas.toDataURL(type,1).split(',')[1];
}

app.whenReady().then(async()=>{
  const view=new WebContentsView({webPreferences:{nodeIntegration:false,sandbox:true,backgroundThrottling:false}}),page=view.webContents;
  await page.loadURL('about:blank');
  const results=[];
  for(const type of ['image/jpeg','image/png','image/webp']){
    const alpha=type==='image/png';
    const value=await page.executeJavaScript('('+makeImage.toString()+')("'+type+'",'+alpha+')');
    const bytes=Buffer.from(value,'base64');
    assert.ok(bytes.length>5_000_000);
    const copy=await encodeListingImage(WebContentsView,{bytes,type});
    assert.equal(copy.type,alpha?'image/png':'image/jpeg');
    assert.ok(copy.data.length<4_800_000);
    const info=await page.executeJavaScript('(async()=>{const i=await createImageBitmap(new Blob([Uint8Array.from(atob("'+
      copy.data.toString('base64')+'"),v=>v.charCodeAt(0))]));const c=document.createElement("canvas").getContext("2d");'+
      'c.drawImage(i,0,0);return [i.width,i.height,c.getImageData(0,0,1,1).data[3]]})()');
    assert.ok(Math.abs(info[0]/info[1]-1.1)<0.002);
    if(alpha)assert.ok(info[2]<255);
    results.push({type,original:bytes.length,copy:copy.data.length,info});
  }
  fs.writeFileSync(process.env.JST_IMAGE_TEST_ROOT+'/result.json',JSON.stringify(results));
  view.webContents.close();app.exit(0);
}).catch(error=>{
  fs.writeFileSync(process.env.JST_IMAGE_TEST_ROOT+'/failure.txt',String(error.stack).slice(0,700));
  app.exit(1);
});