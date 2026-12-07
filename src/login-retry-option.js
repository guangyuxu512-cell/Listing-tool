// A legacy extra attempt is an explicit, per-profile maintenance action.
export function legacyRenderRetryProfile(argv){
  const prefix='--recover-background-login=';
  const values=(Array.isArray(argv)?argv:[]).filter(value=>typeof value==='string'&&value.startsWith(prefix));
  if(values.length!==1)return '';
  const id=values[0].slice(prefix.length).toLowerCase();
  return /^[a-f0-9]{32}$/.test(id)?id:'';
}
