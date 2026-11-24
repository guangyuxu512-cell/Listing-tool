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

  acquireBatch({profileId, companyKey, accountKey, shopIds = []}) {
    const resources = new Map([
      ['bit:' + profileId, '这个比特窗口已有上架任务'],
      [(accountKey?'account:':'company:')+(accountKey||companyKey), '这个聚水潭账号已有上架任务'],
      ...shopIds.map(id => ['shop:' + id, '所选店铺已在另一个窗口执行上架'])
    ]);
    for (const [key, message] of resources) {
      if (this.batches.has(key)) throw Object.assign(new Error(message), {code:'BATCH_BUSY'});
    }
    for (const key of resources.keys()) this.batches.add(key);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const key of resources.keys()) this.batches.delete(key);
    };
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
