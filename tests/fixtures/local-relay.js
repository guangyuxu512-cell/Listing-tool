import {spawn} from 'node:child_process';

// A timed-out listener can still finish importing Python modules and start
// serving forever. Its caller does not yet own the handle during startup.
export async function relayGreeting(child,timeoutMs=30000){
  let text='',timer,onData,onExit,onError;
  try{
    return await new Promise((resolve,reject)=>{
      onData=chunk=>{
        text+=chunk;
        if(text.includes('\n'))resolve(text.split('\n',1)[0].trim());
      };
      onError=reject;
      onExit=code=>reject(new Error('本地中转启动时退出 '+code));
      child.stdout.setEncoding('utf8').on('data',onData);
      child.once('error',onError);child.once('exit',onExit);
      timer=setTimeout(()=>reject(new Error('本地中转启动超时')),timeoutMs);
    });
  }catch(error){
    if(child.pid&&child.exitCode===null&&!child.killed)child.kill();
    throw error;
  }finally{
    clearTimeout(timer);
    child.stdout.off('data',onData);
    child.off('error',onError);child.off('exit',onExit);
  }
}

export async function relay(db){
  const child=spawn(process.env.PYTHON||'python',['-B','tests/fixtures/relay-test-server.py',db],
    {windowsHide:true,stdio:['ignore','pipe','ignore']});
  const port=Number(await relayGreeting(child));
  if(!Number.isInteger(port)||port<1||port>65535){child.kill();throw new Error('本地中转端口无效');}
  return {child,origin:'http://127.0.0.1:'+port};
}
