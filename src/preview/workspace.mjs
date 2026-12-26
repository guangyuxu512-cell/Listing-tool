import {lastSourcePage} from '../vendor-queries.js';
import {randomUUID} from 'node:crypto';
import {withShopReader,openLogin,profileRef} from './reader.mjs';
import {inspect} from './inspect.mjs';
import {LocalBook} from './ledger.mjs';

const productId=row=>JSON.stringify([row.source.co,row.source.spu]);

export class PreviewWorkspace {
  constructor(dir,processPhoto,{bit,reader=withShopReader,observe,download}){
    this.bit=bit;
    this.reader=reader;
    this.processPhoto=processPhoto;
    this.download=download;
    this.book=new LocalBook(dir);
    this.observe=observe;
    this.windows=new Map();
    this.revision=0;
  }
  async profiles(){
    const rows=await this.bit.listWindows();
    const ports=await this.bit.ports();
    this.windows=new Map(rows.map(w=>[profileRef(w.id),w]));
    return Array.from(this.windows,([key,w])=>({key,seq:w.seq,name:w.name,groupId:w.groupId,groupName:w.groupName,online:!!ports[w.id]}))
      .sort((a,b)=>Number(b.online)-Number(a.online)||a.seq-b.seq);
  }
  window(key){
    const selected=this.windows.get(key);
    if(!selected)throw new Error('请重新读取比特窗口');
    return selected;
  }
  open(key){return openLogin(this.bit,this.window(key).id);}
  async connect(key){
    const window=this.window(key);
    const rev=++this.revision;
    const session=await this.reader(this.bit,window.id,null,async ({profile,account,binding,shops})=>
      ({profile,account,binding,shops}),this.observe);
    if(rev!==this.revision||key!==session.profile)throw new Error('窗口已切换，请重新读取');
    if(!session.shops.length)throw new Error('该账号没有已启用的抖店');
    const last=this.book.lastShop(key,session.binding);
    this.current={...session,id:window.id,revision:randomUUID(),pages:new Map()};
    const shops=[...session.shops].sort((a,b)=>Number(b.id===last)-Number(a.id===last));
    return {revision:this.current.revision,shops,selected:shops.find(s=>s.id===last)?.id||'',
      config:{hasVendor:true,profileId:key,profileName:window.seq+' 号'+(window.name?' · '+window.name:''),
        accountVersion:this.current.revision}};
  }
  context({revision,shop}){
    const c=this.current;
    if(!c||revision!==c.revision||!c.shops.some(s=>s.id===shop))
      throw new Error('请先连接当前窗口并选择店铺');
    return c;
  }
  async products(input){
    const c=this.context(input);
    const {page,shop}=input;
    const request={items:new Map()};
    c.pages.set(shop,request);
    const rows=await this.reader(this.bit,c.id,c.binding,async reader=>{
      if(!reader.shops.some(s=>s.id===input.shop))throw new Error('店铺授权已变化');
      return reader.products(page);
    },this.observe);
    if(this.current!==c||c.pages.get(shop)!==request)throw new Error('已切换窗口或店铺');
    this.book.remember(c,input.shop);
    request.items=new Map(rows.map(item=>[randomUUID(),{item}]));
    return {canNext:page<lastSourcePage&&rows.length>0,items:Array.from(request.items,([key,{item:row}])=>({key,product:productId(row),title:row.title,code:String(row.code??'')})),
      history:this.book.history(c.binding,shop).map(summary)};
  }
  async check(input){
    const c=this.context(input);
    const slot=c.pages.get(input.shop)?.items.get(input.item);
    if(!slot)throw new Error('请重新选择当前店铺的商品');
    const {item}=slot;
    if(!slot.pending){
      const task={type:'preview',account:c.account,binding:c.binding,shop:input.shop,
        product:productId(item),request:randomUUID()};
      slot.pending=this.book.perform(task,{run:async intent=>{
        const report=await this.reader(this.bit,c.id,c.binding,reader=>inspect({reader,shopId:intent.shop,
          item,processPhoto:this.processPhoto,download:this.download,signal:AbortSignal.timeout(180000)}),this.observe);
        return {...intent,state:'checked',report};
      }}).finally(()=>{delete slot.pending;});
    }
    const result=await slot.pending;
    if(c!==this.current||slot!==c.pages.get(input.shop)?.items.get(input.item))
      throw new Error('预检结果已保存在原店铺');
    return summary(result);
  }
}
function summary({product,report,at,state}){return {product,at,state,report};}
