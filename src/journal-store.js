import writeFileAtomic from 'write-file-atomic';
import {stageJournalReceipts} from './listing-receipts.js';

// All job state writers use the same replace-on-complete operation. Keep
// flushing enabled: a recorded submission must survive a process interruption.
export function writeJournal(file,job) {
  stageJournalReceipts(file,job);
  writeFileAtomic.sync(file,JSON.stringify(job,null,2),{encoding:'utf8',mode:0o600});
}
