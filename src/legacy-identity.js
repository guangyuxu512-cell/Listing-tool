const account=/^[a-f0-9]{64}$/;
const terminal=new Set(['success','failed','deferred','queued','preparing','checking']);
const unknown=new Set(['upserting','submitting','watching','uncertain']);

// The account currently open in a window is not evidence of the account
// that created an older journal. Never silently attach ambiguous rows to it.
export function unattributedLegacyRisk(job){
  if(!job||typeof job!=='object'||!Array.isArray(job.tasks)||
    (job.pendingTasks!==undefined&&!Array.isArray(job.pendingTasks))||
    (job.completedTasks!==undefined&&!Array.isArray(job.completedTasks)))return true;
  if(job.accountKey){
    if(!account.test(job.accountKey))return true;
    // Current/completed rows belong to the parent account. Pending rows may
    // explicitly retain a different account from an older cross-window task.
    if([...job.tasks,...(job.completedTasks||[])].some(row=>!row||typeof row!=='object'||
      (row.accountKey&&row.accountKey!==job.accountKey)))return true;
    return (job.pendingTasks||[]).some(row=>!row||typeof row!=='object'||
      (row.accountKey&&!account.test(row.accountKey)));
  }
  const rows=[...job.tasks,...(job.pendingTasks||[]),...(job.completedTasks||[])];
  return rows.some(row=>{
    if(!row||typeof row!=='object')return true;
    if(row.accountKey)return !account.test(row.accountKey);
    return typeof row.status!=='string'||!terminal.has(row.status)||unknown.has(row.status)||row.status==='success'||
      (job.autoResume===true&&row.status==='queued')||!!row.carrierLeaseId||!!row.carrierReleasePending;
  });
}
