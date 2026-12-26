// Read-only actions for the standard shop table. No browser, disk or network access here.
(() => {
  const {option,esc}=window.ListingComponents;
  function cells(shop,selectClass){
    const {items,selected,page,history,busy}=shop.preview;
    const disabled=busy||!shop.enabled?'disabled':'';
    const current=items.find(row=>row.key===selected);
    const report=current&&history.find(record=>record.product===current.product)?.report;
    const next=shop.preview.canNext;
    const button=(key,title,icon,off)=>`<button data-action="${key}" title="${title}" aria-label="${title}" ${disabled||(!off?'':'disabled')} class="px-1 text-slate-500 disabled:text-slate-300 hover:text-blue-600">${icon}</button>`;
    const options=items.map(row=>option(row.key,row.title||row.code,selected)).join('');
    return `<td class="px-3">
        <div class="flex items-center gap-1">
          <button class="settings-button shrink-0" data-action="read" ${disabled}>${busy==='read'?'读取中':items.length?'刷新':'读取'}</button>
          <select class="${selectClass} min-w-0" aria-label="分销商品" data-product-choice ${disabled||(!items.length?'disabled':'')}>
            ${options||option('','请先读商品','')}
          </select>
        </div>
        ${items.length||page>1?`<div class="flex items-center gap-1 text-xs text-slate-500 mt-1">
          ${button('prev','上一页','‹',page<=1)}第 ${page} 页${button('next','下一页','›',!next)}
          <span class="truncate">${esc(current?.code)}</span>
        </div>`:''}
      </td>
      <td class="px-3 text-slate-600 text-xs">${report?esc(report.freightCount)+' 个':'—'}</td>
      <td class="px-3 tabular-nums">${esc(report?.skuCount??'—')}</td>
      <td class="px-3 tabular-nums">${report?esc(report.photos.verified)+' / '+esc(report.photos.total):'—'}</td>
      <td class="pr-4 text-right whitespace-nowrap">
        <button class="settings-primary" data-action="check" ${disabled||(!selected?'disabled':'')}>${busy==='check'?'检查中':'预检'}</button>
        <button data-action="result" class="ml-1.5 text-xs text-blue-600 disabled:text-slate-400" ${history.length?'':'disabled'}>结果</button>
      </td>`;
  }
  function resultRows(shop){
    return shop.preview.history.map(({at,report:r})=>{
      const p=r.photos;
      const lines=[new Date(at).toLocaleString('zh-CN'),`类目 ${r.category||'未确认'} · ${r.skuCount} 个 SKU · ${r.freightCount} 个运费模板`,
        `主图 ${r.mainCount} 张 · 详情图 ${r.detailCount} 张 · 规格图 ${r.skuPictureCount} 张`,
        `图片核验 ${p.verified}/${p.total} · 压缩 ${p.changed} 张 · 最大 ${(p.largest/1e6).toFixed(2)} MB`,
        ...r.issues,...p.errors.map(x=>'第 '+x.index+' 张图 · '+x.reason),...r.warnings];
      return {shopId:shop.id,title:r.title,status:r.issues.length?'failed':'success',message:lines.join('\n')};
    });
  }
  function attach({state,render,connect,reset,drawer,call,toast,handleError}){
    document.documentElement.classList.add('preflight');
    for(const el of document.querySelectorAll('[data-preview-label]'))el.textContent=el.dataset.previewLabel;
    for(const el of document.querySelectorAll('[data-login-for]'))el.onclick=async()=>{
      const profileId=document.getElementById(el.dataset.loginFor).value;
      if(!profileId)return toast('请选择比特窗口');
      el.disabled=true;
      try{await call(publisher.openLogin,{profileId});toast('请在所选比特窗口登录平台，完成后读取登录');}
      catch(error){handleError(error);}finally{el.disabled=false;}
    };
    function connected(config,shops){
      const {profileId:id,profileName:title}=config;
      const entry={id,title,shopCount:shops.length};
      const old=state.tabs.tabs.find(tab=>tab.id===id);
      if(old)Object.assign(old,entry);else state.tabs.tabs.push(entry);
      state.tabs.activeId=id;
    }
    async function tab(id,close){
      if(!close)return id!==state.tabs.activeId&&connect(id);
      const rest=state.tabs.tabs.filter(tab=>tab.id!==id);
      if(id===state.tabs.activeId){
        if(rest.length)await connect(rest[0].id);
        else reset();
      }
      state.tabs.tabs=rest;
      render();
    }
    async function act(shop,action){
      const p=shop.preview;
      if(p.busy||!shop.enabled)return;
      const input={shop:shop.id,revision:state.config.accountVersion};
      const current=()=>state.shops.get(shop.id)===shop&&input.revision===state.config.accountVersion;
      const previous=shop.task;
      p.busy=action;
      shop.task={status:'running'};
      render();
      try{
        if(action==='check'){
          const record=await call(publisher.preflight,{...input,item:p.selected});
          if(!current())return;
          p.history.unshift(record);
        }else{
          const page=p.page+({next:1,prev:-1}[action]||0);
          const {items,history,canNext}=await call(publisher.products,{...input,page});
          if(!current())return;
          if(!items.length&&page>1){
            toast('本页没有可用的分销商品，请返回上一页');
          }
          p.history=history;
          p.canNext=canNext;
          p.page=page;
          p.items=items;
          p.selected=items[0]?.key||'';
          if(!items.length&&page===1)toast('本页没有可用的分销商品');
        }
      }catch(error){
        if(current()&&action!=='check'){p.items=[];p.selected='';p.page=1;}
        if(current())handleError(error);
        return;
      }finally{
        p.busy='';
        if(current()){
          const total=p.history.length;
          shop.task=total?{id:shop.id,status:p.history[0].report.issues.length?'attention':'finished'}:previous;
          shop.progress={total,completed:total};
          render();
        }
      }
      if(action==='check'&&current())drawer(shop);
    }
    document.getElementById('store-table-body').onchange=event=>{
      if(!event.target.hasAttribute('data-product-choice'))return;
      const shop=state.shops.get(event.target.closest('[data-shop]').dataset.shop);
      if(!shop)return;
      shop.preview.selected=event.target.value;
      render();
    };
    return {connected,tab,act,resultRows,cells,empty:()=>({items:[],history:[],page:1,selected:'',busy:''})};
  }
  window.ListingPreflight={attach};
})();
