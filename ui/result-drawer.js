// Results share one panel. Only the publisher has asynchronous platform results.
window.createResultDrawer=({$,C,state,preview,revision,call,handleError,toast})=>{
  const headings=Array.from($('result-drawer').querySelectorAll('[data-preview-label]'),node=>[node,node.textContent]);
  function openDrawer(store){
    state.drawerShop=store.id;$('drawer-store-avatar').textContent=store.name.charAt(0).toUpperCase();$('drawer-store-name').textContent=store.name;
    const checking=preview||store.task?.checkOnly;
    for(const [node,normal] of headings)node.textContent=checking?node.dataset.previewLabel:normal;
    $('drawer-status-badge').innerHTML=C.badge(store.task?.status,checking);$('drawer-store-meta').textContent=checking?'本机预检 · 未提交':(state.groups.find(g=>g.id===store.settings.groupId)?.name||'')+' · '+({'0':'直接上架','1':'放入草稿箱','2':'放入仓库'})[store.settings.saleType];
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
    const expected=revision(),taskId=store.task.id;
    const job=await call(publisher.storeResult,{taskId});
    if(expected!==revision()||state.drawerShop!==store.id||state.shops.get(store.id)?.task?.id!==taskId)return;
    const rows=Array.isArray(job.tasks)?job.tasks.filter(row=>String(row.shopId)===store.id):[];
    const review=row=>row.status==='uncertain'||row.status==='deferred';
    rows.sort((a,b)=>Number(review(b))-Number(review(a)));state.drawerRows=rows;
    const count=status=>rows.filter(row=>row.status===status).length;
    $('drawer-stat-success').textContent=count('success');$('drawer-stat-failed').textContent=count('failed')+count('uncertain')+count('deferred');
    updateDuration(store);
    const done=rows.filter(row=>['success','failed','uncertain','deferred'].includes(row.status)).length,total=rows.length,pct=total?Math.round(done*100/total):0;
    $('drawer-progress-text').textContent=`${done} / ${total} (${pct}%)`;
    const bar=$('drawer-progress-bar');for(const name of [...bar.classList])if(/^progress-\d+$/.test(name))bar.classList.remove(name);bar.classList.add('progress-'+pct);
    const labels=preview||store.task?.checkOnly?{success:'预检通过',failed:'需核对',uncertain:'待确认',deferred:'暂缓'}:{success:'已提交',failed:'失败',uncertain:'待确认',deferred:'暂缓',queued:'未执行',checking:'检查中',preparing:'准备中',upserting:'写入中',submitting:'提交中',watching:'等待平台结果'};
    $('drawer-log-list').innerHTML=rows.length?rows.map(row=>`<div class="py-3 text-xs"><div class="font-medium text-slate-800">${C.esc(row.title||row.productId||'商品')}</div><div class="report ${review(row)?'font-medium text-amber-700':'text-slate-500'} mt-1">${C.esc(labels[row.status]||'处理中')}${row.message?'：'+C.esc(row.message):''}</div>${row.productId?`<button data-product="${C.esc(row.productId)}" class="mt-1 text-blue-600 hover:text-blue-700">打开商品库</button>`:''}</div>`).join(''):'<div class="py-6 text-xs text-slate-400">'+C.esc(job.error||'暂无处理记录')+'</div>';
  }

  $('btn-close-drawer').onclick=closeDrawer;$('btn-drawer-done').onclick=closeDrawer;$('result-drawer-backdrop').onclick=closeDrawer;
  $('drawer-log-list').onclick=event=>{const button=event.target.closest('[data-product]');if(button)void call(publisher.openProduct,{productId:button.dataset.product}).catch(handleError);};
  $('btn-copy-logs').onclick=()=>void navigator.clipboard.writeText(state.drawerRows.filter(row=>row.status!=='success').map(row=>(row.title||row.productId)+'：'+(row.message||row.status)).join('\n')).then(()=>toast('已复制异常日志')).catch(handleError);
  return {open:openDrawer,close:closeDrawer,refresh:refreshDrawer};
};
