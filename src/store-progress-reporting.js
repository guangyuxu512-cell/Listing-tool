import fs from 'node:fs/promises';
import path from 'node:path';
import writeFileAtomic from 'write-file-atomic';
import {RemoteClient,normalizeRemoteBase,DEFAULT_REMOTE_BASE} from './remote-client.js';
import {identity} from './live-fetch.js';
import {writeRetryDelay} from './write-retry.js';

const taskId=/^[a-f0-9]{32}$/;
const accountId=/^[a-f0-9]{64}$/;
const shopId=/^[1-9]\d{0,31}$/;
const filename=/^[a-f0-9]{32}-[a-f0-9]{32}-[1-9]\d{0,31}\.json$/;
const terminal=new Set(['completed','failed','paused']);
const safeName=value=>typeof value==='string'&&value.length<=200&&!/[\u0000-\u001f\u007f]/.test(value)?value:'';
const count=value=>Number.isInteger(value)&&value>=0&&value<=100000?value:null;
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));

// Each window keeps one latest, durable snapshot per store task. Retries send
// the frozen snapshot, while a newer sequence can safely replace an older one.
export class StoreProgressReporting {
  constructor({store,directoryFor,clientFactory=base=>new RemoteClient(base),now=Date.now,intervalMs=12000,
    writeAtomic=writeFileAtomic,waitBeforeRetry=wait}){
    Object.assign(this,{store,directoryFor,clientFactory,now,intervalMs,writeAtomic,waitBeforeRetry});
    this.active=new Map();this.locks=new Map();this.updates=new Map();this.cursor='';this.timer=null;this.closed=false;this.ticking=false;
  }
  start(){
    if(this.timer)return;
    this.closed=false;
    this.timer=setInterval(()=>{void this.tick();},this.intervalMs);
    this.timer.unref?.();void this.tick();
  }
  close(){
    this.closed=true;clearInterval(this.timer);this.timer=null;
    return Promise.allSettled([...this.updates.values(),...this.locks.values()]);
  }
  async scope(){
    const state=await this.store.read(),profileId=String(state.vendor?.profileId||'');
    if(!taskId.test(profileId)||!state.vendor?.secret||!state.cloud?.base)return null;
    let accountKey;try{accountKey=identity(JSON.parse(this.store.decrypt(state.vendor.secret)).token).key;}catch{return null;}
    if(!accountId.test(accountKey))return null;
    const remote=state.remote||{},paired=remote.profileId===profileId&&remote.accountKey===accountKey&&taskId.test(remote.workerId||'');
    let relayBase;try{relayBase=normalizeRemoteBase(paired?remote.base||DEFAULT_REMOTE_BASE:DEFAULT_REMOTE_BASE);}catch{return null;}
    return {profileId,accountKey,libraryBase:state.cloud.base,relayBase,workerId:paired?remote.workerId:''};
  }
  file(scope,task,shop){return path.join(this.directoryFor(scope.accountKey),'store-progress',scope.profileId+'-'+task+'-'+shop+'.json');}
  async writeSnapshot(file,value){
    const data=JSON.stringify(value);
    for(let attempt=0;;attempt++){
      try{return await this.writeAtomic(file,data,{mode:0o600});}
      catch(error){
        const delay=writeRetryDelay(error,attempt);
        if(delay===null)throw error;
        await this.waitBeforeRetry(delay);
      }
    }
  }
  async mutate(file,fn){
    const old=this.locks.get(file)||Promise.resolve();
    const current=old.catch(()=>{}).then(async()=>{
      let row=null;try{row=JSON.parse(await fs.readFile(file,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}
      const next=await fn(row);
      if(next){await fs.mkdir(path.dirname(file),{recursive:true});await this.writeSnapshot(file,next);}
      return next;
    });
    this.locks.set(file,current);
    try{return await current;}finally{if(this.locks.get(file)===current)this.locks.delete(file);}
  }
  async update(task,shop,change={},expected={}){
    if(this.closed)return;
    task=String(task||'');shop=String(shop||'');
    if(!taskId.test(task)||!shopId.test(shop))return;
    const key=task+':'+shop,previous=this.updates.get(key)||Promise.resolve();
    const current=previous.catch(()=>{}).then(()=>this.updateOne(task,shop,change,expected));
    this.updates.set(key,current);
    try{return await current;}finally{if(this.updates.get(key)===current)this.updates.delete(key);}
  }
  async updateOne(task,shop,change,expected){
    const scope=await this.scope();if(!scope)return;
    if((expected.profileId&&expected.profileId!==scope.profileId)||
      (expected.accountKey&&expected.accountKey!==scope.accountKey))return;
    const key=scope.profileId+':'+task+':'+shop,file=this.file(scope,task,shop);
    let active=this.active.get(key);
    if(!active){
      let saved;try{saved=JSON.parse(await fs.readFile(file,'utf8'));}catch{}
      if(saved?.scope&&(saved.scope.profileId!==scope.profileId||saved.scope.accountKey!==scope.accountKey||
        saved.scope.libraryBase!==scope.libraryBase))return;
      active={scope,task,shop,file,last:saved?.last||{shopName:'',completedCount:0,totalCount:0,status:'waiting'},lastStaged:0,revision:0};
      this.active.set(key,active);
    }
    if(['completed','failed'].includes(active.last.status)&&['waiting','working'].includes(change.status)){
      this.active.delete(key);return;
    }
    active.revision++;
    const name=safeName(change.shopName);
    const completed=count(change.completedCount),total=count(change.totalCount);
    if(name)active.last.shopName=name;
    if(total!==null&&completed!==null&&completed<=total){active.last.completedCount=completed;active.last.totalCount=total;}
    if(count(change.uncertain)!==null&&count(change.deferred)!==null)
      active.last.pendingCount=change.uncertain+change.deferred;
    if(['waiting','working','completed','failed','paused'].includes(change.status))active.last.status=change.status;
    if(active.last.status==='completed'&&(active.last.pendingCount>0||
      (active.last.totalCount>0&&active.last.completedCount<active.last.totalCount)))active.last.status='paused';
    if(!active.lastStaged||this.now()-active.lastStaged>=10000||terminal.has(active.last.status)){
      const snapshot={...active.last};active.lastStaged=this.now();
      await this.stage(active,snapshot);
      if(terminal.has(snapshot.status))this.active.delete(key);
      void this.flush();
    }
  }
  async stage(active,snapshot,guard){
    const observed=new Date(this.now()).toISOString();
    return this.mutate(active.file,async row=>{
      if(guard&&!await guard(row))return null;
      if(row?.scope&&(row.scope.profileId!==active.scope.profileId||row.scope.accountKey!==active.scope.accountKey||
        row.scope.libraryBase!==active.scope.libraryBase))throw new Error('店铺进度来源已变化');
      const sequence=(Number.isSafeInteger(row?.sequence)?row.sequence:0)+1;
      const data={taskId:active.task,shopId:active.shop,shopName:snapshot.shopName,
        libraryBase:active.scope.libraryBase,sequence,occurredAt:observed,status:snapshot.status,
        completedCount:snapshot.completedCount,totalCount:snapshot.totalCount};
      return {...row,scope:row?.scope||active.scope,sequence,last:snapshot,pending:data};
    });
  }
  // Older clients could re-open a paused batch with another shop's events.
  // Correct its display only. Never infer product results or resume a job.
  async pauseFinished(file,row,scope,views){
    const [profile,task,shop]=path.basename(file,'.json').split('-');
    const last=row.last;
    if(!views?.[task]?.finishedAt||profile!==scope.profileId||row.scope.workerId!==scope.workerId||row.rejected||
      !Number.isSafeInteger(row.sequence)||row.sequence<1||!['waiting','working'].includes(last?.status)||
      count(last.completedCount)===null||count(last.totalCount)===null||last.completedCount>=last.totalCount)return;
    return this.stage({file,scope,task,shop},{...last,status:'paused'},async current=>{
      if(current?.sequence!==row.sequence||current.pending||current.rejected||current.last?.status!==last.status||
        current.scope?.workerId!==scope.workerId||current.scope.relayBase!==scope.relayBase)return false;
      const state=await this.store.read(),remote=state.remote,view=state.remoteTaskViews?.[task];
      return view?.taskId===task&&view.profileId===profile&&view.accountKey===scope.accountKey&&
        ['attention','stopped','error'].includes(view.status)&&Number.isFinite(Date.parse(view.finishedAt))&&
        Array.isArray(view.targets)&&view.targets.some(target=>target?.shopId===shop)&&
        remote?.workerId===scope.workerId&&remote.accountKey===scope.accountKey&&remote.profileId===profile&&
        normalizeRemoteBase(remote.base||DEFAULT_REMOTE_BASE)===scope.relayBase&&
        state.vendor?.profileId===profile&&state.cloud?.base===scope.libraryBase&&
        !remote.activeTasks?.[task]&&remote.active?.taskId!==task&&
        !this.active.has(profile+':'+task+':'+shop)&&!this.updates.has(task+':'+shop)&&!this.closed;
    });
  }
  async progress(task,value,expected={}){
    if(!value?.shopId)return;
    const publishing=value.phase!=='check';
    const waiting=!publishing||/等待.*验证|限频.*等待/.test(String(value.current||''));
    return this.update(task,value.shopId,{shopName:value.shopName,status:waiting?'waiting':'working',
      ...(publishing?{completedCount:value.completed,totalCount:value.total,
        uncertain:value.uncertain??0,deferred:value.deferred??0}:{})},expected);
  }
  async task({taskId:task,targets=[],outcome=null,profileId,accountKey}){
    if(!taskId.test(String(task||'')))return;
    const results=await Promise.allSettled(targets.map(target=>{
      const shop=String(target.shopId||'');
      const rows=(outcome?.tasks||[]).filter(row=>String(row.shopId)===shop);
      const observed=rows.find(row=>safeName(row.shopName));
      const done=rows.length>0&&rows.every(row=>row.status==='success'||row.status==='failed');
      const state=!outcome?'waiting':done?'completed':
        outcome.requiresReview||outcome.status==='stopped'||outcome.autoResume||
        rows.some(row=>['uncertain','deferred','queued'].includes(row.status))?'paused':
          outcome.status==='error'?'failed':'completed';
      return this.update(task,shop,{shopName:observed?.shopName||target.shopName,status:state},{profileId,accountKey});
    }));
    const failed=results.find(result=>result.status==='rejected');
    if(failed)throw failed.reason;
  }
  async local(item){
    const states={queued:'waiting',starting:'waiting',recovering:'waiting',running:'working',stopping:'waiting',
      attention:'paused',stopped:'paused',error:'failed',finished:'completed'};
    const status=states[item?.status];if(!status)return;
    // Final result lists can include older unresolved items; only the live
    // per-task progress may determine this task's completed/total counts.
    return this.update(item.id,item.shopId,{shopName:item.shopName,status},item);
  }
  async tick(){
    if(this.ticking||this.closed)return;
    this.ticking=true;
    try{
      const now=this.now(),scope=await this.scope();if(this.closed)return;
      await Promise.allSettled([...this.active.entries()].map(async([key,active])=>{
        if(!scope||scope.profileId!==active.scope.profileId||scope.accountKey!==active.scope.accountKey||
          scope.libraryBase!==active.scope.libraryBase){
          await this.stage(active,{...active.last,status:'paused'});this.active.delete(key);return;
        }
        if(now-active.lastStaged<10000)return;
        const snapshot={...active.last},revision=active.revision;
        active.lastStaged=now;await this.stage(active,snapshot);
        // A failed terminal write stays active for a later retry. Once that
        // retry succeeds it must stop generating new terminal snapshots; keep
        // the entry if any newer update arrived while the write was in flight.
        if(terminal.has(snapshot.status)&&this.active.get(key)===active&&active.revision===revision)
          this.active.delete(key);
      }));
      await this.flush();
    }catch{}finally{this.ticking=false;}
  }
  async flush(){
    if(this.closed)return;
    if(this.sending){this.flushAgain=true;return;}
    this.sending=true;
    try{
      const state=await this.store.read(),scope=await this.scope(),remote=state.remote;
      if(!scope||!remote?.workerToken||remote.profileId!==scope.profileId||remote.accountKey!==scope.accountKey||
        !taskId.test(remote.workerId||''))return;
      const folder=path.join(this.directoryFor(scope.accountKey),'store-progress');
      let names;try{names=(await fs.readdir(folder)).filter(name=>filename.test(name)).sort();}catch{return;}
      const entries=[];
      const ordered=[...names.filter(name=>name>this.cursor),...names.filter(name=>name<=this.cursor)];
      for(const name of ordered){
        const file=path.join(folder,name);let row;
        try{row=JSON.parse(await fs.readFile(file,'utf8'));}catch{continue;}
        if(row?.scope?.profileId!==scope.profileId||row.scope.accountKey!==scope.accountKey||
          row.scope.libraryBase!==scope.libraryBase||row.scope.relayBase!==scope.relayBase||
          (row.scope.workerId&&row.scope.workerId!==remote.workerId))continue;
        if(!row.pending){
          if(!state.remoteTaskViews||terminal.has(row.last?.status))continue;
          try{row=await this.pauseFinished(file,row,scope,state.remoteTaskViews);}catch{continue;}
          if(!row?.pending)continue;
        }
        entries.push({file,data:row.pending});this.cursor=name;if(entries.length===100)break;
      }
      if(!entries.length)return;
      if(this.closed)return;
      const client=this.clientFactory(scope.relayBase),token=this.store.decrypt(remote.workerToken);
      const response=await client.storeProgress(token,{profileId:scope.profileId,progress:entries.map(x=>x.data)});
      if(this.closed||!Array.isArray(response?.items))return;
      const acks=new Map(response.items.map(item=>[`${item.taskId}:${item.shopId}:${item.sequence}`,item.status]));
      await Promise.allSettled(entries.map(({file,data})=>{
        const status=acks.get(`${data.taskId}:${data.shopId}:${data.sequence}`);
        if(!['saved','duplicate','conflict','invalid'].includes(status))return null;
        return this.mutate(file,row=>{
          if(row?.pending?.sequence!==data.sequence)return null;
          return {...row,pending:null,...(['conflict','invalid'].includes(status)?{rejected:{status,data}}:{})};
        });
      }));
    }catch{}finally{
      this.sending=false;
      if(this.flushAgain&&!this.closed){this.flushAgain=false;void this.flush();}
    }
  }
}
