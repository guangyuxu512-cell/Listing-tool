import {app, BrowserWindow, WebContentsView, ipcMain, safeStorage, dialog, shell, Menu} from 'electron';
import {encodeListingImage} from './listing-image-encode.js';
import {closeWorkspaces} from './close-workspaces.js';
import fs from 'node:fs';
import path from 'node:path';
import {StateStore} from './state.js';
import {createWorkspace, safeMessage} from './workspace.js';
import {WorkspaceTabs,savedTabProfiles} from './workspace-tabs.js';
import {PublishingCoordinator} from './coordinator.js';
import {accountJournal, carrierPendingElsewhere} from './account-journal.js';
import {identity} from './live-fetch.js';
import {runEngine,conversionEngine,canPublishOnMac} from './engine-run.js';
import {runSliderWorker} from './slider-run.js';
import {applySaleType} from './sale-mode.js';
import {startupWindows} from './resume-windows.js';
import {AutoEnrollment} from './auto-enrollment.js';
import PQueue from 'p-queue';
import {WatchdogActivity,executableHash,appTreeHash} from './watchdog-activity.js';
import {WatchdogWindows} from './watchdog-windows.js';
import {requestUpdateExit,waitForUpdateCommit,installedReviewMode,updateMode,rememberReviewExit} from './watchdog-update.js';
import {writeDiagnosticMarker} from './watchdog-diagnostic.js';
import {hasUnresolvedWork} from './watchdog-recovery-scan.js';
import {legacyRenderRetryProfile,loginMaintenanceRequested} from './login-retry-option.js';
import {runLoginMaintenance} from './login-maintenance.js';
import {LoginRecovery} from './login-recovery.js';
import {BitBrowserService} from './bitbrowser-service.ts';
import designTokens from '../ui/theme-tokens.cjs';

// Both launchers use the same tabs, IPC, login and workspace. The Mac build
// supplies its own data root, native window options and local inspection.
if(process.platform!=='darwin')startDesktop();
export function startDesktop(mac=null){
if(mac)mac.initialize();
else app.setName('jushuitan-douyin-publisher');
// Smoke tests use a separate temporary profile; released builds keep the
// existing userData path and never inherit test accounts or settings.
if(!mac&&process.env.JST_PUBLISHER_TEST==='1'&&process.env.JST_TEST_USER_DATA)
  app.setPath('userData',path.resolve(process.env.JST_TEST_USER_DATA));
let update,reviewMode=false;
try{if(!mac)update=updateMode(process.argv);}catch{app.exit(1);}
const singleInstance=app.requestSingleInstanceLock();
if(!singleInstance)app.exit(update?1:0);
const diagnosticOnly=!mac&&process.argv.includes('--watchdog-diagnostic');
const legacyRetryPermit={profileId:legacyRenderRetryProfile(process.argv),consumed:false};
const loginMaintenance=!mac&&loginMaintenanceRequested(process.argv);

const workspaces=new Map(),profileClaims=new Set(),openingProfiles=new Map();
let publishCoordinator,watchdogActivity,watchdogWindows;
const sessionProbeQueue=new PQueue({concurrency:1,interval:1000,intervalCap:1});
const tabs=new WorkspaceTabs(snapshot=>{
  for(const {view} of tabs.items.values())if(!view.webContents.isDestroyed())view.webContents.send('publisher:tabs',snapshot);
},mac?id=>watchdogWindows?.status(id):undefined);
let rootWindow=null,rootStore,dataRoot,legacyOwner,ipcRegistered=false,autoEnrollment=null;
const engineDirectory=path.join(__dirname,'engine');
const publishing=!mac||(!mac.diagnostic&&canPublishOnMac(__dirname));
const templatePath=path.join(engineDirectory,'shelves_target.json');
const profileKey=id=>String(id||'').toLowerCase();
const buildPayload=async input=>applySaleType(
  await runEngine(conversionEngine(engineDirectory),input),input.saleType);

function showWindow(){
  if(!rootWindow)return;
  if(rootWindow.isMinimized())rootWindow.restore();
  rootWindow.show();rootWindow.focus();
}
function sizeViews(){
  if(!rootWindow||rootWindow.isDestroyed())return;
  const {width,height}=rootWindow.getContentBounds();
  for(const {view} of tabs.items.values())view.setBounds({x:0,y:0,width,height});
}
function selectTab(id){
  const selected=tabs.items.get(id);if(!selected)throw new Error('工作区不存在');
  for(const item of tabs.items.values())rootWindow.contentView.removeChildView(item.view);
  rootWindow.contentView.addChildView(selected.view);sizeViews();tabs.select(id);
  selected.view.webContents.focus();return true;
}
async function saveTabLayout(){
  const snapshot=tabs.snapshot();
  await rootStore.update(state=>{state.tabLayout={activeId:snapshot.activeId,
    tabs:snapshot.tabs.map(({id,title})=>({id,title}))};});
}

async function openProfile(profile,connections,options={}){
  const key=profileKey(profile.id);
  if(openingProfiles.has(key))return openingProfiles.get(key);
  const pending=openSingleProfile(profile,connections,options);
  openingProfiles.set(key,pending);
  try{await pending;}finally{openingProfiles.delete(key);}
}
async function openSingleProfile(profile,connections,{background=false,persist=true}={}){
  const key=profileKey(profile.id),existing=tabs.forProfile(key);
  if(existing){if(!background){selectTab(existing.id);if(persist)await saveTabLayout();showWindow();}return;}
  if(profileClaims.has(key))throw new Error('该比特窗口正在读取登录');
  const primary=profileKey((await rootStore.read()).vendor.profileId);
  if(primary===key){if(!background){selectTab('primary');if(persist)await saveTabLayout();showWindow();}return;}
  const folder=path.join(dataRoot,'browser-profiles',key),newProfile=persist&&!fs.existsSync(folder);
  const store=new StateStore(folder,safeStorage,
    {bit:connections.bit,cloud:connections.cloud});
  if(newProfile)await store.update(state=>{state.vendor.profileId=key;state.vendor.profileName=profile.name;});
  createWorkspaceView(store,profile,{background});
  if(!background&&persist)await saveTabLayout();
}
async function claimProfile(id,tabId){
  const key=profileKey(id),owner=tabs.forProfile(key);
  if((owner&&owner.id!==tabId)||profileClaims.has(key)||openingProfiles.has(key))throw new Error('这个比特配置已在另一个标签使用');
  profileClaims.add(key);return ()=>profileClaims.delete(key);
}

function registerIpc(workspace){
  if(ipcRegistered)return;
  for(const name of workspace.handlers.keys())ipcMain.handle('publisher:'+name,async(event,input)=>{
    try{
      const item=tabs.forSender(event.sender.id),handle=workspaces.get(event.sender.id)?.handlers.get(name);
      if(!item||!handle)throw new Error('工作区已关闭');
      if(watchdogActivity?.updating)throw new Error('正在更新，请稍后');
      const result=await handle(input||{},event);
      if(name==='vendor-connect'){
        const state=await item.store.read();tabs.bind(item.id,state.vendor.profileId,state.vendor.profileName);await saveTabLayout();
      }
      return {ok:true,data:result};
    }catch(error){return {ok:false,error:safeMessage(error)};}
  });
  const local=(name,handler)=>ipcMain.handle('publisher:'+name,async(event,input)=>{
    try{
      const item=tabs.forSender(event.sender.id);if(!item)throw new Error('工作区已关闭');
      return {ok:true,data:await handler(item,input||{})};
    }catch(error){return {ok:false,error:safeMessage(error)};}
  });
  local('tab-list',()=>{
    const snapshot=tabs.snapshot();
    return process.env.JST_PUBLISHER_TEST==='1'?{...snapshot,windowCount:BrowserWindow.getAllWindows().length}:snapshot;
  });
  local('tab-switch',async(_item,input)=>{selectTab(String(input.id||''));await saveTabLayout();return true;});
  local('tab-hide',async(_item,input)=>{
    const prior=tabs.activeId,hidden=tabs.hide(String(input.id||''));
    if(prior===hidden.id&&tabs.activeId)selectTab(tabs.activeId);
    await saveTabLayout();return {running:hidden.workspace.busy};
  });
  local('tab-meta',(item,input)=>{tabs.update(item.id,input);return true;});
  local('window-control',(_item,input)=>{
    if(input.action==='minimize')rootWindow.minimize();
    else if(input.action==='maximize')rootWindow.isMaximized()?rootWindow.unmaximize():rootWindow.maximize();
    else if(input.action==='close')rootWindow.close();
    else throw new Error('窗口操作无效');
    return true;
  });
  ipcRegistered=true;
}

function createWorkspaceView(store,boundProfile=null,{background=false}={}){
  const id=boundProfile?profileKey(boundProfile.id):'primary';
  const view=new WebContentsView({webPreferences:{preload:path.join(__dirname,'preload.cjs'),
    ...(mac&&publishing&&{additionalArguments:['--siyu-publisher-ready']}),
    contextIsolation:true,nodeIntegration:false,sandbox:true}});
  const workspace=createWorkspace({store,notificationStore:rootStore,boundProfile,openProfile,
    peerStores:()=>[...tabs.items.values()].map(item=>item.store),
    confirmAccountChange:async({name,shops,paired,duplicate})=>{
      const names=shops.filter(s=>s.enabled).map(s=>s.name);
      const result=await dialog.showMessageBox(rootWindow,{type:'warning',
        message:duplicate?name+' 和 '+duplicate+' 登录了同一个聚水潭账号':name+' 登录了另一个聚水潭账号',
        detail:'当前可见 '+names.length+' 家店'+(names.length?'，'+names.slice(0,3).join('、'):'')+'。'+
          (paired?'换号后原账号的接单权限和任务不会转给新账号。':'换号后请单独设置自动登录。'),
        buttons:['取消读取','使用当前账号'],defaultId:0,cancelId:0});
      return result.response===1;
    },
    openExternal:url=>shell.openExternal(url),claimProfile:value=>claimProfile(value,id),
    directoryFor:key=>accountJournal(dataRoot,key,legacyOwner),publishCoordinator,templatePath,
    buildPayload:publishing?buildPayload:undefined,checks:publishing?null:mac.checks,storeChecks:mac?.checks,
    watchdogActivity,watchdogWindows,sessionProbeQueue,legacyRenderRetryPermit:legacyRetryPermit,reviewMode,
    carrierPending:(accountKey,key)=>carrierPendingElsewhere(dataRoot,accountKey,key,legacyOwner),
    runSliderAttempt:input=>runSliderWorker(path.join(engineDirectory,process.platform==='win32'?'jst-slider.exe':'jst-slider'),input),
    carrierPreparationEnabled:publishing,autoEnrollment,
    encodeImage:(source,signal)=>encodeListingImage(WebContentsView,source,signal),
    publisherScript:!publishing||(!mac&&process.env.JST_PUBLISHER_TEST==='1'&&process.env.JST_TEST_CHILDREN!=='1')?undefined:path.join(__dirname,'publisher-child.cjs'),engineDirectory});
  workspaces.set(view.webContents.id,workspace);
  tabs.add(id,{view,workspace,store,profileId:boundProfile?.id||store.data.vendor.profileId,
    title:boundProfile?.name||store.data.vendor.profileName||'平台账号'});
  try{watchdogWindows?.register(boundProfile?.id||store.data.vendor.profileId,
    store.data.vendor.profileName||boundProfile?.name);}catch{}
  registerIpc(workspace);
  mac?.bindWindowKeys?.(view.webContents,rootWindow);
  view.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  view.webContents.on('will-navigate',event=>event.preventDefault());
  view.webContents.once('did-finish-load',()=>{workspace.startRemote(view.webContents);tabs.notify();mac?.loaded(view.webContents,id);});
  view.webContents.loadFile(path.join(__dirname,'ui','index.html')).catch(error=>console.error(safeMessage(error)));
  if(!background)selectTab(id);else sizeViews();
}

function createWindow(){
  const win=new BrowserWindow({show:process.env.JST_PUBLISHER_TEST!=='1',width:1280,height:820,minWidth:960,minHeight:640,
    frame:false,...mac?.windowOptions,backgroundColor:designTokens.colors.canvas,title:'思余上架',
    webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true}});
  rootWindow=win;win.on('resize',sizeViews);
  let closing=false,confirmed=false;
  const requestQuit=()=>{
    if(closing)return;closing=true;
    Promise.resolve().then(async()=>{
      const closed=await closeWorkspaces({items:()=>[...tabs.items.values()],confirm:async()=>{
        const result=await dialog.showMessageBox(win,{type:'info',buttons:['继续运行','停止并关闭'],defaultId:0,cancelId:0,
          message:'仍有店铺任务运行，停止任务后可关闭软件。'});
        return result.response===1;
      }});
      if(!closed){if(watchdogActivity?.updating)watchdogActivity.updating=false;return;}
      if(reviewMode){
        try{rememberReviewExit(dataRoot,watchdogActivity,reviewMode,
          [...tabs.items.values()].map(item=>item.workspace.confirmedBinding).filter(Boolean));}
        catch{console.error('未能保存窗口启用记录，下次打开需重新确认');}
      }
      confirmed=true;win.close();
    }).catch(async error=>{
      if(watchdogActivity?.updating)watchdogActivity.updating=false;
      if(mac)showWindow();
      if(error?.code==='FEEDBACK_UNSAVED')await dialog.showMessageBox(win,{type:'warning',buttons:['知道了'],
        message:'上架反馈尚未保存，请恢复存储后再关闭软件。'});
      else console.error(safeMessage(error));
    }).finally(()=>{closing=false;});
  };
  const background=mac?.attachMenu?.(win,{show:showWindow,requestQuit,
    active:()=>[...tabs.items.values()].filter(item=>item.workspace.busy).length});
  win.on('close',event=>{
    if(confirmed)return;
    event.preventDefault();
    if(background)win.hide();else requestQuit();
  });
  win.on('closed',()=>{
    for(const item of tabs.items.values()){
      workspaces.delete(item.view.webContents.id);
      if(!item.view.webContents.isDestroyed())item.view.webContents.close();
    }
    tabs.items.clear();tabs.activeId='';rootWindow=null;
  });
  createWorkspaceView(rootStore);
}

app.on('second-instance',(_event,argv)=>{
  // A second launch must never turn a diagnostic or single-window
  // maintenance process into the normal task-running application.
  if(update?.check||argv.some(arg=>arg.startsWith('--watchdog-'))||diagnosticOnly||loginMaintenance||process.env.JST_PUBLISHER_TEST==='1')return;
  if(rootWindow)showWindow();else if(rootStore)createWindow();
});
app.whenReady().then(async()=>{
  if(!singleInstance)return;
  Menu.setApplicationMenu(mac?mac.menu():null);
  if(update){
    if(diagnosticOnly||loginMaintenance||legacyRetryPermit.profileId||!await waitForUpdateCommit({directory:app.getPath('userData'),
      appRoot:app.getAppPath(),appVersion:app.getVersion(),executablePath:process.execPath,
      ...update})){
      app.exit(1);return;
    }
    if(update.check){app.exit(0);return;}
  }
  if(diagnosticOnly){
    // This branch deliberately does not instantiate the normal application.
    // No task recovery, remote claim, login or platform request can run here.
    writeDiagnosticMarker({directory:app.getPath('userData'),appRoot:app.getAppPath(),
      executablePath:process.execPath,appVersion:app.getVersion(),processId:process.pid,
      processStartedAt:Date.now()/1000-process.uptime()});
    const html='<!doctype html><html lang="zh-CN"><meta charset="utf-8">'+
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">'+
      '<title>思余上架</title><body style="font-family:Microsoft YaHei,sans-serif;margin:48px;color:#24324b">'+
      '<h2>上架结果待核查</h2><p>当前处于诊断模式，暂不执行上架任务。</p></body></html>';
    rootWindow=new BrowserWindow({show:process.env.JST_PUBLISHER_TEST!=='1',width:560,height:280,
      backgroundColor:'#ffffff',webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true}});
    rootWindow.on('closed',()=>{rootWindow=null;});
    await rootWindow.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent(html));
    return;
  }
  if(loginMaintenance&&!legacyRetryPermit.profileId)throw new Error('登录维护参数无效');
  dataRoot=app.getPath('userData');
  if(!mac)reviewMode=installedReviewMode(dataRoot,app.getVersion());
  if(reviewMode&&loginMaintenance)throw new Error('更新交接后请先核对窗口');
  if(loginMaintenance&&!fs.existsSync(path.join(dataRoot,'publisher-state.json')))
    throw new Error('登录维护配置不存在');
  rootStore=new StateStore(dataRoot,safeStorage);
  const old=await rootStore.read();
  try{legacyOwner=identity(JSON.parse(rootStore.decrypt(old.vendor.secret)).token).key;}catch{legacyOwner='';}
  const processStartedAt=Date.now()/1000-process.uptime();
  const processIdentity={directory:dataRoot,processId:process.pid,processStartedAt,executablePath:process.execPath};
  if(!mac)try {
    const appRoot=app.getAppPath();
    const expectedRoot=path.join(path.dirname(process.execPath),'resources','app');
    if(fs.realpathSync.native(appRoot).toLowerCase()!==fs.realpathSync.native(expectedRoot).toLowerCase())throw new Error('发行目录无效');
    const appPackage=JSON.parse(fs.readFileSync(path.join(appRoot,'package.json'),'utf8'));
    if(appPackage.name!=='jushuitan-douyin-publisher'||appPackage.version!==app.getVersion()||appPackage.main!=='dist/main.cjs')
      throw new Error('发行版本无效');
    watchdogActivity=new WatchdogActivity({...processIdentity,appVersion:app.getVersion(),initialUncertain:reviewMode,
      executableSha256:executableHash(process.execPath),appTreeSha256:appTreeHash(appRoot),
      pendingWork:()=>hasUnresolvedWork(dataRoot,undefined,{legacyOwner})});
    const activityTimer=setInterval(()=>{try{watchdogActivity.refresh();}catch{}},30000);
    activityTimer.unref?.();
  } catch {
    console.error('看门狗活动状态不可用，暂不启动上架任务');
    watchdogActivity={begin(){throw Object.assign(new Error('看门狗状态无法保存，任务未启动'),{code:'WATCHDOG_UNAVAILABLE'});}};
  }
  if(loginMaintenance){
    // Keep the one-off recovery separate from all task, remote and UI startup.
    // No renderer means it cannot accidentally dispatch work while testing.
    const keepAlive=setInterval(()=>{},30000);
    try{
      await runLoginMaintenance({profileId:legacyRetryPermit.profileId,rootStore,activity:watchdogActivity,
        openProfile:async(id,connections)=>{
          const directory=path.join(dataRoot,'browser-profiles',id),file=path.join(directory,'publisher-state.json');
          const folder=fs.lstatSync(directory),saved=fs.lstatSync(file);
          const expected=path.join(fs.realpathSync.native(dataRoot),'browser-profiles',id);
          if(!folder.isDirectory()||folder.isSymbolicLink()||!saved.isFile()||saved.isSymbolicLink()||
            fs.realpathSync.native(directory).toLowerCase()!==expected.toLowerCase())
            throw new Error('维护窗口配置路径无效');
          return new StateStore(directory,safeStorage,{bit:connections.bit,cloud:connections.cloud});
        },
        makeBitService:store=>async()=>{const state=await store.read();
          return new BitBrowserService(()=>({port:state.bit.port,token:state.bit.key?store.decrypt(state.bit.key):null}));},
        makeRecovery:options=>new LoginRecovery(options),
        runSliderAttempt:input=>runSliderWorker(path.join(engineDirectory,process.platform==='win32'?'jst-slider.exe':'jst-slider'),input),
        onStatus:status=>console.log('LOGIN_MAINTENANCE_STATUS='+safeMessage(status))});
      console.log('LOGIN_MAINTENANCE_RESULT=authenticated');
    }finally{clearInterval(keepAlive);}
    app.quit();return;
  }
  try {watchdogWindows=new WatchdogWindows({...processIdentity,onStatusChange:mac?()=>tabs.notify():undefined});}
  catch {watchdogWindows=null;console.error('窗口状态暂无法上报看门狗');}
  publishCoordinator=new PublishingCoordinator({activity:watchdogActivity});
  if(publishing)autoEnrollment=new AutoEnrollment({rootStore,anchorStores:()=>[rootStore,...[...tabs.items.values()].map(item=>item.store)]});
  createWindow();
  for(const profile of savedTabProfiles(old.tabLayout)){
    try{await openProfile(profile,old,{background:true,persist:false});}
    catch(error){console.error(safeMessage(error));}
  }
  if(publishing&&!reviewMode)for(const {background,...profile} of startupWindows({dataRoot,decrypt:value=>rootStore.decrypt(value),primaryId:old.vendor.profileId})){
    try{await openProfile(profile,old,{background,persist:false});}catch(error){console.error(safeMessage(error));}
  }
  if(Array.isArray(old.tabLayout?.tabs)){
    tabs.restore(old.tabLayout);if(tabs.activeId)selectTab(tabs.activeId);
  }
  if(mac)return;
  const updateTimer=setInterval(()=>{
    if(!rootWindow||rootWindow.isDestroyed())return;
    requestUpdateExit({directory:dataRoot,activity:watchdogActivity,
      workspaces:()=>[...tabs.items.values()].map(item=>item.workspace),close:()=>rootWindow.close()});
  },2000);
  updateTimer.unref?.();
}).catch(error=>{console.error(safeMessage(error));app.exit(1);});
app.on('window-all-closed',()=>app.quit());
}
