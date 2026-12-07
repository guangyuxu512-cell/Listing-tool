const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
export const AUTO_ATTEMPTS=3;
export const RETRY_DELAY_MS=2500;

export async function sliderVisible(cdp,{origin='https://gyl.scm121.com'}={}){
  if(!['https://gyl.scm121.com','https://account.scm121.com'].includes(origin))return false;
  return !!await cdp.evaluate(`(()=>{
    if(location.origin!==${JSON.stringify(origin)})return false;
    const p=document.querySelector('#aliyunCaptcha-window-popup'),a=document.querySelector('#aliyunCaptcha-img'),
      h=document.querySelector('#aliyunCaptcha-sliding-slider');
    if(!p||!a||!h)return false;
    const r=p.getBoundingClientRect(),s=getComputedStyle(p);
    return r.width>1&&r.height>1&&s.display!=='none'&&s.visibility!=='hidden';
  })()`);
}

export async function refreshSlider(cdp,{sleep=delay,isDone=()=>false,isStopped=()=>false,origin='https://gyl.scm121.com'}={}){
  if(!['https://gyl.scm121.com','https://account.scm121.com'].includes(origin))return false;
  const previous=await cdp.evaluate(`(()=>{
    if(location.origin!==${JSON.stringify(origin)})return '';
    const a=document.querySelector('#aliyunCaptcha-img'),b=document.querySelector('#aliyunCaptcha-btn-refresh');
    if(!a||!a.currentSrc||!b)return '';
    const old=a.currentSrc;b.click();return old;
  })()`);
  if(!previous)return false;
  for(let i=0;i<50;i++){
    if(isDone()||isStopped())return false;
    const ready=await cdp.evaluate(`(()=>{
      const a=document.querySelector('#aliyunCaptcha-img'),b=document.querySelector('#aliyunCaptcha-puzzle');
      return !!(a&&b&&a.complete&&b.complete&&a.naturalWidth&&b.naturalWidth&&a.currentSrc!==${JSON.stringify(previous)});
    })()`);
    if(ready)return true;
    await sleep(100);
  }
  return false;
}

// Only a successful response for the original product marks the operation done.
// After three attempts, reload once and alert only if the block remains visible.
export async function autoVerificationFlow({isDone,isStopped,hasChallenge,refresh,runAttempt,
  verdict,beforeAttempt=async()=>{},beginAttempt=()=>verdict().version,setReleaseBoundary=null,hasPending=()=>false,risks,reload,recheckOriginal=async()=>{},
  onBlocked,onUnconfirmed=()=>{},sleep=delay}){
  const stopped=()=>isDone()||isStopped();
  async function waitFor(predicate,ms){
    for(let remaining=ms;remaining>0;remaining-=250){
      if(stopped()||await predicate())return true;
      await sleep(Math.min(250,remaining));
    }
    return stopped()||await predicate();
  }
  async function recheckOrUnconfirmed(){
    try{await recheckOriginal();}catch{}
    if(!stopped())await onUnconfirmed();
  }
  async function reloadAndCheck(){
    const oldRisks=risks();
    await reload();
    await waitFor(()=>false,8000);
    if(stopped())return;
    // Some successful validations do not cause the page to replay its own
    // request. Re-read the exact original product before deciding it failed.
    try{await recheckOriginal();}catch{}
    if(stopped())return;
    if(risks()>oldRisks||await hasChallenge())await onBlocked();
    else await onUnconfirmed();
  }
  if(!await waitFor(hasChallenge,12000)){if(!stopped())await onUnconfirmed();return;}
  if(stopped())return;
  for(let attempt=1;attempt<=AUTO_ATTEMPTS;attempt++){
    if(stopped())return;
    if(!await refresh()){
      if(stopped())return;
      await recheckOrUnconfirmed();
      return;
    }
    if(stopped())return;
    try{await beforeAttempt();}catch{if(!stopped())await recheckOrUnconfirmed();return;}
    if(stopped())return;
    const previousVerdict=beginAttempt();
    let result;
    try{result=await runAttempt();}catch{
      if(!stopped())await recheckOrUnconfirmed();
      return;
    }
    if(stopped())return;
    if(result?.attempted===false){await recheckOrUnconfirmed();return;}
    if(setReleaseBoundary&&(result?.movement?.releaseCompleted!==true||!setReleaseBoundary(result.movement.releaseTimestamp))){
      await recheckOrUnconfirmed();return;
    }
    await waitFor(()=>verdict().version>previousVerdict,5000);
    if(stopped())return;
    let outcome=verdict().version>previousVerdict?verdict().passed:null;
    if(outcome!==null){
      await waitFor(()=>!hasPending(),5000);
      if(stopped())return;
      if(hasPending())outcome=null;
      else{await waitFor(()=>false,250);if(stopped())return;
        outcome=hasPending()?null:verdict().version>previousVerdict?verdict().passed:null;}
    }
    // A positive platform result is checked against the original business read;
    // it must never trigger another blind slider attempt.
    if(outcome===true){
      await waitFor(()=>false,2000);
      if(stopped())return;
      await reloadAndCheck();
      return;
    }
    // An absent verdict is not a rejection. Check the original read and stop
    // if it still cannot establish success, instead of dragging again.
    if(outcome!==false){await recheckOrUnconfirmed();return;}
    const failedVersion=verdict().version;
    await waitFor(()=>false,RETRY_DELAY_MS);
    if(stopped())return;
    if(hasPending()||verdict().version!==failedVersion||verdict().passed!==false){await recheckOrUnconfirmed();return;}
    if(attempt<AUTO_ATTEMPTS){
      if(!await waitFor(hasChallenge,6000)){if(!stopped())await reloadAndCheck();return;}
    }
  }
  if(stopped())return;
  await reloadAndCheck();
}
