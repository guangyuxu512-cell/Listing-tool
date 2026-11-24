const stopped=()=>Object.assign(new Error('已停止'),{code:'STOPPED'});

// FIFO capacity limit for expensive work. Release is idempotent and waiting
// callers can be cancelled without consuming a slot.
export class Semaphore {
  constructor(limit){
    if(!Number.isInteger(limit)||limit<1||limit>100)throw new Error('并发数无效');
    this.limit=limit;this.active=0;this.waiters=[];
  }
  releaseHandle(){
    let released=false;
    return ()=>{
      if(released)return;released=true;this.active--;
      while(this.waiters.length&&this.active<this.limit){
        const next=this.waiters.shift();next.signal?.removeEventListener('abort',next.stop);
        if(next.signal?.aborted)continue;
        this.active++;next.resolve(this.releaseHandle());
      }
    };
  }
  acquire(signal){
    if(signal?.aborted)throw stopped();
    if(this.active<this.limit&&!this.waiters.length){this.active++;return Promise.resolve(this.releaseHandle());}
    return new Promise((resolve,reject)=>{
      const item={resolve,reject,signal,stop:null};
      item.stop=()=>{const index=this.waiters.indexOf(item);if(index>=0)this.waiters.splice(index,1);reject(stopped());};
      signal?.addEventListener('abort',item.stop,{once:true});this.waiters.push(item);
    });
  }
}
