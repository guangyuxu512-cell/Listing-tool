// Scoped to a single publishing run; never shared between browser accounts.
export const BATCH_METADATA_TTL_MS = 60000;

export class BatchCache {
  constructor({ttl=BATCH_METADATA_TTL_MS,now=Date.now}={}) {
    this.ttl=ttl;this.now=now;this.entries=new Map();
  }
  async get(parts,load) {
    const key=JSON.stringify(parts),current=this.entries.get(key);
    if(current && (current.pending || this.now()<current.expiresAt))
      return structuredClone(await current.value);
    const entry={pending:true,expiresAt:0,value:null};
    entry.value=Promise.resolve().then(load).then(value=>{
      entry.pending=false;entry.expiresAt=this.now()+this.ttl;return value;
    },error=>{
      if(this.entries.get(key)===entry)this.entries.delete(key);
      throw error;
    });
    this.entries.set(key,entry);
    return structuredClone(await entry.value);
  }
  delete(parts) { this.entries.delete(JSON.stringify(parts)); }
}
