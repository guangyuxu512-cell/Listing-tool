// Format and apply the plan returned by the product library; no SKU matching here.
export function skuRuleIssues(plan){
  const result=[];
  if(plan.issues.length)result.push({kind:'compatibility',code:'sku_platform_rule',tab:'sku',
    message:'SKU 规格不符合聚水潭规则：'+plan.issues.join('；')});
  if(plan.unverified.length)result.push({kind:'platform',code:'sku_rule_unknown',tab:'sku',
    message:'SKU 规格规则未确认：'+plan.unverified.join('；')});
  return result;
}

// The measurement and remark format mirrors the platform's own SKU form.
export function applySkuRuleExtras(payload,plan){
  if(plan.issues.length)throw new Error('SKU 规格不符合聚水潭规则：'+plan.issues.join('；'));
  if(plan.unverified?.length)throw new Error('SKU 规格规则未确认：'+plan.unverified.join('；'));
  const dimensions=payload?.upsertDouYinData?.skuInfo?.goodsSku;
  for(const item of plan.measures){
    const value=dimensions?.[item.index]?.value?.[item.valueIndex];
    if(!value)throw new Error('SKU 度量信息与商品规格不一致');
    value.douYinSkuValueExtra={...(value.douYinSkuValueExtra||{}),measureInfo:item.info};
  }
  for(const item of plan.notes){
    const value=dimensions?.[item.index]?.value?.[item.valueIndex];
    if(!value)throw new Error('SKU 规格备注与商品规格不一致');
    value.labelNote=item.note;
  }
  // 聚水潭用本地 kid/vid 关联规格组合；选中平台标准值时另带 realVid。
  // 不能把本地 vid 直接替换为平台选项 ID，否则组合和图片会错位。
  const rows=payload?.upsertDouYinData?.skuInfo?.goodsSkuDetail;
  for(const item of plan.standards||[]){
    const dimension=dimensions?.[item.index],value=dimension?.value?.[item.valueIndex];
    if(dimension?.name===undefined||value?.value===undefined||!Array.isArray(rows))
      throw new Error('平台标准规格与 SKU 组合不一致');
    for(const row of rows){
      const selected=(row.skus||[]).find(sku=>String(sku.kid)===String(dimension.name)&&String(sku.vid)===String(value.value));
      if(selected)selected.realVid=item.id;
    }
  }
  return payload;
}
