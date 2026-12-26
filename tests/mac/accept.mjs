// This lab harness is never included in the .app or the disk image.
import {app,nativeImage,WebContentsView,BrowserWindow} from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import {crc32} from 'node:zlib';
import assert from 'node:assert/strict';
import {BitBrowserService} from '../../src/bitbrowser-service.ts';
import {VendorSession} from '../../src/vendor.js';
import {listShops,listFreight} from '../../src/shops.js';
import {LoginRecovery} from '../../src/login-recovery.js';
import {uniquePort} from '../../src/login-window.js';
import {VendorApi} from '../../src/vendor-api.js';
import {canPublishOnMac} from '../../src/engine-run.js';
import {createHash} from 'node:crypto';
import os from 'node:os';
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
const details={arch:process.arch,electron:process.versions.electron,observed};
const field=process.env.LISTING_MAC_QA||'offline';
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));

async function exercise(){
  let requests=0;
  const api=new VendorApi({token:'demo',gwfp:'test'},async()=>{requests++;});
  for(const action of [()=>api.submit({}),()=>api.upsert({}),()=>api.copyImages([]),()=>api.resizeImages([])])
    await assert.rejects(action,/提交前检查/);
  assert.equal(requests,0);
  details.platformWrites=requests;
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
  assert.ok(canPublishOnMac(path.resolve(__dirname,'../app')));
  const wc=new BrowserWindow({width:1176,height:788,titleBarStyle:'hiddenInset',show:false,webPreferences:{backgroundThrottling:false,
    additionalArguments:['--siyu-publisher-ready'],preload:path.resolve(__dirname,'../app/preload.cjs'),nodeIntegration:false,sandbox:true,contextIsolation:true}});
  const demo=details.actions=[];
  const {ipcMain}=require('electron');
  const shops=['示例店铺','晨光家居日用文化用品专卖店','微风','山间小店','小筑生活家居用品官方旗舰店'].map((name,i)=>({id:String(i+1),name,enabled:true}));
  const config={profileId:'one',profileName:'1 号 · 模拟窗口',accountVersion:'a',hasVendor:true,
    bitPort:54345,hasCloudToken:true,cloudBase:'https://example.test',shopIds:['1'],vendorConcurrency:4,
    shopSettings:{'1':{groupId:'g1',freightId:'1',count:'1',saleType:'2'}}};
  const sample={
    windows:[{id:'one',name:'模拟窗口',seq:1,running:true,groupId:'first',groupName:'店铺运营'},
      {id:'two',name:'模拟窗口',seq:2,running:false,groupId:'next',groupName:'选品采集'}],
    'tab-list':{activeId:'one',tabs:[{id:'one',title:config.profileName,shopCount:shops.length}]},
    'tab-meta':true,config,shops,'remote-status':config,
    'remote-pair':{...config,remote:{enabled:true,paired:true,status:'已配对'}},
    groups:[{id:'g1',name:'百货待上架',count:36},{id:'g2',name:'收纳用品',count:7}],
    'shop-settings':true,
    freight:{defaultId:'1',items:[{id:'1',name:'全国包邮'}]},
    'store-tasks':[],
    'store-start':{tasks:[{id:'t',shopId:'1',checkOnly:true,status:'finished',counts:{success:1},createdAt:new Date().toISOString()}]},
    'store-result':{status:'finished',tasks:[{shopId:'1',title:'竹木便携餐具套装',status:'success',message:'4 个 SKU · 图片检查 21/21 · 压缩 1 张'}]}
  };
  for(const action of Object.keys(sample))ipcMain.handle('publisher:'+action,async(_e,args)=>{
    demo.push(action);
    if(action==='shops'&&demo.filter(name=>name==='shops').length===1)return {ok:false,error:'登录验证未完成'};
    if(action==='remote-pair'){
      assert.equal(args.windowBinding.profileId,'one');
      assert.equal(args.pairCode,'synthetic');
    }
    if(action==='store-start'){
      assert.equal(args.publish,undefined);
      assert.equal(args.targets.length,1);
      assert.equal(args.targets[0].groupId,'g1');assert.equal(args.targets[0].freightId,'1');
    }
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
  await wait('$("toast-container").textContent.includes("登录验证未完成")');
  const observe=sessionStatus=>wc.webContents.send('publisher:tabs',{activeId:'one',tabs:[
    {...sample['tab-list'].tabs[0],sessionStatus},{id:'two',title:'2 号 · 模拟窗口',sessionStatus:'valid'}]});
  observe('needs_verification');
  await wait('document.querySelector(\'[data-tab="one"]\').textContent.includes("待验证")');
  assert.ok(await js('!document.querySelector(\'[data-tab="two"]\').textContent.includes("待验证")'));
  assert.ok(await js('$("empty-state").textContent.includes("完成平台验证") && $("btn-reset-filters").hidden'));
  await capture('mac-verification');
  wc.webContents.send('publisher:login-state',{status:'登录已恢复，验证待确认'});
  await wait('$("auto-login-status").textContent.includes("验证待确认")');
  assert.equal(demo.filter(name=>name==='shops').length,1);
  observe('valid');
  wc.webContents.send('publisher:login-state',{status:'登录已恢复'});
  await wait('document.querySelectorAll("tr[data-shop]").length===5 && document.querySelector("[data-field=freightId]").value==="1"');
  assert.ok(await js('!$("account-tabs-list").textContent.includes("待验证")'));
  assert.equal(demo.filter(name=>name==='store-tasks').length,1);
  assert.ok(!demo.includes('store-start'));
  details.loginResume={simulated:true,onlyCurrentTab:true,starts:0};
  const template='document.querySelector("[data-field=freightId]")';
  const refresh='document.querySelector("[data-action=refresh-freight]")';
  const layout=async()=>{
    const metrics=await js(`Array.from(document.querySelectorAll("tr[data-shop]"),row=>{
      const label=row.cells[0].querySelector('span[title]'),badge=label.nextElementSibling;
      const control=row.querySelector('[data-field=freightId]'),button=row.querySelector('[data-action=refresh-freight]');
      return {x:badge.getBoundingClientRect().left,gap:badge.getBoundingClientRect().left-label.getBoundingClientRect().right,
        idle:badge.textContent==='未开始',duplicate:row.textContent.includes('等待启动'),width:control.offsetWidth,
        adjacent:control.getBoundingClientRect().right<=button.getBoundingClientRect().left,
        icon:!!button.querySelector('svg'),clipped:label.offsetWidth<label.scrollWidth};
    })`);
    assert.equal(metrics.length,5);
    assert.ok(metrics.every(m=>m.x===metrics[0].x&&m.gap>=10&&!m.duplicate&&m.adjacent&&m.icon&&m.width>=74),JSON.stringify(metrics));
    return {width:await js('innerWidth'),badgeLeft:metrics[0].x,idle:metrics.filter(m=>m.idle).length,templateWidth:metrics[0].width};
  };
  await js('document.fonts.ready.then(()=>true)');
  details.layout=[await layout()];
  assert.equal(details.layout[0].idle,5);
  sample.freight={defaultId:'2',items:[{id:'1',name:'全国包邮'},{id:'2',name:'新增的运费模板，偏远地区按件数计算运费'}]};
  await js(refresh+'.click()');
  await wait(template+'.options.length===3 && !'+refresh+'.disabled');
  assert.equal(await js(template+'.value'),'1');
  assert.equal(demo.filter(name=>name==='freight').length,2);
  assert.equal(demo.filter(name=>name==='shops').length,2);
  assert.deepEqual(await layout(),details.layout[0]);
  await capture('mac-freight');
  await js('$("btn-open-settings").click()');
  await wait('$("bit-profile").options.length===3');
  await js('$("bit-group").value="id:first";$("bit-group").dispatchEvent(new Event("change"))');
  assert.equal(await js('$("bit-profile").options.length'),2);
  await js('$("auto-login-user").closest("details").open=true');
  assert.ok(await js('["auto-login-user","auto-login-password","cloud-token","bit-port"].every(id=>$(id).offsetWidth>0)'));
  await capture('mac-settings');
  await js('$("remote-code").closest("details").open=true');
  assert.ok(await js('publisher.mac&&!publisher.checkOnly&&$("remote-code").offsetWidth>0'));
  await js('$("remote-code").value="synthetic"; $("remote-pair").click()');
  await wait('$("remote-pair-fields").hidden&&!$("remote-toggle").hidden&&$("remote-code").value===""');
  assert.equal(demo.filter(action=>action==='remote-pair').length,1);
  await js('$("btn-close-settings").click()');
  await js('document.querySelector("[data-action=start]").click()');
  await wait('document.querySelector("[data-action=result]")?.disabled===false');
  assert.ok(await js('document.querySelector("[data-shop]").textContent.includes("已预检") && document.querySelector("[data-progress-text]").textContent==="1/1"'));
  await js('document.querySelector("[data-action=result]").click()');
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

  for(const [width,height] of [[1176,788],[920,640]]){
    wc.setContentSize(width,height);await pause(240);
    details.layout.push(await layout());
    if(width===1176)assert.equal(details.layout.at(-1).badgeLeft,details.layout[0].badgeLeft);
    assert.ok(await js('document.documentElement.scrollWidth<=innerWidth && document.querySelector("[data-field=groupId]").offsetWidth>60'));
    assert.ok(await js('!!$("btn-start-selected").getClientRects().length && $("btn-publish-selected").offsetWidth>0 && $("btn-start-selected").getBoundingClientRect().right<=innerWidth'));
  }
  await js('$("search-store-input").value="山间";$("search-store-input").dispatchEvent(new Event("input"))');
  await wait('document.querySelectorAll("tr[data-shop]").length===1');
  await js('$("btn-reset-filters").click()');
  assert.ok(await js('document.querySelector("header h1").textContent==="思余上架" && !!document.querySelector("header img").naturalWidth'));
  assert.ok(demo.includes('groups')&&demo.includes('store-start')&&demo.includes('store-result'));
  details.ui={schema:'demo',actions:demo,checked:true};
  for(const action of Object.keys(sample))ipcMain.removeHandler('publisher:'+action);
  wc.destroy();
}
async function acceptance(){
  const profiles=await bit.listWindows(),ports=await bit.ports();
  details.profileCount=profiles.length;
  if(field==='inventory')return;
  const w=profiles.find(p=>String(p.seq)===process.env.LISTING_MAC_BIT);
  if(field!=='read'||!w||!ports[w.id]||!uniquePort(ports,w.id,ports[w.id]))throw Error('窗口未打开');
  const root=path.join(os.homedir(),'Library/Application Support/cn.siyu.listing.mac/mac-v1');
  const hash=v=>createHash('sha256').update(v).digest('hex');
  const profile=hash('mac-bit-v1/'+w.id);
  const previous=key=>JSON.parse(fs.readFileSync(path.join(root,key,hash(JSON.stringify(profile))+'.json')));
  const login=previous('logins'),saved=previous('bindings');
  assert.equal(login.profile,profile);assert.equal(saved.profile,profile);
  assert.ok(saved.binding===hash(JSON.stringify(['mac-login-v1',profile,login.account])));
  const session=await VendorSession.open(ports[w.id],{existingOnly:true});
  try{
    const auth=await session.freshAuth();
    assert.ok(auth.accountKey===login.account);
    const read=async(url,options)=>{
      const op=new URL(url).pathname.split('/').at(-1);
      assert.ok(['queryUserAuthShops','queryFreightTemplateList'].includes(op));
      assert.equal(options.method||'GET','GET');
      const res=await session.fetch(url,options);
      observed.push([op,res.status]);return res;
    };
    const shops=await listShops(auth,read);
    const selected=shops.find(s=>s.enabled&&s.id===saved.shop);
    if(!selected)throw Error('原店铺不匹配');
    const freight=await listFreight(auth,selected.id,read);
    bit.resetCache();
    assert.ok(uniquePort(await bit.ports(),w.id,ports[w.id]));
    assert.ok((await session.freshAuth()).accountKey===login.account);
    // Exercise the recovery service's authenticated read against this existing
    // profile only. Do not start recovery, open tabs, or persist its session.
    const recovery=new LoginRecovery({fetchDirect:read});
    const confirmed=await recovery.readCandidate(ports[w.id],auth);
    assert.ok(confirmed?.token&&confirmed.accountKey===login.account&&confirmed.token===auth.token);
    bit.resetCache();
    assert.ok(uniquePort(await bit.ports(),w.id,ports[w.id]));
    details.confirmedExistingSession=true;
    details.match=true;details.profile=w.seq;details.enabled=shops.filter(s=>s.enabled).length;
    details.freight=freight.items.length;
  }finally{session.close();}
}
app.on('window-all-closed',()=>{});
app.whenReady().then(async()=>{
  if(field==='offline'){await exercise();await render();}
  else await acceptance();
}).then(()=>finish(0),error=>{
  const m=String(error.message);
  if(field==='offline')details.testFailure=String(error.stack).slice(0,380);
  details.failure=/^[\u4e00-\u9fff]/.test(m)&&!/(https?:|cookie|token|[a-zA-Z0-9_-]{26})/i.test(m)?m.slice(0,140):error.name;
  details.frame=String(error.stack).split('\n').filter(s=>s.includes('accept.cjs:')).slice(0,2).map(s=>s.match(/\d+:\d+/)?.[0]);
  finish(1);
});
function finish(code){
  details.exit=code;
  fs.writeFileSync(path.join(dir,field+'.json'),JSON.stringify(details,null,2),{mode:0o600});
  console.log('SIYU_MAC_RESULT '+JSON.stringify(details));app.exit(code);
}
