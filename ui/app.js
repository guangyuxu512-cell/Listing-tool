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
// Capabilities are supplied by the preload. Both modes share one view and one generation.
const preview=publisher.checkOnly===true;
const mac=publisher.mac===true||preview;
const macPublish=mac&&!preview;
if(mac)document.documentElement.classList.add('preflight');
if(preview){
  for(const el of document.querySelectorAll('[data-preview-label]'))el.textContent=el.dataset.previewLabel;
}
$('btn-publish-selected').hidden=!macPublish;
const revision=()=>generation;
const drawer=window.createResultDrawer({$,C,state,preview,revision,call,handleError,toast});
const actions=window.bindPublishing({$,C,state,macPublish,applyTask,revision,checkCurrent,call,binding,persist,
  renderAll,modal,handleError,toast,active,selected,isFiltered});

function showLogin(status){
  const config=state.config;
  const issue=/密码错误|账号不存在|账号已锁定|登录失败|等待聚水潭登录验证|验证未完成|需要处理/.test(status||'')?status:'';
  const warning=[config.accountWarning,issue].filter(Boolean).join(' ');
  $('login-warning').hidden=!warning;
  $('login-warning').textContent=warning;
  const buttonLabel=$('connection-label');
  buttonLabel.textContent=warning?'连接设置 · '+(/重复登录/.test(warning)?'账号重复':/密码错误/.test(warning)?'账号或密码错误':'需核对'):'连接设置';
  buttonLabel.classList.toggle('text-red-600',!!warning);
  $('settings-ping').classList.toggle('hidden',!!warning||!config.hasVendor||!config.hasCloudToken);
  $('settings-dot').classList.toggle('bg-red-500',!!warning);
  $('settings-dot').classList.toggle('bg-emerald-500',!warning&&!!config.hasVendor&&!!config.hasCloudToken);
  $('settings-dot').classList.toggle('bg-slate-400',!warning&&!(config.hasVendor&&config.hasCloudToken));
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
  $('auto-login-user').placeholder=config.autoLogin?.configured?'账号已保存':'平台账号';
  $('auto-login-password').placeholder=config.autoLogin?.configured?'密码已保存':'平台密码';
  $('cloud-status').textContent=config.hasCloudToken?'已保存':'未连接';
  $('cloud-base').value=config.cloudBase||'';$('cloud-token').value='';$('cloud-token').placeholder=config.hasCloudToken?'已保存':'商品库 Token';
  $('bit-port').value=config.bitPort||'';$('bit-key').value='';$('bit-key').placeholder=config.hasBitKey?'已保存':'API 密钥（可选）';
  $('vendor-concurrency').value=config.vendorConcurrency||'';
  $('concurrency-indicator').textContent='请求并发: '+(config.vendorConcurrency||'—');
  $('feishu-webhook').value='';$('feishu-webhook').placeholder=config.feishu?.configured?'已保存':'飞书机器人 Webhook';
  $('feishu-secret').value='';$('feishu-secret').placeholder=config.feishu?.hasSigningSecret?'已保存':'签名密钥（可选）';
  $('feishu-status').textContent=config.feishu?.enabled?'已启用':'未启用';
  showRemote(config,changed);
  const bound=config.boundProfileId;
  $('bit-profile').disabled=!!bound;
  $('bit-group-field').hidden=!!bound;
  $('refresh-profiles').hidden=!!bound;
  if(bound)$('bit-profile').innerHTML=C.option(bound,config.profileName||'当前比特窗口',bound);
}
function showRemote(config,changed=false){
  const connected=!!(config.hasVendor&&config.hasCloudToken);
  const firstPair=macPublish&&!config.remote?.paired;
  $('remote-pair-fields').hidden=!firstPair;
  $('remote-pair').disabled=!connected;
  if(!firstPair||changed)$('remote-code').value='';
  $('remote-status').textContent=preview?'仅本机预检，未加载上架组件':
    config.remote?.mismatch?'账号不同，原接单权限保留，当前未上报':
    firstPair?!connected?'请先连接聚水潭和商品库':'等待配对或自动接入':
    config.awaitingRemote?'AI 接单未启用':config.remote?.status||'等待自动接入';
  $('remote-toggle').hidden=preview||(config.awaitingRemote?!config.hasVendor:!config.remote?.paired);
  $('remote-toggle').textContent=config.awaitingRemote?'启用 AI 接单':config.remote?.enabled?'停用':'启用';
}
const profileRequests=new WeakMap();
const primaryPicker=C.profilePicker($('bit-group'),$('bit-profile'));
const addPicker=C.profilePicker($('new-account-group'),$('new-account-profile'));
async function profiles(select){
  if(select.disabled)return;
  const request=call(publisher.windows);
  profileRequests.set(select,request);
  const list=await request;
  if(select.disabled||profileRequests.get(select)!==request)return;
  const primary=select.id==='bit-profile';
  const prior=primary&&state.config.profileId?{id:state.config.profileId,name:state.config.profileName}:null;
  (primary?primaryPicker:addPicker).update(list,prior);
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
let refreshingShops,missingShops;
async function refreshShopsInBackground(){
  if(refreshingShops===generation||vendorRead||!state.config.hasVendor)return;
  const expected=refreshingShops=generation;
  try{
    const rows=await call(publisher.shops,{force:true}),ids=new Set(rows.map(row=>String(row.id)));
    if(expected!==generation)return;
    const changed=rows.some(row=>{const prior=state.shops.get(String(row.id));
      return !prior||prior.name!==String(row.name||row.id)||prior.enabled!==!!row.enabled;})||
      [...state.shops].some(([id,shop])=>!ids.has(id)&&!active(shop));
    if(changed)mergeShops(rows);
    if(missingShops===expected){
      missingShops=undefined;
      await loadTaskState();
      if(expected===generation)await loadSavedFreight();
    }
  }catch{}finally{if(refreshingShops===expected)refreshingShops=undefined;}
}
async function loadShops(force=false){
  const expected=generation;
  // A Mac shop read doesn't change settings. Reapplying a snapshot from the
  // start of the read could overwrite a newer login event.
  const [shops,config]=await Promise.all([call(publisher.shops,{force}),mac?null:call(publisher.config)]).catch(error=>{
    if(mac&&expected===generation){missingShops=expected;renderEmptyState();}
    throw error;
  });
  if(expected!==generation||vendorRead)return;
  if(config){
    if(config.profileId!==state.config.profileId||config.accountVersion!==state.config.accountVersion)return;
    applyConfig(config);
  }
  mergeShops(shops);
}
let groupRead=0;
async function loadGroups(){
  const id=++groupRead,groups=await call(publisher.groups);
  if(groupRead===id){state.groups=groups;renderAll();}
}
function applyTask(shop,task){
  if(shop.task?.id!==task.id)shop.progress=null;
  shop.task=task;
  if(task.counts){
    const n=task.counts;
    shop.progress={completed:['success','failed','uncertain','deferred'].reduce((sum,key)=>sum+(Number(n[key])||0),0),
      total:Object.values(n).reduce((sum,value)=>sum+(Number(value)||0),0),...n};
  }
}
async function loadTaskState(){
  if(!state.config.hasVendor)return;
  const expected=generation,jobs=await call(publisher.storeTasks);
  if(expected!==generation)return;
  for(const item of jobs.sort((a,b)=>String(a.createdAt).localeCompare(String(b.createdAt)))){
    const shop=state.shops.get(String(item.shopId));if(shop)applyTask(shop,item);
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
    if(vendorRead.profileId!==profileId)throw new Error('正在读取平台登录，请稍后');
    return vendorRead.promise;
  }
  generation++;
  state.freightRequests.clear();
  $('batch-fill-popover').classList.add('hidden');
  if(state.drawerShop)drawer.close();
  const promise=call(publisher.vendorConnect,{profileId}).then(async result=>{
    state.shops.clear();state.startingShops=new Set();state.drawerRows=[];
    $('allow-repeat').checked=false;
    applyConfig(result.config);mergeShops(result.shops,result.config);
    await loadTaskState();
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
    if(profileId!==state.config.profileId||!state.config.hasVendor)throw new Error('请先连接当前比特窗口的平台账号');
    const action=disable?{disable:true}:{username:$('auto-login-user').value,password:$('auto-login-password').value,
      agreed:$('auto-login-agreed').checked};
    const expected=generation;
    checkCurrent(expected);
    const config=await call(publisher.autoLogin,{...action,profileId,accountVersion:state.config.accountVersion});
    if(expected!==generation)return;
    applyConfig(config,true);
    toast(disable?'自动登录已停用':config.accountWarning||'自动登录已启用');
  }finally{$('save-auto-login').disabled=$('disable-auto-login').disabled=false;}
}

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
  $('store-table-body').innerHTML=list.map((shop,index)=>C.storeRow(shop,state.groups,index,mac,state.freightRequests.has(shop.id))).join('');
  $('empty-state').classList.toggle('hidden',list.length>0);
  renderEmptyState();
}
function renderEmptyState(){
  const [title,help]=$('empty-state').querySelectorAll('p');
  const filtered=state.shops.size>0;
  const status=state.tabs.tabs.find(tab=>tab.id===state.tabs.activeId)?.sessionStatus;
  const prompt=mac&&!filtered&&status==='needs_verification';
  const expired=mac&&!filtered&&status==='expired';
  if(prompt){
    title.textContent='请在当前比特窗口完成平台验证';
    help.textContent='验证完成后将自动核对账号并读取店铺';
  }else if(expired){
    title.textContent='当前窗口登录已失效';
    help.textContent=state.config.autoLogin?.enabled?'请在连接设置中查看自动登录状态':'请在连接设置中读取登录或启用自动登录';
  }else{
    title.textContent=filtered?'未找到匹配的店铺任务':mac&&state.config.hasVendor?
      missingShops===generation?'店铺读取未完成，稍后自动刷新':'暂无店铺':'请先连接上架平台';
    help.textContent='尝试切换状态筛选条件或清空搜索关键词';
  }
  help.hidden=mac&&!filtered&&!prompt&&!expired;
  $('btn-reset-filters').hidden=mac&&!filtered;
}
function renderSummary(){
  const visible=[...state.shops.values()].filter(isFiltered).filter(s=>s.enabled&&!active(s)),number=visible.filter(s=>s.checked).length;
  $('checkbox-select-all').checked=visible.length>0&&number===visible.length;$('checkbox-select-all').indeterminate=number>0&&number<visible.length;
  const count=selected().length;$('btn-start-selected').disabled=count===0;
  $('btn-publish-selected').disabled=count===0;
  $('start-selected-label').textContent=`${mac?"预检":"开始"}选中 (${count})`;$('batch-target-count').textContent=`已选 ${count} 家`;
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
$('account-tabs-list').onclick=event=>{
  const close=event.target.closest('[data-action="hide-tab"]');
  if(close){void call(publisher.tabHide,{id:close.dataset.tabId}).then(result=>{if(result.running)toast('标签已关闭，任务继续运行');}).catch(handleError);return;}
  const tab=event.target.closest('[data-tab]');
  if(tab){void call(publisher.tabSwitch,{id:tab.dataset.tab}).catch(handleError);return;}
  if(event.target.closest('[data-action="add-tab"]')){$('new-account-profile').value='';modal('add-account-modal',true);void profiles($('new-account-profile')).catch(handleError);}
};
$('status-filter-pills').onclick=event=>{const button=event.target.closest('[data-filter]');if(button){state.filter=button.dataset.filter;renderAll();}};
$('search-store-input').oninput=event=>{state.search=event.target.value;$('btn-clear-search').classList.toggle('hidden',!state.search);renderAll();};
$('btn-clear-search').onclick=()=>{$('search-store-input').value='';state.search='';$('btn-clear-search').classList.add('hidden');renderAll();};
$('btn-reset-filters').onclick=()=>{state.filter='all';state.search='';$('search-store-input').value='';$('btn-clear-search').classList.add('hidden');renderAll();};
$('store-table-body').onclick=event=>{
  const button=event.target.closest('[data-action]'),shop=state.shops.get(button?.closest('[data-shop]')?.dataset.shop);if(!button||!shop)return;
  if(button.dataset.action==='result'){if(shop.task)drawer.open(shop);return;}
  void actions.act(shop,button.dataset.action).catch(handleError);
};
$('btn-open-settings').onclick=()=>{
  modal('settings-modal',true);void profiles($('bit-profile')).catch(handleError);
  if(macPublish){
    const expected=generation;
    void call(publisher.remoteStatus).then(config=>{
      if(expected===generation&&config.profileId===state.config.profileId&&config.accountVersion===state.config.accountVersion){
        state.config.remote=config.remote;state.config.accountWarning=config.accountWarning;
        state.config.autoLogin=config.autoLogin;showRemote(state.config);showLogin(config.autoLogin?.status);
      }
    }).catch(handleError);
  }
};
$('btn-close-settings').onclick=$('btn-save-settings').onclick=()=>modal('settings-modal',false);
$('refresh-profiles').onclick=()=>void profiles($('bit-profile')).catch(handleError);
const selectedProfile=()=>state.config.boundProfileId||$('bit-profile').value;
$('open-bit').hidden=!mac;
$('open-bit').onclick=async function(){
  const profileId=selectedProfile(),expected=generation;
  if(!profileId)return toast('请选择比特窗口');
  if(this.disabled||vendorRead)return;
  this.disabled=true;
  try{
    const result=await call(publisher.openBit,{profileId});
    if(expected===generation&&profileId===selectedProfile())
      toast(result.alreadyOpen?'该比特窗口已打开':'比特窗口已打开，登录后点「读取登录」');
  }catch(error){
    if(expected===generation&&profileId===selectedProfile())handleError(error);
  }finally{this.disabled=false;}
};
$('vendor-connect').onclick=()=>void connectVendor(selectedProfile()).then(()=>{toast(state.config.accountWarning||'上架平台已连接');}).catch(handleError);
$('btn-close-add-account').onclick=$('btn-cancel-add-account').onclick=()=>modal('add-account-modal',false);
$('refresh-add-profiles').onclick=()=>void profiles($('new-account-profile')).catch(handleError);
$('btn-confirm-add-account').onclick=async function(){
  if(this.disabled)return;
  this.disabled=true;
  try{
    const profileId=$('new-account-profile').value;
    await call(publisher.openProfile,{profileId});
    modal('add-account-modal',false);
  }
  catch(error){handleError(error);}finally{this.disabled=false;}
};
{
  async function saveConfig(method,input){
    const expected=generation,config=await call(method,input);
    if(expected===generation)applyConfig(config);
  }
  $('bit-save').onclick=()=>void saveConfig(publisher.bit,{port:$('bit-port').value,key:$('bit-key').value}).then(()=>profiles($('bit-profile'))).then(()=>toast('比特设置已保存')).catch(handleError);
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
        if(state.drawerShop)drawer.close();
        for(const shop of state.shops.values())shop.settings.groupId='';
      }
      groupRead++;applyConfig(result.config);state.groups=result.groups;renderAll();toast('商品库已连接');
    }catch(error){handleError(error);}
  };
  $('save-concurrency').onclick=()=>void saveConfig(publisher.vendorConcurrency,{value:Number($('vendor-concurrency').value)}).then(()=>toast('并发设置已保存')).catch(handleError);
  $('save-feishu').onclick=()=>void saveConfig(publisher.feishu,{webhook:$('feishu-webhook').value,signingSecret:$('feishu-secret').value}).then(()=>toast('飞书通知已保存')).catch(handleError);
  $('disable-feishu').onclick=()=>void saveConfig(publisher.feishu,{disable:true}).then(()=>toast('飞书通知已停用')).catch(handleError);
  $('remote-pair').onclick=async()=>{
    const button=$('remote-pair'),input=$('remote-code');
    if(button.disabled||!macPublish)return;
    const expected=generation;
    button.disabled=true;
    try{
      checkCurrent(expected);
      const config=await call(publisher.remotePair,{pairCode:input.value.trim(),windowBinding:binding()});
      checkCurrent(expected);
      applyConfig(config);
      toast('当前窗口已配对，AI 接单已启用');
    }catch(error){handleError(error);}
    finally{input.value='';button.disabled=!(state.config.hasVendor&&state.config.hasCloudToken);}
  };
  $('remote-toggle').onclick=async()=>{
    try{
      const {awaitingRemote,profileId,accountVersion,remote}=state.config;
      if(awaitingRemote){
        applyConfig(await call(publisher.enableNew,{profileId,accountVersion}));
        toast('远程调用设置已更新');
      }else{
        await saveConfig(publisher.remoteEnable,{enabled:!remote?.enabled,windowBinding:binding()});
        toast('远程调用设置已更新');
      }
    }catch(error){handleError(error);}
  };
  for(const [id,action] of [['btn-minimize','minimize'],['btn-toggle-maximize','maximize'],['btn-close-window','close']])$(id).onclick=()=>void call(publisher.windowControl,{action}).catch(handleError);

  publisher.onTabs(snapshot=>{state.tabs=snapshot;renderTabs();if(mac&&!state.shops.size)renderEmptyState();icons();});
  publisher.onStoreTask(event=>{
    const shop=state.shops.get(String(event.shopId));if(!shop)return;
    if(shop.task&&shop.task.id!==event.id&&active(shop))return;
    applyTask(shop,{...(shop.task?.id===event.id?shop.task:{}),...event});renderAll();
  });
  publisher.onStoreProgress(event=>{
    const shop=state.shops.get(String(event.shopId));if(!shop||shop.task?.id!==event.taskId)return;
    if(shop.task.source==='remote'&&shop.task.status==='starting'){shop.task.status='running';renderAll();}
    shop.progress=event;updateProgressRow(shop);
  });
  publisher.onStoreFinished(event=>{
    const shop=state.shops.get(String(event.shopId));if(!shop||shop.task?.id!==event.taskId)return;
    if(state.drawerShop===shop.id)void drawer.refresh(shop).catch(handleError);
  });
  publisher.onVerification(event=>{if(event.state==='resolved')toast('验证完成，继续处理');else if(event.state==='cooldown')toast('上架平台限频，等待后继续');else if(['waiting','automatic'].includes(event.state))toast('上架平台安全验证处理中');});
  publisher.onLoginState(event=>{
    if(typeof event?.status!=='string')return;
    showLogin(event.status);
    if(event.status==='登录已恢复'&&missingShops===generation)void refreshShopsInBackground();
  });
  publisher.onFeedback(event=>{if(event.attention)toast(event.message||'结果回写需处理','error');});
  publisher.onRemoteState(event=>{if(event?.installationStatus!==undefined)$('remote-status').textContent=event.installationStatus;
    if(event?.error)toast(event.error,'error');});
  setInterval(()=>{void refreshShopsInBackground();},60000);
}

async function loadSavedFreight(){
  await Promise.allSettled(selected().map(shop=>actions.loadFreight(shop)));renderAll();
}
async function loadConnections(){
    const jobs=[];
    if(state.config.hasCloudToken)jobs.push(loadGroups());
    if(state.config.hasVendor)jobs.push(loadShops().then(loadTaskState));
    else if(state.config.boundProfileId)jobs.push(connectVendor(state.config.boundProfileId));
    else jobs.push(profiles($('bit-profile')));
    const results=await Promise.allSettled(jobs);for(const result of results)if(result.status==='rejected')handleError(result.reason);
    await loadSavedFreight();
}
(async()=>{
  try{
    state.tabs=await call(publisher.tabList);applyConfig(await call(publisher.config));renderAll();
    await loadConnections();
  }catch(error){handleError(error);}
})();
