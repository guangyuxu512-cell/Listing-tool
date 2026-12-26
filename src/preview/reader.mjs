// Mac has no publisher, remote worker, relay credentials or cookie store.
// A trusted Bit window owns the login. Recheck its account before and after each read.
import {createHash} from 'node:crypto';
import {listAllTargets, listTargets, CdpConnection, createTargetPage} from '../cdp.js';
import {CHANNEL_URL, uniquePort} from '../login-window.js';
import {readSessionState,fetchInPage} from '../vendor-read.js';
import {listShops,listFreight,categoryProperties} from '../shops.js';
import {checkVendorResult} from '../vendor-fatal.js';
import {carrierCandidate} from '../carrier-catalog.js';
import {queryPaths,sourceQueries} from '../vendor-queries.js';
import {platformCategoryIds} from '../source-data.js';

const origin = new URL(CHANNEL_URL).origin;
const allowed=new Map([[queryPaths.shops,'GET'],[queryPaths.sources,'POST'],[queryPaths.detail,'POST'],
  [queryPaths.supplier,'GET'],[queryPaths.rule,'GET'],[queryPaths.freight,'GET'],[queryPaths.attributes,'GET']]);
export function readRoute(url,method='GET'){
  const u=new URL(url,origin);
  if(u.origin!==origin || u.username || u.password || u.hash || allowed.get(u.pathname)!==method)
    throw new Error('只读版禁止此操作');
  return u.pathname+u.search;
}
export const hash = value=>createHash('sha256').update(value).digest('hex');
export const profileRef = id=>hash('mac-bit-v1/'+id);
export const bindingRef = (profile,account)=>hash(JSON.stringify(['mac-login-v1',profile,account]));
const authError=()=>new Error('登录或窗口发生变化，请重新连接');
async function freshPort(bit,id) {
  bit.resetCache();
  const ports=await bit.ports();
  const port=ports[id];
  if(port && !uniquePort(ports,id,port))throw authError();
  return port;
}
export async function openLogin(bit,id) {
  const port=await freshPort(bit,id);
  if(!port) {
    const opened=await bit.open(id,CHANNEL_URL);
    if(opened!==await freshPort(bit,id))throw authError();
    return;
  }
  const pages=await listAllTargets(port);
  if(pages.some(p=>/^https:\/\/(?:account|gyl)\.scm121\.com\//.test(p.url)))return;
  if(await freshPort(bit,id)!==port)throw authError();
  const tab=await createTargetPage(port,CHANNEL_URL);
  tab.cdp.close(); // disconnect only, never close existing tabs
}
export async function withShopReader(bit,id,binding,action,observe=()=>{}){
  const port=await freshPort(bit,id);
  if(!port)throw new Error('请先在这台 Mac 打开对应的比特窗口');
  const [page]=await listTargets(port);
  if(!page)throw new Error('请在该比特窗口登录上架平台并打开分销商品页');
  const cdp=await CdpConnection.connect(page.webSocketDebuggerUrl,port);
  try{
    const profile=profileRef(id);
    const state=async()=>{
      const {account,env,token}=await readSessionState(cdp);
      if(env.origin!==origin||!env.gwfp||bindingRef(profile,account.key)!==binding)throw authError();
      return {account,token,gwfp:env.gwfp,version:env.version};
    };
    if(!binding)binding=bindingRef(profile,(await readSessionState(cdp)).account.key);
    const auth=await state();
    const validate=async()=>{
      if(await freshPort(bit,id)!==port)throw authError();
      return state();
    };
    const read=async(url,{method='GET',body}={})=>{
      const path=readRoute(url,method);
      const {token,version}=await validate();
      const input={path,method,body,token,version,timeout:18000};
      const response=await cdp.evaluate('('+fetchInPage.toString()+')('+JSON.stringify(input)+')',22000);
      if(!response?.status)throw new Error('上架平台连接中断，请检查窗口或网络');
      observe(new URL(path,origin).pathname.split('/').at(-1),response.status);
      await state();
      return {ok:response.status===200,status:response.status,json:async()=>JSON.parse(response.body)};
    };
    const query=async(path,{query:params,body,method})=>{
      const url=params?path+'?'+new URLSearchParams(params):path;
      const res=await read(url,{method,body:JSON.stringify(body)});
      if(!res.ok)throw new Error('上架平台查询失败（'+res.status+'）');
      const json=await res.json();
      checkVendorResult(json);
      if(json?.success!==true)throw new Error('上架平台未返回有效资料，请检查登录或验证状态');
      return json.data;
    };
    const shops=(await listShops(auth,read)).filter(s=>s.enabled);
    const result=await action({profile,binding,account:auth.account.key,shops,
      async products(pageNum=1){
        const rows=await query(...sourceQueries.list(pageNum));
        if(!Array.isArray(rows))throw new Error('分销商品列表无效');
        return rows.map(row=>({source:carrierCandidate(row),title:String(row.itemName||row.styleCode||''),code:row.styleCode})).filter(x=>x.source);
      },
      async product({spu,co}){
        const data=await query(...sourceQueries.detail({spu,co}));
        if(String(data?.itemSpuId||data?.spuId)!==spu || (data.itemCoId!=null&&String(data.itemCoId)!==co))
          throw new Error('货源商品身份不匹配，请重新读商品');
        return data;
      },
      async requirements({spu,co},shopId){
        if(!shops.some(s=>s.id===shopId))throw new Error('当前登录没有此店铺的授权');
        const freight=await listFreight(auth,shopId,read);
        const supplier=await query(...sourceQueries.supplier({spu,co}));
        const category=platformCategoryIds(supplier);
        const leaf=category.at(-1);
        const props=leaf?await categoryProperties(auth,shopId,leaf,read):null;
        const restrictions=leaf?await query(...sourceQueries.rule(shopId,leaf)):null;
        return {freight,category,props,restrictions,supplier};
      }
    });
    await validate();
    return result;
  } finally {cdp.close();}
}
