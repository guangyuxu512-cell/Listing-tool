// Rasterize our own SVG with the bundled Electron engine so the title bar,
// Finder and Dock use the same paths, colours and sizing.
const {app,BrowserWindow}=require('electron');
const fs=require('node:fs');
const path=require('node:path');
const root=fs.realpathSync(process.env.LISTING_MAC_ROOT);
const folder=fs.realpathSync(process.argv[2]);
if(!folder.startsWith(root+'/out/')||!folder.endsWith('.iconset'))throw Error('isolated iconset required');
const scratch=fs.mkdtempSync(path.join(root,'tmp','icon-'));
for(const key of ['appData','userData','sessionData','logs'])app.setPath(key,scratch);
app.dock.hide();
const first=path.join(__dirname,'app/ui/brand.svg');
const sizes=[16,32,128,256,512].flatMap(n=>[1,2].map(scale=>
  [n*scale,'icon_'+n+'x'+n+(scale===2?'@2x':'')+'.png']));
function svg(file){
  return 'data:image/svg+xml;base64,'+fs.readFileSync(file).toString('base64');
}
async function draw(srcs,size){
  const pictures=await Promise.all(srcs.map(async src=>{
    const picture=new Image();
    picture.src=src;
    await picture.decode();
    return picture;
  }));
  const sheet=pictures.length>1;
  const canvas=document.createElement('canvas');
  canvas.width=sheet?1232:size;
  canvas.height=sheet?412:size;
  const ctx=canvas.getContext('2d');
  ctx.imageSmoothingQuality='high';
  function stamp(image,x,y,w){
    ctx.save();
    ctx.shadowOffsetY=w*.024;
    ctx.shadowBlur=w*.045;
    ctx.shadowColor='rgba(15,33,69,.23)';
    ctx.drawImage(image,x,y,w,w);
    ctx.restore();
  }
  if(sheet){
    ctx.fillStyle='#f3f5fa';ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.textAlign='center';
    pictures.forEach((image,i)=>{
      const x=166+i*300;
      stamp(image,x-105,40,210);
      ctx.fillStyle='#142039';ctx.font='600 24px -apple-system, sans-serif';
      ctx.fillText(['A   货箱上架','B   选品袋','C   层叠货架','D   笑脸星光'][i],x,302);
      stamp(image,x-55,335,48);
      stamp(image,x+6,343,32);
      stamp(image,x+51,351,16);
    });
  }else{
    const margin=Math.round(size*.084);
    stamp(pictures[0],margin,margin,size-margin*2);
  }
  return canvas.toDataURL('image/png').split(',')[1];
}
app.whenReady().then(async()=>{
  const win=new BrowserWindow({show:false,webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true}});
  await win.loadURL('about:blank');
  async function output(images,size,file){
    const data=await win.webContents.executeJavaScript('('+draw.toString()+')('+JSON.stringify(images)+','+size+')');
    fs.writeFileSync(file,Buffer.from(data,'base64'));
  }
  const image=svg(first);
  for(const [n,file] of sizes)await output([image],n,path.join(folder,file));
  if(process.argv.includes('--options')){
    const other=['bag','stack','orbit'].map(name=>svg(path.join(__dirname,'options',name+'.svg')));
    await output([image,...other],0,path.join(root,'evidence','icon-options.png'));
  }
  app.exit(0);
}).catch(error=>{console.error(error.message);app.exit(1);});
