import {RemoteClient,normalizeRemoteBase} from './remote-client.js';
import {assertWindow,sameWindow,windowBinding,vendorAccountKey as accountKey} from './window-binding.js';

const idPattern=/^[a-f0-9]{32}$/;
const text=(value,max=500)=>String(value??'').replace(/pdc_[A-Za-z0-9_-]+/g,'[隐藏]')
  .replace(/Bearer\s+\S+/gi,'[隐藏]').replace(/(?:set-)?cookie\s*[:=][^\r\n]*/gi,'[隐藏]')
  .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,'[隐藏]').slice(0,max);
const sameWorker=(a,b)=>['profileId','workerId','accountKey','base','workerToken','enabled']
  .every(key=>a?.[key]===b?.[key]);

export function safeProgress(input={}){
  const out={};
  for(const key of ['phase','shopId','shopName','current'])if(input[key]!=null)out[key]=text(input[key],200);
  for(const key of ['completed','total','success','failed','uncertain','deferred']){
    const value=Number(input[key]);if(Number.isInteger(value)&&value>=0&&value<=100000)out[key]=value;
  }
  return out;
}

export function finalReport(outcome={}){
  const valid=new Set(['success','failed','uncertain','deferred','queued']);
  const results=(Array.isArray(outcome.tasks)?outcome.tasks:[]).map(row=>({
    shopId:text(row.shopId,32),shopName:text(row.shopName,100),productId:text(row.productId,128),
    title:text(row.title,300),status:valid.has(row.status)?row.status:'uncertain',message:text(row.message),
    result:row.result&&typeof row.result==='object'?{
      ...(row.result.productId?{productId:text(row.result.productId,128)}:{}),
      ...(row.result.verifiedByLog?{verifiedByLog:true}:{})}:null
  }));
  const completed=results.length>0&&results.every(row=>row.status==='success')&&outcome.status!=='error';
  return {status:completed?'completed':'attention',results,message:text(outcome.error||outcome.message||outcome.stopReason?.message),
    requiresReview:!!outcome.requiresReview||results.some(row=>row.status==='uncertain'),
    ...(outcome.notSubmitted===true&&!completed&&!outcome.requiresReview&&!results.length?{notSubmitted:true}:{})};
}

// One agent belongs to one workspace/profile. It never obtains another window's
// credentials and only invokes the existing local preflight/publishing workflow.
export class RemoteAgent {
  constructor({store,execute,recover,catalog,busy=()=>false,isReady=async()=>true,clientFactory=base=>new RemoteClient(base),
    normalizeBase=normalizeRemoteBase,now=Date.now,intervalMs=10000,catalogMs=600000}){
    Object.assign(this,{store,execute,recover,catalog,busy,isReady,clientFactory,normalizeBase,now,intervalMs,catalogMs});
    this.timer=null;this.ticking=false;this.execution=null;this.catalogInFlight=null;
    this.lastCatalog=0;this.status='未配对';this.updateTail=Promise.resolve();this.closed=false;
  }
  async pair(base,pairCode){
    if(this.busy()||this.execution||this.executions?.size)throw new Error('任务进行中，无法配对');
    const normalized=this.normalizeBase(base),code=String(pairCode||'').trim();
    if(!/^lst_pair_[A-Za-z0-9_-]{32,100}$/.test(code))throw new Error('配对码无效');
    const state=await this.store.read(),profileId=String(state.vendor?.profileId||'');
    if(!idPattern.test(profileId)||!state.vendor?.secret)throw new Error('请先连接聚水潭账号');
    const owner=accountKey(this.store,state);if(!owner)throw new Error('聚水潭登录信息无法读取');
    if(state.remote?.active||Object.keys(state.remote?.activeTasks||{}).length)throw new Error('有远程任务待核对，无法重新配对');
    const paired=await this.clientFactory(normalized).pair(code,profileId);
    if(!idPattern.test(String(paired?.workerId||''))||paired.profileId!==profileId||
      !/^lst_worker_[A-Za-z0-9_-]{32,100}$/.test(String(paired.workerToken||'')))throw new Error('配对返回信息无效');
    const encrypted=this.store.encrypt(paired.workerToken);
    await this.store.update(next=>{
      if(!sameWindow(next,windowBinding(state))||!sameWorker(next.remote,state.remote)||accountKey(this.store,next)!==owner||next.remote?.active||Object.keys(next.remote?.activeTasks||{}).length)
        throw new Error('浏览器账号已变化，请重新配对');
      next.remote={base:normalized,workerId:paired.workerId,profileId,accountKey:owner,workerToken:encrypted,enabled:true,active:null};
    });
    this.status='已配对';this.lastCatalog=0;this.start();return {workerId:paired.workerId};
  }
  async setEnabled(enabled,expected){
    if(this.busy()||this.execution||this.executions?.size||this.ticking)throw new Error('任务进行中，请稍后操作');
    const state=await this.store.read(),remote=state.remote;
    if(!remote?.workerToken)throw new Error('请先配对');
    if(remote.active||Object.keys(remote.activeTasks||{}).length)throw new Error('有远程任务待同步或核对');
    if(enabled&&(remote.profileId!==state.vendor?.profileId||accountKey(this.store,state)!==remote.accountKey))
      throw new Error('浏览器账号已变化，请重新配对');
    await this.store.update(next=>{
      assertWindow(next,expected);
      if(!sameWindow(next,windowBinding(state))||!sameWorker(next.remote,remote)||
        enabled&&accountKey(this.store,next)!==remote.accountKey)throw new Error('浏览器账号已变化，请重新配对');
      if(next.remote?.active||Object.keys(next.remote?.activeTasks||{}).length)throw new Error('有远程任务待同步或核对');
      next.remote.enabled=!!enabled;
    });
    this.status=enabled?'已配对':'已停用';if(enabled)this.start();
  }
  start(){
    if(this.closed)return;
    if(!this.timer){this.timer=setInterval(()=>{void this.tick();},this.intervalMs);this.timer.unref?.();}
    void this.tick();
  }
  close(){this.closed=true;if(this.timer)clearInterval(this.timer);this.timer=null;}
  async state(){
    const state=await this.store.read(),remote=state.remote;
    if(!remote?.enabled||!remote.workerToken)return null;
    if(remote.profileId!==state.vendor?.profileId||!remote.accountKey||accountKey(this.store,state)!==remote.accountKey){
      this.status='浏览器账号已变化，请重新配对';return null;
    }
    return {remote,binding:windowBinding(state),token:this.store.decrypt(remote.workerToken),client:this.clientFactory(remote.base)};
  }
  stillBound(snapshot,current){
    return sameWindow(current,snapshot.binding)&&sameWorker(current.remote,snapshot.remote)&&
      accountKey(this.store,current)===snapshot.remote.accountKey;
  }
  async saveActive(taskId,change){
    await this.store.update(state=>{
      if(state.remote?.active?.taskId===taskId)Object.assign(state.remote.active,change);
    });
  }
  async clearActive(taskId){
    await this.store.update(state=>{if(state.remote?.active?.taskId===taskId)state.remote.active=null;});
  }
  async sync(taskId,payload){
    const state=await this.state();if(!state||state.remote.active?.taskId!==taskId)return;
    const active=state.remote.active,lease=this.store.decrypt(active.lease);
    const hb=await state.client.heartbeat(state.token,{profileId:state.remote.profileId,taskId,lease});
    if(hb?.task?.status==='completed'||(hb?.task?.status==='attention'&&!hb.task.requiresReview)){
      await this.clearActive(taskId);return;
    }
    if(!Number.isInteger(hb?.sequence))throw new Error('远程任务状态无效');
    const result=await state.client.update(state.token,taskId,{profileId:state.remote.profileId,lease,
      sequence:hb.sequence+1,...payload});
    if(payload.status!=='running' && ['completed','attention'].includes(result?.status))await this.clearActive(taskId);
  }
  progress(taskId,value){
    if(!this.execution)return;
    const payload={status:'running',progress:safeProgress(value)};
    this.updateTail=this.updateTail.then(()=>this.sync(taskId,payload)).catch(()=>{});
  }
  async finish(taskId,outcome){
    await this.updateTail;
    const final=finalReport(outcome);
    await this.saveActive(taskId,{final});
    try{await this.sync(taskId,final);this.status='已连接';}
    catch{this.status='结果待同步';}
  }
  begin(task){
    this.status='远程任务执行中';
    this.execution=Promise.resolve().then(()=>this.execute(task,{onProgress:p=>this.progress(task.taskId,p)}))
      .then(result=>this.finish(task.taskId,result),error=>this.finish(task.taskId,{status:'error',
        error:text(error?.message||'远程任务失败'),requiresReview:!!error?.requiresReview}))
      .finally(()=>{this.execution=null;});
  }
  async recoverActive(state){
    const active=state.remote.active;
    if(active.final){await this.sync(active.taskId,active.final);return;}
    const recovered=await this.recover(active.taskId);
    const final=finalReport(recovered||{status:'error',error:'窗口中断，结果待核对',requiresReview:true});
    await this.saveActive(active.taskId,{final});
    await this.sync(active.taskId,final);
  }
  async tick(){
    if(this.closed||this.ticking)return;
    this.ticking=true;
    try{
      const state=await this.state();if(!state)return;
      const active=state.remote.active;
      const hbBody={profileId:state.remote.profileId};
      if(active){hbBody.taskId=active.taskId;hbBody.lease=this.store.decrypt(active.lease);}
      const hb=await state.client.heartbeat(state.token,hbBody);
      this.status='已连接';
      if(active){
        if(hb?.task?.status==='completed'||(hb?.task?.status==='attention'&&!hb.task.requiresReview)){
          await this.clearActive(active.taskId);return;
        }
        if(!this.execution&&!this.busy())await this.recoverActive(state);
        return;
      }
      if(this.busy()||this.execution||this.catalogInFlight)return;
      if(!await this.isReady()){this.status='比特窗口未打开';return;}
      if(!this.stillBound(state,await this.store.read())||this.closed||this.busy())return;
      const claimed=await state.client.claim(state.token,state.remote.profileId);
      const task=claimed?.task;
      if(task){
        if(!idPattern.test(String(task.taskId||''))||!/^lst_lease_[A-Za-z0-9_-]{32,100}$/.test(String(task.lease||''))||
          !task.payload||typeof task.payload!=='object')throw new Error('远程任务格式无效');
        const encrypted=this.store.encrypt(task.lease);
        let saved=false;
        await this.store.update(next=>{
          if(this.stillBound(state,next)&&!next.remote.active){
            next.remote.active={taskId:task.taskId,lease:encrypted};saved=true;
          }
        });
        if(!saved)throw new Error('浏览器配置已变化');
        this.begin(task);return;
      }
      if(claimed?.blocked){this.status='有任务待核对';return;}
      if(this.catalog&&this.now()-this.lastCatalog>=this.catalogMs){
        this.lastCatalog=this.now();
        this.catalogInFlight=Promise.resolve().then(()=>this.catalog()).then(async value=>{
          if(!this.stillBound(state,await this.store.read()))
            throw new Error('浏览器账号已变化');
          return state.client.heartbeat(state.token,{profileId:state.remote.profileId,catalog:value});
        })
          .catch(()=>{this.lastCatalog=this.now()-this.catalogMs+60000;}).finally(()=>{this.catalogInFlight=null;});
      }
    }catch{this.status='远程接口未连接';}
    finally{this.ticking=false;}
  }
}
