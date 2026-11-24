// A paced transport starts its network timer only after the request leaves its
// queue. This prevents dozens of independent stores timing out while waiting.
export function requestTiming(fetcher,timeoutMs,signal){
  if(fetcher?.deferNetworkTimeout===true)return {signal,networkTimeoutMs:timeoutMs};
  const timeout=AbortSignal.timeout(timeoutMs);
  return {signal:signal?AbortSignal.any([signal,timeout]):timeout};
}
