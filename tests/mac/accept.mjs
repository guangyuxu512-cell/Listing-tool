// This lab harness is never included in the .app or the disk image.
import {app,nativeImage,WebContentsView,BrowserWindow} from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import {crc32} from 'node:zlib';
import assert from 'node:assert/strict';
import {BitBrowserService} from '../../src/bitbrowser-service.ts';
import {PreviewWorkspace} from '../../src/preview/workspace.mjs';
import {photoPipeline} from '../../src/preview/inspect.mjs';
import {LocalBook} from '../../src/preview/ledger.mjs';

const root=fs.realpathSync(process.env.LISTING_MAC_ROOT);
const work=fs.mkdtempSync(path.join(root,'tmp','qa-'));
app.setPath('appData',work);
app.setPath('userData',work);
app.setPath('sessionData',work);
app.setPath('logs',work);
app.dock?.hide();
const dir=path.join(root,'evidence');
const observed=[];
const pipeline=photoPipeline({nativeImage,WebContentsView});
const bit=new BitBrowserService();
const workspace=new PreviewWorkspace(path.join(work,'live'),pipeline,{bit,observe:(route,status)=>observed.push([route,status])});
const details={arch:process.arch,electron:process.versions.electron,observed};
const field=process.env.LISTING_MAC_QA||'offline';
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));

async function exercise(){
  const book=new LocalBook(path.join(work,'mock'));
  const mock={type:'simulation',binding:'mock-window',account:'mock-account',product:'test',request:'1'};
  let submitted=0,queries=0;
  const results=new Map();
  const tasks=Array.from({length:16},(_,i)=>({...mock,shop:String(i)}));
  const run=async task=>{
    submitted++;const row={...task,state:'confirmed'};results.set(task.id,row);
    if(task.shop==='0'){await pause(120);throw Error('connection lost');}
    return row;
  };
  const replies=await Promise.allSettled([...tasks,tasks[3]].map(t=>book.perform(t,{run})));
  assert.equal(replies.filter(x=>x.status==='rejected').length,1);
  const after=new LocalBook(path.join(work,'mock'));
  for(const t of tasks){
    const res=await after.perform(t,{run,lookup:async t=>{queries++;return results.get(t.id);}});
    assert.equal(res.state,'confirmed');
  }
  assert.equal(submitted,16);assert.equal(queries,1);
  details.sim={shops:tasks.length,mockWrites:submitted,queries};
  const width=1500,height=1480;
  const raw=Buffer.alloc(width*height*4);
  let seed=17;
  for(let i=0;i<raw.length;i+=4){
    seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;
    raw.writeUInt32LE((seed|0xff000000)>>>0,i);
  }
  const png=nativeImage.createFromBitmap(raw,{width,height}).toPNG();
  const text=Buffer.from('tEXtComment\0acTL');
  const note=Buffer.alloc(text.length+8);
  note.writeUInt32BE(text.length-4);text.copy(note,4);note.writeUInt32BE(crc32(text),note.length-4);
  const image=Buffer.concat([png.subarray(0,33),note,png.subarray(33)]);
  assert.ok(image.includes('acTL'));
  const large=await pipeline(image);
  assert.ok(large.changed&&large.bytes<4800000);
  const small=await pipeline(nativeImage.createFromBitmap(raw,{width,height}).resize({width:660}).toJPEG(86));
  assert.ok(!small.changed&&small.bytes===small.original);
  details.images=[large,small];
}
async function render(){
  const wc=new BrowserWindow({width:1176,height:788,titleBarStyle:'hiddenInset',show:false,webPreferences:{backgroundThrottling:false,
    preload:path.resolve(__dirname,'../app/preload.cjs'),nodeIntegration:false,sandbox:true,contextIsolation:true}});
  const demo=[];
  const {ipcMain}=require('electron');
  const shops=['示例店铺','晨光家居','微风百货','山间小店','小筑生活'].map((name,i)=>({id:String(i+1),name,enabled:true}));
  const sample={
    profiles:[{id:'one',name:'模拟窗口',seq:1,running:true,groupId:'first',groupName:'店铺运营'},
      {id:'two',name:'模拟窗口',seq:2,running:false,groupId:'next',groupName:'选品采集'}],
    connect:{config:{profileId:'one',profileName:'1 号 · 模拟窗口',accountVersion:'a',hasVendor:true},revision:'a',shops},
    products:{history:[],items:[{key:'s',product:'sample1',title:'竹木便携餐具套装',code:'CY-316'},{key:'a',product:'sample2',title:'陶瓷双耳碗',code:'CY-204'}]},
    check:{product:'sample1',state:'checked',at:new Date().toISOString(),report:{title:'竹木便携餐具套装',shop:'示例店铺',skuCount:4,
      mainCount:5,detailCount:12,skuPictureCount:4,freightCount:2,category:'模拟类目',issues:[],warnings:[],photos:{verified:21,total:21,changed:1,largest:3483340,errors:[]}}}
  };
  ipcMain.handle('mac-read',async(_e,action,args)=>{
    demo.push(action);
    assert.ok(Object.hasOwn(sample,action));
    return {ok:true,data:sample[action]};
  });
  await wc.loadFile(path.resolve(__dirname,'../app/ui/index.html'));
  const js=code=>wc.webContents.executeJavaScript(code);
  const wait=async code=>{for(let i=0;i<50;i++){if(await js(code))return;await pause(100);}throw Error('view not ready: '+code);};
  const capture=async name=>{
    wc.webContents.invalidate();
    await pause(700);
    await wc.webContents.capturePage();
    await pause(220);
    const snapshot=await wc.webContents.capturePage();
    fs.writeFileSync(path.join(dir,name+'.png'),snapshot.resize({width:1176}).toPNG());
  };
  await wait('$("bit-profile").options.length===3');
  await js('$("btn-open-settings").click()');
  await wait('$("bit-profile").options.length===3');
  await js('$("bit-group").value="id:first";$("bit-group").dispatchEvent(new Event("change"))');
  assert.equal(await js('$("bit-profile").options.length'),2);
  await js('$("bit-profile").value="one";$("vendor-connect").click()');
  await wait('document.querySelectorAll("tr[data-shop]").length===5');
  await js('document.querySelector("[data-action=read]").click()');
  await wait('document.querySelector("[data-product-choice]").options.length===2');
  await js('document.querySelector("[data-action=check]").click()');
  await wait('$("drawer-log-list").textContent.includes("预检通过")');
  assert.ok(await js('$("drawer-store-meta").textContent.includes("未提交")'));
  await wait('$("result-drawer").getBoundingClientRect().right<=innerWidth+1');
  await js('$("toast-container").replaceChildren()');
  await capture('mac-simulation');
  await js('$("btn-drawer-done").click()');
  await capture('mac-shops');
  await js('document.querySelector("[data-action=add-tab]").click()');
  await wait('$("new-account-group").options.length===3');
  await js('$("new-account-group").value="id:next";$("new-account-group").dispatchEvent(new Event("change"));$("new-account-profile").value="two"');
  assert.ok(await js('$("new-account-profile").options.length===2&&$("bit-group").value==="id:first"'));
  assert.ok(await js('$("add-account-modal").getBoundingClientRect().height>0 && $("new-account-group").offsetWidth>200'));
  await capture('mac-groups');
  await js('$("btn-cancel-add-account").click()');

  await js('document.querySelector("[data-product-choice]").selectedIndex=1;document.querySelector("[data-product-choice]").dispatchEvent(new Event("change",{bubbles:true}))');
  assert.ok(await js('!document.querySelector("tr[data-shop]").textContent.includes("21 / 21")'));
  for(const [width,height] of [[1176,788],[920,640]]){
    wc.setContentSize(width,height);await pause(240);
    assert.ok(await js('document.documentElement.scrollWidth<=innerWidth && document.querySelector("[data-action=check]").getBoundingClientRect().right<=innerWidth'));
    assert.ok(await js('!$("btn-start-selected").getClientRects().length && !publisher.storeStart && !publisher.start'));
  }
  await js('$("search-store-input").value="山间";$("search-store-input").dispatchEvent(new Event("input"))');
  await wait('document.querySelectorAll("tr[data-shop]").length===1');
  await js('$("btn-reset-filters").click(); document.querySelector("[data-tab-id]").click()');
  await wait('!$("empty-account-workspace").classList.contains("hidden")');
  assert.ok(await js('document.querySelector("header h1").textContent==="思余上架" && !!document.querySelector("header img").naturalWidth'));
  assert.deepEqual(demo,['profiles','profiles','connect','products','check','profiles']);
  details.ui={schema:'demo',actions:demo,checked:true};
  ipcMain.removeHandler('mac-read');
  wc.destroy();
}
async function acceptance(){
  const profiles=await workspace.profiles();
  details.profileCount=profiles.length;
  details.open=profiles.filter(p=>p.online).map(x=>x.seq);
  if(field==='inventory')return;
  const profile=profiles.find(p=>String(p.seq)===process.env.LISTING_MAC_BIT);
  if(!profile)throw Error('没有所选比特窗口');
  if(field==='open')return workspace.open(profile.key);
  if(field!=='read'||!profile.online)throw Error('需先打开指定比特窗口');
  const session=await workspace.connect(profile.key);
  const shop=process.env.LISTING_MAC_SHOP ?session.shops.find(s=>s.name===process.env.LISTING_MAC_SHOP):session.shops[0];
  if(!shop)throw Error('指定店铺不在可用列表');
  details.shop=shop.name;
  const input={revision:session.revision,shop:shop.id,page:1};
  const page=await workspace.products(input);
  details.available=page.items.length;
  if(!page.items.length)throw Error('分销列表为空');
  const {report}=await workspace.check({...input,item:page.items[0].key});
  details.readback={...report,issues:report.issues.map(x=>x.slice(0,140)),warnings:report.warnings.length};
}
app.on('window-all-closed',()=>{});
app.whenReady().then(async()=>{
  if(field==='offline'){await exercise();await render();}
  else await acceptance();
}).then(()=>finish(0),error=>{
  const m=String(error.message);
  details.failure=/^[\u4e00-\u9fff]/.test(m)&&!/(https?:|cookie|token|[a-zA-Z0-9_-]{26})/i.test(m)?m.slice(0,140):error.name;
  details.frame=String(error.stack).split('\n').filter(s=>s.includes('accept.cjs:')).slice(0,2).map(s=>s.match(/\d+:\d+/)?.[0]);
  finish(1);
});
function finish(code){
  details.exit=code;
  fs.writeFileSync(path.join(dir,field+'.json'),JSON.stringify(details,null,2),{mode:0o600});
  console.log('SIYU_MAC_RESULT '+JSON.stringify(details));app.exit(code);
}
