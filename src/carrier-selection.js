import {randomInt} from 'node:crypto';
import {safeId} from './identifiers.js';
import {carrierKey} from './pending.js';
import {shuffleCarriers} from './carrier-catalog.js';

// Candidate order is random, but allocation itself is atomic at the shared
// coordinator. A pending/unknown carrier is never treated as available.
export async function reservePreparedCarrier({candidates,blocked=[],tryAcquire,acquire,signal,pick=randomInt}) {
  const unique=new Map();
  for(const row of Array.isArray(candidates)?candidates:[]) {
    try {
      const carrier={spu:safeId(row?.spu,'货源商品 ID'),co:safeId(row?.co,'供应商 ID')};
      const key=carrierKey(carrier);
      if(!blocked.includes(key))unique.set(key,carrier);
    } catch {}
  }
  const choices=shuffleCarriers([...unique.values()],pick);
  if(!choices.length)throw Object.assign(new Error('已准备的资料仍有结果待确认'),{code:'CARRIER_WAITING'});
  if(typeof tryAcquire==='function')for(const carrier of choices) {
    if(signal?.aborted)throw Object.assign(new Error('已停止'),{code:'STOPPED'});
    let release;
    try {release=await tryAcquire(carrierKey(carrier),signal);}
    catch(error){if(error?.code==='CARRIER_WAITING')continue;throw error;}
    if(typeof release==='function')return {carrier,release};
  }
  if(typeof acquire!=='function')throw Object.assign(new Error('没有空闲的上架资料'),{code:'CARRIER_WAITING'});
  const carrier=choices[0],release=await acquire(carrierKey(carrier),signal);
  if(typeof release!=='function')throw new Error('上架资料占用状态无效');
  return {carrier,release};
}
