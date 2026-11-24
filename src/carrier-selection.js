import {randomInt} from 'node:crypto';
import {safeId} from './identifiers.js';
import {carrierKey} from './pending.js';

// Candidate order is random, but allocation itself is atomic at the shared
// coordinator. A pending/unknown carrier is never treated as available.
export async function reservePreparedCarrier({candidates,blocked=[],tryAcquire,acquire,signal,pick=randomInt}) {
  const unique=new Map(),excluded=new Set(blocked);
  for(const row of Array.isArray(candidates)?candidates:[]) {
    try {
      const carrier={spu:safeId(row?.spu,'货源商品 ID'),co:safeId(row?.co,'供应商 ID')};
      const key=carrierKey(carrier);
      if(!excluded.has(key))unique.set(key,carrier);
    } catch {}
  }
  const choices=[...unique.values()];
  if(!choices.length)throw Object.assign(new Error('已准备的资料仍有结果待确认'),{code:'CARRIER_WAITING'});
  // Choose a random starting point once; the catalogue is already shuffled.
  // Shuffling thousands of entries for every product wastes CPU at 50 shops.
  const start=pick(choices.length);
  if(!Number.isInteger(start)||start<0||start>=choices.length)throw new Error('随机数无效');
  if(typeof tryAcquire==='function')for(let offset=0;offset<choices.length;offset++) {
    const carrier=choices[(start+offset)%choices.length];
    if(signal?.aborted)throw Object.assign(new Error('已停止'),{code:'STOPPED'});
    let release;
    try {release=await tryAcquire(carrierKey(carrier),signal);}
    catch(error){if(error?.code==='CARRIER_WAITING')continue;throw error;}
    if(typeof release==='function')return {carrier,release};
  }
  if(typeof acquire!=='function')throw Object.assign(new Error('没有空闲的上架资料'),{code:'CARRIER_WAITING'});
  const carrier=choices[start],release=await acquire(carrierKey(carrier),signal);
  if(typeof release!=='function')throw new Error('上架资料占用状态无效');
  return {carrier,release};
}
