const fs=require('node:fs'),path=require('node:path');
let input,job,task,lease;
const send=value=>{if(process.connected)process.send(value)};
function save(){
  const file=path.join(input.directory,'publisher-job.json'),tmp=file+'.tmp';
  fs.writeFileSync(tmp,JSON.stringify(job));fs.renameSync(tmp,file);send({type:'journal'});
}
function finish(){
  task.status='success';task.result={productId:'posted-'+task.shopId};job.status='finished';save();
  send({type:'release-carrier',id:4,leaseId:lease,hold:false});
}
process.on('message',message=>{
  if(message.type==='start'){
    input=message.input;const target=input.prepared.plan[0],report=input.prepared.results[0].reports[0];
    task={shopId:target.shop.id,shopName:target.shop.name,productId:report.id,title:report.title,status:'preparing'};
    job={version:1,id:'child',parentJobId:input.prepared.parentJobId,accountKey:input.auth.accountKey,status:'running',tasks:[task]};
    save();send({type:'try-acquire-carrier',id:1,key:JSON.stringify(['spu-'+task.shopId,'1'])});
  }else if(message.type==='response'&&message.id===1){
    if(message.error||!message.value)process.exit(8);
    lease=message.value.id;task.carrier={spu:'spu-'+task.shopId,co:'1'};task.status='upserting';save();
    send({type:'mark-carrier',id:2,leaseId:lease});
  }else if(message.type==='response'&&message.id===2){
    if(message.error)process.exit(9);
    task.status='submitting';save();send({type:'vendor-fetch',id:3,url:'https://gyl.scm121.com/test',options:{method:'GET'}});
  }else if(message.type==='response'&&message.id===3){
    if(message.error)process.exit(10);
    if(input.testCrashShop===task.shopId)process.exit(11);
    task.status='watching';save();send({type:'progress',data:{shopId:task.shopId,pid:process.pid,port:input.port,shared:input.useParentVendor}});
    if(!input.wait)finish();
  }else if(message.type==='response'&&message.id===4){
    send({type:'result',job});process.disconnect();
  }else if(message.type==='go')finish();
  else if(message.type==='stop'){job.status='stopped';save();send({type:'result',job});process.disconnect();}
});
