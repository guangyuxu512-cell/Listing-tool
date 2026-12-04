// Observe only the verification provider's result; never persist its payload.
export function trackCaptchaVerdict(cdp){
  const pending=new Set();let latest={version:0,passed:null};
  function observe({method,params={}}){
    if(method==='Network.responseReceived'){
      try{
        const url=new URL(params.response.url);
        if(url.protocol==='https:'&&url.hostname.includes('-verify.')&&/captcha/i.test(url.hostname))pending.add(params.requestId);
      }catch{}
    }
    if(method==='Network.loadingFailed')pending.delete(params.requestId);
    if(method==='Network.loadingFinished'&&pending.delete(params.requestId)){
      void cdp.send('Network.getResponseBody',{requestId:params.requestId}).then(raw=>{
        const text=raw.base64Encoded?Buffer.from(raw.body,'base64').toString('utf8'):raw.body;
        const passed=JSON.parse(text)?.Result?.VerifyResult;
        if(typeof passed==='boolean')latest={version:latest.version+1,passed};
      }).catch(()=>{});
    }
  }
  return {observe,verdict:()=>latest};
}
