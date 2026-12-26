// The menu owns visibility. Only an explicit quit drains the shared workspaces.
export function packageIcon(nativeImage){
  const symbol=nativeImage.createFromNamedImage('shippingbox',{pointSize:15,weight:'medium'});
  const source=symbol.isEmpty()?nativeImage.createFromNamedImage('NSComputer'):symbol;
  const icon=nativeImage.createEmpty();
  const height=18,width=Math.round(height*source.getAspectRatio());
  for(const scaleFactor of [1,2]){
    const image=source.resize({width:width*scaleFactor,height:height*scaleFactor,quality:'best'});
    icon.addRepresentation({scaleFactor,buffer:image.toPNG()});
  }
  icon.setTemplateImage(true);
  return icon;
}

export function installMenu({app,Menu,nativeImage,Tray},win,{show,requestQuit,active}){
  const tray=new Tray(packageIcon(nativeImage));
  tray.setToolTip(app.getName());
  const popup=()=>tray.popUpContextMenu(Menu.buildFromTemplate([
    {label:'思余上架 · '+app.getVersion(),enabled:false},
    {label:'执行中的窗口　'+active(),enabled:false},
    {type:'separator'},
    {label:'打开思余上架',click:show},
    {label:'退出思余上架',accelerator:'Cmd+Q',click:()=>app.quit()}
  ]));
  tray.on('click',popup);
  tray.on('right-click',popup);
  const beforeQuit=event=>{
    event.preventDefault();
    if(active())show();
    requestQuit();
  };
  app.on('before-quit',beforeQuit);
  app.on('activate',show);
  // Closing the main window hides it. Losing focus or minimizing must keep it switchable.
  win.on('show',()=>app.setActivationPolicy('regular'));
  win.on('close',()=>app.setActivationPolicy('accessory'));
  win.once('closed',()=>{
    app.off('before-quit',beforeQuit);
    app.off('activate',show);
    tray.destroy();
  });
  return tray;
}

export function windowShortcut(app,win,event,input){
  if(input.type!=='keyDown'||!input.meta||input.alt||input.shift||input.control)return;
  const key=input.key.toLowerCase();
  if(key!=='w'&&key!=='q')return;
  event.preventDefault();
  if(key==='q')app.quit();else win.close();
}
