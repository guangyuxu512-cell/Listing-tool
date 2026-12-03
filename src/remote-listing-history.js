// Read the shared outcomes before selecting products for a paired window.
// A success may be deliberately repeated; an unknown outcome never may.
export function remoteListingHistory({client,token,profileId,libraryBase}){
  return async(shopId,productIds)=>{
    const result=[];
    for(let offset=0;offset<productIds.length;offset+=1000){
      const data=await client.listingHistory(token,{profileId,shopId:String(shopId),productIds:productIds.slice(offset,offset+1000),
        ...(libraryBase?{libraryBase}:{})});
      if(!Array.isArray(data?.items)||data.items.some(item=>!item||typeof item.productId!=='string'||
        !['success','uncertain'].includes(item.state)))throw new Error('共享上架记录格式无效');
      result.push(...data.items);
    }
    return result;
  };
}
