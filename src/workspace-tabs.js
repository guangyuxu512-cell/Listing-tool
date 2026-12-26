// One renderer and one workspace per BitBrowser profile; switching or hiding
// a tab never starts, stops, or transfers a workspace's jobs.
export function savedTabProfiles(layout){
  const seen=new Set(),profiles=[];
  for(const row of Array.isArray(layout?.tabs)?layout.tabs:[]){
    const id=String(row?.id||'').toLowerCase();
    if(!/^[a-f0-9]{32}$/.test(id)||seen.has(id))continue;
    seen.add(id);profiles.push({id,name:String(row.title||'比特窗口').slice(0,120)});
  }
  return profiles;
}

export class WorkspaceTabs {
  constructor(onChange=()=>{},sessionStatus){this.sessionStatus=sessionStatus;this.items=new Map();this.activeId='';this.onChange=onChange;}
  add(id,record){
    if(this.items.has(id))throw new Error('工作区已存在');
    const profileId=String(record.profileId||'').toLowerCase();
    if(profileId&&this.forProfile(profileId))throw new Error('此比特窗口已添加');
    const item={...record,id,profileId,visible:true,shopCount:0,runningCount:0};
    this.items.set(id,item);if(!this.activeId)this.activeId=id;this.notify();return item;
  }
  bind(id,profileId,title){
    const item=this.items.get(id);if(!item)throw new Error('工作区不存在');
    const key=String(profileId||'').toLowerCase(),owner=this.forProfile(key);
    if(key&&owner&&owner.id!==id)throw new Error('此比特窗口已添加');
    item.profileId=key;if(title)item.title=String(title);this.notify();
  }
  forProfile(id){const key=String(id||'').toLowerCase();return key?[...this.items.values()].find(item=>item.profileId===key):null;}
  forSender(id){return [...this.items.values()].find(item=>item.view.webContents.id===id);}
  select(id){const item=this.items.get(id);if(!item)throw new Error('工作区不存在');
    item.visible=true;this.activeId=id;this.notify();return item;}
  hide(id){
    const item=this.items.get(id);if(!item)throw new Error('工作区不存在');
    item.visible=false;
    if(this.activeId===id)this.activeId=[...this.items.values()].find(row=>row.visible)?.id||'';
    this.notify();return item;
  }
  restore(layout){
    if(!layout||!Array.isArray(layout.tabs))return;
    const visible=new Set(layout.tabs.map(row=>String(row?.id||'').toLowerCase()));
    for(const item of this.items.values())item.visible=visible.has(item.id);
    const requested=String(layout.activeId||'').toLowerCase();
    this.activeId=this.items.get(requested)?.visible?requested:
      ([...this.items.values()].find(item=>item.visible)?.id||'');
    this.notify();
  }
  update(id,{title,shopCount,runningCount}){
    const item=this.items.get(id);if(!item)return;
    if(typeof title==='string'&&title)item.title=title.slice(0,120);
    if(Number.isSafeInteger(shopCount)&&shopCount>=0)item.shopCount=shopCount;
    if(Number.isSafeInteger(runningCount)&&runningCount>=0)item.runningCount=runningCount;
    this.notify();
  }
  snapshot(){return {activeId:this.activeId,tabs:[...this.items.values()].filter(item=>item.visible).map(({id,title,profileId,shopCount,runningCount})=>{
    const row={id,title:title||'聚水潭账号',shopCount,runningCount};
    if(this.sessionStatus)row.sessionStatus=this.sessionStatus(profileId);
    return row;
  })};}
  notify(){this.onChange(this.snapshot());}
}
