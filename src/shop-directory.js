import {BatchCache} from './batch-cache.js';
import {listShops} from './shops.js';

// Share each account's short-lived shop list. A newly requested shop forces one
// coalesced refresh rather than waiting for stale cache expiry.
export class ShopDirectory {
  constructor({cache=new BatchCache(),load=listShops}={}){this.cache=cache;this.load=load;this.refreshing=new Map();}
  async seed(auth,shops){
    const key=['shops',auth.accountKey];this.cache.delete(key);
    return this.cache.get(key,async()=>shops);
  }
  async fresh(auth,fetcher){
    const account=auth.accountKey,key=['shops',account];
    if(this.refreshing.has(account))return this.refreshing.get(account);
    this.cache.delete(key);
    const current=this.cache.get(key,()=>this.load(auth,fetcher));
    this.refreshing.set(account,current);
    try{return await current;}finally{if(this.refreshing.get(account)===current)this.refreshing.delete(account);}
  }
  async get(auth,fetcher,{force=false,required=[]}={}){
    if(force)return this.fresh(auth,fetcher);
    const shops=await this.cache.get(['shops',auth.accountKey],()=>this.load(auth,fetcher));
    if(required.some(id=>!shops.some(shop=>String(shop.id)===String(id))))return this.fresh(auth,fetcher);
    return shops;
  }
}
