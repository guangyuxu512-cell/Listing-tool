import {setTimeout as delay} from 'node:timers/promises';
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
    onExpired = () => {}, onValidated = () => {}, observationEpoch = () => 0, hasPendingVerification = () => false,
    reserveExpiredObservation = () => () => {}, onExpiredObserved = () => true, onExpiredObservationUnknown = () => false,
    now = () => Date.now(), intervalMs = PROBE_INTERVAL, busyRetryMs = BUSY_RETRY, sleep = delay, observationWaitMs = 250,
    observationDeadlineMs = 5000, loginEvents = null, failureScenes = null, isRecovering = () => false}) {
    Object.assign(this, {store, vendorAuth, windows, queue, boundProfile, isBusy, readShops, onExpired,onValidated,
      observationEpoch,hasPendingVerification,reserveExpiredObservation,onExpiredObserved,onExpiredObservationUnknown,isRecovering,
      now, intervalMs, busyRetryMs,sleep,observationWaitMs,observationDeadlineMs,loginEvents,failureScenes});
    this.forbiddenStreak = 0; this.lastSceneStatus = '';
    this.closed = false; this.timer = null; this.pending = null; this.profileId = ''; this.secret = ''; this.generation = 0;
    this.profileGeneration = 0; this.eventGeneration = 0; this.lastEventStatus = '';
    this.refreshRequested = false;
    this.observationTail = Promise.resolve();
    this.closeController=new AbortController();
  }

  async binding({signal}={}) {
    const state = await this.store.read();
    // A timed-out read can finish much later. It must not register a window
    // or publish a binding after its caller has stopped waiting.
    if(this.closed||signal?.aborted)return null;
    const configured=String(state.vendor?.profileId || '').toLowerCase();
    const bound=String(this.boundProfile?.id || '').toLowerCase();
    const id = bound || configured;
    const changedProfile=this.profileId!==id;
    if (this.profileId && this.profileId !== id) this.windows.remove(this.profileId);
    this.profileId = profilePattern.test(id) ? id : '';
    if(changedProfile){++this.profileGeneration;++this.generation;}
    if (!this.profileId) { this.secret = ''; return null; }
    this.windows.register(id, configured===id ? state.vendor?.profileName : this.boundProfile?.name);
    const secret=(!bound || configured===bound) ? (state.vendor?.secret || '') : '';
    if (this.secret !== secret || changedProfile) {
      this.secret = secret; ++this.generation;
      this.windows.observe(id,'unknown',null);
    }
    return {id, secret};
  }

  async boundedObservation(operation,waitMs=this.observationWaitMs){
    const controller=new AbortController(),signal=this.closeController.signal;
    let timer,stop;
    const timeout=new Promise((_,reject)=>{
      stop=()=>{controller.abort();reject(new Error('session observation stopped'));};
      if(signal.aborted)stop();else signal.addEventListener('abort',stop,{once:true});
      timer=setTimeout(()=>{controller.abort();reject(new Error('session observation timed out'));},waitMs);
    });
    try{return await Promise.race([operation(controller.signal),timeout]);}
    finally{clearTimeout(timer);signal.removeEventListener('abort',stop);controller.abort();}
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
    const before = await this.boundedObservation(signal=>this.binding({signal}),this.observationDeadlineMs);
    if (!before || this.closed) return;
    if (!before.secret) { this.windows.observe(before.id, 'unknown', null); return; }
    if (this.isBusy()) return 'busy';
    const generation = this.generation, recovering = this.isRecovering();
    const profileGeneration=this.profileGeneration, eventGeneration=this.eventGeneration;
    let releaseExpired,unresolvedExpired=false,expiredAuth,expiredDeadline=0;
    const run = async () => {
      if (this.closed || this.isBusy()) return {busy:true};
      let auth;
      try {
        const epoch=await this.boundedObservation(async signal=>{
          auth=await this.vendorAuth({refresh:false});
          if(signal.aborted)return;
          const epoch=this.observationEpoch(before.id,auth.accountKey);
          await this.readShops(auth);
          return epoch;
        },25000);
        return {status:'valid',auth,epoch,observedAt:new Date(this.now()).toISOString()};
      } catch (error) {
        let status=sessionObservation(error);
        // A single 403 can be a transient permission blip: stay unknown and
        // re-probe in 30 seconds. Two in a row with the shop read failing
        // mean the saved login is no longer accepted: treat as expired and
        // let the fenced recovery path run.
        let forbiddenOnce=false;
        if(String(error?.code||'')==='403'){
          this.forbiddenStreak++;
          if(this.forbiddenStreak>=2)status='expired';
          else forbiddenOnce=true;
        }else this.forbiddenStreak=0;
        // Reserve synchronously as soon as a real read reports expiration.
        // Binding validation happens below, while writes for this window wait.
        if(status==='expired'&&auth?.accountKey){
          expiredAuth=auth;
          try{
            releaseExpired=this.reserveExpiredObservation(auth,{profileId:before.id,secret:before.secret});
            unresolvedExpired=typeof releaseExpired==='function';
            if(unresolvedExpired)expiredDeadline=Date.now()+this.observationDeadlineMs;
            if(!unresolvedExpired)this.onExpiredObservationUnknown(auth,{profileId:before.id,secret:before.secret});
          }catch{
            // The fallback is process-local and synchronous, so no await can
            // admit a write after the real 401 was observed.
            try{this.onExpiredObservationUnknown(auth,{profileId:before.id,secret:before.secret});}catch{}
          }
        }
        return {status,auth,code:String(error?.code||''),forbiddenOnce,observedAt:new Date(this.now()).toISOString()};
      }
    };
    try {
    const result = this.queue ? await this.queue.add(run) : await run();
    if (result?.busy) return 'busy';
    let after, unobservable=false;
    for (;;) {
      // An event can be awaiting an account check. Give it a chance to prove
      // its binding before an older in-flight probe can publish its result.
      const observations=this.observationTail;
      try {
        const bounded=fn=>this.boundedObservation(fn,unresolvedExpired?this.observationWaitMs:this.observationDeadlineMs);
        await bounded(()=>observations);
        if (this.closed) return;
        if(profileGeneration!==this.profileGeneration){unresolvedExpired=false;return;}
        if(result?.status!=='expired'&&eventGeneration!==this.eventGeneration)return;
        after = await bounded(signal=>this.binding({signal}));
        if (this.closed) return;
        if(profileGeneration!==this.profileGeneration){unresolvedExpired=false;return;}
        if(result?.status!=='expired'&&eventGeneration!==this.eventGeneration)return;
        if (observations!==this.observationTail) continue;
        if (!after || before.id !== after.id) {
          if (after) this.windows.observe(after.id, 'unknown', null);
          unresolvedExpired=false;
          return 'busy';
        }
        if(before.secret!==after.secret){
          // Re-encryption alone does not make a 401 stale. Require the same
          // actual account and token; a replacement token must never be fenced.
          if(result?.status!=='expired'||!result.auth?.token||!result.auth?.accountKey){unresolvedExpired=false;return 'busy';}
          if(!after.secret){unresolvedExpired=false;return 'busy';}
          const saved=JSON.parse(this.store.decrypt(after.secret));
          const current=await bounded(()=>this.vendorAuth({refresh:false}));
          const stable=await bounded(signal=>this.binding({signal}));
          if(this.closed)return;
          if(profileGeneration!==this.profileGeneration){unresolvedExpired=false;return;}
          if(!stable||stable.id!==after.id){unresolvedExpired=false;return 'busy';}
          if(stable.secret!==after.secret||observations!==this.observationTail)continue;
          if(saved?.token!==result.auth.token||current?.token!==result.auth.token||
            current.accountKey!==result.auth.accountKey){unresolvedExpired=false;return 'busy';}
          after=stable;
        }else if(generation!==this.generation&&result?.status!=='expired')return;
        if(result?.status==='valid'){
          try{if(recovering||this.isRecovering()||this.isBusy()||this.hasPendingVerification(after.id)!==false)return 'busy';}
          catch{return 'busy';}
          try{this.onValidated(result.auth,{profileId:after.id,secret:after.secret},result.epoch);}catch{}
        }
        if(result?.status==='expired' && result.auth){
          // A synchronous final check and fence must complete before the
          // reservation can be released. Throw means unknown, not stale.
          if(this.onExpiredObserved(result.auth,{profileId:after.id,secret:after.secret})===false){unresolvedExpired=false;return 'busy';}
          unresolvedExpired=false;
        }
        break;
      } catch(error) {
        if(this.closed)return;
        if(result?.status!=='expired'||typeof releaseExpired!=='function')throw error;
        if(Date.now()>=expiredDeadline)return;
        if(!unobservable){
          try{this.windows.observe(before.id,'unknown',null);}catch{}
          unobservable=true;
        }
        // An update may be queued between read() and readCurrent(). Keep the
        // window fenced until a subsequent check can prove its actual token.
        try{await this.sleep(250,undefined,{signal:this.closeController.signal});}
        catch{if(!this.closed)throw error;}
        if(this.closed)return;
      }
    }
    // A newer accepted observation owns the display. A valid event cannot
    // remain visible when a real 401 for that same token has just fenced it:
    // response order alone does not prove which authentication happened last.
    try {
      if(eventGeneration===this.eventGeneration)
        this.windows.observe(after.id, result?.status || 'unknown', result?.observedAt || null);
      else if(result?.status==='expired'&&this.lastEventStatus==='valid')
        this.windows.observe(after.id, 'unknown', null);
    } catch { /* status persistence must not prevent login recovery */ }
    if(result?.status==='valid')this.forbiddenStreak=0;
    const published=result?.status||'unknown';
    if(published!==this.lastSceneStatus){
      this.lastSceneStatus=published;
      try{this.loginEvents?.append({event:'session_observation',profileId:after.id,gate:'session_observer',
        code:result?.code||'',status:published});}catch{}
      if(published==='expired'||published==='needs_verification'){
        try{await this.failureScenes?.capture({profileId:after.id,
          event:published==='expired'?'session_expired':'session_needs_verification',
          gate:'session_observer',reasonCode:result?.code||'',status:published});}catch{}
      }
    }
    if(result?.forbiddenOnce)return 'busy';
    if(result?.status==='expired' && result.auth && !this.isRecovering()) {
      // Do not hold the shared probe queue while a user verifies a login.
      // The encrypted binding is rechecked again by the recovery service.
      try { Promise.resolve(this.onExpired(result.auth, {profileId:after.id, secret:after.secret})).catch(()=>{}); }
      catch { /* a later probe can retry */ }
    }
    } finally {
      let canRelease=true;
      if(unresolvedExpired&&expiredAuth){
        try{canRelease=this.onExpiredObservationUnknown(expiredAuth,{profileId:before.id,secret:before.secret})!==false;}
        catch{canRelease=false;}
      }
      try{if(canRelease&&typeof releaseExpired==='function')releaseExpired();}catch{}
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
      if(status==='valid'){
        try{if(this.hasPendingVerification(binding.id)!==false)return;}catch{return;}
      }
      let accepted;
      try { accepted=this.windows.observe(binding.id, status, observedAt); }
      catch(error) { ++this.generation; throw error; }
      if(accepted!==false){++this.generation;++this.eventGeneration;this.lastEventStatus=status;}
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
    this.closed = true; this.closeController.abort(); clearTimeout(this.timer); this.timer = null;
    if (this.profileId) this.windows.remove(this.profileId);
  }
}
