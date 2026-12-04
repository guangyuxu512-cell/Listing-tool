import {sendFinalMessage} from '../../src/ipc-final-message.js';

process.on('message',async message=>{
  if(message?.type!=='start')return;
  const tasks=Array.from({length:1000},(_,index)=>({productId:String(index),status:'success',detail:'x'.repeat(900)}));
  await sendFinalMessage(process,{type:'result',job:{status:'finished',tasks}});
  process.disconnect();
});
