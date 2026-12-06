function checkStopped(signal) {
  if (signal?.aborted) throw Object.assign(new Error('已停止'), {code:'STOPPED'});
}

function waitForCarrier(released, signal) {
  checkStopped(signal);
  if (!signal) return released;
  return new Promise((resolve, reject) => {
    const stop = () => reject(Object.assign(new Error('已停止'), {code:'STOPPED'}));
    signal.addEventListener('abort', stop, {once:true});
    released.then(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    });
  });
}

export class PublishingCoordinator {
  batches = new Set();
  carriers = new Map();
  shopWaiters = new Set();
  shopProfiles = new Map();

  constructor({activity} = {}) { this.activity = activity; }

  notifyShops(){for(const wake of this.shopWaiters)wake();this.shopWaiters.clear();}

  // Extra jobs already belong to the running account worker. Reserve only
  // their shops; the worker retains the account and browser reservation.
  acquireShops(shopIds,profileId='') {
    const keys=new Set(shopIds.map(id=>'shop:'+String(id)));
    for(const key of keys)if(this.batches.has(key))
      throw Object.assign(new Error('所选店铺已在另一个任务执行上架'),{code:'BATCH_BUSY'});
    const finishActivity=this.activity?.begin();
    for(const key of keys){this.batches.add(key);this.shopProfiles.set(key,String(profileId));}
    let released=false;
    const release=()=>{if(!released){released=true;for(const key of keys){this.batches.delete(key);this.shopProfiles.delete(key);}this.notifyShops();finishActivity?.();}};
    release.shop=id=>{const key='shop:'+String(id);if(!released&&keys.delete(key)){this.batches.delete(key);this.shopProfiles.delete(key);this.notifyShops();}};
    return release;
  }

  async waitForShops(shopIds,signal,profileId=''){
    for(;;){
      checkStopped(signal);
      try{return this.acquireShops(shopIds,profileId);}
      catch(error){if(error?.code!=='BATCH_BUSY')throw error;}
      await new Promise((resolve,reject)=>{
        const wake=()=>{signal?.removeEventListener('abort',cancel);this.shopWaiters.delete(wake);resolve();};
        const cancel=()=>{this.shopWaiters.delete(wake);reject(Object.assign(new Error('已停止'),{code:'STOPPED'}));};
        this.shopWaiters.add(wake);signal?.addEventListener('abort',cancel,{once:true});
        if(signal?.aborted)cancel();
      });
    }
  }

  busyShops(profileId){return [...this.batches].filter(key=>key.startsWith('shop:')&&
    (profileId===undefined||this.shopProfiles.get(key)===String(profileId))).map(key=>key.slice(5));}

  acquireBatch({profileId, companyKey, accountKey, shopIds = []}) {
    const resources = new Map([
      ['bit:' + profileId, '这个比特窗口已有上架任务'],
      [(accountKey?'account:':'company:')+(accountKey||companyKey), '这个聚水潭账号已有上架任务'],
      ...shopIds.map(id => ['shop:' + id, '所选店铺已在另一个窗口执行上架'])
    ]);
    for (const [key, message] of resources) {
      if (this.batches.has(key)) throw Object.assign(new Error(message), {code:'BATCH_BUSY'});
    }
    const finishActivity=this.activity?.begin();
    for (const key of resources.keys()){
      this.batches.add(key);if(key.startsWith('shop:'))this.shopProfiles.set(key,String(profileId));
    }
    let released = false;
    const release=() => {
      if (released) return;
      released = true;
      for (const key of resources.keys()){this.batches.delete(key);this.shopProfiles.delete(key);}
      this.notifyShops();
      finishActivity?.();
    };
    release.shop=id=>{
      const key='shop:'+String(id);
      if(!released&&resources.has(key)){resources.delete(key);this.batches.delete(key);this.shopProfiles.delete(key);this.notifyShops();}
    };
    return release;
  }

  async acquireCarrier(key, signal) {
    while (this.carriers.has(key)) await waitForCarrier(this.carriers.get(key), signal);
    checkStopped(signal);
    return this.tryAcquireCarrier(key,signal);
  }

  tryAcquireCarrier(key, signal) {
    checkStopped(signal);
    if(this.carriers.has(key))return null;
    let releaseWaiting;
    const released = new Promise(resolve => { releaseWaiting = resolve; });
    this.carriers.set(key, released);
    return () => {
      if (this.carriers.get(key) !== released) return;
      this.carriers.delete(key);
      releaseWaiting();
    };
  }
}
