const $ = id => document.getElementById(id);
let config={},shops=[],groups=[],busy=false,stopRequested=false,lastResults=[],pendingSaves=Promise.resolve(),statusVersion=0;
const shopSelections=new Set(),freightLists=new Map(),shopOptions=new Map(),progress=new Map();
const progressView=createProgressView(document);

const title=(text,type='')=>{statusVersion++;$('status').textContent=text;$('status').className='status '+type;return statusVersion;};
async function call(fn,input){const result=await fn(input);if(!result?.ok)throw new Error(result?.error||'操作失败');return result.data;}
async function task(text,fn){
  const version=busy?statusVersion:title(text);
  try{const result=await fn();if(!busy&&version===statusVersion)title('已连接','good');return result;}
  catch(error){if(!busy&&version===statusVersion)title(error.message,'error');return null;}
}
function persist(fn){const result=pendingSaves.then(fn);pendingSaves=result.catch(()=>{});return result;}
function option(select,label,value){const x=document.createElement('option');x.textContent=label;x.value=value;select.append(x);}
function showCarrierStatus(state){
  $('carrierStatus').textContent=state?.preparing?'· 准备候选资料'+(state.ready?' '+state.ready+' 条':''):
    state?.error?'· 资料准备暂不可用':state?.ready?'· 候选资料 '+state.ready+' 条':'';
}
function applyConfig(c){
  config=c;$('cloudBase').value=c.cloudBase;$('bitPort').value=c.bitPort;
  $('vendorConcurrency').value=c.vendorConcurrency??4;
  $('cloudToken').value='';$('cloudToken').placeholder=c.hasCloudToken?'已保存':'商品库 Token';
  $('bitKey').value='';$('bitKey').placeholder=c.hasBitKey?'已保存':'API 密钥（可选）';
  $('vendorStatus').textContent=c.hasVendor?c.profileName+' · 已保存':'';
  showCarrierStatus(c.hasVendor?c.carrierPreparation:null);
  $('activeProfile').textContent=c.profileName||'';$('activeProfile').hidden=!c.profileName;
  $('cloudStatus').textContent=c.hasCloudToken?'已保存':'';
  $('remoteBase').value=c.remote?.base||'';$('remoteStatus').textContent=c.remote?.status||'未配对';
  $('remoteToggle').hidden=!c.remote?.paired;$('remoteToggle').textContent=c.remote?.enabled?'停用':'启用';
  $('connectionStatus').textContent=(c.hasVendor?'聚水潭已保存':'聚水潭未连接')+'　·　'+(c.hasCloudToken?'商品库已保存':'商品库未连接');
  if(c.boundProfileId){
    $('window').replaceChildren();option($('window'),c.profileName||'当前比特窗口',c.boundProfileId);
    $('window').value=c.boundProfileId;$('window').disabled=true;$('windows').hidden=true;
  }
  const feishu=c.feishu||{};
  $('feishuStatus').textContent=feishu.enabled?'已启用':'未启用';
  $('feishuWebhook').placeholder=feishu.configured?'Webhook 已保存':'飞书机器人 Webhook';
  $('feishuSecret').placeholder=feishu.hasSigningSecret?'签名密钥已保存':'签名密钥（可选）';
  if(!c.hasVendor||!c.hasCloudToken)$('settings').open=true;
}
async function loadWindows(){
  if(config.boundProfileId)return;
  const list=await call(publisher.windows);$('window').replaceChildren();option($('window'),'选择比特窗口','');
  for(const w of list)option($('window'),(w.seq!=null?w.seq+' 号':'窗口')+(w.name?' · '+w.name:'')+(w.running?'（已打开）':''),w.id);
  if(list.some(x=>x.id===config.profileId))$('window').value=config.profileId;
}
function fillShops(items,keep=[]){
  shops=items;shopSelections.clear();
  for(const shop of shops)if(!shopOptions.has(shop.id))shopOptions.set(shop.id,{groupId:'',freightId:'',count:'',
    ...(config.shopSettings?.[shop.id]||{}),freightId:config.shopSettings?.[shop.id]?.freightId||config.freightByShop?.[shop.id]||''});
  for(const id of keep)if(items.some(x=>x.id===id&&x.enabled))shopSelections.add(id);
  drawShops();
}
async function loadShops(force=false){
  try{
    const items=await call(publisher.shops,{force}),latest=await call(publisher.config);
    if(latest.accountVersion!==config.accountVersion){shopOptions.clear();freightLists.clear();progress.clear();lastResults=[];$('showResults').hidden=true;}
    applyConfig(latest);fillShops(items,latest.shopIds||[]);
  }
  catch(error){
    if(!config.profileId||!/登录已失效/.test(error.message))throw error;
    try{
      const renewed=await call(publisher.vendorConnect,{profileId:config.profileId});
      applyConfig(renewed.config);shopOptions.clear();freightLists.clear();fillShops(renewed.shops,renewed.config.shopIds||[]);
    }catch{
      $('settings').open=true;$('vendorStatus').textContent='登录失效';
      $('connectionStatus').textContent='聚水潭登录失效　·　'+(config.hasCloudToken?'商品库已保存':'商品库未连接');
      throw new Error('请在比特窗口登录聚水潭后，点“读取登录”');
    }
  }
}
async function loadGroups(){groups=await call(publisher.groups);drawShops();}
async function loadFreight(shopId){
  const data=await call(publisher.freight,{shopId});freightLists.set(shopId,data);
  const settings=shopOptions.get(shopId),saved=settings?.freightId||config.freightByShop?.[shopId];
  const chosen=[saved,data.defaultId].find(value=>value!==undefined&&data.items.some(x=>x.id===value));
  if(settings)settings.freightId=chosen??'';
  drawShops();
}
async function loadSelectedFreights(){
  const outcomes=await Promise.allSettled([...shopSelections].map(loadFreight));
  const failed=outcomes.find(x=>x.status==='rejected');if(failed)throw failed.reason;
}
async function saveSelection(){
  const shopIds=[...shopSelections];
  await call(publisher.select,{shopIds,groupId:config.groupId||''});config.shopIds=shopIds;
}
async function saveShopSettings(shopId){
  const settings={...shopOptions.get(shopId)};await call(publisher.shopSettings,{shopId,...settings});
  config.shopSettings||={};config.shopSettings[shopId]=settings;
}
function drawShops(){
  const holder=$('shops');holder.replaceChildren();
  progressView.reset();
  $('shopCount').textContent=shops.length?'已选 '+shopSelections.size+' / '+shops.length+' 家':'';
  if(!shops.length){const empty=document.createElement('span');empty.className='subtle';empty.textContent='请先连接聚水潭';holder.append(empty);return;}
  const headings=document.createElement('div');headings.className='shop-head';
  for(const text of ['店铺','商品库分组','运费模板','数量（空=全部）']){const cell=document.createElement('span');cell.textContent=text;headings.append(cell);}
  holder.append(headings);
  for(const shop of shops){
    const row=document.createElement('div');row.className='shop-row';
    const top=document.createElement('div');top.className='shop-top';
    const label=document.createElement('label');label.className='shop-label';
    const check=document.createElement('input');check.type='checkbox';check.checked=shopSelections.has(shop.id);check.disabled=busy||!shop.enabled;
    const name=document.createElement('span');name.textContent=shop.name+(shop.enabled?'':'（停用）');name.title=name.textContent;label.append(check,name);top.append(label);
    const settings=shopOptions.get(shop.id);
    const group=document.createElement('select');group.setAttribute('aria-label',shop.name+'商品库分组');option(group,'选择分组','');
    for(const item of groups)option(group,item.name+'（'+item.count+'）',item.id);
    group.value=settings.groupId||'';group.disabled=busy||!check.checked||!groups.length;
    const freight=document.createElement('select');freight.setAttribute('aria-label',shop.name+'运费模板');
    const list=freightLists.get(shop.id);option(freight,check.checked?(list?'选择运费模板':'读取运费模板…'):'选择后加载运费模板','');
    for(const item of list?.items||[])option(freight,item.name,item.id);
    freight.value=settings.freightId||'';freight.disabled=busy||!check.checked||!list;
    const count=document.createElement('input');count.type='number';count.min='1';count.step='1';count.placeholder='全部';
    count.value=settings.count||'';count.setAttribute('aria-label',shop.name+'发布数量');count.disabled=busy||!check.checked;
    check.onchange=()=>{
      const checked=check.checked;checked?shopSelections.add(shop.id):shopSelections.delete(shop.id);drawShops();
      task('更新店铺…',async()=>{
        await persist(saveSelection);
        if(checked&&shopSelections.has(shop.id)&&!freightLists.has(shop.id))await loadFreight(shop.id);
        if(checked&&shopSelections.has(shop.id))await persist(()=>saveShopSettings(shop.id));
      });
    };
    group.onchange=()=>{settings.groupId=group.value;task('保存分组…',()=>persist(()=>saveShopSettings(shop.id)));};
    freight.onchange=()=>{settings.freightId=freight.value;task('保存运费模板…',()=>persist(()=>saveShopSettings(shop.id)));};
    count.oninput=()=>{settings.count=count.value;};
    count.onchange=()=>task('保存数量…',()=>persist(()=>saveShopSettings(shop.id)));
    top.append(group,freight,count);row.append(top);
    progressView.bind(shop.id,row,progress.get(shop.id));
    holder.append(row);
  }
}
function setBusy(value){
  busy=value;
  document.querySelectorAll('button,input,select').forEach(el=>{
    if(!['stop','openWorkspace','vendorConcurrency','saveConcurrency'].includes(el.id) && !el.closest('#workspaceDialog'))el.disabled=value;
  });
  if(config.boundProfileId)$('window').disabled=true;
  $('stop').hidden=!value;$('stop').disabled=!value;drawShops();
}
function showResults(){
  const body=$('resultBody');body.replaceChildren();
  for(const result of lastResults){
    const section=document.createElement('section'),head=document.createElement('h3');
    const failed=result.reports.filter(r=>r.issues?.length);
    if(result.isPublish){
      const count=status=>result.reports.filter(row=>row.status===status).length;
      head.textContent=result.shopName+'：已提交 '+count('success')+'，失败 '+count('failed')+
        (count('uncertain')?'，待确认 '+count('uncertain'):'')+(count('deferred')?'，暂缓 '+count('deferred'):'')+
        (count('queued')?'，未执行 '+count('queued'):'');
    } else head.textContent=result.shopName+'：检查未发现问题 '+(result.reports.length-failed.length)+'，待处理 '+failed.length;
    section.append(head);
    const warnings=[...new Set(result.reports.flatMap(r=>r.warnings||[]))];
    for(const warning of warnings){const item=document.createElement('p');item.className='warning';item.textContent=warning;section.append(item);}
    const holder=document.createElement('div'),nav=document.createElement('div');section.append(holder,nav);
    let page=0;
    const draw=()=>{holder.replaceChildren();nav.replaceChildren();
      for(const row of failed.slice(page*20,page*20+20)){
        const item=document.createElement('p'),label=document.createElement('span');
        label.textContent=(row.title||'商品')+'（'+row.id+'）：'+row.issues.join('；');item.append(label);
        if(/^(?:\d{8,}|[a-z][a-z0-9_-]{1,63}:\d{8,})$/i.test(String(row.id||''))){
          const open=document.createElement('button');open.textContent='打开商品库';
          open.onclick=()=>call(publisher.openProduct,{productId:row.id}).catch(error=>title(error.message,'error'));
          item.append(' ',open);
        }
        holder.append(item);
      }
      if(failed.length>20){const previous=document.createElement('button'),next=document.createElement('button'),counter=document.createElement('span');
        previous.textContent='上一页';previous.disabled=page===0;previous.onclick=()=>{page--;draw();};
        next.textContent='下一页';next.disabled=(page+1)*20>=failed.length;next.onclick=()=>{page++;draw();};
        counter.textContent=' '+(page+1)+' / '+Math.ceil(failed.length/20)+' ';nav.append(previous,counter,next);}
    };draw();
    body.append(section);
  }
  $('resultDialog').showModal();
}
$('windows').onclick=()=>task('读取比特窗口…',loadWindows);
$('bitSave').onclick=()=>task('保存中…',async()=>{applyConfig(await call(publisher.bit,{port:$('bitPort').value,key:$('bitKey').value}));await loadWindows();});
async function connectVendor(profileId){
  const x=await call(publisher.vendorConnect,{profileId});freightLists.clear();shopOptions.clear();progress.clear();
  lastResults=[];$('showResults').hidden=true;
  applyConfig(x.config);fillShops(x.shops,x.config.shopIds||[]);await loadSelectedFreights();await loadPrevious();
}
$('vendorConnect').onclick=()=>task('读取聚水潭店铺…',()=>connectVendor($('window').value));
publisher.onCarrierPreparation(showCarrierStatus);
$('openWorkspace').onclick=async()=>{
  const dialog=$('workspaceDialog'),select=$('workspaceProfile'),status=$('workspaceStatus');
  if(dialog.open)return;
  dialog.showModal();select.replaceChildren();option(select,'选择比特窗口','');$('workspaceOpen').disabled=true;
  status.hidden=false;status.textContent='读取比特窗口…';
  try{
    const list=await call(publisher.windows);
    for(const w of list)option(select,(w.seq!=null?w.seq+' 号':'比特窗口')+(w.name?' · '+w.name:'')+(w.running?'（已打开）':''),w.id);
    status.hidden=true;
  }catch(error){status.textContent=error.message;}
};
$('workspaceProfile').onchange=()=>{$('workspaceOpen').disabled=!$('workspaceProfile').value;};
$('closeWorkspace').onclick=()=>$('workspaceDialog').close();
$('workspaceOpen').onclick=async()=>{
  const button=$('workspaceOpen'),status=$('workspaceStatus');
  button.disabled=true;
  try{
    await call(publisher.openProfile,{profileId:$('workspaceProfile').value});
    if($('workspaceDialog').open)$('workspaceDialog').close();
  }catch(error){status.textContent=error.message;status.hidden=false;}
  finally{button.disabled=!$('workspaceProfile').value;}
};
async function saveNotice(disable){
  const next=await call(publisher.feishu,{disable,webhook:disable?'':$('feishuWebhook').value,
    signingSecret:disable?'':$('feishuSecret').value});
  $('feishuWebhook').value='';$('feishuSecret').value='';
  applyConfig(next);
}
$('saveFeishu').onclick=()=>task('保存飞书通知…',()=>saveNotice(false));
$('vendorConcurrency').oninput=()=>{$('concurrencyStatus').textContent='';};
$('saveConcurrency').onclick=async()=>{
  try{
    const value=$('vendorConcurrency').value;
    if(!/^\d+$/.test(value))throw new Error('请输入 1 至 20 的整数');
    applyConfig(await call(publisher.vendorConcurrency,{value:Number(value)}));
    $('concurrencyStatus').textContent='已保存';
  }catch(error){$('concurrencyStatus').textContent=error.message;}
};
$('disableFeishu').onclick=()=>task('停用飞书通知…',()=>saveNotice(true));
$('remotePair').onclick=()=>task('配对中…',async()=>{
  const next=await call(publisher.remotePair,{base:$('remoteBase').value,pairCode:$('remotePairCode').value});
  $('remotePairCode').value='';applyConfig(next);
});
$('remoteToggle').onclick=()=>task('保存中…',async()=>{
  applyConfig(await call(publisher.remoteEnable,{enabled:!config.remote?.enabled}));
});
setInterval(async()=>{
  if(!config.remote?.enabled)return;
  try{const latest=await call(publisher.remoteStatus);$('remoteStatus').textContent=latest.remote?.status||'';}catch{}
},15000);
$('cloudConnect').onclick=()=>task('连接商品库…',async()=>{
  const x=await call(publisher.cloudConnect,{base:$('cloudBase').value,token:$('cloudToken').value});
  applyConfig(x.config);groups=x.groups;drawShops();
});
$('refreshData').onclick=()=>task('刷新中…',async()=>{
  await pendingSaves;freightLists.clear();await Promise.all([loadShops(true),loadGroups()]);await loadSelectedFreights();
});
$('selectShops').onclick=()=>task('读取运费模板…',async()=>{
  for(const shop of shops)if(shop.enabled)shopSelections.add(shop.id);
  drawShops();await persist(saveSelection);
  const outcomes=await Promise.allSettled([...shopSelections].filter(id=>!freightLists.has(id)).map(loadFreight));
  const failed=outcomes.find(x=>x.status==='rejected');if(failed)throw failed.reason;
  await persist(async()=>{for(const id of shopSelections)await saveShopSettings(id);});
});
$('closeResults').onclick=()=>$('resultDialog').close();
$('showResults').onclick=async()=>{
  if(!busy && lastResults.some(row=>row.reports.some(item=>item.status==='uncertain'))){
    try{const previous=await call(publisher.previous);if(previous)finishResult(previous,true);}catch{}
  }
  showResults();
};
$('saleType').onchange=()=>{
  $('start').textContent=({'0':'开始上架','1':'存入草稿','2':'放入仓库'})[$('saleType').value]||'开始执行';
};
publisher.onProgress(data=>{progress.set(data.shopId,data);progressView.update(data.shopId,data);});
publisher.onResumeState(data=>{
  if(data.state==='stopped'){setBusy(false);title(data.message||'已停止');return;}
  stopRequested=false;setBusy(true);title(data.message||'正在恢复任务…',data.state==='waiting'?'error':'');
  if(data.state==='waiting'){
    $('settings').open=true;
    for(const id of ['windows','vendorConnect','bitPort','bitKey','bitSave','cloudBase','cloudToken','cloudConnect'])$(id).disabled=false;
  }
});
publisher.onFeedback(data=>{$('feedbackStatus').hidden=!data.pending&&!data.attention;$('feedbackStatus').textContent=data.message||'';});
publisher.onRemoteState(data=>{
  if(data.busy){stopRequested=false;setBusy(true);title('远程任务处理中…');}
  else{setBusy(false);title('远程任务已结束');}
});
publisher.onVerification(data=>{if(busy && !stopRequested)title(data.state==='resolved'?'验证完成，继续处理…':data.state==='cooldown'?'聚水潭限频，等待后自动继续…':data.state==='checking'?'正在检查安全验证…':data.state==='automatic'?'正在自动验证…':'等待聚水潭安全验证，请在比特窗口完成');});
function finishResult(data,previous=false){
  setBusy(false);
  if(data.notification){$('feishuStatus').textContent=data.notification.message;if(!data.notification.sent)$('settings').open=true;}
  if(data.status==='error'){title(data.error||'任务异常','error');return;}
  const prior=new Map(lastResults.map(r=>[r.shopId,r]));const byShop=new Map();
  for(const item of data.tasks||[]){
    if(!byShop.has(item.shopId))byShop.set(item.shopId,{shopId:item.shopId,shopName:item.shopName,isPublish:true,reports:[]});
    const issue=item.status==='success'?[]:[item.message||({'queued':'未执行','uncertain':'结果待确认'})[item.status]||item.status];
    const old=prior.get(item.shopId)?.reports.find(r=>r.id===item.productId);
    const warnings=[...(old?.warnings||[]),...(item.carrierFallback?['原货源资料不可用，本次使用其他已准备的资料转换']:[])];
    byShop.get(item.shopId).reports.push({id:item.productId,title:item.title,status:item.status,issues:issue,warnings});
  }
  lastResults=[...byShop.values()];$('showResults').hidden=!lastResults.length;
  const succeeded=(data.tasks||[]).filter(x=>x.status==='success').length;
  const failed=(data.tasks||[]).filter(x=>x.status==='failed').length;
  const uncertain=(data.tasks||[]).filter(x=>x.status==='uncertain').length;
  const deferred=(data.tasks||[]).filter(x=>x.status==='deferred').length;
  const queued=(data.tasks||[]).filter(x=>x.status==='queued').length;
  const verificationIssue=(data.tasks||[]).find(item=>/安全验证|安全认证|验证页已关闭/.test(String(item.message||'')));
  if(verificationIssue){
    title(verificationIssue.message,'error');return;
  }
  title((previous?'上次任务':data.status==='stopped'?'已停止':'已完成')+
    (data.stopReason?.message?'：'+data.stopReason.message:'')+' · 已提交 '+succeeded+' · 失败 '+failed+
    (uncertain?' · 待确认 '+uncertain:'')+(deferred?' · 暂缓 '+deferred:'')+(queued?' · 未执行 '+queued:''),
    failed||uncertain||deferred||data.status==='stopped'?'error':'good');
}
async function loadPrevious(){
  try{const previous=await call(publisher.previous);if(previous)finishResult(previous,true);}catch{}
}
publisher.onFinished(data=>finishResult(data));
$('checkGroup').onclick=async()=>{
  if(busy)return;
  stopRequested=false;
  try{
    if(!config.hasVendor||!config.hasCloudToken){$('settings').open=true;throw new Error('请先连接聚水潭和商品库');}
    setBusy(true);title('读取当前账号…');await pendingSaves;await loadShops();
    if(stopRequested)throw new Error('已停止');
    const targets=[...shopSelections].map(shopId=>({shopId,...shopOptions.get(shopId)}));
    if(!targets.length)throw new Error('请先选择店铺');
    const missing=targets.find(item=>!item.groupId);
    if(missing)throw new Error((shops.find(shop=>shop.id===missing.shopId)?.name||'所选店铺')+'：请选择分组');
    progress.clear();lastResults=[];$('showResults').hidden=true;title('检查分组…');
    const result=await call(publisher.checkGroup,{targets});
    lastResults=result.results||[];$('showResults').hidden=!lastResults.length;setBusy(false);
    if(result.error)title(result.error,'error');else title('检查完成','good');
    if(lastResults.length)showResults();
  }catch(error){setBusy(false);title(stopRequested?'已停止':error.message,'error');}
};
$('start').onclick=async()=>{
  if(busy)return;
  stopRequested=false;
  try{
    if(!config.hasVendor||!config.hasCloudToken){$('settings').open=true;throw new Error('请先连接聚水潭和商品库');}
    setBusy(true);title('读取当前账号…');
    await pendingSaves;await loadShops();await loadSelectedFreights();
    if(stopRequested)throw new Error('已停止');
    const targets=[...shopSelections].map(shopId=>({shopId,...shopOptions.get(shopId)}));
    if(!targets.length)throw new Error('请先选择店铺');
    const missing=targets.find(x=>!x.groupId||!x.freightId);
    if(missing){const shop=shops.find(s=>s.id===missing.shopId);throw new Error((shop?.name||'所选店铺')+'：请选择分组和运费模板');}
    if(targets.some(x=>x.count&&(!/^\d+$/.test(x.count)||!Number.isSafeInteger(Number(x.count))||Number(x.count)<1)))throw new Error('发布数量无效');
    const saleType=$('saleType').value;
    if(!['0','1','2'].includes(saleType))throw new Error('请选择上架方式');
    progress.clear();lastResults=[];$('showResults').hidden=true;title('准备上架…');
    await pendingSaves;
    if(stopRequested)throw new Error('已停止');
    const result=await call(publisher.preflight,{targets,candidates:{},saleType:Number(saleType),allowRepeat:$('allowRepeat').checked,stream:true});
    if(result.blocked && result.previous){finishResult(result.previous,true);showResults();return;}
    lastResults=result.results;
    if(stopRequested)throw new Error('已停止');
    if(!lastResults.some(row=>row.reports.some(report=>!report.issues.length))){
      $('showResults').hidden=false;throw new Error('没有可上架的商品，请查看结果');
    }
    title(({'0':'上架中…','1':'保存草稿中…','2':'放入仓库中…'})[saleType],'good');
    const started=await call(publisher.start,{planId:result.planId});
    if(!started?.started){if(stopRequested||started?.stopped)throw new Error('已停止');throw new Error('启动上架失败');}
    $('allowRepeat').checked=false;
    if(stopRequested)await call(publisher.stop);
  }catch(error){setBusy(false);title(stopRequested?'已停止':error.message,'error');}
};
$('stop').onclick=async()=>{
  stopRequested=true;$('stop').disabled=true;title('正在停止…');
  try{await call(publisher.stop);}catch(error){title(error.message,'error');}
};
task('读取设置…',async()=>{
  applyConfig(await call(publisher.config));
  if(config.profileId)option($('window'),config.profileName||'已保存的窗口',config.profileId);
  if(config.profileId)$('window').value=config.profileId;
  const loadAccount=config.hasVendor?(async()=>{await loadShops();await loadPrevious();})():
    config.boundProfileId?connectVendor(config.boundProfileId):Promise.resolve();
  const results=await Promise.allSettled([config.hasVendor?Promise.resolve():loadWindows(),loadAccount,
    config.hasCloudToken?loadGroups():Promise.resolve()]);
  if(shopSelections.size)await loadSelectedFreights();
  const failed=results.find(x=>x.status==='rejected');if(failed)throw failed.reason;
});
