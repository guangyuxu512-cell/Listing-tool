import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {unattributedLegacyRisk} from './legacy-identity.js';

export const JOB_FILENAME = 'publisher-job.json';
const PENDING_STATES=new Set(['upserting','submitting','watching','uncertain']);
const pendingIndex=new Map();

// Each remotely dispatched job has its own journal. Older local batches stay
// in the account root and remain part of the same history and carrier checks.
function accountJournalFiles(directory){
  const files=[path.join(directory,JOB_FILENAME)],remote=path.join(directory,'remote-jobs');
  let entries;
  try{entries=fs.readdirSync(remote,{withFileTypes:true});}
  catch(error){if(error.code==='ENOENT')return files;throw error;}
  for(const entry of entries)if(entry.isDirectory()&&/^[a-f0-9]{32}$/.test(entry.name))
    files.push(path.join(remote,entry.name,JOB_FILENAME));
  return files;
}

export function readAccountJobs(directory,accountKey){
  const jobs=[];
  for(const file of accountJournalFiles(directory)){
    let job;
    try{job=JSON.parse(fs.readFileSync(file,'utf8'));}
    catch(error){if(error.code==='ENOENT')continue;throw new Error('上架记录无法读取');}
    if(!Array.isArray(job?.tasks)||job.accountKey&&job.accountKey!==accountKey)throw new Error('上架记录与账号不一致');
    jobs.push({directory:path.dirname(file),job});
  }
  return jobs;
}

// Journal replacement changes its identity/version. Cache only a stable read,
// so a 50-store job does not parse its entire task list for every reservation.
function pendingKeys(file){
  const signature=stat=>[stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');
  for(let attempt=0;attempt<3;attempt++){
    const before=fs.statSync(file,{bigint:true}),version=signature(before);
    const cached=pendingIndex.get(file);
    if(cached?.version===version)return cached.keys;
    const job=JSON.parse(fs.readFileSync(file,'utf8'));
    const keys=new Set();
    for(const task of [...(job.tasks||[]),...(job.pendingTasks||[])]){
      if(PENDING_STATES.has(task.status)&&task.carrier?.spu&&task.carrier?.co)
        keys.add(JSON.stringify([String(task.carrier.spu),String(task.carrier.co)]));
    }
    if(signature(fs.statSync(file,{bigint:true}))!==version)continue;
    if(pendingIndex.size>=128)pendingIndex.delete(pendingIndex.keys().next().value);
    pendingIndex.set(file,{version,keys});
    return keys;
  }
  throw new Error('上架记录正在更新，请稍后重试');
}

// Import relevant 0.2.x records once, at the first use of each account.
export function accountJournal(root, accountKey, legacyOwner = '') {
  if (!/^[a-f0-9]{64}$/.test(accountKey)) throw new Error('无法确认聚水潭账号，请重新读取登录');
  const accounts = path.join(root, 'account-jobs');
  const directory = path.join(accounts, accountKey);
  const destination = path.join(directory, JOB_FILENAME);
  const source = path.join(root, JOB_FILENAME);
  let legacy=null;
  if(fs.existsSync(source)){
    try { legacy = JSON.parse(fs.readFileSync(source, 'utf8')); }
    catch { throw new Error('旧版上架记录无法读取'); }
    if (!Array.isArray(legacy?.tasks)) throw new Error('旧版上架记录格式无效');
    if(unattributedLegacyRisk(legacy))throw Object.assign(new Error('旧上架记录的账号归属无法确认，请核查后再继续'),{requiresReview:true});
  }
  // Never migrate journals or stage feedback through an account directory
  // that was replaced by a link to another location.
  fs.mkdirSync(accounts, {recursive:true});
  const parent=fs.lstatSync(accounts);
  if(!parent.isDirectory()||parent.isSymbolicLink())throw new Error('上架账号记录目录异常，请核查');
  fs.mkdirSync(directory, {recursive:true});
  const account=fs.lstatSync(directory);
  if(!account.isDirectory()||account.isSymbolicLink())throw new Error('上架账号记录目录异常，请核查');
  if (fs.existsSync(destination) || !legacy) return directory;

  const owner = legacy.accountKey || '';
  const pendingTasks = (Array.isArray(legacy.pendingTasks) ? legacy.pendingTasks : [])
    .filter(task => (task.accountKey || owner) === accountKey);
  const tasks=owner===accountKey?legacy.tasks:!owner?legacy.tasks.filter(task=>task.accountKey===accountKey):[];
  const completedTasks=owner===accountKey?(legacy.completedTasks||[]):!owner?
    (legacy.completedTasks||[]).filter(task=>task.accountKey===accountKey):[];
  if (owner === accountKey || pendingTasks.length || tasks.length || completedTasks.length) {
    const job = {...legacy, accountKey, tasks, pendingTasks, ...(legacy.completedTasks?{completedTasks}:{})};
    fs.writeFileSync(destination, JSON.stringify(job, null, 2), {encoding:'utf8', mode:0o600, flag:'wx'});
  }
  return directory;
}

export function journalRevision(directory) {
  try {
    return createHash('sha256').update(fs.readFileSync(path.join(directory, JOB_FILENAME))).digest('hex');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

// A previous one-off retry backed up the prior job here. Only import backups
// with the exact known filename pattern and an explicit matching account.
export function retryBackupJobs(directory,accountKey){
  if(!/^[a-f0-9]{64}$/.test(accountKey)||path.basename(directory)!==accountKey||
     path.basename(path.dirname(directory))!=='account-jobs')return [];
  const root=path.dirname(path.dirname(directory)),backup=path.join(root,'backups');
  let names;
  try{names=fs.readdirSync(backup);}catch(error){if(error.code==='ENOENT')return [];throw error;}
  const result=[];
  for(const name of names.filter(value=>/^publisher-job-before-retry-\d{8}-\d{6}\.json$/.test(value))){
    let job;
    try{job=JSON.parse(fs.readFileSync(path.join(backup,name),'utf8'));}
    catch{throw new Error('历史上架记录无法读取，请检查备份');}
    if(job?.accountKey===accountKey&&Array.isArray(job.tasks))result.push(job);
  }
  return result;
}

export function carrierPendingElsewhere(root, accountKey, carrierKey, legacyOwner = '') {
  const accounts = path.join(root, 'account-jobs');
  const migrated = new Set();
  const matches = task => PENDING_STATES.has(task.status) && task.carrier?.spu && task.carrier?.co &&
    JSON.stringify([String(task.carrier.spu), String(task.carrier.co)]) === carrierKey;
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  if (fs.existsSync(accounts)) {
    for (const entry of fs.readdirSync(accounts, {withFileTypes:true})) {
      if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
      const directory=path.join(accounts,entry.name);
      const files=accountJournalFiles(directory).filter(file=>fs.existsSync(file));
      if (!files.length) continue;
      migrated.add(entry.name);
      if (entry.name === accountKey) continue;
      if(files.some(file=>pendingKeys(file).has(carrierKey)))return true;
    }
  }
  const source = path.join(root, JOB_FILENAME);
  if (!fs.existsSync(source)) return false;
  const legacy = read(source);
  if(unattributedLegacyRisk(legacy))throw new Error('旧上架记录的账号归属无法确认，请核查后再继续');
  const owner = legacy.accountKey || '';
  const holds = (task, key) => key !== accountKey && !migrated.has(key) && matches(task);
  return (legacy.tasks || []).some(task => holds(task, owner)) ||
    (legacy.pendingTasks || []).some(task => holds(task, task.accountKey || owner));
}

// Other workers for the same account have their current state merged into
// this journal before releasing a carrier.
export function carrierPendingInAccount(directory,carrierKey) {
  for(const file of accountJournalFiles(directory)){
    try{if(pendingKeys(file).has(carrierKey))return true;}
    catch(error){if(error.code!=='ENOENT')throw error;}
  }
  return false;
}
