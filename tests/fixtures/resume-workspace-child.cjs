const fs=require('node:fs'),path=require('node:path');
process.on('message',message=>{
  if(message.type!=='start')return;
  const input=message.input,job=input.prepared.resumeJob;
  if(!job||job.accountKey!==input.auth.accountKey)throw new Error('恢复任务账号不一致');
  for(const task of job.tasks)if(task.status==='queued'){
    task.status='success';task.result={productId:'continued-'+task.productId};
  }
  job.status='finished';
  fs.writeFileSync(path.join(input.directory,'publisher-job.json'),JSON.stringify(job));
  process.send({type:'result',job},()=>process.disconnect());
});
