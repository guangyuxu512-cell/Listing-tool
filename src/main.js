import {app, BrowserWindow, ipcMain, safeStorage, dialog, shell} from 'electron';
import path from 'node:path';
import {StateStore} from './state.js';
import {createWorkspace, safeMessage} from './workspace.js';
import {PublishingCoordinator} from './coordinator.js';
import {accountJournal, carrierPendingElsewhere} from './account-journal.js';
import {identity} from './live-fetch.js';
import {runEngine} from './engine-run.js';
import {runSliderWorker} from './slider-run.js';
import {applySaleType} from './sale-mode.js';
import {startupWindows} from './resume-windows.js';

app.setName('jushuitan-douyin-publisher');
if (!app.requestSingleInstanceLock()) app.exit(0);

const workspaces = new Map();
const profileWindows = new Map();
const profileClaims = new Set();
const publishCoordinator = new PublishingCoordinator();
let rootWindow = null;
let rootStore, dataRoot, legacyOwner;
let ipcRegistered = false;

const engineDirectory = path.join(__dirname, 'engine');
const templatePath = path.join(engineDirectory, 'shelves_target.json');
const buildPayload = async input => applySaleType(
  await runEngine(path.join(engineDirectory, 'publisher-engine.exe'), input), input.saleType
);
const profileKey = id => String(id || '').toLowerCase();

function showWindow(win) {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

app.on('second-instance', () => {
  if (rootWindow) showWindow(rootWindow);
  else if (rootStore) createWindow(rootStore);
});

async function openProfile(profile, connections, {background=false}={}) {
  const key = profileKey(profile.id);
  const primary = profileKey((await rootStore.read()).vendor.profileId);
  const existing = profileWindows.get(key);
  if (existing) { if(!background)showWindow(existing); return; }
  if (profileClaims.has(key)) throw new Error('该比特窗口正在读取登录');
  if (primary === key) {
    if (rootWindow) {if(!background)showWindow(rootWindow);}
    else createWindow(rootStore);
    return;
  }
  const store = new StateStore(path.join(dataRoot, 'browser-profiles', key), safeStorage, {
    bit:connections.bit, cloud:connections.cloud
  });
  createWindow(store, profile, {background});
}

async function claimProfile(id, win) {
  const key = profileKey(id);
  const primary = profileKey((await rootStore.read()).vendor.profileId);
  const owner = profileWindows.get(key) || (primary === key ? rootWindow : null);
  if ((owner && owner !== win) || profileClaims.has(key)) throw new Error('这个比特配置已在另一个上架窗口使用');
  profileClaims.add(key);
  return () => profileClaims.delete(key);
}

function createWindow(store, boundProfile = null, {background=false}={}) {
  const win = new BrowserWindow({
    show:!background && process.env.JST_PUBLISHER_TEST !== '1', width:1160, height:800, minWidth:900, minHeight:640, backgroundColor:'#f3f6fb',
    title:'聚水潭抖音上架' + (boundProfile ? ' · ' + boundProfile.name : ''),
    webPreferences:{preload:path.join(__dirname, 'preload.cjs'), contextIsolation:true, nodeIntegration:false, sandbox:true}
  });
  if (boundProfile) profileWindows.set(profileKey(boundProfile.id), win);
  else rootWindow = win;
  const senderId = win.webContents.id;
  const workspace = createWorkspace({
    store, notificationStore:rootStore, boundProfile, openProfile, openExternal:url=>shell.openExternal(url), claimProfile:id => claimProfile(id, win),
    directoryFor:key => accountJournal(dataRoot, key, legacyOwner), publishCoordinator, templatePath, buildPayload,
    carrierPending:(accountKey,key) => carrierPendingElsewhere(dataRoot, accountKey, key, legacyOwner),
    runSliderAttempt:input=>runSliderWorker(path.join(engineDirectory,'jst-slider.exe'),input),
    carrierPreparationEnabled:true,
    publisherScript:process.env.JST_PUBLISHER_TEST==='1'&&process.env.JST_TEST_CHILDREN!=='1'?undefined:path.join(__dirname,'publisher-child.cjs'),engineDirectory
  });
  workspaces.set(senderId, workspace);

  if (!ipcRegistered) {
    for (const name of workspace.handlers.keys()) ipcMain.handle('publisher:' + name, async (event, input) => {
      try {
        const handle = workspaces.get(event.sender.id)?.handlers.get(name);
        if (!handle) throw new Error('上架窗口已关闭');
        return {ok:true, data:await handle(input || {}, event)};
      } catch (error) { return {ok:false, error:safeMessage(error)}; }
    });
    ipcRegistered = true;
  }
  win.webContents.setWindowOpenHandler(() => ({action:'deny'}));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.on('page-title-updated', event => {
    event.preventDefault();
  });
  let confirmingClose = false;
  win.on('close', event => {
    if (!workspace.busy) return;
    event.preventDefault();
    if (confirmingClose) return;
    confirmingClose = true;
    dialog.showMessageBox(win, {type:'info', buttons:['继续运行','停止任务'], defaultId:0, cancelId:0,
      message:'此窗口任务正在运行，停止后可关闭窗口。'}
    ).then(result => {
      if (result.response === 1) workspace.stop();
    }).catch(() => {}).finally(() => { confirmingClose = false; });
  });
  win.on('closed', () => {
    workspace.closeRemote();
    workspaces.delete(senderId);
    if (boundProfile) profileWindows.delete(profileKey(boundProfile.id));
    else if (rootWindow === win) rootWindow = null;
  });
  win.webContents.once('did-finish-load',()=>workspace.startRemote(win.webContents));
  win.loadFile(path.join(__dirname, 'ui', 'index.html')).catch(error => {
    console.error(safeMessage(error));
    if (!win.isDestroyed()) win.destroy();
  });
  return win;
}

app.whenReady().then(async () => {
  dataRoot = app.getPath('userData');
  rootStore = new StateStore(dataRoot, safeStorage);
  const old = await rootStore.read();
  try {
    legacyOwner = identity(JSON.parse(rootStore.decrypt(old.vendor.secret)).token).key;
  } catch { legacyOwner = ''; }
  createWindow(rootStore);
  for(const {background,...profile} of startupWindows({dataRoot,decrypt:value=>rootStore.decrypt(value),primaryId:old.vendor.profileId})){
    try{await openProfile(profile,old,{background});}catch(error){console.error(safeMessage(error));}
  }
}).catch(error => {console.error(safeMessage(error));app.exit(1);});

app.on('window-all-closed', () => app.quit());

