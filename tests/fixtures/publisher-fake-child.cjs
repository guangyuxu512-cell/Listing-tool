const fs=require('node:fs');
const path=require('node:path');
let input,lease;
const send=value=>{if(process.connected)process.send(value)};
function finish(status){
  if(lease)send({type:'release-carrier',id:lease});
  send({type:'result',job:{status,tasks:[],workerPid:process.pid}});
  process.disconnect();
}
process.on('message',message=>{
  if(message.type==='start'){
    input=message.input;if(input.limited)send({type:'vendor-rate-limited'});
    send({type:input.tryOnly?'try-acquire-carrier':'acquire-carrier',id:1,key:input.key});
  }else if(message.type==='response'&&message.id===1){
    if(message.error){send({type:'failure',error:message.error});process.disconnect();return;}
    lease=message.value&&typeof message.value==='object'?message.value.id:message.value;
    if(input.tryOnly&&lease==null){finish('no-carrier');return;}
    if(input.crash){fs.writeFileSync(path.join(input.directory,'publisher-job.json'),JSON.stringify({status:'running',tasks:[{status:'submitting'}]}));process.exit(7);return;}
    if(input.fetch){send({type:'vendor-fetch',id:2,url:'https://gyl.scm121.com/test',options:{method:'GET'}});return;}
    if(input.mark){send({type:'mark-carrier',id:2,leaseId:lease});return;}
    send({type:'progress',data:{pid:process.pid}});
    if(!input.wait)finish('finished');
  }else if(message.type==='response'&&message.id===2){
    if(message.error){send({type:'failure',error:message.error});process.disconnect();return;}
    if(input.fetch){send({type:'progress',data:{response:message.value}});finish('finished');return;}
    if(input.crashAfterMark){fs.writeFileSync(path.join(input.directory,'publisher-job.json'),JSON.stringify({status:'running',tasks:[{status:'submitting'}]}));process.exit(7);return;}
    send({type:'release-carrier',id:3,leaseId:lease,hold:!!input.hold});
  }else if(message.type==='response'&&message.id===3){
    if(message.error){send({type:'failure',error:message.error});process.disconnect();return;}
    lease=null;finish('finished');
  }else if(message.type==='go')finish('finished');
  else if(message.type==='stop')finish('stopped');
});
