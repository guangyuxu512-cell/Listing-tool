// Progress updates touch only the relevant store row. Rebuilding all rows for
// each event becomes expensive when dozens of stores are active at once.
function createProgressView(document) {
  const entries=new Map();
  function update(shopId,progress){
    const entry=entries.get(String(shopId));
    if(!entry||!progress)return;
    if(!entry.line){
      entry.line=document.createElement('div');entry.line.className='progress-line';
      entry.bar=document.createElement('progress');entry.text=document.createElement('span');
      entry.line.append(entry.bar,entry.text);entry.row.append(entry.line);
    }
    entry.bar.max=progress.total||1;entry.bar.value=progress.completed||0;
    entry.text.textContent=(progress.phase==='check'?'准备 ':'提交 ')+progress.completed+'/'+progress.total+
      (progress.phase==='check'?'':'　已提交 '+progress.success+'　失败 '+progress.failed+
        (progress.uncertain?'　待确认 '+progress.uncertain:'')+(progress.deferred?'　暂缓 '+progress.deferred:'')+
        (progress.current?'　'+progress.current:''));
  }
  return {
    reset(){entries.clear();},
    bind(shopId,row,progress){entries.set(String(shopId),{row});update(shopId,progress);},
    update
  };
}
