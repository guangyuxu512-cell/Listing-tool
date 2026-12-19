import {logReceipt} from './listing-log.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import {RemoteClient,normalizeRemoteBase,DEFAULT_REMOTE_BASE} from './remote-client.js';
import {receiptsDirectory} from './listing-receipts.js';
import {identity} from './live-fetch.js';

const filename=/^[a-f0-9]{64}-[12]\.json$/;
const batchBytes=1_900_000;
const batchSize=100;
const batchesPerTick=10;
const itemKey=({receiptId,revision})=>receiptId+'-'+revision;
const workerId=/^[a-f0-9]{32}$/;
const accountId=/^[a-f0-9]{64}$/;

// Delivery uses the paired account, even when AI task receiving is disabled.
// It never calls heartbeat, claim, start, or any platform write.
export class ReceiptDelivery {
  constructor({store,directoryFor,clientFactory=base=>new RemoteClient(base),intervalMs=20000,activity=null}){
    Object.assign(this,{store,directoryFor,clientFactory,intervalMs,activity});
    this.timer=null;this.inFlight=false;this.cursor='';this.closed=false;
  }
  start(){
    if(this.timer)return;
    this.closed=false;
    this.timer=setInterval(()=>{void this.tick();},this.intervalMs);
    this.timer.unref?.();
    void this.tick();
  }
  close(){this.closed=true;clearInterval(this.timer);this.timer=null;}
  async deliver(client,token,profileId,entries){
    const finishActivity=this.activity?.begin();
    try {
    let response;
    try{response=await client.listingReceipts(token,{profileId,receipts:entries.map(entry=>entry.data)});}
    catch(error){
      for(const entry of entries)logReceipt(profileId,entry.data,'unconfirmed');
      throw error;
    }
    if(!Array.isArray(response?.items)){
      for(const entry of entries)logReceipt(profileId,entry.data,'unconfirmed');
      return false;
    }
    const sent=new Map(entries.map(entry=>[entry.key,entry]));
    const completed=[];
    for(const result of response.items){
      if(!result||typeof result.receiptId!=='string'||!Number.isInteger(result.revision))continue;
      const key=itemKey(result),entry=sent.get(key);
      if(!entry?.file)continue;
      const {file,data}=entry;
      if(['saved','duplicate','stale','conflict','invalid'].includes(result.status))logReceipt(profileId,data,result.status);
      if(['saved','duplicate','stale'].includes(result.status)){
        sent.delete(key);
        completed.push(fs.unlink(file));
      }else if(['conflict','invalid'].includes(result.status)){
        // Preserve conflicting evidence for review without retrying it forever.
        sent.delete(key);
        completed.push(fs.rename(file,file+'.'+result.status));
      }
    }
    for(const entry of sent.values())logReceipt(profileId,entry.data,'unconfirmed');
    await Promise.allSettled(completed);
    return completed.length>0;
    } finally {finishActivity?.();}
  }
  async tick(){
    if(this.inFlight||this.closed)return;
    this.inFlight=true;
    try{
      const state=await this.store.read(),remote=state.remote;
      if(!remote?.workerToken||!workerId.test(remote.workerId)||!accountId.test(remote.accountKey)||
        !workerId.test(remote.profileId)||remote.profileId!==state.vendor?.profileId||!state.vendor.secret)return;
      const vendor=JSON.parse(this.store.decrypt(state.vendor.secret));
      if(identity(vendor.token).key!==remote.accountKey)return;
      const base=normalizeRemoteBase(remote.base||DEFAULT_REMOTE_BASE);
      const directory=receiptsDirectory(this.directoryFor(remote.accountKey));
      const names=(await fs.readdir(directory)).filter(name=>filename.test(name)).sort();
      const ordered=[...names.filter(name=>name>this.cursor),...names.filter(name=>name<=this.cursor)];
      const client=this.clientFactory(base),token=this.store.decrypt(remote.workerToken);
      let entries=[],size=128,batches=0;
      for(const name of ordered){
        const file=path.join(directory,name);
        let row;try{row=JSON.parse(await fs.readFile(file,'utf8'));}catch{continue;}
        if(!row?.scope||!row.data||itemKey(row.data)+'.json'!==name||row.scope.relayBase!==base||
          row.scope.profileId!==remote.profileId||(row.scope.workerId&&row.scope.workerId!==remote.workerId))continue;
        const length=Buffer.byteLength(JSON.stringify(row.data))+1;
        if(length>batchBytes-128)continue;
        if(entries.length>=batchSize||size+length>batchBytes){
          if(!await this.deliver(client,token,remote.profileId,entries)||++batches>=batchesPerTick||this.closed)return;
          entries=[];size=128;
        }
        entries.push({file,key:itemKey(row.data),data:row.data});
        size+=length;this.cursor=name;
      }
      if(entries.length&&!this.closed)await this.deliver(client,token,remote.profileId,entries);
    }catch{
      // Keep the original files across outages and application restarts.
    }finally{this.inFlight=false;}
  }
}
