import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ParallelStoreRunner} from '../src/parallel-store-runner.js';

test('一个账号可隔离记录 50 家店各 500 件模拟商品', {timeout:120000}, async t=>{
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'parallel-large-plan-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const plan=Array.from({length:50},(_,index)=>{
    const id=String(index+1);
    return {shop:{id,name:'店'+id},groupId:'group-'+id,freightId:'freight-'+id,
      productIds:Array.from({length:500},(_,item)=>'product-'+item)};
  });
  const results=plan.map(target=>({shopId:target.shop.id,reports:target.productIds.map(id=>({id,title:id,issues:[]}))}));
  const started=Date.now(),rssBefore=process.memoryUsage().rss;
  const runner=new ParallelStoreRunner({directory,workerFactory:options=>({
    async run(input){
      const target=input.prepared.plan[0];
      const tasks=input.prepared.results[0].reports.map(report=>({shopId:target.shop.id,shopName:target.shop.name,
        groupId:target.groupId,productId:report.id,title:report.title,status:'success',
        result:{productId:'posted-'+target.shop.id+'-'+report.id}}));
      const job={version:1,parentJobId:input.prepared.parentJobId,accountKey:input.auth.accountKey,status:'finished',tasks};
      fs.writeFileSync(path.join(options.directory,'publisher-job.json'),JSON.stringify(job));
      options.onJournal();return job;
    },
    stop(){}
  })});
  const job=await runner.run({auth:{accountKey:'a'.repeat(64)},prepared:{saleType:1,plan,results}});
  assert.equal(job.status,'finished');assert.equal(job.tasks.length,25000);
  for(const row of job.tasks){
    assert.equal(row.status,'success');assert.equal(row.groupId,'group-'+row.shopId);
    assert.equal(row.result.productId,'posted-'+row.shopId+'-'+row.productId);
  }
  const saved=JSON.parse(fs.readFileSync(path.join(directory,'publisher-job.json'),'utf8'));
  assert.equal(saved.tasks.length,25000);
  t.diagnostic(`模拟计划耗时 ${Date.now()-started} ms；进程 RSS 增量 ${Math.round((process.memoryUsage().rss-rssBefore)/1048576)} MiB`);
});
