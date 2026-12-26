import {createIcons,PackageOpen,RefreshCw,ExternalLink,Link2,Monitor,ShieldCheck,Info,CloudDownload,Search,ChevronLeft,ChevronRight,ListChecks,ClipboardCheck,Boxes} from 'lucide';
const icons={PackageOpen,RefreshCw,ExternalLink,Link2,Monitor,ShieldCheck,Info,CloudDownload,Search,ChevronLeft,ChevronRight,ListChecks,ClipboardCheck,Boxes};
const api=window.listing, $=id=>document.getElementById(id);
let revision='',items=[],chosen='',records=[],busy=false,view='result',last=null,page=1;
const text=(tag,content,className='')=>{
  const el=document.createElement(tag);el.textContent=content;el.className=className;return el;
};
function empty(parent,icon,head,msg){
  const box=text('div','','empty'),symbol=text('i','');
  symbol.dataset.lucide=icon;box.append(symbol,text('strong',head),text('p',msg));
  parent.replaceChildren(box);createIcons({icons});
}
function note(message,alert=false){
  $('notice').textContent=message;
  $('notice').parentNode.classList.toggle('alert',alert);
}
function controls(){
  const profile=$('profile').value,ready=revision&&$('shop').value;
  for(const [id,active] of Object.entries({refresh:true,profile:true,open:profile,connect:profile,shop:revision,
    read:ready,prev:ready&&page>1,next:ready&&items.length,check:ready&&chosen,search:items.length}))
    $(id).disabled=busy||!active;
  for(const row of $('rows').querySelectorAll('button'))row.disabled=busy;
  $('status').textContent=revision?'当前登录已核实':'待连接';
  $('status').dataset.ok=String(!!revision);
}
async function run(message,action){
  if(busy)return;
  busy=true;controls();note(message);
  try{await action();}
  catch(error){
    const errorText=String(error.message||'').split('Error: ').pop();
    if(/登录|窗口已|店铺授权|验证/.test(errorText))reset();
    note(errorText||'查询暂未完成，请重试',true);
  }finally{busy=false;controls();}
}
function reset(keepShop=false){
  if(!keepShop){
    revision='';$('shop').replaceChildren(new Option('连接后选择店铺',''));
    $('context').textContent='从当前比特窗口读取已授权的抖店';
  }
  last=null;records=[];items=[];chosen='';page=1;$('search').value='';
  showItems();show('result');controls();
}
function showItems(){
  const filter=$('search').value.trim().toLowerCase();
  const display=items.filter(x=>(x.title+' '+x.code).toLowerCase().includes(filter));
  $('counter').textContent=revision?'第 '+page+' 页 · '+display.length+' 件':'尚未读取';
  const rows=$('rows');rows.replaceChildren();
  if(!display.length){
    empty(rows,'boxes',filter?'没有匹配的商品':items.length?'暂无商品':'等待读取商品',
      filter?'请换个关键词。':revision?'选择目标店铺，再点击“读取商品”。':'选择左侧窗口，读取登录与店铺后即可查看货源。');return;
  }
  for(const item of display){
    const row=text('button','','row'+(item.key===chosen?' selected':''));
    row.append(text('span',item.title||'未命名商品'),text('small',item.code?'货号 '+item.code:'未提供货号'));
    row.onclick=()=>{chosen=item.key;last=null;showItems();show('result');controls();};
    rows.append(row);
  }
}
const date=at=>new Date(at).toLocaleString('zh-CN',{hour12:false});
function show(tab){
  view=tab;
  for(const id of ['result','history'])$(id).classList.toggle('active',tab===id);
  const report=$('report');report.replaceChildren();
  if(view==='history'){
    if(!records.length)return empty(report,'clipboard-check','本店暂无记录','完成预检后，可在这里查看这家店的本机记录。');
    for(const rec of records){
      const row=text('button','','row');
      row.append(text('span',rec.report.title),text('small',date(rec.at)+' · '+(rec.report.issues.length?'需核对':'已检查')+' · 未提交'));
      row.onclick=()=>{last=rec;chosen='';showItems();show('result');controls();};
      report.append(row);
    }
    return;
  }
  if(!last){
    const selected=items.find(x=>x.key===chosen);
    return empty(report,'clipboard-check',selected?.title||'还没有预检结果',selected?'点击“开始预检”，检查当前商品。':'选择一件商品，查看 SKU、图片、类目属性和运费模板。');
  }
  const r=last.report,p=r.photos;
  report.append(text('small',r.shop+' · '+date(last.at)),text('h2',r.title));
  report.append(text('div',(r.issues.length?r.issues.length+' 项需核对':'本地检查通过')+' · 未提交','verdict'+(r.issues.length?' issue':'')));
  for(const line of [...r.issues,...r.warnings,...p.errors.map(x=>'第 '+x.index+' 张 · '+x.reason)])report.append(text('p',line));
  for(const [name,value] of [['SKU',r.skuCount+' 条'],['主图 / 详情图 / SKU 图',[r.mainCount,r.detailCount,r.skuPictureCount].join(' / ')],
    ['图片校验',p.verified+' / '+p.total+' 张'],['本地压缩',p.changed+' 张'],['处理后最大',p.largest?(p.largest/1000000).toFixed(2)+' MB':'—'],
    ['抖店叶类目',r.category||'待核对'],['运费模板',r.freightCount+' 个']]){
    const row=text('div','','stat');row.append(text('span',name),text('b',value));report.append(row);
  }
  report.scrollTop=0;
}
$('profile').onchange=()=>{reset();note('只连接所选的本机窗口。请使用 Mac 专属比特环境。');};
$('refresh').onclick=()=>run('正在读取本机比特窗口…',async()=>{
  const prev=$('profile').value;
  reset();
  const rows=await api.profiles();
  $('profile').replaceChildren(new Option('选择窗口',''),...rows.map(r=>new Option((r.online?'● ':'')+r.seq+'  '+r.name,r.key)));
  if(rows.some(r=>r.key===prev))$('profile').value=prev;
  note('仅做本机预检，不上架商品，不领取 Windows 任务。请使用 Mac 专属比特窗口。');
});
$('open').onclick=()=>run('正在打开所选窗口…',async()=>{
  reset();await api.open($('profile').value);note('请在比特窗口完成聚水潭登录或验证，再读取登录与店铺。');
});
$('connect').onclick=()=>run('正在验证当前窗口的店铺授权…',async()=>{
  reset();
  const result=await api.connect($('profile').value);revision=result.revision;
  $('shop').replaceChildren(new Option('选择一家店铺',''),...result.shops.map(s=>new Option(s.name,s.id)));
  $('shop').value=result.selected||(result.shops.length===1?result.shops[0].id:'');
  $('context').textContent='已连接 · '+result.shops.length+' 家可用店铺';
  note('店铺授权已核实。读取分销商品后，可以逐件预检。');
});
$('shop').onchange=()=>{reset(true);note('当前仅检查选定店铺。');};
const selection=()=>({revision,shop:$('shop').value});
function read(n){
  run('正在读取聚水潭分销商品…',async()=>{
    const data=await api.products({...selection(),page:n});
    items=data.items;records=data.history;page=n;last=null;chosen='';$('search').value='';
    showItems();show('result');note(items.length?'读取完成。选中商品后点击“开始预检”，不会发起真实上架。':'本页没有商品。');
  });
}
$('read').onclick=()=>read(1);
$('prev').onclick=()=>read(page-1);$('next').onclick=()=>read(page+1);
$('search').oninput=()=>{chosen='';last=null;showItems();show('result');controls();};
$('result').onclick=()=>show('result');$('history').onclick=()=>show('history');
$('check').onclick=()=>run('正在读取商品、核对类目规则并处理图片…',async()=>{
  last=await api.check({...selection(),item:chosen});
  records.unshift(last);show('result');
  note('预检已完成。只写入本机检查记录，未提交商品。');
});
api.version().then(v=>$('version').textContent='v'+v);
$('refresh').click();
