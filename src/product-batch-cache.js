import PQueue from 'p-queue';
import {readCloudProduct} from './product-snapshot.js';

const stopped=()=>Object.assign(new Error('已停止'),{code:'STOPPED'});

// Per account worker, cache only products selected for active store tasks.
// A cancelled store releases its own references; a different store can still
// use a shared read. The queue limits product-library work, not platform jobs.
export class ProductBatchCache {
  constructor({cloud,now=Date.now,concurrency=4}){
    this.cloud=cloud;this.now=now;this.queue=new PQueue({concurrency});
    this.items=new Map();this.sequence=0;
  }

  reserve(productIds,signal){
    const owned=new Map();let closed=false;
    for(const [index,value] of [...new Set(productIds.map(String))].entries()){
      const id=String(value);let entry=this.items.get(id);
      if(!entry){
        entry={id,queueId:'product-'+(++this.sequence),users:0,started:false,priority:-index,
          waiting:new AbortController(),controller:new AbortController()};
        this.items.set(id,entry);
        entry.promise=this.queue.add(async()=>{
          entry.started=true;
          return readCloudProduct({cloud:this.cloud,report:{id},signal:entry.controller.signal,now:this.now});
        },{id:entry.queueId,priority:entry.priority,signal:entry.waiting.signal}).catch(()=>null);
      }else if(!entry.started && -index>entry.priority){
        entry.priority=-index;this.queue.setPriority(entry.queueId,entry.priority);
      }
      entry.users++;owned.set(id,entry);
    }
    const release=id=>{
      const entry=owned.get(String(id));if(!entry)return;
      owned.delete(String(id));entry.users--;
      if(entry.users===0){
        if(this.items.get(entry.id)===entry)this.items.delete(entry.id);
        if(entry.started)entry.controller.abort();else entry.waiting.abort();
      }
    };
    return {
      get:async id=>{
        if(signal?.aborted)throw stopped();
        const entry=owned.get(String(id));if(!entry)return null;
        if(!entry.started){entry.priority=1;this.queue.setPriority(entry.queueId,entry.priority);}
        const value=await new Promise((resolve,reject)=>{
          const cancel=()=>{cleanup();reject(stopped());};
          const cleanup=()=>signal?.removeEventListener('abort',cancel);
          signal?.addEventListener('abort',cancel,{once:true});
          entry.promise.then(result=>{cleanup();resolve(result);},error=>{cleanup();reject(error);});
          if(signal?.aborted)cancel();
        });
        return value?structuredClone(value):null;
      },
      release,
      close:()=>{if(closed)return;closed=true;for(const id of owned.keys())release(id);}
    };
  }
}
