import {listShops} from './shops.js';

const profilePattern = /^[a-f0-9]{32}$/;
const PROBE_INTERVAL = 4 * 60_000;
const BUSY_RETRY = 30_000;

export function sessionObservation(error) {
  const code = String(error?.code || '');
  if (code === '1006' || code === '401') return 'expired';
  if (code === '10209998' || code === 'RISK') return 'needs_verification';
  return 'unknown';
}

// A successful authenticated read is required before saying valid; all
// inconclusive errors are unknown. Recovery is requested only after the
// observation is rechecked against the same window and stored login.
export class SessionObserver {
  constructor({store, vendorAuth, windows, queue, boundProfile = null, isBusy = () => false, readShops = listShops,
    onExpired = () => {}, now = () => Date.now(), intervalMs = PROBE_INTERVAL, busyRetryMs = BUSY_RETRY}) {
    Object.assign(this, {store, vendorAuth, windows, queue, boundProfile, isBusy, readShops, onExpired, now, intervalMs, busyRetryMs});
    this.closed = false; this.timer = null; this.pending = null; this.profileId = ''; this.secret = ''; this.generation = 0;
    this.refreshRequested = false;
    this.observationTail = Promise.resolve();
  }

  async binding() {
    const state = await this.store.read();
    const configured=String(state.vendor?.profileId || '').toLowerCase();
    const bound=String(this.boundProfile?.id || '').toLowerCase();
    const id = bound || configured;
    if (this.profileId && this.profileId !== id) this.windows.remove(this.profileId);
    this.profileId = profilePattern.test(id) ? id : '';
    if (!this.profileId) { this.secret = ''; return null; }
    this.windows.register(id, configured===id ? state.vendor?.profileName : this.boundProfile?.name);
    const secret=(!bound || configured===bound) ? (state.vendor?.secret || '') : '';
    if (this.secret !== secret) {
      this.secret = secret; ++this.generation;
      this.windows.observe(id,'unknown',null);
    }
    return {id, secret};
  }

  start() {
    if (this.closed || this.timer || this.pending) return;
    void this.tick();
  }

  schedule(ms) {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {this.timer = null; void this.tick();}, ms);
    this.timer.unref?.();
  }

  async tick() {
    if (this.closed || this.pending) return;
    this.pending = this.check();
    let delay = this.intervalMs;
    try { if (await this.pending === 'busy') delay = this.busyRetryMs; }
    catch { delay = this.busyRetryMs; }
    finally {
      this.pending = null;
      if (this.refreshRequested) {this.refreshRequested = false; delay = 1000;}
      this.schedule(delay);
    }
  }

  async check() {
    const before = await this.binding();
    if (!before || this.closed) return;
    if (!before.secret) { this.windows.observe(before.id, 'unknown', null); return; }
    if (this.isBusy()) return 'busy';
    const generation = this.generation;
    const run = async () => {
      if (this.closed || this.isBusy()) return {busy:true};
      let auth;
      try {
        auth = await this.vendorAuth({refresh:false});
        await this.readShops(auth);
        return {status:'valid',observedAt:new Date(this.now()).toISOString()};
      } catch (error) { return {status:sessionObservation(error),auth,observedAt:new Date(this.now()).toISOString()}; }
    };
    const result = this.queue ? await this.queue.add(run) : await run();
    if (result?.busy) return 'busy';
    let after;
    for (;;) {
      // An event can be awaiting an account check. Give it a chance to prove
      // its binding before an older in-flight probe can publish its result.
      const observations=this.observationTail;
      await observations;
      if (this.closed || generation !== this.generation) return;
      after = await this.binding();
      if (this.closed || generation !== this.generation) return;
      if (observations===this.observationTail) break;
    }
    if (!after || before.id !== after.id || before.secret !== after.secret) {
      if (after) this.windows.observe(after.id, 'unknown', null);
      return 'busy';
    }
    this.windows.observe(after.id, result?.status || 'unknown', result?.observedAt || null);
    if(result?.status==='expired' && result.auth && !this.isBusy()) {
      // Do not hold the shared probe queue while a user verifies a login.
      // The encrypted binding is rechecked again by the recovery service.
      try { Promise.resolve(this.onExpired(result.auth, {profileId:after.id, secret:after.secret})).catch(()=>{}); }
      catch { /* a later probe can retry */ }
    }
  }

  // Event observations supersede older in-flight probes for this workspace.
  observe(status, expected = {}, observedAt = new Date(this.now()).toISOString()) {
    const next=this.observationTail.then(async()=>{
      const binding = await this.binding();
      if (!binding || this.closed) return;
      if (expected.profileId && String(expected.profileId).toLowerCase()!==binding.id) return;
      if (expected.secret && expected.secret!==binding.secret) return;
      if (expected.accountKey || expected.token) {
        let auth;try{auth=await this.vendorAuth({refresh:false});}catch{return;}
        if ((expected.accountKey && auth.accountKey!==expected.accountKey) ||
            (expected.token && auth.token!==expected.token)) return;
        const current=await this.binding();
        if (!current || current.id!==binding.id || current.secret!==binding.secret || this.closed) return;
      }
      let accepted;
      try { accepted=this.windows.observe(binding.id, status, observedAt); }
      catch(error) { ++this.generation; throw error; }
      if(accepted!==false)++this.generation;
    });
    this.observationTail=next.catch(()=>{});
    return next;
  }

  refreshSoon() {
    if (this.closed) return;
    if (this.pending) this.refreshRequested = true;
    else this.schedule(1000);
  }

  close() {
    this.closed = true; clearTimeout(this.timer); this.timer = null;
    if (this.profileId) this.windows.remove(this.profileId);
  }
}
