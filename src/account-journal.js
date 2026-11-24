import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

export const JOB_FILENAME = 'publisher-job.json';

// Import relevant 0.2.x records once, at the first use of each account.
export function accountJournal(root, accountKey, legacyOwner = '') {
  if (!/^[a-f0-9]{64}$/.test(accountKey)) throw new Error('无法确认聚水潭账号，请重新读取登录');
  const directory = path.join(root, 'account-jobs', accountKey);
  const destination = path.join(directory, JOB_FILENAME);
  const source = path.join(root, JOB_FILENAME);
  fs.mkdirSync(directory, {recursive:true});
  if (fs.existsSync(destination) || !fs.existsSync(source)) return directory;

  let legacy;
  try { legacy = JSON.parse(fs.readFileSync(source, 'utf8')); }
  catch { throw new Error('旧版上架记录无法读取'); }
  if (!Array.isArray(legacy?.tasks)) throw new Error('旧版上架记录格式无效');
  const owner = legacy.accountKey || legacyOwner;
  const pendingTasks = (Array.isArray(legacy.pendingTasks) ? legacy.pendingTasks : [])
    .filter(task => (task.accountKey || owner) === accountKey);
  if (owner === accountKey || pendingTasks.length) {
    const job = {...legacy, accountKey, tasks:owner === accountKey ? legacy.tasks : [], pendingTasks};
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
  const pending = new Set(['upserting','submitting','watching','uncertain']);
  const matches = task => pending.has(task.status) && task.carrier?.spu && task.carrier?.co &&
    JSON.stringify([String(task.carrier.spu), String(task.carrier.co)]) === carrierKey;
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
  if (fs.existsSync(accounts)) {
    for (const entry of fs.readdirSync(accounts, {withFileTypes:true})) {
      if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
      const file = path.join(accounts, entry.name, JOB_FILENAME);
      if (!fs.existsSync(file)) continue;
      migrated.add(entry.name);
      if (entry.name === accountKey) continue;
      const job = read(file);
      if ([...(job.tasks || []), ...(job.pendingTasks || [])].some(matches)) return true;
    }
  }
  const source = path.join(root, JOB_FILENAME);
  if (!fs.existsSync(source)) return false;
  const legacy = read(source);
  const owner = legacy.accountKey || legacyOwner;
  const holds = (task, key) => key !== accountKey && !migrated.has(key) && matches(task);
  return (legacy.tasks || []).some(task => holds(task, owner)) ||
    (legacy.pendingTasks || []).some(task => holds(task, task.accountKey || owner));
}

// Other workers for the same account have their current state merged into
// this journal before releasing a carrier.
export function carrierPendingInAccount(directory,carrierKey) {
  const file=path.join(directory,JOB_FILENAME);
  let job;
  try{job=JSON.parse(fs.readFileSync(file,'utf8'));}catch(error){if(error.code==='ENOENT')return false;throw error;}
  const states=new Set(['upserting','submitting','watching','uncertain']);
  return [...(job.tasks||[]),...(job.pendingTasks||[])].some(task=>states.has(task.status)&&task.carrier?.spu&&task.carrier?.co&&
    JSON.stringify([String(task.carrier.spu),String(task.carrier.co)])===carrierKey);
}
