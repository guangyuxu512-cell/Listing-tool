import writeFileAtomic from 'write-file-atomic';
import {stageJournalReceipts} from './listing-receipts.js';
import {writeRetryDelay} from './write-retry.js';

const sleeper=new Int32Array(new SharedArrayBuffer(4));
const wait=ms=>Atomics.wait(sleeper,0,0,ms);

// The journal API is synchronous so the durable state is recorded before the
// next platform write. Only retry the same local replacement, never the task.
export function replaceJournal(file,data,{write=writeFileAtomic.sync,sleep=wait}={}){
  for(let attempt=0;;attempt++){
    try{return write(file,data,{encoding:'utf8',mode:0o600});}
    catch(error){
      const delay=writeRetryDelay(error,attempt);
      if(delay===null)throw error;
      sleep(delay);
    }
  }
}

// All job state writers use the same replace-on-complete operation. Keep
// flushing enabled: a recorded submission must survive a process interruption.
export function writeJournal(file,job,options) {
  stageJournalReceipts(file,job);
  replaceJournal(file,JSON.stringify(job,null,2),options);
}
