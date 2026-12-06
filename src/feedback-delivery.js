import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {FeedbackOutbox} from './listing-feedback.js';
import {quarantineFeedback} from './feedback-quarantine.js';

// Deliver saved status records independently of platform submission. A
// retry only resends feedback; it never performs another listing.
export class FeedbackDelivery {
  constructor({directoryFor,cloudClient,retryMs=60000,activity=null,canDeliver=async()=>true,quarantine=quarantineFeedback}){
    Object.assign(this,{directoryFor,cloudClient,retryMs,activity,canDeliver,quarantine});
    this.tail=Promise.resolve();this.pendingDeliveries=0;this.retryTimers=new Map();this.unstaged=new Map();this.unstagedTimers=new Map();
  }
  retryKey(cloud,accountKey){return JSON.stringify([cloud.base,accountKey]);}
  cancelRetry(key){clearTimeout(this.retryTimers.get(key));this.retryTimers.delete(key);}
  retryLater(cloud,accountKey,sender){
    const key=this.retryKey(cloud,accountKey);this.cancelRetry(key);
    const timer=setTimeout(async()=>{
      this.retryTimers.delete(key);
      try{
        const next=await this.cloudClient();
        if(next.base===cloud.base && await this.canDeliver(accountKey,cloud.base))this.queue(next,accountKey,[],sender);
      }catch{} // Keep the original outbox; never redirect it to another account or library.
    },this.retryMs);
    timer.unref?.();this.retryTimers.set(key,timer);
  }
  holdUnstaged(cloud,accountKey,reports,sender){
    let copied;try{copied=structuredClone(reports);}catch{copied=reports;}
    let key;try{key=createHash('sha256').update(JSON.stringify([cloud.base,accountKey,copied])).digest('hex');}
    catch{key=randomUUID();}
    this.unstaged.set(key,{libraryBase:cloud.base,accountKey,reports:copied});
    const retry=()=>{
      clearTimeout(this.unstagedTimers.get(key));
      const timer=setTimeout(()=>{
        const item=this.unstaged.get(key);if(!item)return;
        try{
          this.quarantine({directory:this.directoryFor(item.accountKey),...item});
          this.unstaged.delete(key);this.unstagedTimers.delete(key);
          if(!sender.isDestroyed())sender.send('publisher:feedback',{pending:true,message:'上架反馈已隔离，待核查'});
        }catch{retry();}
      },this.retryMs);
      timer.unref?.();this.unstagedTimers.set(key,timer);
    };
    retry();
  }
  queue(cloud,accountKey,reports,sender){
    if(!accountKey){
      if(!reports.length)return;
      let finish;try{finish=this.activity?.begin();}catch{}
      this.holdUnstaged(cloud,'',reports,sender);finish?.(true);
      if(!sender.isDestroyed())sender.send('publisher:feedback',{pending:true,message:'上架反馈账号无法确认，请勿关闭软件'});
      throw Object.assign(new Error('上架反馈账号无法确认，请勿关闭软件'),{code:'FEEDBACK_UNSAVED'});
    }
    let outbox,finishActivity=null,guarded=true;
    try{finishActivity=this.activity?.begin()||null;}catch{guarded=false;}
    try{
      const key=createHash('sha256').update(cloud.base).digest('hex').slice(0,16);
      outbox=new FeedbackOutbox(path.join(this.directoryFor(accountKey),'feedback-'+key));outbox.enqueue(reports);
      if(!outbox.read().length){finishActivity?.();return;}
    }catch(error){
      try{
        if(reports.length)this.quarantine({directory:this.directoryFor(accountKey),libraryBase:cloud.base,accountKey,reports});
      }catch(cause){
        this.holdUnstaged(cloud,accountKey,reports,sender);
        finishActivity?.(true);
        if(!sender.isDestroyed())sender.send('publisher:feedback',{pending:true,message:'上架反馈无法保存，任务已中止，请勿关闭软件'});
        throw Object.assign(new Error('上架反馈无法保存，任务已中止，请勿关闭软件'),{code:'FEEDBACK_UNSAVED',cause});
      }
      finishActivity?.(true);
      const reason=['上架反馈暂存文件待核查','上架反馈文件缺失，请核查'].includes(error?.message)?error.message:'上架反馈保存失败';
      const message=reports.length?reason+'；新反馈已保留待核查':reason;
      if(!sender.isDestroyed())sender.send('publisher:feedback',{pending:true,message});
      return;
    }
    if(!guarded){
      if(!sender.isDestroyed())sender.send('publisher:feedback',{pending:true,message:'上架反馈待同步'});
      this.retryLater(cloud,accountKey,sender);return;
    }
    const key=this.retryKey(cloud,accountKey);
    ++this.pendingDeliveries;
    this.tail=this.tail.catch(()=>{}).then(async()=>{
      if(!await this.canDeliver(accountKey,cloud.base))throw new Error('反馈账号或商品库已变化');
      return outbox.flush(cloud,{onRejected:(rejected,reason)=>this.quarantine({
        directory:this.directoryFor(accountKey),libraryBase:cloud.base,accountKey,reports:rejected,reason})});
    }).then(result=>{
      this.cancelRetry(key);
      const message=result.unavailable?'部分商品无权访问或已不存在，反馈已保留待核查':
        result.stale?'部分商品已变化，反馈已保留待核查':result.cacheUnsupported?'商品库版本不支持复用检查结果':
          result.clockAdjusted?'电脑时间异常，请校准后重新检查':'';
      if(!sender.isDestroyed())sender.send('publisher:feedback',{pending:!!(result.stale||result.unavailable),attention:!!message,message});
    }).catch(()=>{
      if(!sender.isDestroyed())sender.send('publisher:feedback',{pending:true,message:'上架反馈待同步'});
      this.retryLater(cloud,accountKey,sender);
    }).finally(()=>{--this.pendingDeliveries;finishActivity?.();});
  }
}
