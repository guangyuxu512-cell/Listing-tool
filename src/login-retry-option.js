// A legacy extra attempt is an explicit, per-profile maintenance action.
export function legacyRenderRetryProfile(argv){
  const prefix='--recover-background-login=';
  const values=(Array.isArray(argv)?argv:[]).filter(value=>typeof value==='string'&&value.startsWith('--recover-background-login'));
  if(values.length!==1||!values[0].startsWith(prefix))return '';
  const id=values[0].slice(prefix.length).toLowerCase();
  return /^[a-f0-9]{32}$/.test(id)?id:'';
}

// A misspelled or duplicated maintenance option must never fall through to
// the normal application, where saved tasks and remote agents may resume.
export function loginMaintenanceRequested(argv){
  return (Array.isArray(argv)?argv:[]).some(value=>typeof value==='string'&&
    value.startsWith('--recover-background-login'));
}
