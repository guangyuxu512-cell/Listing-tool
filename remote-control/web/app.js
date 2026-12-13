const $=id=>document.getElementById(id);
let workers=[],tasks=[];
const labels={queued:'等待窗口',running:'执行中',completed:'已完成',attention:'需处理',cancelled:'已取消',success:'成功',failed:'失败',uncertain:'待核对',deferred:'暂缓'};
const cell=(row,text)=>{const td=document.createElement('td');td.textContent=String(text??'');row.append(td);return td;};
const button=(text,handler)=>{const b=document.createElement('button');b.textContent=text;b.onclick=handler;return b;};
function status(text,bad=false){$('status').textContent=text;$('status').className=bad?'muted bad':'muted';}
async function request(path,method='GET',body){
  const response=await fetch('/listing/admin/'+path,{method,headers:body===undefined?{}:{'Content-Type':'application/json'},
    body:body===undefined?undefined:JSON.stringify(body),cache:'no-store'});
  const data=await response.json();if(!response.ok)throw new Error(data.error||'请求失败');return data;
}
async function copyInput(input){if(!input.value)return;try{await navigator.clipboard.writeText(input.value);}
  catch{input.select();document.execCommand('copy');}status('已复制');}
async function copy(id){return copyInput($(id));}
function credentials(data,name){
  $('credentialName').textContent=name;$('aiToken').value=data.aiToken||'';$('pairCode').value=data.pairCode||'';
  for(const id of ['aiToken','pairCode'])$(id).parentElement.hidden=!$(id).value;
  $('credentials').hidden=false;
}
function renderWorkers(){
  const body=$('workers');body.replaceChildren();
  if(!workers.length){const row=document.createElement('tr');const td=cell(row,'暂无窗口');td.colSpan=4;td.className='empty';body.append(row);return;}
  for(const worker of workers){
    const row=document.createElement('tr');cell(row,worker.name);const state=cell(row,worker.online?'程序在线':worker.paired?'程序离线':'待配对');
    state.className=worker.online?'good':'muted';const tokenCell=cell(row,'');tokenCell.className='token-cell';
    if(worker.aiToken){const inline=document.createElement('div');inline.className='token-inline';
      const input=document.createElement('input');input.readOnly=true;input.value=worker.aiToken;
      input.setAttribute('aria-label',worker.name+' AI Token');inline.append(input,button('复制',()=>copyInput(input)));tokenCell.append(inline);
    }else{tokenCell.textContent='重置后可见';tokenCell.className+=' muted';}
    const actions=cell(row,'');actions.className='worker-actions';
    actions.append(button('重新配对',async()=>{if(!confirm('重新配对会重置 AI Token，继续？'))return;
      try{const x=await request('workers/'+worker.workerId+'/pair','POST',{});credentials(x,worker.name);await refresh();}catch(e){status(e.message,true);}}));
    actions.append(button('重置 AI Token',async()=>{if(!confirm('原 AI Token 将失效，继续？'))return;
      try{const x=await request('workers/'+worker.workerId+'/rotate-ai','POST',{});credentials(x,worker.name);}catch(e){status(e.message,true);}}));
    body.append(row);
  }
}
async function showDetails(task){
  $('details').hidden=false;const holder=$('resultList');holder.replaceChildren();
  holder.textContent='加载中…';let detail;
  try{detail=await request('tasks/'+task.taskId);}catch(error){holder.textContent=error.message;return;}
  holder.replaceChildren();const rows=detail.results||[];
  if(!rows.length){holder.textContent=detail.message||'暂无商品结果';return;}
  if(detail.message){const note=document.createElement('p');note.textContent=detail.message;holder.append(note);}
  rows.sort((a,b)=>Number(b.status==='uncertain')-Number(a.status==='uncertain'));
  for(const item of rows){const row=document.createElement('div');row.className='result';
    const title=document.createElement('strong');title.textContent=item.title||item.productId;
    if(item.status==='uncertain')title.className='bad';
    const text=document.createElement('span');text.textContent=(labels[item.status]||item.status)+(item.message?'：'+item.message:'');
    row.append(title,text);holder.append(row);}
}
function renderTasks(){
  const body=$('tasks');body.replaceChildren();
  if(!tasks.length){const row=document.createElement('tr');const td=cell(row,'暂无任务');td.colSpan=5;td.className='empty';body.append(row);return;}
  for(const task of tasks){
    const row=document.createElement('tr');cell(row,task.requestId);cell(row,workers.find(x=>x.workerId===task.workerId)?.name||'窗口');
    const ended=task.status==='attention'&&!task.requiresReview;
    const state=cell(row,ended?'已结束':labels[task.status]||task.status);
    state.className=task.status==='completed'?'good':task.requiresReview?'bad':'';
    const summary=task.summary||{},progress=task.progress||{};
    const count=task.status==='running'&&Number.isInteger(progress.total)?'已处理 '+(progress.completed||0)+' / '+progress.total:
      '成功 '+(summary.success||0)+' · 失败 '+(summary.failed||0)+(summary.deferred?' · 暂缓 '+summary.deferred:'');
    const detail=cell(row,Object.keys(summary).length?count:task.message||count);
    if(summary.uncertain){
      const flag=document.createElement('strong');flag.className='bad';
      flag.textContent='待核对 '+summary.uncertain+' · ';detail.prepend(flag);
    }
    const actions=cell(row,'');actions.append(button('查看',()=>showDetails(task)));
    if(task.status==='queued')actions.append(button('取消',async()=>{if(!confirm('取消这个排队任务？'))return;
      try{await request('tasks/'+task.taskId+'/cancel','POST',{});await refresh();}catch(e){status(e.message,true);}}));
    if(task.status==='running'&&!task.stopRequested)actions.append(button('停止',async()=>{
      try{await request('tasks/'+task.taskId+'/stop','POST',{});await refresh();}catch(e){status(e.message,true);}}));
    if(task.requiresReview)actions.append(button('已核对',async()=>{if(!confirm('确认已核对店铺实际结果？'))return;
      try{await request('tasks/'+task.taskId+'/acknowledge','POST',{});await refresh();}catch(e){status(e.message,true);}}));
    body.append(row);
  }
}
async function refresh(){
  try{const [a,b]=await Promise.all([request('workers'),request('tasks')]);workers=a.workers;tasks=b.tasks;renderWorkers();renderTasks();status('已连接');}
  catch(error){status(error.message,true);}
}
$('create').onclick=async()=>{const name=$('workerName').value.trim();if(!name){status('请填写窗口名称',true);return;}
  try{const result=await request('workers','POST',{name});$('workerName').value='';credentials(result,name);await refresh();}
  catch(error){status(error.message,true);}};
$('copyBase').onclick=()=>copy('base');
for(const b of document.querySelectorAll('[data-copy]'))b.onclick=()=>copy(b.dataset.copy);
$('closeCredentials').onclick=()=>{$('aiToken').value='';$('pairCode').value='';$('credentials').hidden=true;};
$('closeDetails').onclick=()=>$('details').hidden=true;
$('refresh').onclick=refresh;
request('config').then(data=>{$('base').value=data.base;return refresh();}).catch(error=>status(error.message,true));
setInterval(()=>{if(!document.hidden)refresh();},15000);
