// Prefer the live session when the saved BitBrowser profile is open. Offline
// operation still uses the last saved session, as in the original publisher.
export async function refreshVendorSession({saved,profileId,readPorts,openSession}) {
  if(!profileId)return {auth:saved,changed:false,live:false};
  let ports;
  try{ports=await readPorts();}catch{return {auth:saved,changed:false,live:false};}
  if(!ports?.[profileId])return {auth:saved,changed:false,live:false};
  let session;
  try{session=await openSession(ports[profileId]);}
  catch(error){
    // A detected logout or ambiguous account must not reuse the old account.
    if(error?.code==='AUTH')throw error;
    return {auth:saved,changed:false,live:false};
  }
  try {
    const auth={token:session.token,gwfp:session.env.gwfp,version:session.env.version||'',
      accountKey:session.account.key,companyKey:session.account.companyKey};
    return {auth,changed:!!saved.accountKey && saved.accountKey!==auth.accountKey,live:true};
  } finally {session.close();}
}
