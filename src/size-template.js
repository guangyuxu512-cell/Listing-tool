const text=value=>String(value??'').trim();
const clean=value=>text(value).replace(/\s+/g,'');

// Only select an existing shop template when its category type and every
// actual product size can be checked against the returned template data.
export function chooseSizeTemplate(rule,response,snapshot){
  const settings=rule?.componentTemplateRule;
  if(!settings?.sizeTemplateIsShow || !settings?.sizeTemplateRequired)return null;
  const templates=Array.isArray(response?.sizeTemplateList)?response.sizeTemplateList:[];
  if(!templates.length)throw new Error('店铺未设置尺码模板，此商品类目需要尺码模板');
  const dimensions=(snapshot?.specGroups||[]).filter(group=>/尺码|鞋码|码数/.test(text(group.name)));
  if(dimensions.length!==1)throw new Error('无法唯一识别商品的尺码规格，请检查尺码模板');
  const required=[...new Set((dimensions[0].values||[]).map(value=>clean(value.name)).filter(Boolean))];
  if(!required.length)throw new Error('商品尺码为空，无法匹配店铺尺码模板');
  const subtype=text(settings.supportTemplateSubType);
  const matching=templates.filter(item=>{
    if(!item || (subtype && text(item.templateSubType)!==subtype))return false;
    let form=item.templateFormData;
    if(typeof form==='string'){try{form=JSON.parse(form);}catch{return false;}}
    const columns=Array.isArray(form?.specList)?form.specList:[];
    const heads=columns.filter(column=>column?.headColumn&&text(column.labelName));
    if(heads.length!==1 || !Array.isArray(form?.detailList))return false;
    const head=text(heads[0].dataLabelName||heads[0].labelName);
    const values=new Set(form.detailList.map(row=>clean(row?.[head])).filter(Boolean));
    return required.every(value=>values.has(value));
  });
  if(!matching.length)throw new Error('没有与商品尺码完整对应的店铺尺码模板');
  const defaultId=text(response?.defaultComponentTemplateId);
  const preferred=matching.find(item=>text(item.templateId)===defaultId);
  const chosen=preferred || (matching.length===1?matching[0]:null);
  if(!chosen)throw new Error('匹配到多个尺码模板，请在聚水潭设置默认模板');
  if(typeof chosen.templateId==='number'&&!Number.isSafeInteger(chosen.templateId))throw new Error('尺码模板 ID 精度无效');
  const id=text(chosen.templateId);
  if(!id || /[\r\n]/.test(id))throw new Error('店铺尺码模板 ID 无效');
  return {id,name:text(chosen.templateName)};
}

export function applySizeTemplate(payload,template){
  const item=payload?.shopShelvesParams?.[0]?.itemParam?.[0];
  if(!item || !payload?.upsertDouYinData)throw new Error('尺码模板上架数据无效');
  // Avoid retaining the previous product's size table through sourceBase.
  payload.upsertDouYinData.sizeTemplateData={};
  delete item.sizeInfoTemplateId;
  delete item.sizeTemplateType;
  delete item.sizeTemplateData;
  if(template){
    item.sizeInfoTemplateId=template.id;
    item.sizeTemplateType='SHOP';
    item.sizeTemplateData={detailList:[],specList:[]};
  }
  return payload;
}
