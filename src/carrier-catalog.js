import fs from 'node:fs';
import path from 'node:path';
import {randomInt, randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {safeId} from './identifiers.js';
import {isVendorFatal} from './vendor-fatal.js';

// This cache contains only identifiers. Platform data is read again after a
// carrier is reserved, so a background read can never overwrite newer data.
export const CARRIER_CACHE_MS = 24 * 60 * 60 * 1000;
export const CARRIER_RESCAN_MS = 30 * 60 * 1000;
export const CARRIER_TARGET_COUNT = 5000;
export const CARRIER_SCAN_GAP_MS = 5000;
const CARRIER_MAX_PAGES = 250;
const WARM_COUNT = 20;
export const CARRIER_CATALOG_FILE = 'carrier-catalog.json';
export function isCarrierCatalog(saved,accountKey){
  return saved?.version===1&&saved.accountKey===accountKey&&Array.isArray(saved.items);
}
const keyOf = row => JSON.stringify([row.spu, row.co]);
const stopped = signal => {
  if (signal?.aborted) throw Object.assign(new Error('已停止准备资料'), {code:'STOPPED'});
};

function candidate(row) {
  if (!row || typeof row !== 'object' || row.partnerCanSee === false) return null;
  try {
    return {spu:safeId(row.itemSpuId ?? row.spuId, '货源商品 ID'),
      co:safeId(row.itemCoId ?? row.supplierCoId, '供应商 ID')};
  } catch { return null; }
}

function shuffled(items, pick = randomInt) {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = pick(i + 1);
    if (!Number.isInteger(j) || j < 0 || j > i) throw new Error('随机数无效');
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

export class CarrierCatalog {
  constructor({directory, accountKey, now = Date.now, pick = randomInt, sleep = delay}) {
    if (!/^[a-f0-9]{64}$/.test(String(accountKey || ''))) throw new Error('无法确认聚水潭账号');
    Object.assign(this, {directory, accountKey, now, pick, sleep});
    this.file = path.join(directory, CARRIER_CATALOG_FILE);
    this.refreshing = null;
  }

  readState() {
    let saved;
    try { saved = JSON.parse(fs.readFileSync(this.file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return {items:[],scanCompletedAt:0,scanTarget:0}; throw error; }
    if (!isCarrierCatalog(saved,this.accountKey)) return {items:[],scanCompletedAt:0,scanTarget:0};
    const now = this.now(), seen = new Set(), items = [];
    for (const row of saved.items) {
      const listedAt=Number(row?.listedAt||row?.checkedAt),age = now - listedAt;
      if (!Number.isFinite(age) || age < 0 || age >= CARRIER_CACHE_MS) continue;
      const value = candidate({itemSpuId:row.spu, itemCoId:row.co});
      if (!value || seen.has(keyOf(value))) continue;
      const checkedAt=Number(row?.checkedAt)||0;
      seen.add(keyOf(value));items.push({...value,listedAt,checkedAt:checkedAt<=now?checkedAt:0});
    }
    const scanCompletedAt=Number(saved.scanCompletedAt)||0;
    return {items,scanCompletedAt:scanCompletedAt<=now?scanCompletedAt:0,scanTarget:Number(saved.scanTarget)||0};
  }

  read() { return this.readState().items; }
  snapshot() { return shuffled(this.read(), this.pick).map(({spu,co}) => ({spu,co})); }

  async pause(signal) {
    try { await this.sleep(CARRIER_SCAN_GAP_MS,undefined,{signal}); }
    catch(error) { stopped(signal); throw error; }
    stopped(signal);
  }

  save(items,scanCompletedAt=0,scanTarget=0) {
    fs.mkdirSync(this.directory, {recursive:true});
    const tmp = path.join(this.directory, CARRIER_CATALOG_FILE + '.' + randomUUID() + '.tmp');
    try {
      fs.writeFileSync(tmp, JSON.stringify({version:1,accountKey:this.accountKey,scanCompletedAt,scanTarget,items}),
        {encoding:'utf8',mode:0o600,flag:'wx'});
      fs.renameSync(tmp,this.file);
    } finally { try { fs.unlinkSync(tmp); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  }

  // Multiple callers share one refresh. Existing valid entries survive an
  // interrupted or unsuccessful refresh; no vendor writes happen here.
  refresh(api,{signal,targetCount = CARRIER_TARGET_COUNT,maxPages = CARRIER_MAX_PAGES,onProgress=()=>{},force=false} = {}) {
    if (this.refreshing) return this.refreshing;
    const task = this.prepare(api,{signal,targetCount,maxPages,onProgress,force});
    this.refreshing = task;
    task.finally(() => { if (this.refreshing === task) this.refreshing = null; }).catch(() => {});
    return task;
  }

  async prepare(api,{signal,targetCount,maxPages,onProgress,force}) {
    if (!Number.isInteger(targetCount) || targetCount < 1 || targetCount > CARRIER_TARGET_COUNT ||
        !Number.isInteger(maxPages) || maxPages < 1 || maxPages > CARRIER_MAX_PAGES) throw new Error('资料准备参数无效');
    stopped(signal);
    const state=this.readState(),old=state.items,oldByKey=new Map(old.map(row=>[keyOf(row),row]));
    if(!force && old.length && state.scanCompletedAt && state.scanTarget>=targetCount &&
       this.now()-state.scanCompletedAt<CARRIER_RESCAN_MS)return this.snapshot();
    const found = new Set(), ready = [];
    for (let page = 1; page <= maxPages && ready.length < targetCount; page++) {
      stopped(signal);
      if(page>1)await this.pause(signal);
      const rows = await api.listSources(page,{signal});
      if (!Array.isArray(rows)) throw new Error('聚水潭分销列表格式无效');
      for (const raw of rows) {
        stopped(signal);
        const entry = candidate(raw);
        if (!entry) continue;
        const key = keyOf(entry);
        if (found.has(key)) continue;
        found.add(key);
        const cached = oldByKey.get(key);
        ready.push({...entry,listedAt:this.now(),checkedAt:cached?.checkedAt||0});
        if (ready.length >= targetCount) break;
      }
      // Keep the first page immediately usable, then checkpoint every five
      // pages so a larger catalogue does not repeatedly rewrite the file.
      if(page===1||page%5===0||ready.length>=targetCount||rows.length<20){
        const partial=new Map(ready.map(row=>[keyOf(row),row]));
        for(const row of old)if(!partial.has(keyOf(row))&&partial.size<targetCount)partial.set(keyOf(row),row);
        this.save([...partial.values()],state.scanCompletedAt,state.scanTarget);onProgress(partial.size);
      }
      if (rows.length < 20) break;
    }
    stopped(signal);
    const completedAt=this.now();this.save(ready,completedAt,targetCount);onProgress(ready.length);
    // Warm a small rotating sample in the background. Every selected source
    // is still read and checked again immediately before it can be written.
    const warm=shuffled(ready,this.pick).filter(row=>!row.checkedAt||this.now()-row.checkedAt>=CARRIER_RESCAN_MS).slice(0,WARM_COUNT);
    for(const row of warm){
      stopped(signal);
      await this.pause(signal);
      try {
        const platform=await api.platform(row,{signal});stopped(signal);
        const base=platform||await api.supplier(row,{signal});stopped(signal);
        if(!base||typeof base!=='object'||Array.isArray(base))ready.splice(ready.indexOf(row),1);
        else row.checkedAt=this.now();
        this.save(ready,completedAt,targetCount);onProgress(ready.length);
      } catch(error){
        if(signal?.aborted)stopped(signal);
        if(isVendorFatal(error)||error?.code==='STOPPED')throw error;
      }
    }
    return this.snapshot();
  }
}

export {candidate as carrierCandidate, shuffled as shuffleCarriers};
