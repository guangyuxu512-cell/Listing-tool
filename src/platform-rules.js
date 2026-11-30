// Rules which apply to the chosen shop/category and cannot be inferred from a
// previous product preflight or from a different shop.
export function platformRuleIssues(rule,snapshot){
  const issues=[];
  const add=(code,message,tab)=>issues.push({kind:'compatibility',code,message,...(tab?{tab}:{})});
  if(rule?.mainImageThreeFourRule?.required===true)
    add('main_image_three_four','此类目需要 3:4 主图，上架工具暂不支持该素材','images');
  if(rule?.goldPriceRule?.required===true)
    add('gold_price_unsupported','此类目需要金价信息，当前程序尚不支持');
  if(rule?.skuRule?.skuClassificationRule?.enable===true&&rule.skuRule.skuClassificationRule.required===true)
    add('sku_classification','此类目需要 SKU 分类，上架工具尚未配置','sku');
  if(rule?.skuRule?.giftSuitDetailRequire===true&&rule?.skuRule?.giftSuitDetailConfig?.giftSuitDetailFields?.length)
    add('sku_set_details','此类目需要填写套装内商品明细，上架工具尚未配置','sku');
  if(rule?.shippingOriginRule?.enable===true&&rule.shippingOriginRule.required===true)
    add('shipping_origin','此类目需要选择发货地，上架工具尚未配置');
  if(rule?.homeInstallServiceRule?.required===true)
    add('installation_service','此类目需要选择安装服务，上架工具尚未配置');
  const pictureRule=rule?.skuRule?.skuPictureRule;
  if(pictureRule?.support===true&&Array.isArray(snapshot?.skus)){
    const groups=Array.isArray(snapshot.specGroups)?snapshot.specGroups:[];
    const active=snapshot.skus.filter(row=>row.enabled!==false);
    const hasPicture=row=>groups.some((group,index)=>(group.values||[]).some(value=>
      String(value.id)===String(row.specIds?.[index])&&String(value.url||'').trim()));
    const needed=pictureRule.requireType===1||active.some(hasPicture);
    const missing=needed?active.filter(row=>!hasPicture(row)).length:0;
    if(missing)issues.push({kind:'product',code:'sku_images_missing',tab:'sku',
      message:`此类目要求 SKU 图片，${missing} 个启用的 SKU 缺图`});
  }
  const after=rule?.afterSaleService;
  if(after?.supplyDayReturnRule?.support===true&&Array.isArray(after.supplyDayReturnRule.options)&&
      !after.supplyDayReturnRule.options.some(option=>String(option?.value)==='7-1'))
    add('after_sale_option','此类目的售后选项与当前上架设置不匹配');
  if(after?.threeGuaranteesRule?.support===true&&after.threeGuaranteesRule.required===true)
    add('after_sale_guarantee','此类目需要三包服务，上架工具尚未配置');
  return issues;
}

// 聚水潭的表单在此类目不支持明细图时，将每行的 pic 置空；规格值图
// 和 specPic 仍是独立字段，必须保留商品真实图片。
export function applyPlatformSkuPictureRule(payload,rule){
  if(rule?.skuRule?.skuPictureRule?.support!==false)return payload;
  const rows=payload?.upsertDouYinData?.skuInfo?.goodsSkuDetail;
  if(Array.isArray(rows))for(const row of rows)row.pic=null;
  return payload;
}
