const $=id=>document.getElementById(id);
const C=window.ListingComponents;
const state={config:{},shops:new Map(),groups:[],filter:'all',search:'',tabs:{tabs:[],activeId:''},
  saves:Promise.resolve(),drawerShop:'',drawerRows:[],drawerTimer:null,freightRequests:new Map(),startingShops:new Set(),metaKey:''};
const call=async(fn,input)=>{const result=await fn(input);if(!result?.ok)throw new Error(result?.error||'操作失败');return result.data;};
// Each view owns a generation. Even a switch back to the same profile cancels the old work.
let generation=0,vendorRead;
const binding=()=>({profileId:state.config.profileId||'',accountVersion:state.config.accountVersion||'',cloudBase:state.config.cloudBase||''});
function checkCurrent(expected){
  if(expected!==generation||vendorRead)throw new Error('连接已更新，请在当前窗口重新操作');
}
function persist(method,input){
  const expected=generation,windowBinding=binding();
  const run=state.saves.then(()=>{checkCurrent(expected);return call(method,{...input,windowBinding});});
  state.saves=run.catch(()=>{});return run;
}
const active=store=>!!store.task&&C.active.has(store.task.status);
const selected=()=>[...state.shops.values()].filter(store=>store.checked&&store.enabled&&!active(store));
const icons=()=>window.renderIcons();

function toast(message,type='info'){
  const node=document.createElement('div');node.className='pointer-events-auto flex items-center gap-2.5 px-4 py-2.5 rounded-xl bg-slate-900 text-white text-xs font-medium shadow-lg border border-slate-700/80';
  const mark=document.createElement('span');mark.className=type==='error'?'text-amber-400':'text-blue-300';mark.textContent=type==='error'?'!':'●';
  const text=document.createElement('span');text.textContent=String(message);node.append(mark,text);$('toast-container').append(node);
  setTimeout(()=>node.remove(),4500);
}
function handleError(error){toast(error?.message||'操作失败','error');}
function modal(id,show){const node=$(id);node.classList.toggle('hidden',!show);node.classList.toggle('flex',show);}
function showLogin(status){
  const config=state.config;
  const pending=status&&!['已启用','已停用','登录已恢复'].includes(status);
  const label=config.hasVendor?(config.profileName||'已保存'):'未连接';
  $('vendor-status').textContent=pending?label+' · '+(status.includes('登录失败')?'登录失败':'登录待确认'):label;
  $('auto-login-status').textContent=status||(config.autoLogin?.enabled?'已启用':'未启用');
}
function applyConfig(config,clearLogin=false){
  const changed=config.profileId!==state.config.profileId||config.accountVersion!==state.config.accountVersion;
  const firstRead=config.boundProfileId&&config.boundProfileId===state.config.boundProfileId&&
    !state.config.hasVendor&&config.hasVendor&&config.profileId===config.boundProfileId;
  state.config=config;
  showLogin(config.autoLogin?.status);
  if(clearLogin||changed&&!firstRead){
    $('auto-login-user').value='';$('auto-login-password').value='';$('auto-login-agreed').checked=false;
  }
  $('auto-login-user').placeholder=config.autoLogin?.configured?'账号已保存':'聚水潭账号';
  $('auto-login-password').placeholder=config.autoLogin?.configured?'密码已保存':'聚水潭密码';
  $('cloud-status').textContent=config.hasCloudToken?'已保存':'未连接';
  $('cloud-base').value=config.cloudBase||'';$('cloud-token').value='';$('cloud-token').placeholder=config.hasCloudToken?'已保存':'商品库 Token';
  $('bit-port').value=config.bitPort||'';$('bit-key').value='';$('bit-key').placeholder=config.hasBitKey?'已保存':'API 密钥（可选）';
  $('vendor-concurrency').value=config.vendorConcurrency||'';
  $('concurrency-indicator').textContent='请求并发: '+(config.vendorConcurrency||'—');
  $('feishu-webhook').value='';$('feishu-webhook').placeholder=config.feishu?.configured?'已保存':'飞书机器人 Webhook';
  $('feishu-secret').value='';$('feishu-secret').placeholder=config.feishu?.hasSigningSecret?'已保存':'签名密钥（可选）';
  $('feishu-status').textContent=config.feishu?.enabled?'已启用':'未启用';
  $('remote-status').textContent=config.awaitingActivation?'旧结果已保留，等待启用':config.remote?.status||'等待自动接入';
  $('remote-toggle').hidden=config.awaitingActivation?!config.hasVendor:!config.remote?.paired;
  $('remote-toggle').textContent=config.awaitingActivation?'只启用新任务':config.remote?.enabled?'停用':'启用';
  if(config.awaitingActivation)$('remote-status').closest('details').open=true;
  const connected=!!(config.hasVendor&&config.hasCloudToken);
  $('settings-ping').classList.toggle('hidden',!connected);
  $('settings-dot').classList.toggle('bg-emerald-500',connected);$('settings-dot').classList.toggle('bg-slate-400',!connected);
  const bound=config.boundProfileId;
  $('bit-profile').disabled=!!bound;
  $('refresh-profiles').hidden=!!bound;
  if(bound)$('bit-profile').innerHTML=C.option(bound,config.profileName||'当前比特窗口',bound);
}
const profileRequests=new WeakMap();
async function profiles(select){
  if(select.disabled)return;
  const request=call(publisher.windows);
  profileRequests.set(select,request);
  const list=await request;
  if(select.disabled||profileRequests.get(select)!==request)return;
  const primary=select.id==='bit-profile';
  const current=select.value||(primary?state.config.profileId:'');
  const saved=primary&&state.config.profileId&&!list.some(w=>w.id===state.config.profileId)
    ?C.option(state.config.profileId,state.config.profileName||'当前比特窗口',current):'';
  select.innerHTML=C.option('','选择比特窗口','')+saved+list.map(w=>C.option(w.id,(w.seq!=null?w.seq+' 号':'比特窗口')+(w.name?' · '+w.name:'')+(w.running?'（已打开）':''),current)).join('');
}
function mergeShops(items,config=state.config){
  const old=state.shops,next=new Map(),chosen=new Set(config.shopIds||[]);
  for(const row of items){
    const id=String(row.id),prior=old.get(id),saved=config.shopSettings?.[id]||{};
    next.set(id,{id,name:String(row.name||id),enabled:!!row.enabled,checked:prior?.checked??chosen.has(id),
      settings:prior?.settings||{groupId:'',freightId:config.freightByShop?.[id]||'',count:'',saleType:'',...saved},
      freight:prior?.freight,task:prior?.task,progress:prior?.progress});
  }
  for(const [id,prior] of old)if(!next.has(id)&&active(prior))next.set(id,{...prior,enabled:false});
  state.shops=next;renderAll();
}
let refreshingShops;
async function refreshShopsInBackground(){
  if(refreshingShops===generation||vendorRead||!state.config.hasVendor||state.config.awaitingActivation)return;
  const expected=refreshingShops=generation;
  try{
    const rows=await call(publisher.shops,{force:true}),ids=new Set(rows.map(row=>String(row.id)));
    if(expected!==generation)return;
    const changed=rows.some(row=>{const prior=state.shops.get(String(row.id));
      return !prior||prior.name!==String(row.name||row.id)||prior.enabled!==!!row.enabled;})||
      [...state.shops].some(([id,shop])=>!ids.has(id)&&!active(shop));
    if(changed)mergeShops(rows);
  }catch{}finally{if(refreshingShops===expected)refreshingShops=undefined;}
}
async function loadShops(force=false){
  const expected=generation;
  const [shops,config]=await Promise.all([call(publisher.shops,{force}),call(publisher.config)]);
  if(expected!==generation||vendorRead||config.profileId!==state.config.profileId||config.accountVersion!==state.config.accountVersion)return;
  applyConfig(config);mergeShops(shops,config);
}
let groupRead=0;
async function loadGroups(){
  const id=++groupRead,groups=await call(publisher.groups);
  if(groupRead===id){state.groups=groups;renderAll();}
}
async function loadFreight(shop){
  if(shop.freight)return shop.freight;
  if(state.freightRequests.has(shop.id))return state.freightRequests.get(shop.id);
  const expected=generation;
  const request=(async()=>{
    const result=await call(publisher.freight,{shopId:shop.id});
    checkCurrent(expected);
    const current=state.shops.get(shop.id);
    if(current&&current.settings===shop.settings)current.freight=result;
    shop.freight=result;
    const valid=result.items.some(item=>String(item.id)===String(shop.settings.freightId));
    if(!valid)shop.settings.freightId=result.defaultId&&result.items.some(item=>String(item.id)===String(result.defaultId))?String(result.defaultId):'';
    return result;
  })().finally(()=>{if(state.freightRequests.get(shop.id)===request)state.freightRequests.delete(shop.id);});
  state.freightRequests.set(shop.id,request);return request;
}
async function loadTaskState(){
  if(!state.config.hasVendor||state.config.awaitingActivation)return;
  const expected=generation,jobs=await call(publisher.storeTasks);
  if(expected!==generation)return;
  for(const item of jobs.sort((a,b)=>String(a.createdAt).localeCompare(String(b.createdAt)))){
    const shop=state.shops.get(String(item.shopId));if(shop){shop.task=item;const n=item.counts||{};
      shop.progress={completed:['success','failed','uncertain','deferred'].reduce((sum,key)=>sum+(Number(n[key])||0),0),
        total:Object.values(n).reduce((sum,value)=>sum+(Number(value)||0),0),...n};}
  }
  await Promise.allSettled([...state.shops.values()].filter(shop=>shop.task).map(async shop=>{
    const taskId=shop.task.id,job=await call(publisher.storeResult,{taskId});
    if(expected!==generation||shop.task?.id!==taskId)return;
    const rows=(job.tasks||[]).filter(row=>String(row.shopId)===shop.id);
    if(rows.length)shop.progress={total:rows.length,completed:rows.filter(row=>['success','failed','uncertain','deferred'].includes(row.status)).length};
  }));
  renderAll();
}
async function connectVendor(profileId){
  if(vendorRead){
    if(vendorRead.profileId!==profileId)throw new Error('正在读取聚水潭登录，请稍后');
    return vendorRead.promise;
  }
  generation++;
  state.freightRequests.clear();
  $('batch-fill-popover').classList.add('hidden');
  if(state.drawerShop)closeDrawer();
  const promise=call(publisher.vendorConnect,{profileId}).then(async result=>{
    state.shops.clear();state.startingShops=new Set();state.drawerRows=[];
    $('allow-repeat').checked=false;
    applyConfig(result.config);mergeShops(result.shops,result.config);await loadTaskState();
  });
  vendorRead={profileId,promise};
  try{await promise;}finally{vendorRead=null;}
}
async function saveAutoLogin(disable=false){
  const bound=state.config.boundProfileId;
  const profileId=bound||(profileRequests.has($('bit-profile'))?$('bit-profile').value:state.config.profileId);
  if(!bound&&profileId!==state.config.profileId)throw new Error('请先读取所选窗口的登录');
  $('save-auto-login').disabled=$('disable-auto-login').disabled=true;
  try{
    if(!disable&&bound&&!state.config.hasVendor)await connectVendor(bound);
    if(profileId!==state.config.profileId||!state.config.hasVendor)throw new Error('请先连接当前比特窗口的聚水潭账号');
    const action=disable?{disable:true}:{username:$('auto-login-user').value,password:$('auto-login-password').value,
      agreed:$('auto-login-agreed').checked};
    const expected=generation;
    checkCurrent(expected);
    const config=await call(publisher.autoLogin,{...action,profileId,accountVersion:state.config.accountVersion});
    if(expected!==generation)return;
    applyConfig(config,true);
    toast(disable?'自动登录已停用':'自动登录已启用');
  }finally{$('save-auto-login').disabled=$('disable-auto-login').disabled=false;}
}
function saveSelection(){return persist(publisher.select,{shopIds:[...state.shops.values()].filter(s=>s.checked).map(s=>s.id),groupId:''});}
function saveShop(shop){return persist(publisher.shopSettings,{shopId:shop.id,...shop.settings});}

function renderTabs(){
  $('account-tabs-list').innerHTML=state.tabs.tabs.map(tab=>C.tab(tab,tab.id===state.tabs.activeId)).join('')+
    `<button type="button" data-action="add-tab" title="添加比特窗口" class="w-7 h-7 mb-1 rounded-lg bg-blue-50/90 hover:bg-blue-100 text-blue-600 border border-blue-200/60 flex items-center justify-center transition-colors cursor-pointer"><i data-lucide="plus" class="w-4 h-4"></i></button>`;
  const empty=state.tabs.tabs.length===0;
  $('workspace-main').classList.toggle('hidden',empty);
  $('empty-account-workspace').classList.toggle('hidden',!empty);
  $('empty-account-workspace').classList.toggle('flex',empty);
}
function isFiltered(store){
  if(!store.name.toLowerCase().includes(state.search.trim().toLowerCase()))return false;
  if(state.filter==='running')return active(store);
  if(state.filter==='completed')return !!store.task&&!active(store);
  if(state.filter==='idle')return !store.task;
  return true;
}
function renderFilters(){
  const all=[...state.shops.values()],choices=[['all','全部',all.length],['running','进行中',all.filter(active).length],
    ['completed','已完成',all.filter(s=>s.task&&!active(s)).length],['idle','未开始',all.filter(s=>!s.task).length]];
  $('status-filter-pills').innerHTML=choices.map(([key,label,count])=>C.filterPill(key,label,count,state.filter===key)).join('');
}
function renderRows(){
  const list=[...state.shops.values()].filter(isFiltered);
  $('store-table-body').innerHTML=list.map((shop,index)=>C.storeRow(shop,state.groups,index)).join('');
  $('empty-state').classList.toggle('hidden',list.length>0);
  $('empty-state').querySelector('p').textContent=state.shops.size?'未找到匹配的店铺任务':'请先连接聚水潭';
}
function renderSummary(){
  const visible=[...state.shops.values()].filter(isFiltered).filter(s=>s.enabled&&!active(s)),number=visible.filter(s=>s.checked).length;
  $('checkbox-select-all').checked=visible.length>0&&number===visible.length;$('checkbox-select-all').indeterminate=number>0&&number<visible.length;
  const count=selected().length;$('btn-start-selected').disabled=count===0;
  $('start-selected-label').textContent=`开始选中 (${count})`;$('batch-target-count').textContent=`已选 ${count} 家`;
  const all=[...state.shops.values()],total=all.reduce((n,s)=>n+(Number(s.progress?.total)||0),0),done=all.reduce((n,s)=>n+(Number(s.progress?.completed)||0),0);
  $('footer-summary').innerHTML=`<span>总进度: <strong class="text-slate-900">${done} / ${total}</strong> 件</span><span class="text-slate-300">·</span><span class="text-blue-600">${all.filter(active).length} 个运行中</span><span class="text-slate-300">·</span><span class="text-emerald-600">${all.filter(s=>s.task?.status==='finished').length} 个已完成</span>`;
  const meta={shopCount:all.length,runningCount:all.filter(active).length},key=JSON.stringify(meta);
  if(key!==state.metaKey){state.metaKey=key;void call(publisher.tabMeta,meta).catch(()=>{state.metaKey='';});}
}
function renderAll(){renderTabs();renderFilters();renderRows();renderSummary();icons();}
function updateProgressRow(shop){
  const row=document.querySelector(`tr[data-shop="${CSS.escape(shop.id)}"]`),bar=row?.querySelector('[data-progress-bar]'),label=row?.querySelector('[data-progress-text]');
  if(!bar||!label){renderAll();return;}
  const done=Number(shop.progress?.completed)||0,total=Number(shop.progress?.total)||0,pct=total?Math.max(0,Math.min(100,Math.round(done*100/total))):0;
  for(const name of [...bar.classList])if(/^progress-\d+$/.test(name))bar.classList.remove(name);
  bar.classList.add('progress-'+pct);label.textContent=done+'/'+total;renderSummary();
}
async function startStores(stores){
  if(!stores.length)throw new Error('请选择店铺');
  if(!state.config.hasVendor||!state.config.hasCloudToken){modal('settings-modal',true);throw new Error('请先连接聚水潭和商品库');}
  if(stores.some(shop=>state.startingShops.has(shop.id)))throw new Error('店铺任务正在启动');
  const expected=generation,starting=state.startingShops,windowBinding=binding();
  checkCurrent(expected);
  for(const shop of stores)starting.add(shop.id);
  try{
  await state.saves;
  checkCurrent(expected);
  const needsFreight=stores.filter(shop=>!shop.freight),loaded=await Promise.allSettled(needsFreight.map(loadFreight));
  checkCurrent(expected);
  const failure=loaded.findIndex(value=>value.status==='rejected');
  if(failure>=0)throw new Error(needsFreight[failure].name+'：'+(loaded[failure].reason?.message||'运费模板读取失败'));
  for(const shop of stores){
    if(!shop.settings.groupId)throw new Error(shop.name+'：请选择商品库分组');
    if(!shop.settings.freightId)throw new Error(shop.name+'：请选择运费模板');
    if(!['0','1','2'].includes(String(shop.settings.saleType)))throw new Error(shop.name+'：请选择上架方式');
    if(shop.settings.count&&(!/^\d+$/.test(shop.settings.count)||Number(shop.settings.count)<1))throw new Error(shop.name+'：上架数量无效');
    await saveShop(shop);
    checkCurrent(expected);
  }
  const result=await call(publisher.storeStart,{windowBinding,targets:stores.map(shop=>({shopId:shop.id,shopName:shop.name,...shop.settings})),allowRepeat:$('allow-repeat').checked});
  if(expected!==generation)return;
  for(const task of result.tasks||[]){const shop=state.shops.get(String(task.shopId));if(shop&&(!shop.task||shop.task.id===task.id||!active(shop)))shop.task=task;}
  for(const failure of result.rejected||[])toast((state.shops.get(String(failure.shopId))?.name||'店铺')+'：'+failure.error,'error');
  $('allow-repeat').checked=false;renderAll();
  }finally{for(const shop of stores)starting.delete(shop.id);}
}

function openDrawer(store){
  state.drawerShop=store.id;$('drawer-store-avatar').textContent=store.name.charAt(0).toUpperCase();$('drawer-store-name').textContent=store.name;
  $('drawer-status-badge').innerHTML=C.badge(store.task?.status);$('drawer-store-meta').textContent=(state.groups.find(g=>g.id===store.settings.groupId)?.name||'')+' · '+({'0':'直接上架','1':'放入草稿箱','2':'放入仓库'})[store.settings.saleType];
  $('result-drawer-backdrop').classList.remove('hidden');requestAnimationFrame(()=>$('result-drawer-backdrop').classList.remove('opacity-0'));
  $('result-drawer').classList.remove('translate-x-full');updateDuration(store);
  clearInterval(state.drawerTimer);state.drawerTimer=setInterval(()=>updateDuration(store),1000);
  void refreshDrawer(store).catch(handleError);
}
function closeDrawer(){state.drawerShop='';clearInterval(state.drawerTimer);state.drawerTimer=null;$('result-drawer').classList.add('translate-x-full');$('result-drawer-backdrop').classList.add('opacity-0');setTimeout(()=>$('result-drawer-backdrop').classList.add('hidden'),200);}
function updateDuration(store){
  const started=Date.parse(store.task?.createdAt),finished=Date.parse(store.task?.finishedAt);
  if(!Number.isFinite(started)){$('drawer-stat-duration').textContent='--:--';return;}
  const seconds=Math.max(0,Math.floor(((Number.isFinite(finished)?finished:Date.now())-started)/1000));
  const hours=Math.floor(seconds/3600),minutes=Math.floor(seconds%3600/60),tail=String(seconds%60).padStart(2,'0');
  $('drawer-stat-duration').textContent=(hours?String(hours).padStart(2,'0')+':':'')+String(minutes).padStart(2,'0')+':'+tail;
}
async function refreshDrawer(store){
  if(!store.task)return;
  const expected=generation,taskId=store.task.id,job=await call(publisher.storeResult,{taskId});
  if(expected!==generation||state.drawerShop!==store.id||state.shops.get(store.id)?.task?.id!==taskId)return;
  const rows=Array.isArray(job.tasks)?job.tasks.filter(row=>String(row.shopId)===store.id):[];
  const review=row=>row.status==='uncertain'||row.status==='deferred';
  rows.sort((a,b)=>Number(review(b))-Number(review(a)));state.drawerRows=rows;
  const count=status=>rows.filter(row=>row.status===status).length;
  $('drawer-stat-success').textContent=count('success');$('drawer-stat-failed').textContent=count('failed')+count('uncertain')+count('deferred');
  updateDuration(store);
  const done=rows.filter(row=>['success','failed','uncertain','deferred'].includes(row.status)).length,total=rows.length,pct=total?Math.round(done*100/total):0;
  $('drawer-progress-text').textContent=`${done} / ${total} (${pct}%)`;
  const bar=$('drawer-progress-bar');for(const name of [...bar.classList])if(/^progress-\d+$/.test(name))bar.classList.remove(name);bar.classList.add('progress-'+pct);
  const labels={success:'已提交',failed:'失败',uncertain:'待确认',deferred:'暂缓',queued:'未执行',checking:'检查中',preparing:'准备中',upserting:'写入中',submitting:'提交中',watching:'等待平台结果'};
  $('drawer-log-list').innerHTML=rows.length?rows.map(row=>`<div class="py-3 text-xs"><div class="font-medium text-slate-800">${C.esc(row.title||row.productId||'商品')}</div><div class="${review(row)?'font-medium text-amber-700':'text-slate-500'} mt-1">${C.esc(labels[row.status]||'处理中')}${row.message?'：'+C.esc(row.message):''}</div>${row.productId?`<button data-product="${C.esc(row.productId)}" class="mt-1 text-blue-600 hover:text-blue-700">打开商品库</button>`:''}</div>`).join(''):'<div class="py-6 text-xs text-slate-400">暂无处理记录</div>';
}

$('account-tabs-list').onclick=event=>{
  const close=event.target.closest('[data-action="hide-tab"]');
  if(close){void call(publisher.tabHide,{id:close.dataset.tabId}).then(result=>{if(result.running)toast('标签已关闭，任务继续运行');}).catch(handleError);return;}
  const tab=event.target.closest('[data-tab]');if(tab){void call(publisher.tabSwitch,{id:tab.dataset.tab}).catch(handleError);return;}
  if(event.target.closest('[data-action="add-tab"]')){$('new-account-profile').value='';modal('add-account-modal',true);void profiles($('new-account-profile')).catch(handleError);}
};
$('status-filter-pills').onclick=event=>{const button=event.target.closest('[data-filter]');if(button){state.filter=button.dataset.filter;renderAll();}};
$('search-store-input').oninput=event=>{state.search=event.target.value;$('btn-clear-search').classList.toggle('hidden',!state.search);renderAll();};
$('btn-clear-search').onclick=()=>{$('search-store-input').value='';state.search='';$('btn-clear-search').classList.add('hidden');renderAll();};
$('btn-reset-filters').onclick=()=>{state.filter='all';state.search='';$('search-store-input').value='';$('btn-clear-search').classList.add('hidden');renderAll();};
$('checkbox-select-all').onchange=event=>{for(const shop of state.shops.values())if(isFiltered(shop)&&shop.enabled&&!active(shop))shop.checked=event.target.checked;renderAll();void saveSelection().catch(handleError);};
$('store-table-body').addEventListener('focusin',event=>{
  if(event.target.dataset.field!=='freightId')return;
  const shop=state.shops.get(event.target.closest('[data-shop]')?.dataset.shop);
  if(shop&&!shop.freight)void loadFreight(shop).then(()=>{renderAll();}).catch(handleError);
});
$('store-table-body').onchange=event=>{
  const row=event.target.closest('[data-shop]'),shop=state.shops.get(row?.dataset.shop),field=event.target.dataset.field;if(!shop||!field)return;
  if(field==='checked'){shop.checked=event.target.checked;renderAll();void saveSelection().catch(handleError);
    if(shop.checked&&!shop.freight)void loadFreight(shop).then(renderAll).catch(handleError);return;}
  shop.settings[field]=event.target.value;void saveShop(shop).catch(handleError);
};
$('store-table-body').onclick=event=>{
  const button=event.target.closest('[data-action]'),shop=state.shops.get(button?.closest('[data-shop]')?.dataset.shop);if(!button||!shop)return;
  if(button.dataset.action==='start')void startStores([shop]).catch(handleError);
  if(button.dataset.action==='stop'&&shop.task)void call(publisher.storeStop,{taskId:shop.task.id,windowBinding:binding()}).catch(handleError);
  if(button.dataset.action==='result'&&shop.task)openDrawer(shop);
};
$('btn-start-selected').onclick=()=>void startStores(selected()).catch(handleError);
$('btn-batch-fill').onclick=async()=>{
  try{
    $('batch-group').innerHTML=C.option('','保持原分组不变','')+state.groups.map(g=>C.option(g.id,g.name,'')).join('');
    const expected=generation,stores=selected();await Promise.all(stores.map(loadFreight));
    checkCurrent(expected);
    let common=stores.length?stores[0].freight.items.map(item=>item.name):[];
    for(const shop of stores.slice(1))common=common.filter(name=>shop.freight.items.some(item=>item.name===name));
    $('batch-template').innerHTML=C.option('','保持原模板不变','')+[...new Set(common)].map(name=>C.option(name,name,'')).join('');
    $('batch-fill-popover').classList.toggle('hidden');renderAll();
  }catch(error){handleError(error);}
};
$('btn-cancel-batch').onclick=()=>$('batch-fill-popover').classList.add('hidden');
$('btn-apply-batch').onclick=async()=>{
  const expected=generation;
  try{for(const shop of selected()){
    checkCurrent(expected);
    if($('batch-group').value)shop.settings.groupId=$('batch-group').value;
    if($('batch-template').value){const matches=shop.freight.items.filter(item=>item.name===$('batch-template').value);if(matches.length!==1)throw new Error(shop.name+'的同名运费模板不唯一');shop.settings.freightId=String(matches[0].id);}
    if($('batch-qty').value)shop.settings.count=$('batch-qty').value==='__all__'?'':$('batch-qty').value;
    if($('batch-method').value!=='')shop.settings.saleType=$('batch-method').value;
    await saveShop(shop);
  }$('batch-fill-popover').classList.add('hidden');renderAll();}catch(error){handleError(error);}
};
$('btn-close-drawer').onclick=closeDrawer;$('btn-drawer-done').onclick=closeDrawer;$('result-drawer-backdrop').onclick=closeDrawer;
$('drawer-log-list').onclick=event=>{const button=event.target.closest('[data-product]');if(button)void call(publisher.openProduct,{productId:button.dataset.product}).catch(handleError);};
$('btn-copy-logs').onclick=()=>void navigator.clipboard.writeText(state.drawerRows.filter(row=>row.status!=='success').map(row=>(row.title||row.productId)+'：'+(row.message||row.status)).join('\n')).then(()=>toast('已复制异常日志')).catch(handleError);

$('btn-open-settings').onclick=()=>{modal('settings-modal',true);void profiles($('bit-profile')).catch(handleError);};
$('btn-close-settings').onclick=$('btn-save-settings').onclick=()=>modal('settings-modal',false);
$('refresh-profiles').onclick=()=>void profiles($('bit-profile')).catch(handleError);
async function saveConfig(method,input){
  const expected=generation,config=await call(method,input);
  if(expected===generation)applyConfig(config);
}
$('bit-save').onclick=()=>void saveConfig(publisher.bit,{port:$('bit-port').value,key:$('bit-key').value}).then(()=>profiles($('bit-profile'))).then(()=>toast('比特设置已保存')).catch(handleError);
$('vendor-connect').onclick=()=>void connectVendor(state.config.boundProfileId||$('bit-profile').value).then(()=>toast('聚水潭已连接')).catch(handleError);
$('save-auto-login').onclick=()=>void saveAutoLogin().catch(handleError);
$('disable-auto-login').onclick=()=>void saveAutoLogin(true).catch(handleError);
$('cloud-connect').onclick=async()=>{
  try{
    const expected=generation;
    const result=await call(publisher.cloudConnect,{base:$('cloud-base').value,token:$('cloud-token').value});
    if(expected!==generation)return;
    if(result.config.cloudBase!==state.config.cloudBase){
      generation++;state.freightRequests.clear();$('allow-repeat').checked=false;
      $('batch-fill-popover').classList.add('hidden');
      if(state.drawerShop)closeDrawer();
      for(const shop of state.shops.values())shop.settings.groupId='';
    }
    groupRead++;applyConfig(result.config);state.groups=result.groups;renderAll();toast('商品库已连接');
  }catch(error){handleError(error);}
};
$('save-concurrency').onclick=()=>void saveConfig(publisher.vendorConcurrency,{value:Number($('vendor-concurrency').value)}).then(()=>toast('并发设置已保存')).catch(handleError);
$('save-feishu').onclick=()=>void saveConfig(publisher.feishu,{webhook:$('feishu-webhook').value,signingSecret:$('feishu-secret').value}).then(()=>toast('飞书通知已保存')).catch(handleError);
$('disable-feishu').onclick=()=>void saveConfig(publisher.feishu,{disable:true}).then(()=>toast('飞书通知已停用')).catch(handleError);
$('remote-toggle').onclick=async()=>{
  try{
    const {awaitingActivation,profileId,accountVersion,remote}=state.config;
    if(awaitingActivation){
      applyConfig(await call(publisher.enableNew,{profileId,accountVersion}));
      toast('当前窗口仅接新任务');
      await loadConnections();
    }else{
      await saveConfig(publisher.remoteEnable,{enabled:!remote?.enabled,windowBinding:binding()});
      toast('远程调用设置已更新');
    }
  }catch(error){handleError(error);}
};
$('btn-close-add-account').onclick=$('btn-cancel-add-account').onclick=()=>modal('add-account-modal',false);
$('refresh-add-profiles').onclick=()=>void profiles($('new-account-profile')).catch(handleError);
$('btn-confirm-add-account').onclick=async function(){
  if(this.disabled)return;
  this.disabled=true;
  try{await call(publisher.openProfile,{profileId:$('new-account-profile').value});modal('add-account-modal',false);}
  catch(error){handleError(error);}finally{this.disabled=false;}
};
for(const [id,action] of [['btn-minimize','minimize'],['btn-toggle-maximize','maximize'],['btn-close-window','close']])$(id).onclick=()=>void call(publisher.windowControl,{action}).catch(handleError);

publisher.onTabs(snapshot=>{state.tabs=snapshot;renderTabs();icons();});
publisher.onStoreTask(event=>{
  const shop=state.shops.get(String(event.shopId));if(!shop)return;
  if(shop.task&&shop.task.id!==event.id&&active(shop))return;
  shop.task={...(shop.task?.id===event.id?shop.task:{}),...event};renderAll();
});
publisher.onStoreProgress(event=>{
  const shop=state.shops.get(String(event.shopId));if(!shop||shop.task?.id!==event.taskId)return;
  if(shop.task.source==='remote'&&shop.task.status==='starting'){shop.task.status='running';renderAll();}
  shop.progress=event;updateProgressRow(shop);
});
publisher.onStoreFinished(event=>{
  const shop=state.shops.get(String(event.shopId));if(!shop||shop.task?.id!==event.taskId)return;
  if(state.drawerShop===shop.id)void refreshDrawer(shop).catch(handleError);
});
publisher.onVerification(event=>{if(event.state==='resolved')toast('验证完成，继续处理');else if(event.state==='cooldown')toast('聚水潭限频，等待后继续');else if(['waiting','automatic'].includes(event.state))toast('聚水潭安全验证处理中');});
publisher.onLoginState(event=>{if(typeof event?.status==='string')showLogin(event.status);});
publisher.onFeedback(event=>{if(event.attention)toast(event.message||'结果回写需处理','error');});
publisher.onRemoteState(event=>{if(event?.installationStatus!==undefined)$('remote-status').textContent=event.installationStatus;
  if(event?.error)toast(event.error,'error');});
setInterval(()=>{void refreshShopsInBackground();},60000);

async function loadConnections(){
    const jobs=[];
    if(state.config.hasCloudToken)jobs.push(loadGroups());
    if(state.config.hasVendor)jobs.push(loadShops().then(loadTaskState));
    else if(state.config.boundProfileId)jobs.push(connectVendor(state.config.boundProfileId));
    else jobs.push(profiles($('bit-profile')));
    const results=await Promise.allSettled(jobs);for(const result of results)if(result.status==='rejected')handleError(result.reason);
    const saved=[...state.shops.values()].filter(shop=>shop.checked&&shop.enabled&&!active(shop));
    await Promise.allSettled(saved.map(loadFreight));renderAll();
}
(async()=>{
  try{
    state.tabs=await call(publisher.tabList);applyConfig(await call(publisher.config));renderAll();
    if(!state.config.awaitingActivation)await loadConnections();
  }catch(error){handleError(error);}
})();
