import {setTimeout as delay} from 'node:timers/promises';
import {createHash} from 'node:crypto';
import {sliderVisible,refreshSlider,AUTO_ATTEMPTS,RETRY_DELAY_MS} from './verification-auto.js';
import {trackCaptchaVerdict} from './captcha-verdict.js';

const origins=new Set(['https://account.scm121.com','https://gyl.scm121.com']);
export const MAX_LOGIN_CHALLENGES=3;
export const MAX_LOGIN_ATTEMPTS=3;
export const LOGIN_UNKNOWN_RETRY_MS=45000;

// Retain only a hash. The image address itself may contain a one-time value.
// An unobservable page is not evidence that a previous challenge disappeared.
export async function loginChallengeSnapshot(cdp,{origin}={}){
  if(!origins.has(origin))return {observed:false,visible:false,key:''};
  const snapshot=await cdp.evaluate(`(()=>{
    if(location.origin!==${JSON.stringify(origin)})return null;
    const p=document.querySelector('#aliyunCaptcha-window-popup'),a=document.querySelector('#aliyunCaptcha-img'),
      h=document.querySelector('#aliyunCaptcha-sliding-slider'),b=document.querySelector('#aliyunCaptcha-puzzle');
    if(!p||!a||!h)return {visible:false};
    const r=p.getBoundingClientRect(),s=getComputedStyle(p);
    if(r.width<=1||r.height<=1||s.display==='none'||s.visibility==='hidden')return {visible:false};
    const message=document.querySelector('#aliyunCaptcha-sliding-text')?.textContent||'';
    return {visible:true,image:a.currentSrc||a.src||'',piece:b?.currentSrc||b?.src||'',
      expired:message.includes('验证超时')};
  })()`);
  if(!snapshot||typeof snapshot!=='object')return {observed:false,visible:false,key:''};
  const image=typeof snapshot.image==='string'?snapshot.image:'',piece=typeof snapshot.piece==='string'?snapshot.piece:'';
  const key=image?createHash('sha256').update(origin+'\n'+image+'\n'+piece).digest('hex'):'';
  return {observed:true,visible:!!snapshot.visible,key,...(snapshot.expired?{expired:true}:{})};
}

export function shouldAttemptLoginChallenge({visible,key,attempted,passed,hidden,lastKey,rounds=0}){
  if(!visible||rounds>=MAX_LOGIN_CHALLENGES)return false;
  if(!attempted)return true;
  return !!passed&&(!!hidden||!!(key&&lastKey&&key!==lastKey));
}

// The existing slider component is used only for the matching platform page.
// A missing verdict is not a failure. The caller must recheck the account
// before deciding whether another bounded attempt is safe.
export async function verifyLoginChallenge({cdp,runAttempt,isStopped=()=>false,sleep=delay,
  track=trackCaptchaVerdict,visible=sliderVisible,refresh=refreshSlider,
  snapshot=loginChallengeSnapshot,origin='https://account.scm121.com',maxAttempts=AUTO_ATTEMPTS}){
  const tracker=track(cdp);let key='';
  const unsubscribe=cdp.onEvent(event=>tracker.observe(event));
  try{
    await cdp.send('Network.enable',{maxPostDataSize:8192});
    const limit=Math.max(1,Math.min(AUTO_ATTEMPTS,Number(maxAttempts)||1));
    for(let attempt=0;attempt<limit;attempt++){
      if(isStopped())return {status:'stopped',key};
      if(!await visible(cdp,{origin}))return {status:'unconfirmed',key};
      if(!await refresh(cdp,{origin,isStopped,sleep})){
        if(isStopped())return {status:'stopped',key};
        if(attempt+1<limit){await sleep(RETRY_DELAY_MS);continue;}
        return {status:'not_attempted',key,reason:'滑块刷新未完成'};
      }
      // Refresh changes the image. Record the image actually used in this drag.
      const image=await snapshot(cdp,{origin});
      if(!image.observed||!image.visible)return {status:'unconfirmed',key};
      key=image.key||'';
      const version=tracker.verdict().version;
      let outcome;
      try{outcome=await runAttempt();}catch{return {status:'unconfirmed',key};}
      if(outcome?.attempted===false){
        const reasons=new Set(['未发现可用的验证窗口','验证页面缩放无效','滑块轨道不可用','滑块轨道空间不足',
          '没有适合当前滑块的原始轨迹','验证轨迹无效','验证窗口已变化','验证控件位置无效',
          '验证轨迹超出页面','验证图片或窗口无法可靠识别','验证测试组件不可用']);
        const reason=reasons.has(outcome.reason)?outcome.reason:'自动验证组件未能执行';
        if(attempt+1<limit){await sleep(RETRY_DELAY_MS);continue;}
        return {status:'not_attempted',key,reason};
      }
      for(let elapsed=0;elapsed<5000&&tracker.verdict().version===version;elapsed+=250){
        if(isStopped())return {status:'stopped',key};
        await sleep(250);
      }
      const current=tracker.verdict();
      if(current.version===version)return {status:'unconfirmed',key};
      if(current.passed===true)return {status:'passed',key};
      if(attempt+1<limit)await sleep(RETRY_DELAY_MS);
    }
    return {status:'blocked',key};
  }finally{unsubscribe();}
}
