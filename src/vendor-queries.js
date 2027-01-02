// Shared read contracts only. The transport and the right to write belong to each host.
export const queryPaths=Object.freeze({
  shops:'/api/company/shop/queryUserAuthShops',
  brands:'/api/goods/goods/goGoodsDouyin/queryBrandListV2',
  freight:'/api/goods/goods/goGoodsDouyin/queryFreightTemplateList',
  attributes:'/api/goods/shelves/douDianShelves/getCateProperty',
  sources:'/api/goods/buyer/partnerSpu/queryChannelPartnerSpuList',
  detail:'/api/goods/goods/queryGoodsDetail',
  supplier:'/api/goods/goods/goGoodsDouyin/queryBaseData',
  rule:'/api/goods/goods/goGoodsDouyin/queryProductUpdateRule'
});
const item=({spu,co})=>({itemSpuId:spu,itemCoId:co});
export const lastSourcePage=250;
export const sourceQueries={
  list(pageNum,signal){
    if(!Number.isInteger(pageNum)||pageNum<1||pageNum>lastSourcePage)throw new Error('分销列表页码无效');
    return [queryPaths.sources,{method:'POST',signal,
      body:{pageNum,pageSize:20,searchType:1,sort:'partnerSpu.SHELVES_TIME DESC, partnerSpu.ID ASC'}}];
  },
  detail(carrier){return [queryPaths.detail,{method:'POST',body:item(carrier)}];},
  supplier(carrier,signal){
    return [queryPaths.supplier,{signal,query:{...item(carrier),shelvesType:'DISTRIBUTION',originator:'CHANNEL'}}];
  },
  rule(shopId,leafCategoryId){return [queryPaths.rule,{query:{shopId,leafCategoryId}}];}
};
