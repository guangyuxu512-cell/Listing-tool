import {app,Menu,nativeImage,Tray,WebContentsView} from 'electron';
import {installMenu,windowShortcut} from './menu.mjs';
import path from 'node:path';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {startDesktop} from '../main.js';
import {createStoreChecks} from './checks.mjs';
import {photoPipeline} from '../preview/inspect.mjs';
import {stationLogRoot} from './station-log-root.mjs';

const diagnostic=process.argv.includes('--mac-self-test');
// Finder launches do not inherit the manager's environment. Never borrow a different station.
const route=diagnostic?null:stationLogRoot(app.getPath('appData'),process.env.SIYU_GUARD_DATA_ROOT);
if(route)process.env.SIYU_GUARD_DATA_ROOT=route;
else delete process.env.SIYU_GUARD_DATA_ROOT;
const data=diagnostic?mkdtempSync(path.join(tmpdir(),'siyu-mac-test-')):path.join(app.getPath('appData'),'cn.siyu.listing.mac','desktop-v1');
mkdirSync(data,{recursive:true,mode:0o700});

startDesktop({
  diagnostic,
  checks:createStoreChecks(data,photoPipeline({nativeImage,WebContentsView})),
  windowOptions:{frame:true,titleBarStyle:'hiddenInset',trafficLightPosition:{x:21,y:20},show:false},
  attachMenu:diagnostic?null:(win,actions)=>installMenu({app,Menu,nativeImage,Tray},win,actions),
  bindWindowKeys(contents,win){
    if(!diagnostic)contents.on('before-input-event',(event,input)=>windowShortcut(app,win,event,input));
  },
  initialize(){
    app.setName('思余上架');
    app.setPath('userData',data);
    app.setPath('sessionData',data);
    app.dock?.hide();
    if(diagnostic){
      app.setPath('logs',data);
      setTimeout(()=>app.exit(2),45000).unref();
    }
  },
  menu:()=>Menu.buildFromTemplate([{label:'思余上架',submenu:[{role:'about'}, {type:'separator'},{role:'hide'},{role:'quit'}]},
    {label:'编辑',submenu:[{role:'copy'},{role:'paste'},{role:'selectAll'}]},
    {label:'窗口',submenu:[{role:'minimize'},{role:'zoom'},{role:'close'}]}]),
  async loaded(contents,id){
    if(!diagnostic||id!=='primary')return;
    try{
      const result=await contents.executeJavaScript(`(async()=>{
        const el=id=>document.getElementById(id);
        const api=window.publisher;
        const profile=el('bit-profile');
        while(profile.options.length<2)await new Promise(resolve=>setTimeout(resolve,100));
        const windows=profile.options.length-1;
        document.querySelector('[data-action="add-tab"]').click();
        const picker=el('new-account-group'),other=el('new-account-profile');
        while(other.options.length<2)await new Promise(resolve=>setTimeout(resolve,100));
        const counts=[];
        for(const group of Array.from(picker.options).slice(1)){
          picker.value=group.value;picker.dispatchEvent(new Event('change'));
          counts.push(other.options.length-1);
        }
        if(profile.options.length-1!==windows||el('bit-group').value||el('bit-group').options.length!==picker.options.length||
          counts.reduce((n,x)=>n+x,0)!==windows||other.value)throw Error('profiles');
        el('btn-cancel-add-account').click();
        el('btn-open-settings').click();
        el('auto-login-user').closest('details').open=true;
        const fields=['auto-login-user','auto-login-password','cloud-token','cloud-base','bit-port','open-bit','vendor-connect'];
        if(typeof api.openBit!=='function'||el('open-bit').parentElement.scrollWidth>el('open-bit').parentElement.clientWidth+1)
          throw Error('Bit action unavailable');
        if(!fields.every(key=>el(key).offsetWidth>0)||!document.querySelector('header img').naturalWidth||
          typeof window.bindPublishing!=='function'||!api.checkOnly||!document.querySelector('th:nth-child(2)').textContent.includes('商品库分组'))
          throw Error('desktop settings');
        const responses=await Promise.all([api.start({}),api.remoteEnable({enabled:true}),api.enableNew({})]);
        return {windows,groups:counts.length,counts,connected:true,settings:true,
          blocked:responses.every(r=>!r.ok&&r.error.includes('本机仅执行'))};
      })()`);
      console.log('SIYU_MAC_CHECK '+JSON.stringify({...result,version:app.getVersion(),arch:process.arch}));
      app.exit(result.blocked?0:2);
    }catch{app.exit(3);}
  }
});
