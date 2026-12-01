import PQueue from 'p-queue';

const stopped=()=>Object.assign(new Error('已停止'),{code:'STOPPED'});

// One account shares this limit across every independently submitted job.
// A running store keeps its place until it really exits.
export class StoreSlots {
  constructor(limit=50){this.queue=new PQueue({concurrency:limit});}
  acquire(signal){
    if(signal?.aborted)return Promise.reject(stopped());
    let resolveReady,rejectReady,releaseWait,started=false,released=false;
    const ready=new Promise((resolve,reject)=>{resolveReady=resolve;rejectReady=reject;});
    const held=new Promise(resolve=>{releaseWait=resolve;});
    const waiting=new AbortController();
    const cancel=()=>{if(!started)waiting.abort();};
    signal?.addEventListener('abort',cancel,{once:true});
    const scheduled=this.queue.add(async()=>{
      started=true;signal?.removeEventListener('abort',cancel);
      if(signal?.aborted)throw stopped();
      resolveReady(()=>{if(!released){released=true;releaseWait();}});
      await held;
    },{signal:waiting.signal});
    scheduled.catch(error=>rejectReady(waiting.signal.aborted?stopped():error))
      .finally(()=>signal?.removeEventListener('abort',cancel));
    return ready;
  }
}

// Jobs have their own journal and result. They share only account resources
// supplied to makeManager (transport, carrier locks, and execution slots).
export class AccountSupervisor {
  constructor({makeManager,onResult=()=>{}}){
    this.makeManager=makeManager;this.onResult=onResult;this.jobs=new Map();this.closing=false;
  }
  start(key,input){
    if(this.closing||this.jobs.has(key))throw new Error('账号工作进程不可接收此任务');
    const manager=this.makeManager(key,input);
    const entry={manager,promise:null};this.jobs.set(key,entry);
    entry.promise=Promise.resolve().then(()=>manager.run(input)).then(
      job=>{this.onResult(key,job,null);return job;},
      error=>{this.onResult(key,null,error);throw error;}
    ).finally(()=>{this.jobs.delete(key);});
    // The caller receives this promise; attaching a handler here prevents a
    // detached added job from producing an unhandled rejection.
    entry.promise.catch(()=>{});
    return entry.promise;
  }
  stop(reason){for(const {manager} of this.jobs.values())manager.stop(reason);}
  stopJob(key,reason){this.jobs.get(key)?.manager.stop(reason);}
  async waitForIdle(){
    while(this.jobs.size)await Promise.allSettled([...this.jobs.values()].map(entry=>entry.promise));
  }
}
