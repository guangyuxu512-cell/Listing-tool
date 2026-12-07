import {setTimeout as delay} from 'node:timers/promises';
import {createHash} from 'node:crypto';
import {sliderVisible,refreshSlider,AUTO_ATTEMPTS,RETRY_DELAY_MS} from './verification-auto.js';
import {trackCaptchaAttemptVerdict} from './captcha-verdict.js';

const origins=new Set(['https://account.scm121.com','https://gyl.scm121.com']);
export const MAX_LOGIN_CHALLENGES=3;
export const MAX_LOGIN_ATTEMPTS=3;

// Retain only a hash. The image address itself may contain a one-time value.
// An unobservable page is not evidence that a previous challenge disappeared.
export async function loginChallengeSnapshot(cdp,{origin}={}){
  if(!origins.has(origin))return {observed:false,visible:false,key:''};
  const snapshot=await cdp.evaluate(`(()=>{
    if(location.origin!==${JSON.stringify(origin)})return null;
    const p=document.querySelector('#aliyunCaptcha-window-popup'),a=document.querySelector('#aliyunCaptcha-img'),
      h=document.querySelector('#aliyunCaptcha-sliding-slider'),b=document.querySelector('#aliyunCaptcha-puzzle'),
      mask=document.querySelector('#aliyunCaptcha-mask'),track=document.querySelector('#aliyunCaptcha-sliding-body');
    if(!p||!a||!h)return {visible:false};
    const r=p.getBoundingClientRect(),s=getComputedStyle(p);
    if(r.width<=1||r.height<=1||s.display==='none'||s.visibility==='hidden')return {visible:false};
    const displayed=(e,minOpacity=0)=>{if(!e)return false;const q=e.getBoundingClientRect();if(q.width<=1||q.height<=1)return false;
      let opacity=1;
      for(let node=e;node;node=node.parentElement){const style=getComputedStyle(node);
        if(style.display==='none'||style.visibility==='hidden')return false;opacity*=Number(style.opacity||1);}
      return opacity>0&&opacity>=minOpacity;};
    const settled=e=>{for(let node=e;node;node=node.parentElement){
      const animations=typeof node.getAnimations==='function'?node.getAnimations({subtree:false}):[];
      if(animations.some(animation=>animation.playState==='running'&&
        Number.isFinite(animation.effect?.getComputedTiming?.()?.endTime)))return false;
      if(node===p)break;
    }return true;};
    const box=h.getBoundingClientRect(),hit=typeof document.elementFromPoint==='function'?
      document.elementFromPoint(box.x+box.width/2,box.y+box.height/2):null;
    const renderReady=displayed(mask)&&displayed(a,0.95)&&displayed(b,0.95)&&displayed(h)&&displayed(track)&&
      !!a.complete&&!!b?.complete&&!!a.naturalWidth&&!!b?.naturalWidth&&
      settled(a)&&settled(b)&&
      !!hit&&(h.contains(hit)||hit.contains(h));
    const message=document.querySelector('#aliyunCaptcha-sliding-text')?.textContent||'';
    return {visible:true,pageHidden:document.visibilityState==='hidden',renderReady,image:a.currentSrc||a.src||'',piece:b?.currentSrc||b?.src||'',
      expired:message.includes('验证超时')};
  })()`);
  if(!snapshot||typeof snapshot!=='object')return {observed:false,visible:false,key:''};
  const image=typeof snapshot.image==='string'?snapshot.image:'',piece=typeof snapshot.piece==='string'?snapshot.piece:'';
  const key=image?createHash('sha256').update(origin+'\n'+image+'\n'+piece).digest('hex'):'';
  return {observed:true,visible:!!snapshot.visible,key,...(snapshot.visible?{renderReady:!!snapshot.renderReady}:{}),
    ...(snapshot.pageHidden?{pageHidden:true}:{}),
    ...(snapshot.expired?{expired:true}:{})};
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
  track=trackCaptchaAttemptVerdict,visible=sliderVisible,refresh=refreshSlider,
  snapshot=loginChallengeSnapshot,origin='https://account.scm121.com',maxAttempts=AUTO_ATTEMPTS,
  refreshBeforeAttempt=true}){
  const tracker=track(cdp);let key='';
  const unsubscribe=cdp.onEvent(event=>tracker.observe(event));
  try{
    await cdp.send('Network.enable',{maxPostDataSize:8192});
    const limit=Math.max(1,Math.min(AUTO_ATTEMPTS,Number(maxAttempts)||1));
    for(let attempt=0;attempt<limit;attempt++){
      if(isStopped())return {status:'stopped',key};
      if(!await visible(cdp,{origin}))return {status:'unconfirmed',key};
      if(refreshBeforeAttempt&&!await refresh(cdp,{origin,isStopped,sleep})){
        if(isStopped())return {status:'stopped',key};
        if(attempt+1<limit){await sleep(RETRY_DELAY_MS);continue;}
        return {status:'not_attempted',key,reason:'滑块刷新未完成'};
      }
      // Record the image actually used, including the bounded recovery path
      // which deliberately does not refresh an already displayed challenge.
      let image;
      for(let elapsed=0;elapsed<=3000;elapsed+=100){
        image=await snapshot(cdp,{origin});
        if(!image.observed||!image.visible)return {status:'unconfirmed',key};
        if(image.renderReady!==false&&image.pageHidden!==true)break;
        if(isStopped())return {status:'stopped',key};
        if(elapsed<3000)await sleep(100);
      }
      key=image.key||'';
      if(image.renderReady===false||image.pageHidden===true)return {status:'not_attempted',key,reason:'验证页面尚未显示'};
      let version=tracker.verdict().version,armed=false;
      const beforeDispatch=async()=>{
        if(!armed){
          // Drain already-delivered CDP network events before establishing the
          // attempt boundary. A failed barrier is not permission to drag.
          await cdp.send('Runtime.evaluate',{expression:'void 0',returnByValue:true},3000);
          if(isStopped())throw new Error('stopped');
          if(typeof tracker.beginAttempt==='function')version=tracker.beginAttempt();armed=true;
        }
      };
      let outcome;
      try{outcome=await runAttempt({key,beforeDispatch});}catch{return {status:'unconfirmed',key};}
      if(outcome?.attempted===false){
        const reasons=new Set(['未发现可用的验证窗口','验证页面缩放无效','滑块轨道不可用','滑块轨道空间不足',
          '没有适合当前滑块的原始轨迹','验证轨迹无效','验证窗口已变化','验证控件位置无效',
          '验证轨迹超出页面','验证图片或窗口无法可靠识别','验证测试组件不可用','同一窗口的验证组件仍在运行','登录状态已变化','登录设置已变化']);
        const reason=reasons.has(outcome.reason)?outcome.reason:'自动验证组件未能执行';
        if(attempt+1<limit){await sleep(RETRY_DELAY_MS);continue;}
        return {status:'not_attempted',key,reason};
      }
      // A strict tracker is never armed by an unconfirmed or pre-check-only
      // component invocation. No matching response means no automatic retry.
      if(typeof tracker.beginAttempt==='function'&&!armed)return {status:'unconfirmed',key};
      if(typeof tracker.setReleaseBoundary==='function'&&
        (outcome?.movement?.releaseCompleted!==true||!tracker.setReleaseBoundary(outcome.movement.releaseTimestamp)))
        return {status:'unconfirmed',key};
      for(let elapsed=0;elapsed<5000&&tracker.verdict().version===version;elapsed+=250){
        if(isStopped())return {status:'stopped',key};
        await sleep(250);
      }
      let current=tracker.verdict();
      if(current.version===version)return {status:'unconfirmed',key};
      // Let already-arriving responses settle; conflicting same-attempt
      // replies are unknown, never an explicit failure or success.
      if(typeof tracker.beginAttempt==='function'){
        for(let elapsed=0;tracker.hasPending?.()&&elapsed<5000;elapsed+=250){
          if(isStopped())return {status:'stopped',key};await sleep(250);
        }
        if(tracker.hasPending?.())return {status:'unconfirmed',key};
        await sleep(250);if(isStopped())return {status:'stopped',key};
        if(tracker.hasPending?.())return {status:'unconfirmed',key};current=tracker.verdict();
      }
      if(current.passed===null)return {status:'unconfirmed',key};
      if(current.passed===true)return {status:'passed',key};
      await sleep(RETRY_DELAY_MS);if(isStopped())return {status:'stopped',key};
      const settled=tracker.verdict();
      if(tracker.hasPending?.()||settled.version!==current.version||settled.passed!==false)
        return {status:'unconfirmed',key};
    }
    return {status:'blocked',key};
  }finally{unsubscribe();}
}
