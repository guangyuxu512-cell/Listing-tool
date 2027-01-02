// Shared store form, batch settings and per-shop actions. The host owns execution.
window.bindPublishing=({$,C,state,macPublish,applyTask,revision,checkCurrent,call,binding,persist,renderAll,
  modal,handleError,toast,active,selected,isFiltered})=>{
  function renderFreight(shop,loading){
    const row=document.querySelector(`tr[data-shop="${CSS.escape(shop.id)}"]`);
    if(!row)return;
    const button=row.querySelector('[data-action="refresh-freight"]');
    button.disabled=loading||active(shop)||!shop.enabled;
    button.setAttribute('aria-busy',String(loading));
    if(!loading)row.querySelector('[data-field="freightId"]').innerHTML=C.freightOptions(shop);
  }
  async function loadFreight(shop,{refresh=false}={}){
    if(state.freightRequests.has(shop.id))return state.freightRequests.get(shop.id);
    if(shop.freight&&!refresh)return shop.freight;
    const expected=revision();
    renderFreight(shop,true);
    const request=(async()=>{
      const result=await call(publisher.freight,{shopId:shop.id});
      checkCurrent(expected);
      const current=state.shops.get(shop.id);
      if(!current||current.settings!==shop.settings)throw new Error('店铺列表已更新，请重新选择店铺');
      const has=id=>result.items.some(item=>String(item.id)===String(id));
      const previous=shop.settings.freightId;
      const removed=refresh&&previous&&!has(previous);
      if(removed){
        shop.settings.freightId='';
        toast(current.name+'的原运费模板已不可用，请重新选择');
      }else if(!shop.freight&&!has(previous)){
        shop.settings.freightId=result.defaultId&&has(result.defaultId)?String(result.defaultId):'';
      }
      shop.freight=current.freight=result;
      if(removed)await saveShop(current);
      return result;
    })().finally(()=>{
      if(state.freightRequests.get(shop.id)===request)state.freightRequests.delete(shop.id);
      const current=state.shops.get(shop.id);
      if(current?.settings===shop.settings&&!state.freightRequests.has(shop.id))renderFreight(current,false);
    });
    state.freightRequests.set(shop.id,request);return request;
  }
  function saveSelection(){return persist(publisher.select,{shopIds:[...state.shops.values()].filter(s=>s.checked).map(s=>s.id),groupId:''});}
  function saveShop(shop){return persist(publisher.shopSettings,{shopId:shop.id,...shop.settings});}
  async function startStores(stores,publish=false){
    if(!stores.length)throw new Error('请选择店铺');
    if(!state.config.hasVendor||!state.config.hasCloudToken){modal('settings-modal',true);throw new Error('请先连接上架平台和商品库');}
    if(stores.some(shop=>state.startingShops.has(shop.id)))throw new Error('店铺任务正在启动');
    const expected=revision(),starting=state.startingShops,windowBinding=binding();
    checkCurrent(expected);
    for(const shop of stores)starting.add(shop.id);
    try{
    await state.saves;
    checkCurrent(expected);
    const needsFreight=stores.filter(shop=>!shop.freight||state.freightRequests.has(shop.id)),loaded=await Promise.allSettled(needsFreight.map(shop=>loadFreight(shop)));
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
    const result=await call(publisher.storeStart,{windowBinding,...(publish&&{publish:true}),targets:stores.map(shop=>({shopId:shop.id,shopName:shop.name,...shop.settings})),allowRepeat:$('allow-repeat').checked});
    if(expected!==revision())return;
    for(const task of result.tasks||[]){const shop=state.shops.get(String(task.shopId));if(shop&&shop.task?.id!==task.id&&!active(shop))applyTask(shop,task);}
    for(const failure of result.rejected||[])toast((state.shops.get(String(failure.shopId))?.name||'店铺')+'：'+failure.error,'error');
    $('allow-repeat').checked=false;renderAll();
    }finally{for(const shop of stores)starting.delete(shop.id);}
  }

  $('checkbox-select-all').onchange=event=>{for(const shop of state.shops.values())if(isFiltered(shop)&&shop.enabled&&!active(shop))shop.checked=event.target.checked;renderAll();void saveSelection().catch(handleError);};
  $('store-table-body').addEventListener('focusin',event=>{
    if(event.target.dataset.field!=='freightId')return;
    const shop=state.shops.get(event.target.closest('[data-shop]')?.dataset.shop);
    if(shop&&!shop.freight)void loadFreight(shop).catch(handleError);
  });
  $('store-table-body').onchange=event=>{
    const row=event.target.closest('[data-shop]'),shop=state.shops.get(row?.dataset.shop),field=event.target.dataset.field;if(!shop)return;
    if(!field)return;
    if(field==='checked'){shop.checked=event.target.checked;renderAll();void saveSelection().catch(handleError);
      if(shop.checked&&!shop.freight)void loadFreight(shop).catch(handleError);return;}
    shop.settings[field]=event.target.value;void saveShop(shop).catch(handleError);
  };
  if(macPublish)$('btn-publish-selected').onclick=()=>void startStores(selected(),true).catch(handleError);
  $('btn-start-selected').onclick=()=>void startStores(selected()).catch(handleError);
  $('btn-batch-fill').onclick=async()=>{
    try{
      $('batch-group').innerHTML=C.option('','保持原分组不变','')+state.groups.map(g=>C.option(g.id,g.name,'')).join('');
      const expected=revision(),stores=selected();await Promise.all(stores.map(shop=>loadFreight(shop)));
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

  let brandRequest=0;
  function openBrand(shop){
    const expected=revision(),categories=$('brand-categories'),select=$('brand-select'),note=$('brand-note');
    const save=$('brand-save'),original=shop.settings.shopBrand;
    const perCategory=$('brand-per-category');
    let saving=false;
    function choices(items,leaf){
      const allowed=items.some(item=>item.id===original?.id);
      const remember=!!original&&!allowed&&items.length>1;
      $('brand-scope').hidden=!remember;
      perCategory.checked=remember;
      function render(){
        const local=perCategory.checked,current=local?original.byCategory?.[leaf]:original;
        $('brand-label').textContent=local?'本类目品牌（店铺默认 · '+original.name+'）':'店铺默认品牌';
        const empty=local?(current?'清除此类目选择':'请选择授权品牌'):'跟随商品，空时用无品牌';
        select.innerHTML=C.option('',empty,current?.id)+items.map(item=>C.option(item.id,item.name+' · '+item.id,current?.id)).join('');
        if(current&&!items.some(item=>item.id===current.id))
          select.add(new Option(current.name+(leaf?'（本类目不可用）':'（当前）'),current.id,true,true));
        select.value=current?.id||'';
        select.onchange=()=>{
          save.disabled=select.value===(current?.id||'');
          save.textContent=save.disabled?'保存':local?(select.value?'记住此类目':'清除此类目'):(select.value?'设为店铺默认':'恢复跟随商品');
          if(!leaf)return;
          if(!items.length)note.textContent='该店在此类目没有已授权品牌';
          else if(original&&!allowed&&items.length===1)note.textContent='此类目将自动用 '+items[0].name+'，无需另存。';
          else if(remember&&local)note.textContent=items.some(item=>item.id===select.value)?
            '仅用于当前店铺的这个类目。':'默认品牌不可用，请为此类目选择品牌。';
          else note.textContent='已从聚水潭读取 '+items.length+' 个已授权品牌';
        };
        select.onchange();
      }
      perCategory.onchange=render;
      render();
      save.onclick=async()=>{
        if(saving)return;
        const picked=items.find(row=>row.id===select.value);
        let choice=picked?{...original,...picked}:null;
        if(perCategory.checked){
          const byCategory={...original.byCategory};
          if(picked)byCategory[leaf]=picked;
          else delete byCategory[leaf];
          choice={...original,byCategory};
        }
        try{
          checkCurrent(expected);
          const current=state.shops.get(shop.id);
          if(current?.settings!==shop.settings||!current.enabled)throw new Error('店铺已更新，请重新选择');
          saving=true;save.disabled=true;
          await persist(publisher.shopSettings,{shopId:shop.id,...shop.settings,shopBrand:choice});
          checkCurrent(expected);
          shop.settings.shopBrand=choice;
          modal('brand-modal',false);brandRequest++;renderAll();
        }catch(error){handleError(error);select.onchange();}
        finally{saving=false;}
      };
    }
    function close(){if(!saving){brandRequest++;modal('brand-modal',false);}}
    async function load(categoryData,leaf=false){
      const request=++brandRequest;
      choices([]);note.textContent=leaf?'正在读取品牌…':'正在读取类目…';
      try{
        const rows=await call(publisher.brandOptions,{shopId:shop.id,categoryData,leaf,windowBinding:binding()});
        if(request!==brandRequest)return;
        checkCurrent(expected);
        if(leaf){
          choices(rows,categoryData.at(-1));
          return;
        }
        note.textContent=rows.length?'选到末级类目后显示可用品牌':'聚水潭未返回可选类目';
        if(!rows.length)return;
        const node=document.createElement('select');
        node.className=select.className;node.setAttribute('aria-label','店铺类目第 '+(categories.children.length+1)+' 级');
        node.innerHTML=C.option('','请选择类目','')+rows.map(row=>C.option(row.id,row.name,'')).join('');
        categories.append(node);
        node.onchange=()=>{
          while(node.nextElementSibling)node.nextElementSibling.remove();
          const row=rows.find(item=>item.id===node.value);
          if(row)void load([...categoryData,row.id],row.isLeaf);
          else{brandRequest++;choices([]);note.textContent='请先选择店铺类目';}
        };
      }catch(error){if(request===brandRequest)note.textContent=error.message;}
    }
    $('brand-title').textContent=shop.name+' · 选择品牌';
    $('brand-close').onclick=$('brand-cancel').onclick=close;
    $('brand-modal').onkeydown=event=>{if(event.key==='Escape')close();};
    categories.replaceChildren();modal('brand-modal',true);$('brand-close').focus();
    void load([]);
  }

  async function act(shop,action){
    if(action==='brand')return openBrand(shop);
    if(action==='refresh-freight')return loadFreight(shop,{refresh:true});
    if(action==='start')return startStores([shop]);
    if(action==='stop'&&shop.task)return call(publisher.storeStop,{taskId:shop.task.id,windowBinding:binding()});
  }
  return {loadFreight,act};
};
