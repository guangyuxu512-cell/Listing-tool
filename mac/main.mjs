import {app,BrowserWindow,Menu,ipcMain,nativeImage,WebContentsView} from 'electron';
import path from 'node:path';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {MacWorkspace} from './workspace.mjs';
import {BitBrowserService} from '../src/bitbrowser-service.ts';
import {photoPipeline} from './inspect.mjs';

app.setName('思余上架');
const diagnostic=process.argv.includes('--mac-self-test');
const data=diagnostic?mkdtempSync(path.join(tmpdir(),'siyu-mac-test-')):path.join(app.getPath('appData'),'cn.siyu.listing.mac');
if(diagnostic){app.dock?.hide();app.setPath('logs',data);}
app.setPath('userData',data);
app.setPath('sessionData',app.getPath('userData'));
const page=pathToFileURL(path.join(__dirname,'index.html')).href;
let win;
function create(){
  win=new BrowserWindow({title:'思余上架',width:1176,height:788,minWidth:920,minHeight:640,show:false,
    backgroundColor:'#f6f7fa',titleBarStyle:'hiddenInset',trafficLightPosition:{x:21,y:20},
    webPreferences:{preload:path.join(__dirname,'preload.cjs'),sandbox:true,nodeIntegration:false,contextIsolation:true}});
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  win.webContents.on('will-navigate',event=>event.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_wc,_perm,cb)=>cb(false));
  if(!diagnostic)win.once('ready-to-show',()=>win.show());
  else{
    setTimeout(()=>app.exit(2),45000).unref();
    win.webContents.once('did-finish-load',async()=>{
      try{
        const checks=await win.webContents.executeJavaScript(`(async()=>{
          const profile=document.getElementById("profile");
          while(profile.disabled)await new Promise(resolve=>setTimeout(resolve,100));
          return {version:await window.listing.version(),windows:profile.options.length-1,
            submit:typeof window.listing.submit,connected:!!document.querySelector('#profile option[value]:not([value=""])')};
        })()`);
        console.log('SIYU_MAC_CHECK '+JSON.stringify({...checks,arch:process.arch}));
        app.exit(checks.connected&&checks.submit==='undefined'&&checks.version===app.getVersion()?0:2);
      }catch{app.exit(3);}
    });
  }
  win.loadURL(page);
}
if(!app.requestSingleInstanceLock())app.quit();
else{
  app.on('second-instance',()=>{if(win&&!win.isDestroyed()){win.show();win.focus();}});
  app.whenReady().then(()=>{
    const work=new MacWorkspace(app.getPath('userData'),photoPipeline({nativeImage,WebContentsView}),{bit:new BitBrowserService()});
    ipcMain.handle('mac-read',async(event,action,value)=>{
      if(event.senderFrame!==win?.webContents.mainFrame||event.senderFrame.url!==page)
        throw new Error('窗口未授权');
      if(action==='version')return app.getVersion();
      if(!['profiles','open','connect','products','check'].includes(action))throw new Error('只支持查询');
      try{return await work[action](value);}
      catch(error){
        const message=String(error.message||'');
        const safe=/^[\u4e00-\u9fff]/.test(message)&&!/(https?:|cookie|token|Bearer|[a-zA-Z0-9_-]{26})/i.test(message);
        throw new Error(safe?message.slice(0,140):'暂时无法读取，请检查比特窗口与网络后重试');
      }
    });
    Menu.setApplicationMenu(Menu.buildFromTemplate([{label:'思余上架',submenu:[{role:'about'}, {type:'separator'},{role:'hide'},{role:'quit'}]},
      {label:'编辑',submenu:[{role:'copy'},{role:'paste'},{role:'selectAll'}]},
      {label:'窗口',submenu:[{role:'minimize'},{role:'zoom'},{role:'close'}]}]));
    create();
  });
  app.on('window-all-closed',()=>app.quit());
}
