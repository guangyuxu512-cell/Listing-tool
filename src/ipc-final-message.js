// Final job results can be large. Closing IPC before Node's send callback can
// lose the result even when the child process exits successfully.
export function sendFinalMessage(channel,message){
  if(!channel?.connected||typeof channel.send!=='function')return Promise.reject(new Error('工作进程连接已断开'));
  return new Promise((resolve,reject)=>{
    let finished=false;
    const done=error=>{
      if(finished)return;
      finished=true;channel.removeListener('disconnect',disconnected);
      if(error)reject(error);else resolve();
    };
    const disconnected=()=>done(new Error('工作进程连接已断开'));
    channel.once('disconnect',disconnected);
    try{channel.send(message,done);}catch(error){done(error);}
  });
}
