import {CarrierCatalog} from './carrier-catalog.js';

// Each workspace owns one preparer. It uses the same transport and pacing as
// the listing workflow and stops before a publishing process takes over.
export class CarrierPreparation {
  constructor({getAuth,openTransport,directoryFor,onChange=()=>{},makeCatalog}) {
    Object.assign(this,{getAuth,openTransport,directoryFor,onChange});
    this.makeCatalog=makeCatalog || ((accountKey)=>new CarrierCatalog({accountKey,directory:directoryFor(accountKey)}));
    this.active=null;this.closed=false;this.accountKey='';this.count=0;this.error='';
  }

  status() { return {preparing:!!this.active,ready:this.count,error:this.error}; }
  notify() { try { this.onChange(this.status()); } catch {} }
  snapshot(accountKey) { return this.makeCatalog(accountKey).snapshot(); }

  // A first-time user can start after the first usable list page. The rest of
  // the larger catalogue scan continues in the background after the batch.
  async ensureFirstPage(accountKey,api,signal){
    const catalog=this.makeCatalog(accountKey),cached=catalog.snapshot();
    if(cached.length)return cached;
    const firstPage=new AbortController();
    const combined=signal?AbortSignal.any([signal,firstPage.signal]):firstPage.signal;
    try{await catalog.refresh(api,{signal:combined,onProgress:count=>{if(count>0)firstPage.abort();}});}
    catch(error){if(!firstPage.signal.aborted||signal?.aborted||error?.code!=='STOPPED')throw error;}
    const rows=catalog.snapshot();
    this.accountKey=accountKey;this.count=rows.length;this.notify();return rows;
  }

  start() {
    if(this.closed || this.active)return;
    const controller=new AbortController(),item={controller,promise:null};
    this.active=item;this.error='';this.notify();
    item.promise=Promise.resolve().then(async()=>{
      const auth=await this.getAuth(controller.signal);
      if(!auth || controller.signal.aborted)return;
      this.accountKey=auth.accountKey;
      const catalog=this.makeCatalog(auth.accountKey);
      this.count=catalog.snapshot().length;this.notify();
      const transport=await this.openTransport(auth,()=>controller.signal.aborted);
      try {
        if(!transport || controller.signal.aborted)return;
        const rows=await catalog.refresh(transport.api,{signal:controller.signal,onProgress:count=>{
          if(!controller.signal.aborted){this.count=count;this.notify();}
        }});
        if(!controller.signal.aborted){this.count=rows.length;this.error='';}
      } finally { transport?.close?.(); }
    }).catch(error=>{
      if(!controller.signal.aborted)this.error=String(error?.message||'资料准备失败').slice(0,120);
    }).finally(()=>{
      if(this.active===item){this.active=null;this.notify();}
    });
  }

  async stop() {
    const item=this.active;if(!item)return;
    item.controller.abort();await item.promise;
  }
  reset() { this.accountKey='';this.count=0;this.error='';this.notify(); }
  async close() { this.closed=true;await this.stop(); }
}
