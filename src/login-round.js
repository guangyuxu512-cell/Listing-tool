// The timers belong to a single recovery, including redirects and page changes.
// Polls of the same page and repeated status notifications are not progress.
export const LOGIN_RECHECK_MS=5*60_000;
export const LOGIN_IDLE_MS=120_000;
const LOAD_MS=30_000, TOTAL_MS=30*60_000;
const messages={
  page:'登录页创建结果待确认', loading:'登录页加载超时', verification:'登录验证未完成', idle:'登录结果待确认', total:'本轮登录已超时'
};
export const waitMessage=kind=>(messages[kind]||messages.idle)+'，稍后自动复查';

export function loginWait(setting,now){
  const wait=setting?.loginWaitV1;
  return wait?.until>now&&wait.until-now<=LOGIN_RECHECK_MS&&Object.hasOwn(messages,wait.kind)?wait:null;
}

export async function runLoginRound(controller,run){
  let phase,stageTimer,totalTimer,rejectRound,ended=false;
  const end=new Promise((_,reject)=>{rejectRound=reject;});
  const cancel=()=>rejectRound(Object.assign(new Error('已停止'),{code:'STOPPED',beforeRequest:true}));
  controller.signal.addEventListener('abort',cancel,{once:true});
  const timeout=kind=>{
    const error=Object.assign(new Error(waitMessage(kind)),{code:'AUTH',beforeRequest:true,loginTimeout:kind});
    rejectRound(error);
    controller.abort(error);
  };
  const progress=next=>{
    if(ended||controller.signal.aborted||phase===next)return;
    phase=next;
    clearTimeout(stageTimer);
    stageTimer=setTimeout(()=>timeout(next==='loading'||next==='verification'?next:'idle'),
      next==='loading'?LOAD_MS:LOGIN_IDLE_MS);
  };
  totalTimer=setTimeout(()=>timeout('total'),TOTAL_MS);
  progress('loading');
  try{return await Promise.race([end,run(progress)]);}
  finally{
    ended=true;clearTimeout(stageTimer);clearTimeout(totalTimer);
    controller.signal.removeEventListener('abort',cancel);
  }
}
