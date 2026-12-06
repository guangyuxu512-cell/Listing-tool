const transientWriteErrors=new Set(['EPERM','EBUSY','EACCES']);

// Both progress and task journals use bounded retries for transient file
// contention. The caller decides whether waiting can be asynchronous.
export function writeRetryDelay(error,attempt){
  return transientWriteErrors.has(error?.code)&&attempt<3?20*(attempt+1):null;
}
