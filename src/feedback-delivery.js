import path from 'node:path';
import {createHash} from 'node:crypto';
import {FeedbackOutbox} from './listing-feedback.js';

// Deliver saved status records independently of platform submission. A
// retry only resends feedback; it never performs another listing.
export class FeedbackDelivery {
  constructor({directoryFor,cloudClient,retryMs=60000}){
    Object.assign(this,{directoryFor,cloudClient,retryMs});
    this.tail=Promise.resolve();this.retryTimer=null;
  }
  queue(cloud,accountKey,reports,sender){
    if(!accountKey)return;
    let outbox;
    try{
      const key=createHash('sha256').update(cloud.base).digest('hex').slice(0,16);
      outbox=new FeedbackOutbox(path.join(this.directoryFor(accountKey),'feedback-'+key));outbox.enqueue(reports);
      if(!outbox.read().length)return;
    }catch{
      if(!sender.isDestroyed())sender.send('publisher:feedback',{pending:true,message:'上架反馈保存失败'});
      return;
    }
    this.tail=this.tail.catch(()=>{}).then(()=>outbox.flush(cloud)).then(result=>{
      clearTimeout(this.retryTimer);this.retryTimer=null;
      const message=result.cacheUnsupported?'商品库版本不支持复用检查结果':result.clockAdjusted?'电脑时间异常，请校准后重新检查':result.unavailable?'部分商品无权访问或已不存在':
        result.stale?'部分商品已变化，请重新检查':'';
      if(!sender.isDestroyed())sender.send('publisher:feedback',{pending:false,attention:!!message,message});
    }).catch(()=>{
      if(!sender.isDestroyed())sender.send('publisher:feedback',{pending:true,message:'上架反馈待同步'});
      clearTimeout(this.retryTimer);
      this.retryTimer=setTimeout(async()=>{try{const next=await this.cloudClient();
        if(next.base===cloud.base)this.queue(next,accountKey,[],sender);}catch{}},this.retryMs);
      this.retryTimer.unref?.();
    });
  }
}
