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
