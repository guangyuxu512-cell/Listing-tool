// Synthetic, offline userData for the guardian + installed Electron check.
// No credentials or platform I/O. Never write over an existing application.
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

export function createReviewFixture(root){
  if(fs.readdirSync(root).length)throw new Error('Only an empty test directory is supported');
  const write=(file,value)=>{
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,JSON.stringify(value),{flag:'wx'});
  };
  const accountKey='a'.repeat(64),one='1'.repeat(32),two='2'.repeat(32),empty='3'.repeat(32);
  const id='11111111-2222-3333-4444-555555555555',shopId='1001';
  const state=profileId=>({version:1,vendor:{profileId,profileName:'测试窗口',secret:'',revision:'test'},
    bit:{port:1,key:''},cloud:{base:'https://example.invalid',secret:''},selected:{shopIds:[]},
    remote:{active:null,activeTasks:{},enabled:true,profileId,accountKey}});
  const primary=path.join(root,'publisher-state.json');
  const profile=path.join(root,'browser-profiles',two,'publisher-state.json');
  write(primary,{...state(one),tabLayout:{tabs:[{id:'primary',title:'15 号'},{id:two,title:'41 号'},
    {id:empty,title:'69 号'}],activeId:empty}});
  write(profile,state(two));
  fs.mkdirSync(path.join(root,'browser-profiles',empty));
  const dir=path.join(root,'account-jobs',accountKey),journal=path.join(dir,'publisher-job.json');
  const child=path.join(dir,'store-workers',id,shopId,'publisher-job.json');
  const uncertain={shopId,productId:'101',status:'uncertain',attempted:true,carrier:{co:'test',spu:'TEST-01'}};
  const job={id,accountKey,status:'finished',autoResume:true,workerShops:[shopId],
    tasks:[{...uncertain,progressId:'1010',carrierLeaseId:'retained'}],
    pendingTasks:[{...uncertain,productId:'102',accountKey,carrier:{co:'test',spu:'TEST-02'}}]};
  write(journal,job);
  const {workerShops,...worker}=job;
  write(child,{...worker,parentJobId:id});
  const feedback=path.join(dir,'feedback-'+'f'.repeat(16),'listing-feedback-outbox.json');
  write(feedback,[]);
  return {journal,child,primary,profile,feedback,dir,empty};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const parent=fs.realpathSync(process.argv[2]);
  const root=fs.mkdtempSync(path.join(parent,'synthetic-listing-'));
  createReviewFixture(root);
  console.log(root);
}
