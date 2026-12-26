// Shared store form, batch settings and per-shop actions. The host owns execution.
window.bindPublishing=({$,C,state,revision,checkCurrent,call,binding,persist,renderAll,
  modal,handleError,toast,active,selected,isFiltered})=>{
  async function loadFreight(shop){
    if(shop.freight)return shop.freight;
    if(state.freightRequests.has(shop.id))return state.freightRequests.get(shop.id);
    const expected=revision();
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
  function saveSelection(){return persist(publisher.select,{shopIds:[...state.shops.values()].filter(s=>s.checked).map(s=>s.id),groupId:''});}
  function saveShop(shop){return persist(publisher.shopSettings,{shopId:shop.id,...shop.settings});}
  async function startStores(stores){
    if(!stores.length)throw new Error('请选择店铺');
    if(!state.config.hasVendor||!state.config.hasCloudToken){modal('settings-modal',true);throw new Error('请先连接上架平台和商品库');}
    if(stores.some(shop=>state.startingShops.has(shop.id)))throw new Error('店铺任务正在启动');
    const expected=revision(),starting=state.startingShops,windowBinding=binding();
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
    if(expected!==revision())return;
    for(const task of result.tasks||[]){const shop=state.shops.get(String(task.shopId));if(shop&&(!shop.task||shop.task.id===task.id||!active(shop)))shop.task=task;}
    for(const failure of result.rejected||[])toast((state.shops.get(String(failure.shopId))?.name||'店铺')+'：'+failure.error,'error');
    $('allow-repeat').checked=false;renderAll();
    }finally{for(const shop of stores)starting.delete(shop.id);}
  }

  $('checkbox-select-all').onchange=event=>{for(const shop of state.shops.values())if(isFiltered(shop)&&shop.enabled&&!active(shop))shop.checked=event.target.checked;renderAll();void saveSelection().catch(handleError);};
  $('store-table-body').addEventListener('focusin',event=>{
    if(event.target.dataset.field!=='freightId')return;
    const shop=state.shops.get(event.target.closest('[data-shop]')?.dataset.shop);
    if(shop&&!shop.freight)void loadFreight(shop).then(()=>{renderAll();}).catch(handleError);
  });
  $('store-table-body').onchange=event=>{
    const row=event.target.closest('[data-shop]'),shop=state.shops.get(row?.dataset.shop),field=event.target.dataset.field;if(!shop)return;
    if(!field)return;
    if(field==='checked'){shop.checked=event.target.checked;renderAll();void saveSelection().catch(handleError);
      if(shop.checked&&!shop.freight)void loadFreight(shop).then(renderAll).catch(handleError);return;}
    shop.settings[field]=event.target.value;void saveShop(shop).catch(handleError);
  };
  $('btn-start-selected').onclick=()=>void startStores(selected()).catch(handleError);
  $('btn-batch-fill').onclick=async()=>{
    try{
      $('batch-group').innerHTML=C.option('','保持原分组不变','')+state.groups.map(g=>C.option(g.id,g.name,'')).join('');
      const expected=revision(),stores=selected();await Promise.all(stores.map(loadFreight));
      checkCurrent(expected);
      let common=stores.length?stores[0].freight.items.map(item=>item.name):[];
      for(const shop of stores.slice(1))common=common.filter(name=>shop.freight.items.some(item=>item.name===name));
      $('batch-template').innerHTML=C.option('','保持原模板不变','')+[...new Set(common)].map(name=>C.option(name,name,'')).join('');
      $('batch-fill-popover').classList.toggle('hidden');renderAll();
    }catch(error){handleError(error);}
  };
  $('btn-cancel-batch').onclick=()=>$('batch-fill-popover').classList.add('hidden');
  $('btn-apply-batch').onclick=async()=>{
    const expected=revision();
    try{for(const shop of selected()){
      checkCurrent(expected);
      if($('batch-group').value)shop.settings.groupId=$('batch-group').value;
      if($('batch-template').value){const matches=shop.freight.items.filter(item=>item.name===$('batch-template').value);if(matches.length!==1)throw new Error(shop.name+'的同名运费模板不唯一');shop.settings.freightId=String(matches[0].id);}
      if($('batch-qty').value)shop.settings.count=$('batch-qty').value==='__all__'?'':$('batch-qty').value;
      if($('batch-method').value!=='')shop.settings.saleType=$('batch-method').value;
      await saveShop(shop);
    }$('batch-fill-popover').classList.add('hidden');renderAll();}catch(error){handleError(error);}
  };

  async function act(shop,action){
    if(action==='start')return startStores([shop]);
    if(action==='stop'&&shop.task)return call(publisher.storeStop,{taskId:shop.task.id,windowBinding:binding()});
  }
  return {loadFreight,act};
};
