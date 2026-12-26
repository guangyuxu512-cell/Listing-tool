import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import atomic from 'write-file-atomic';

const key = value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const stamp = ()=>new Date().toISOString();
const read = file=>{
  try {
    const record=JSON.parse(fs.readFileSync(file,'utf8'));
    if(record.version!==1)throw new Error('记录版本待核对');
    return record;
  }catch(error){if(error.code==='ENOENT')return null;throw error;}
};
function mkdir(dir){fs.mkdirSync(dir,{recursive:true,mode:0o700});return dir;}
function syncDir(dir){
  const fd=fs.openSync(dir,'r');
  try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
function save(file,value){
  const record={...value,version:1};
  atomic.sync(file,JSON.stringify(record),{mode:0o600,fsync:true});
  if(process.platform!=='win32')syncDir(path.dirname(file));
  if(key(read(file))!==key(record))throw new Error('本机记录回读不一致');
}
// One durable intent per shop/product. No expiry, lease or retry can create a
// second submission. An ambiguous completion may only advance by matched proof.
function first(file,value){
  // Publish a complete, synced file without replacing another process's record.
  const temp=file+'.'+randomUUID()+'.tmp';
  fs.writeFileSync(temp,JSON.stringify({...value,version:1}),{flag:'wx',mode:0o600,flush:true});
  try{fs.linkSync(temp,file);}
  catch(error){if(error.code==='EEXIST')return false;throw error;}
  finally{fs.unlinkSync(temp);}
  if(process.platform!=='win32')syncDir(path.dirname(file));
  return true;
}

export class LocalBook {
  constructor(dir){
    this.root=mkdir(path.join(dir,'mac-v1'));
    this.pending=new Map();
  }
  file(group,id){return path.join(mkdir(path.join(this.root,group)),key(id)+'.json');}
  remember({profile,account,binding},shop){
    save(this.file('logins',profile),{profile,account,observed:stamp()});
    save(this.file('bindings',profile),{profile,binding,shop});
  }
  lastShop(profile,binding){
    const row=read(this.file('bindings',profile));
    return row?.binding===binding ? row.shop : null;
  }
  history(binding,shop){
    const dir=mkdir(path.join(this.root,'receipts',key([binding,shop])));
    return fs.readdirSync(dir).filter(name=>name.endsWith('.json')).map(name=>read(path.join(dir,name)))
      .filter(row=>row?.binding===binding&&row.shop===shop)
      .sort((a,b)=>b.at.localeCompare(a.at));
  }
  async perform(input,operation){
    const {type,binding,account,shop,product,request}=input;
    if(![type,binding,account,shop,product,request].every(v=>typeof v==='string'&&v.length))
      throw new Error('缺少任务归属');
    // Each explicit preflight may refresh data. Simulated submissions instead
    // deduplicate across windows and across request IDs for the same item.
    if(!['preview','simulation'].includes(type))throw new Error('不支持此类任务');
    const id=key([type,account,shop,product,...(type==='preview'?[binding,request]:[])]);
    if(this.pending.has(id))return this.pending.get(id);
    const result=this.execute(id,input,operation);
    this.pending.set(id,result);
    try{return await result;}finally{this.pending.delete(id);}
  }
  async execute(id,{type,binding,account,shop,product,request},{run,lookup}){
    const task=this.file('tasks',id);
    const draft={id,type,binding,account,shop,product,request,attempt:randomUUID(),at:stamp()};
    const fresh=first(task,draft);
    const intent=read(task);
    if(!intent || intent.id!==id || intent.type!==type || intent.account!==account ||
       intent.shop!==shop || intent.product!==product || !intent.attempt || !intent.binding)
      throw new Error('上次任务身份需核对');
    const receipt=this.file(path.join('receipts',key([intent.binding,shop])),id);
    const matches=row=>row?.id===id && row.attempt===intent.attempt && row.account===account &&
      row.shop===shop && row.product===product && row.binding===intent.binding && row.type===type;
    const known=read(receipt);
    const final=row=>matches(row)&&(type==='preview'?row.state==='checked':['confirmed','rejected'].includes(row.state));
    if(known){
      if(!final(known))throw new Error('上次回执与任务不一致');
      return known;
    }
    let outcome;
    if(fresh){
      try{outcome=await run(Object.freeze({...intent}));}
      catch(error){if(typeof lookup!=='function')throw error;}
    }
    if(!final(outcome)&&typeof lookup==='function')outcome=await lookup(Object.freeze({...intent}));
    if(!final(outcome))return {...intent,state:'unknown'};
    const record={...intent,at:stamp(),state:outcome.state,report:outcome.report??null};
    if(!first(receipt,record)){
      const prior=read(receipt);
      if(!final(prior)||prior.state!==record.state)throw new Error('回执冲突，请核对');
      return prior;
    }
    const verified=read(receipt);
    if(key(verified)!==key(record))throw new Error('本地回执回读失败');
    return verified;
  }
}
