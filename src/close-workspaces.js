// A window can close only after its tasks stop and local reporting writes settle.
export async function closeWorkspaces({items,confirm,sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms))}){
  const checkFeedback=()=>{if(items().some(item=>item.workspace.hasUnstagedFeedback))
    throw Object.assign(new Error('上架反馈尚未保存，请恢复存储后再关闭软件'),{code:'FEEDBACK_UNSAVED'});};
  checkFeedback();
  if(items().some(item=>item.workspace.busy)&&!await confirm())return false;
  // Another profile may have started while confirmation was open. Quiesce all
  // receivers before waiting, so they cannot claim another task during close.
  await Promise.all(items().map(item=>item.workspace.stop()));
  while(items().some(item=>item.workspace.busy))await sleep(250);
  checkFeedback();
  await Promise.all(items().map(item=>item.workspace.closeRemote()));
  return true;
}
