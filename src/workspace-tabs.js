// One renderer and one workspace per BitBrowser profile; switching tabs never
// starts, stops, or transfers a workspace's jobs.
export class WorkspaceTabs {
  constructor(onChange=()=>{}){this.items=new Map();this.activeId='';this.onChange=onChange;}
  add(id,record){
    if(this.items.has(id))throw new Error('工作区已存在');
    const profileId=String(record.profileId||'').toLowerCase();
    if(profileId&&this.forProfile(profileId))throw new Error('此比特窗口已添加');
    const item={...record,id,profileId,shopCount:0,runningCount:0};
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
  select(id){if(!this.items.has(id))throw new Error('工作区不存在');this.activeId=id;this.notify();return this.items.get(id);}
  update(id,{title,shopCount,runningCount}){
    const item=this.items.get(id);if(!item)return;
    if(typeof title==='string'&&title)item.title=title.slice(0,120);
    if(Number.isSafeInteger(shopCount)&&shopCount>=0)item.shopCount=shopCount;
    if(Number.isSafeInteger(runningCount)&&runningCount>=0)item.runningCount=runningCount;
    this.notify();
  }
  snapshot(){return {activeId:this.activeId,tabs:[...this.items.values()].map(({id,title,shopCount,runningCount})=>
    ({id,title:title||'聚水潭账号',shopCount,runningCount}))};}
  notify(){this.onChange(this.snapshot());}
}
