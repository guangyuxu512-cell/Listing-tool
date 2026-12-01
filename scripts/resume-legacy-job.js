// One-time operator tool for an explicitly identified interrupted legacy job.
// Run only while the old app and all publisher workers are stopped.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {upgradeLegacyJob} from '../src/legacy-resume.js';
import {writeJournal} from '../src/journal-store.js';

function hash(bytes){return createHash('sha256').update(bytes).digest('hex');}
function fail(message){throw new Error(message);}
function readJson(file){return JSON.parse(fs.readFileSync(file,'utf8'));}

export function resumeLegacyJob({accountKey,profileId,jobId,expectedHash,expectedQueued,expectedUncertain}){
  if(!/^[a-f0-9]{64}$/.test(accountKey||'')||!/^[a-f0-9]{32}$/.test(profileId||'')||
    !/^[a-f0-9-]{36}$/.test(jobId||'')||!/^[a-f0-9]{64}$/.test(expectedHash||'')||
    !Number.isSafeInteger(expectedQueued)||expectedQueued<1||!Number.isSafeInteger(expectedUncertain)||expectedUncertain<0)
    fail('恢复参数无效');
  if(!process.env.APPDATA)fail('系统用户资料目录不可用');
  const root=fs.realpathSync(path.join(process.env.APPDATA,'jushuitan-douyin-publisher'));
  const within=file=>{
    const real=fs.realpathSync(file),rel=path.relative(root,real);
    if(!rel||rel==='..'||rel.startsWith('..'+path.sep)||path.isAbsolute(rel))fail('任务文件不在软件资料目录');
    return real;
  };
  const profile=within(path.join(root,'browser-profiles',profileId,'publisher-state.json'));
  const state=readJson(profile);
  if(String(state.vendor?.profileId||'').toLowerCase()!==profileId||!state.vendor?.secret)fail('原比特窗口状态不匹配');
  const directory=within(path.join(root,'account-jobs',accountKey));
  const file=within(path.join(directory,'publisher-job.json'));
  const bytes=fs.readFileSync(file);
  if(hash(bytes)!==expectedHash)fail('旧任务记录已变化，请重新核对');
  const job=JSON.parse(bytes.toString('utf8'));
  if(job.accountKey!==accountKey||job.tasks?.filter(item=>item.status==='uncertain').length!==expectedUncertain)
    fail('旧任务账号或待确认数量不匹配');
  const children={};
  for(const shop of job.workerShops||[]){
    const id=String(shop);
    if(!/^\d{1,30}$/.test(id))fail('旧任务店铺编号无效');
    const child=within(path.join(directory,'store-workers',jobId,id,'publisher-job.json'));
    children[id]=readJson(child);
  }
  const result=upgradeLegacyJob({job,children,profileId,selected:state.selected,expectedJobId:jobId});
  if(result.queued!==expectedQueued)fail('未执行商品数量已变化');
  const backupDir=path.join(root,'backups');fs.mkdirSync(backupDir,{recursive:true});within(backupDir);
  const backup=path.join(backupDir,`publisher-job-before-legacy-resume-${jobId}-${Date.now()}.json`);
  fs.copyFileSync(file,backup,fs.constants.COPYFILE_EXCL);
  if(hash(fs.readFileSync(backup))!==expectedHash||hash(fs.readFileSync(file))!==expectedHash)
    fail('旧任务记录在备份期间发生变化');
  writeJournal(file,result.job);
  const verified=readJson(file);
  if(verified.id!==jobId||verified.resumePlan?.profileId!==profileId||!verified.autoResume||
    verified.tasks?.filter(item=>item.status==='queued').length!==expectedQueued)
    fail('恢复记录写入后核对失败，原记录已保留在备份目录');
  return {queued:result.queued,uncertain:expectedUncertain,backup:path.basename(backup)};
}

if(process.argv[1]&&/resume-legacy-job\.(?:js|cjs)$/i.test(process.argv[1])){
  try{
    const [accountKey,profileId,jobId,expectedHash,queued,uncertain]=process.argv.slice(2);
    if(process.argv.length!==8)fail('恢复参数数量错误');
    console.log(JSON.stringify(resumeLegacyJob({accountKey,profileId,jobId,expectedHash,
      expectedQueued:Number(queued),expectedUncertain:Number(uncertain)})));
  }catch(error){console.error(String(error?.message||error));process.exitCode=1;}
}
