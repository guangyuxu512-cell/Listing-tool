import {randomUUID} from 'node:crypto';
import {identity} from './live-fetch.js';
import {listShops} from './shops.js';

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

// Persist a live browser auth back to the direct-request credentials. A
// browser token can exist before its login or verification succeeds, so a
// changed token is only saved after a real read-only authenticated request
// under it. The profile/secret guard keeps a concurrent account change
// winning over this save.
export async function persistLiveAuth({store,profileId,expectedSecret,auth,verifySession=listShops}) {
  if(!expectedSecret)throw Object.assign(new Error('聚水潭登录信息无法读取'),{code:'AUTH'});
  const saved=JSON.parse(store.decrypt(expectedSecret));
  const who=identity(auth.token);
  if(who.key!==auth.accountKey)throw Object.assign(new Error('聚水潭账号已变化'),{code:'AUTH'});
  const changed=!!saved.token&&identity(saved.token).key!==auth.accountKey;
  if(auth.token!==saved.token)await verifySession(auth);
  const encrypted=store.encrypt(JSON.stringify(auth));
  await store.update(next=>{
    if(next.vendor.profileId!==profileId || next.vendor.secret!==expectedSecret)
      throw new Error('账号设置已更新，请重试');
    next.vendor.secret=encrypted;
    if(changed){next.vendor.revision=randomUUID();next.selected.freightByShop={};next.selected.shopSettings={};next.selected.shopIds=[];}
    else if(!next.vendor.revision)next.vendor.revision=randomUUID();
  });
  return auth;
}
