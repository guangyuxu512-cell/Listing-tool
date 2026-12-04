import {setTimeout as delay} from 'node:timers/promises';
import {sliderVisible,refreshSlider,AUTO_ATTEMPTS,RETRY_DELAY_MS} from './verification-auto.js';
import {trackCaptchaVerdict} from './captcha-verdict.js';

// The existing slider component is used only for the matching platform page.
// A missing verdict is not a failure: never drag again on an unknown result.
export async function verifyLoginChallenge({cdp,runAttempt,isStopped=()=>false,sleep=delay,
  track=trackCaptchaVerdict,visible=sliderVisible,refresh=refreshSlider}){
  const origin='https://account.scm121.com',tracker=track(cdp);
  const unsubscribe=cdp.onEvent(event=>tracker.observe(event));
  try{
    await cdp.send('Network.enable',{maxPostDataSize:8192});
    for(let attempt=0;attempt<AUTO_ATTEMPTS;attempt++){
      if(isStopped())return 'stopped';
      if(!await visible(cdp,{origin}))return 'unconfirmed';
      if(!await refresh(cdp,{origin,isStopped,sleep}))return 'unconfirmed';
      const version=tracker.verdict().version;
      try{await runAttempt();}catch{return 'unconfirmed';}
      for(let elapsed=0;elapsed<5000&&tracker.verdict().version===version;elapsed+=250){
        if(isStopped())return 'stopped';
        await sleep(250);
      }
      const current=tracker.verdict();
      if(current.version===version)return 'unconfirmed';
      if(current.passed===true)return 'passed';
      if(attempt+1<AUTO_ATTEMPTS)await sleep(RETRY_DELAY_MS);
    }
    return 'blocked';
  }finally{unsubscribe();}
}
