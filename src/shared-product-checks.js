import {BatchCache} from './batch-cache.js';

const productIssueCodes=new Set(['product_data','images','sku']);
function shareable(value){
  if(value?.shopPriced || !value?.version || !Array.isArray(value.issues))return false;
  if(!value.issues.length)return Array.isArray(value.category)&&value.category.length>0;
  return Array.isArray(value.issueDetails)&&value.issueDetails.length>0&&
    value.issueDetails.every(issue=>issue?.kind==='product'&&productIssueCodes.has(issue.code));
}

// One account worker may process the same product for many shops at once.
// Share product results while keeping shop failures and submissions separate.
export class SharedProductChecks {
  constructor({limit=2048}={}) {this.limit=limit;this.items=new Map();this.originalSourceCache=new BatchCache({limit});}

  async run(key,shopId,check){
    const previous=this.items.get(key);
    if(previous){
      let value;
      try{value=await previous.promise;}
      catch(error){
        // A different shop's cancelled request or network outage is not a check result.
        if(['VENDOR_NETWORK','CLOUD_NETWORK','STOPPED'].includes(error?.code))return check();
        throw error;
      }
      if(shareable(value)){
        const report=structuredClone(value);
        report.reusedCheck=true;
        report.reusedFromShopId=String(value.reusedFromShopId||previous.shopId);
        report.sizeTemplateShopId=String(value.sizeTemplateShopId||previous.shopId);
        return report;
      }
      return check();
    }
    const entry={shopId:String(shopId),promise:null,settled:false};
    entry.promise=Promise.resolve().then(check);
    this.items.set(key,entry);
    try {
      const value=await entry.promise;
      if(!shareable(value)){
        if(this.items.get(key)===entry)this.items.delete(key);
      } else {
        entry.settled=true;
        while(this.items.size>this.limit){
          const candidate=[...this.items].find(([,item])=>item.settled);
          if(!candidate)break;
          this.items.delete(candidate[0]);
        }
      }
      return value;
    } catch(error) {
      if(this.items.get(key)===entry)this.items.delete(key);
      throw error;
    }
  }
}
