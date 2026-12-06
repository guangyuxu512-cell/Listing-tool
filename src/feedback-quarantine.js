import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import writeFileAtomic from 'write-file-atomic';

// Preserve new reports without touching an older outbox whose state is
// unknown. This queue is not sent automatically and needs explicit review.
export function quarantineFeedback({directory,libraryBase,accountKey,reports,reason=''}) {
  if(!Array.isArray(reports)||!reports.length)throw new Error('没有可保存的上架反馈');
  if(!/^[a-f0-9]{64}$/.test(String(accountKey||'')))throw new Error('上架反馈账号无效');
  let address;try{address=new URL(String(libraryBase||''));}catch{throw new Error('商品库地址无效');}
  if(address.protocol!=='https:'||address.username||address.password||address.search||address.hash)
    throw new Error('商品库地址无效');
  libraryBase=address.href.replace(/\/+$/,'');
  const folder=path.join(directory,'feedback-review');
  fs.mkdirSync(folder,{recursive:true});
  const info=fs.lstatSync(folder);
  if(!info.isDirectory()||info.isSymbolicLink())throw new Error('上架反馈隔离目录无效');
  if(reason&&!['stale','unavailable'].includes(reason))throw new Error('上架反馈隔离原因无效');
  const payload=JSON.stringify({version:1,libraryBase,accountKey,reports,...(reason?{reason}:{})});
  const id=createHash('sha256').update(payload).digest('hex');
  const file=path.join(folder,id+'.json');
  let existing;try{existing=fs.lstatSync(file);}catch(error){if(error?.code!=='ENOENT')throw error;}
  if(existing) {
    if(!existing.isFile()||existing.isSymbolicLink())throw new Error('上架反馈隔离记录无效');
    if(fs.readFileSync(file,'utf8')!==payload)throw new Error('上架反馈隔离记录不一致');
  } else writeFileAtomic.sync(file,payload,{encoding:'utf8',mode:0o600,fsync:true});
  return file;
}
