import PQueue from 'p-queue';

const stopped=()=>Object.assign(new Error('已停止'),{code:'STOPPED'});

// Cancel a waiting conversion without freeing a slot for work that has
// already started. The engine process remains counted until it really ends.
export class ConversionQueue {
  constructor(limit=4){
    if(!Number.isInteger(limit)||limit<1||limit>100)throw new Error('并发数无效');
    this.queue=new PQueue({concurrency:limit});
  }
  get active(){return this.queue.pending;}
  async run(work,signal){
    if(signal?.aborted)throw stopped();
    const waiting=new AbortController();let started=false;
    const cancel=()=>{if(!started)waiting.abort();};
    signal?.addEventListener('abort',cancel,{once:true});
    try{
      return await this.queue.add(async()=>{
        started=true;signal?.removeEventListener('abort',cancel);
        if(signal?.aborted)throw stopped();
        return work();
      },{signal:waiting.signal});
    }catch(error){
      if(!started&&waiting.signal.aborted)throw stopped();
      throw error;
    }finally{signal?.removeEventListener('abort',cancel);}
  }
}
