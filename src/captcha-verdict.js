// A verification can overlap the tail of a previous challenge. A provider
// response can inform an attempt only when its original request started after
// the worker's measured mouse-release boundary. Payloads are never persisted.
export function trackCaptchaAttemptVerdict(cdp){
  const requests=new Map(),bodyReads=new Map();
  let epoch=0,boundary=null,latest={version:0,passed:null},records=new Map(),lastSignature='';
  const provider=value=>{try{const url=new URL(value);return url.protocol==='https:'&&
    url.hostname.includes('-verify.')&&/captcha/i.test(url.hostname);}catch{return false;}};
  const relevant=item=>item.epoch===epoch&&item.provider&&
    (!Number.isFinite(item.timestamp)||item.timestamp>=boundary);
  const update=()=>{
    if(boundary===null)return;
    const current=[...records.values()].filter(relevant);
    if(!current.length)return;
    const item=current[0],passed=current.length===1&&Number.isFinite(item.timestamp)&&item.timestamp>boundary&&
      typeof item.passed==='boolean'?item.passed:null;
    const signature=current.length+':'+String(passed);
    if(signature!==lastSignature){lastSignature=signature;latest={version:latest.version+1,passed};}
  };
  const record=(id,item,passed)=>{
    if(item.epoch!==epoch||epoch===0)return;
    records.set(id,{...item,passed});update();
  };
  function observe({method,params={}}){
    const id=params.requestId;
    if(typeof id!=='string'||!id)return;
    if(method==='Network.requestWillBeSent'){
      const old=requests.get(id);
      // Redirects reuse requestId; keep the original start epoch and time.
      if(old){
        const nextProvider=provider(params.request?.url);
        // Once a request touches the provider, a cross-host redirect cannot
        // be treated as a verified result or silently discarded.
        if(old.provider!==nextProvider)old.ambiguous=true;
        old.provider=old.provider||nextProvider;old.responded=false;
      }
      else requests.set(id,{epoch,provider:provider(params.request?.url),responded:false,
        ambiguous:false,timestamp:typeof params.timestamp==='number'?params.timestamp:null});
    }else if(method==='Network.responseReceived'){
      const item=requests.get(id);
      if(item){
        const responseProvider=provider(params.response?.url);
        if(item.provider!==responseProvider)item.ambiguous=true;
        item.provider=item.provider||responseProvider;
        item.responded=item.provider&&!item.ambiguous&&responseProvider&&
          Number(params.response?.status)>=200&&Number(params.response?.status)<300;
      }
      else if(epoch>0&&provider(params.response?.url))
        record(id,{epoch,provider:true,timestamp:null},null);
    }else if(method==='Network.loadingFailed'){
      const item=requests.get(id);requests.delete(id);if(item?.provider)record(id,item,null);
    }
    else if(method==='Network.loadingFinished'){
      const item=requests.get(id);requests.delete(id);
      if(!item?.provider||item.epoch!==epoch||epoch===0)return;
      if(!item.responded){record(id,item,null);return;}
      const observedEpoch=epoch;
      bodyReads.set(id,item);
      void cdp.send('Network.getResponseBody',{requestId:id}).then(raw=>{
        if(observedEpoch!==epoch)return;
        const text=raw.base64Encoded?Buffer.from(raw.body,'base64').toString('utf8'):raw.body;
        const passed=JSON.parse(text)?.Result?.VerifyResult;
        record(id,item,typeof passed==='boolean'?passed:null);
      }).catch(()=>record(id,item,null)).finally(()=>{if(bodyReads.get(id)===item)bodyReads.delete(id);});
    }
  }
  return {observe,verdict:()=>latest,
    hasPending:()=>boundary!==null&&([...requests.values()].some(relevant)||[...bodyReads.values()].some(relevant)),
    beginAttempt:()=>{epoch++;boundary=null;records=new Map();lastSignature='';return latest.version;},
    setReleaseBoundary:value=>{
      if(!Number.isFinite(value)||value<=0)return false;
      boundary=value;update();return true;
    }};
}
