import {BatchCache} from './batch-cache.js';

// Only cache group listings used to draw candidates. Product details and
// versions still use the product snapshot and are checked before submission.
export function selectionCloud(cloud,options={}){
  const cache=new BatchCache(options);
  return {
    base:cloud.base,
    groups:()=>cache.get(['groups'],()=>cloud.groups()),
    products:args=>cache.get(['products',String(args.groupId),Number(args.offset||0),
      String(args.query||''),Number(args.limit||50)],()=>cloud.products(args))
  };
}
