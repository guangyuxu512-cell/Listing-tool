// Shared rendering components. Server-provided names are escaped before they
// enter markup, while all actions are handled by delegated event listeners.
(() => {
  const esc=value=>String(value??'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
  const active=new Set(['queued','starting','running','recovering','stopping']);
  const modes=[['','请选择'],['2','放入仓库'],['1','放入草稿箱'],['0','直接上架']];
  function option(value,label,selected){return `<option value="${esc(value)}"${String(value)===String(selected??'')?' selected':''}>${esc(label)}</option>`;}
  function badge(status,checkOnly=false){
    const map={queued:['等待中','bg-blue-50 text-blue-600 border-blue-200/70'],starting:['准备中','bg-blue-50 text-blue-600 border-blue-200/70'],
      running:[checkOnly?'预检中':'运行中','bg-blue-50 text-blue-600 border-blue-200/70'],recovering:['恢复中','bg-blue-50 text-blue-600 border-blue-200/70'],
      stopping:['停止中','bg-amber-50 text-amber-700 border-amber-200/70'],stopped:['已停止','bg-amber-50 text-amber-700 border-amber-200/70'],
      finished:[checkOnly?'已预检':'已完成','bg-emerald-50 text-emerald-700 border-emerald-200/70'],
      error:['异常','bg-amber-50 text-amber-700 border-amber-200/70'],attention:['待确认','bg-amber-50 text-amber-700 border-amber-200/70']};
    const [label,classes]=map[status]||['未开始','bg-slate-100 text-slate-500 border-slate-200/70'];
    return `<span class="inline-flex shrink-0 min-w-[53px] items-center justify-center whitespace-nowrap px-2 py-0.5 rounded-full text-[11px] font-medium border ${classes}">${label}</span>`;
  }
  function tab(item,isActive){
    const issue=item.sessionStatus==='needs_verification'?'待验证':item.sessionStatus==='expired'?'登录失效':'';
    const hint=issue==='待验证'?'请在对应的比特窗口完成平台验证，完成后自动核对登录':'请在连接设置中查看自动登录状态';
    const badge=issue?'<span role="status" class="text-[11px] text-amber-700" title="'+hint+'">'+issue+'</span>':'';
    return `<div class="group relative px-3.5 py-2 rounded-t-xl text-[13.5px] font-semibold inline-flex items-center gap-2 transition-all ${isActive?'bg-white text-blue-600 shadow-2xs border-t border-x border-slate-200/80 -mb-[1px]':'text-slate-600 hover:text-slate-900 hover:bg-white/60'}"><button type="button" data-tab="${esc(item.id)}" class="inline-flex items-center gap-2 cursor-pointer">${item.runningCount?'<span class="w-1.5 h-1.5 rounded-full bg-blue-600"></span>':''}<span>${esc(item.title)}</span>${badge}<span class="px-1.5 py-0.2 rounded-full text-[11px] tabular-nums ${isActive?'bg-blue-50 text-blue-600':'bg-slate-200/80 text-slate-600'}">${Number(item.shopCount)||0}</span></button><button type="button" data-action="hide-tab" data-tab-id="${esc(item.id)}" title="关闭标签" aria-label="关闭 ${esc(item.title)} 标签" class="w-5 h-5 rounded flex items-center justify-center text-slate-400 hover:text-slate-700 hover:bg-slate-200/70 cursor-pointer"><i data-lucide="x" class="w-3.5 h-3.5"></i></button>${isActive?'<span class="absolute bottom-0 left-3 right-3 h-[2px] bg-blue-600 rounded-full"></span>':''}</div>`;}
  function filterPill(key,label,count,selected){return `<button type="button" data-filter="${key}" class="px-2.5 py-1 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition-all cursor-pointer tabular-nums ${selected?'bg-white text-slate-900 shadow-2xs font-semibold':'text-slate-500 hover:text-slate-800'}"><span>${label}</span><span class="text-[11px] ${selected?'text-blue-600':'text-slate-400'}">${count}</span></button>`;}
  function progress(store){
    if(!store.task)return '';
    const value=store.progress||{},done=Number(value.completed)||0,total=Number(value.total)||0;
    const percent=total?Math.max(0,Math.min(100,Math.round(done*100/total))):0;
    const color=store.task.status==='finished'?'bg-emerald-500':active.has(store.task.status)?'bg-blue-600':'bg-amber-500';
    return `<div class="flex items-center gap-2.5 flex-1 max-w-[200px]"><div class="flex-1 h-2 bg-slate-100 rounded-full overflow-hidden relative"><div data-progress-bar class="h-full ${color} rounded-full transition-all duration-300 relative overflow-hidden progress-${percent}"></div></div><span data-progress-text class="text-xs font-semibold tabular-nums whitespace-nowrap text-slate-600">${done}/${total}</span></div>`;
  }
  function storeRow(store,groups,index,preview=false,loadingFreight=false){
    const id=esc(store.id),running=!!store.task&&active.has(store.task.status),disabled=running||!store.enabled;
    const palettes=['from-blue-500 to-indigo-600','from-cyan-500 to-blue-600','from-emerald-500 to-teal-600','from-slate-600 to-slate-800','from-violet-500 to-purple-600','from-amber-500 to-orange-600'];
    const selectClass='saas-select w-full h-9 px-2.5 text-[13px] rounded-lg border border-slate-200 bg-white text-slate-700 hover:border-slate-300 focus:border-blue-500 transition-colors outline-none cursor-pointer';
    return `<tr data-shop="${id}" class="group transition-colors ${store.checked?'bg-blue-50/25 hover:bg-blue-50/50':'hover:bg-slate-50/90'}">
      <td class="py-3.5 pl-5 pr-3"><div class="flex items-center gap-3"><input data-field="checked" type="checkbox" class="saas-checkbox" ${store.checked?'checked':''} ${disabled?'disabled':''}><div class="w-8 h-8 rounded-lg bg-gradient-to-br ${palettes[index%palettes.length]} text-white font-bold text-xs flex items-center justify-center shrink-0 shadow-2xs">${esc(store.name.charAt(0).toUpperCase())}</div><div class="min-w-0 flex-1 [contain:inline-size]">
        <div class="flex items-center gap-3 ${store.task?'mb-1':''}"><span class="flex-1 font-semibold text-slate-900 truncate" title="${esc(store.name)}">${esc(store.name)}${store.enabled?'':'（停用）'}</span>${badge(store.task?.status,store.task?.checkOnly)}</div>
        <button type="button" data-action="brand" ${disabled?'disabled':''} title="${esc(store.settings?.shopBrand?.name||'跟随商品，品牌为空时使用无品牌')}"
          class="block max-w-full truncate mt-1 text-xs text-blue-600 hover:text-blue-700 disabled:text-slate-400 cursor-pointer">${store.settings?.shopBrand?'品牌 · '+esc(store.settings.shopBrand.name):'选择品牌'} ▾</button>
        ${progress(store)}
      </div></div></td>
      ${publishCells(store,groups,selectClass,running,disabled,preview,loadingFreight)}</tr>`;
  }
  function freightOptions({freight,settings}){
    const id=settings.freightId;
    return option('',freight?'请选择模板':'点击加载模板',id)+(freight?.items||[]).map(f=>option(f.id,f.name,id)).join('');
  }
  function publishCells(store,groups,selectClass,running,disabled,preview,loadingFreight){
    const settings=store.settings||{};
    const groupOptions=option('','请选择分组',settings.groupId)+groups.map(g=>option(g.id,g.name+'（'+g.count+'）',settings.groupId)).join('');
    const action=running?(store.task.independent===false?`<span class="h-8 px-2 text-xs text-slate-500 inline-flex items-center">远程批次</span><button data-action="result" class="h-8 px-2.5 rounded-lg text-xs font-medium text-blue-600 hover:bg-blue-50 transition-colors cursor-pointer">结果</button>`:
      `<button data-action="stop" class="h-8 px-3 rounded-lg text-xs font-medium text-amber-700 bg-amber-50/90 hover:bg-amber-100 border border-amber-200/80 inline-flex items-center gap-1 transition-colors cursor-pointer"><i data-lucide="pause" class="w-3 h-3 fill-current"></i><span>停止</span></button><button data-action="result" class="h-8 px-2.5 rounded-lg text-xs font-medium text-blue-600 hover:bg-blue-50 transition-colors cursor-pointer">结果</button>`):
      store.task?`<button data-action="result" class="h-8 px-3 rounded-lg text-xs font-medium text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200/80 inline-flex items-center gap-1 transition-colors cursor-pointer"><i data-lucide="file-check-2" class="w-3.5 h-3.5"></i><span>查看结果</span></button><button data-action="start" title="${preview?'再次预检':'开始新任务'}" ${!store.enabled?'disabled':''} class="h-8 w-8 rounded-lg text-slate-400 hover:text-blue-600 hover:bg-slate-100 inline-flex items-center justify-center transition-colors cursor-pointer"><i data-lucide="rotate-ccw" class="w-3.5 h-3.5"></i></button>`:
      `<button data-action="start" ${!store.enabled?'disabled':''} class="h-8 px-3.5 rounded-lg text-xs font-semibold text-white bg-brand hover:bg-brand-hover disabled:bg-slate-300 shadow-2xs inline-flex items-center gap-1 transition-colors cursor-pointer"><i data-lucide="play" class="w-3 h-3 fill-current"></i><span>${preview?'预检':'开始'}</span></button><button disabled class="h-8 px-2.5 rounded-lg text-xs font-medium text-slate-400">日志</button>`;
    return `<td class="py-3.5 px-3"><select data-field="groupId" class="${selectClass}" ${disabled?'disabled':''}>${groupOptions}</select></td>
      <td class="py-3.5 px-3"><div class="flex items-center gap-1.5 [contain:inline-size]">
        <select data-field="freightId" class="${selectClass} min-w-0 flex-1 text-ellipsis" ${disabled?'disabled':''}>${freightOptions(store)}</select>
        <button type="button" data-action="refresh-freight" title="刷新运费模板" aria-label="刷新运费模板" aria-busy="${loadingFreight}" ${disabled||loadingFreight?'disabled':''}
          class="inline-flex items-center justify-center w-9 h-9 shrink-0 rounded-lg border border-slate-200 bg-white text-slate-500 hover:bg-blue-50 hover:text-blue-600 hover:border-blue-200 focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-50 cursor-pointer transition-colors"><i data-lucide="refresh-cw" class="w-4 h-4"></i></button>
      </div></td>
      <td class="py-3.5 px-3"><input data-field="count" type="number" min="1" step="1" placeholder="全部" value="${esc(settings.count)}" class="w-full h-9 px-2.5 text-[13px] rounded-lg border border-slate-200 bg-white text-slate-700 focus:border-blue-500 outline-none tabular-nums" ${disabled?'disabled':''}></td>
      <td class="py-3.5 px-3"><select data-field="saleType" class="${selectClass}" ${disabled?'disabled':''}>${modes.map(([v,l])=>option(v,l,settings.saleType)).join('')}</select></td>
      <td class="py-3.5 pl-3 pr-5 text-right whitespace-nowrap"><div class="inline-flex items-center justify-end gap-1.5">${action}</div></td>`;
  }
  // A group is only a view filter. Only the explicit window ID goes to the host.
  function profilePicker(group,select){
    let rows=[],saved;
    const key=w=>w.groupId?'id:'+w.groupId:w.groupName?'name:'+w.groupName:'none';
    function show(current){
      const shown=group.value?rows.filter(row=>key(row)===group.value):rows;
      const prior=!group.value&&saved&&!rows.some(w=>w.id===saved.id)
        ?option(saved.id,saved.name||'当前比特窗口',current):'';
      select.innerHTML=option('','选择比特窗口',current)+prior+shown.map(w=>option(w.id,
        (w.seq!=null?w.seq+' 号':'比特窗口')+(w.name?' · '+w.name:'')+(w.running?'（已打开）':''),current)).join('');
      if(!select.value)select.selectedIndex=0;
    }
    group.onchange=()=>show(select.value);
    return {
      update(list,preferred){
        const current=select.value||(!group.value&&preferred?.id)||'';
        const last=group.value,groups=new Map();
        rows=list;saved=preferred;
        for(const row of list){
          const id=key(row);
          const entry=groups.get(id)||{id,name:row.groupName||(row.groupId?'未命名分组':'未分组'),count:0};
          entry.count++;
          groups.set(id,entry);
        }
        const sorted=[...groups.values()].sort((a,b)=>a.name.localeCompare(b.name,'zh-CN',{numeric:true}));
        const seen=new Map();
        group.innerHTML=option('','全部分组（'+list.length+'）',last)+sorted.map(entry=>{
          const n=(seen.get(entry.name)||0)+1;
          seen.set(entry.name,n);
          return option(entry.id,entry.name+(n>1?' · '+n:'')+'（'+entry.count+'）',last);
        }).join('');
        // An old group or a window moved out of this group: require a new explicit choice.
        show(last&&!groups.has(last)?'':current);
      },
      choose(id){
        if(!rows.some(row=>row.id===id&&key(row)===group.value))group.value='';
        show(id);
      }
    };
  }
  window.ListingComponents={profilePicker,esc,active,option,badge,tab,filterPill,progress,freightOptions,storeRow};
})();
