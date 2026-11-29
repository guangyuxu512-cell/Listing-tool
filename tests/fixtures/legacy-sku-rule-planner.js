// Interpret the current shop/category SKU rules without changing the product
// library. All name changes are made on a private publishing snapshot.
const text=value=>String(value??'').trim();
const clean=value=>text(value).replace(/\s*[|^,]+\s*/g,'/').replace(/^\/+|\/+$/g,'');
const nameOf=value=>clean(value).split('（')[0];
const validPlatformId=id=>/^[1-9]\d{0,29}$/.test(String(id??''))&&
  (typeof id!=='number'||Number.isSafeInteger(id));
const aliases=new Map([
  ['颜色','颜色分类'],
  ['容量','总容量'],
  ['尺码','尺码大小']
]);

function measurement(value, field){
  const templates=Array.isArray(field.measureTemplates)?field.measureTemplates:[];
  const source=clean(value),matches=[];
  for(const template of templates){
    const modules=Array.isArray(template.valueModules)?template.valueModules:[];
    if(!modules.length||!text(template.templateId)||modules.some(module=>!text(module?.moduleId)||
      (module.inputType&&module.inputType!=='input')))continue;
    const escape=value=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    let pattern='^\\s*',valid=true;
    for(const module of modules){
      const units=Array.isArray(module.units)?module.units:[];
      if(units.some(unit=>!text(unit.unitName)||!text(unit.unitId))){valid=false;break;}
      pattern+=escape(text(module.prefix))+'\\s*(\\d+(?:\\.\\d+)?)\\s*';
      if(units.length)pattern+='('+units.map(unit=>text(unit.unitName)).sort((a,b)=>b.length-a.length).map(escape).join('|')+')\\s*';
      pattern+=escape(text(module.suffix))+'\\s*';
    }
    if(!valid)continue;
    const parsed=source.match(new RegExp(pattern+'$','i'));if(!parsed)continue;
    let position=1;const moduleList=[];
    for(const module of modules){
      const unitValue=parsed[position++],units=Array.isArray(module.units)?module.units:[];
      const unitName=units.length?parsed[position++]:'';
      const unit=units.find(item=>text(item.unitName).toLowerCase()===unitName.toLowerCase());
      const number=Number(unitValue),v=module.validateRule||{},places=(unitValue.split('.')[1]||'').length;
      if(!Number.isFinite(number)||(v.dataType==='integer'&&!Number.isInteger(number))||
        (v.min!==undefined&&v.min!==null&&number<Number(v.min))||
        (v.max!==undefined&&v.max!==null&&number>Number(v.max))||
        (v.precision!==undefined&&v.precision!==null&&places>Number(v.precision))){valid=false;break;}
      const prefix=text(module.prefix),suffix=text(module.suffix);
      moduleList.push({moduleId:module.moduleId,unit:unit?{label:text(unit.unitName),value:unit.unitId}:null,
        unitValue,...(prefix?{prefix}:{}),...(suffix?{suffix}:{})});
    }
    if(valid){
      const label=moduleList.map(item=>`${item.prefix||''}${item.unitValue}${item.unit?.label||''}${item.suffix||''}`).join('');
      matches.push({info:{templateId:template.templateId,moduleList},label});
    }
  }
  return matches.length===1?matches[0]:null;
}

// Some sources store all sale variants under a generic “规格” field and add
// a second, constant “属性” field. When the platform offers one unambiguous
// custom field plus a remark, keep the original variant labels and move that
// constant description to the remark. Never collapse distinct SKU rows.
function prepareGenericGroups(snapshot,fields,restricted){
  const groups=Array.isArray(snapshot?.specGroups)?snapshot.specGroups:[];
  if(!restricted||!groups.length)return {snapshot,notes:[]};
  const exact=group=>{
    const source=nameOf(group.name),names=[source,aliases.get(source)].filter(Boolean);
    for(const name of names){const found=fields.filter(field=>text(field.sellPropertyName)===name);if(found.length===1)return found[0];}
    return null;
  };
  const mapped=groups.map(group=>exact(group)),claimed=new Set(mapped.filter(Boolean).map(field=>text(field.sellPropertyName)));
  const nextGroups=groups.map(group=>group);
  for(const [index,group] of groups.entries()){
    if(mapped[index]||!['规格','商品规格','款式','样式'].includes(nameOf(group.name)))continue;
    const values=Array.isArray(group.values)?group.values:[];
    if(!values.length||values.some(value=>!text(value.name)))continue;
    const available=fields.filter(field=>!claimed.has(text(field.sellPropertyName)));
    const measured=available.filter(field=>Array.isArray(field.measureTemplates)&&field.measureTemplates.length&&
      values.every(value=>measurement(value.name,field)));
    const numericOnly=values.every(value=>/^\d/.test(clean(value.name)));
    const candidates=measured.length?measured:available.filter(field=>{
      if(field.supportDiy!==true||(Array.isArray(field.measureTemplates)&&field.measureTemplates.length))return false;
      if(numericOnly&&available.some(item=>Array.isArray(item.measureTemplates)&&item.measureTemplates.length))return false;
      if(!/颜色/.test(text(field.sellPropertyName)))return true;
      const colors=(Array.isArray(field.propertyValues)?field.propertyValues:[])
        .map(option=>text(option.sellPropertyValueName)).filter(name=>name.length>=2&&!/其他/.test(name));
      const identified=values.filter(value=>colors.some(color=>String(value.name).includes(color))).length;
      return identified===values.length || (identified>0&&values.some(value=>text(value.url)));
    });
    if(candidates.length!==1)continue;
    const field=candidates[0];mapped[index]=field;claimed.add(text(field.sellPropertyName));
    nextGroups[index]={...group,name:text(field.sellPropertyName)};
  }
  const unmapped=groups.map((group,index)=>mapped[index]?null:index).filter(index=>index!==null);
  if(unmapped.length!==1)return {snapshot:{...snapshot,specGroups:nextGroups},notes:[]};
  const index=unmapped[0],group=groups[index],values=Array.isArray(group.values)?group.values:[];
  const note=clean(values[0]?.name),rows=Array.isArray(snapshot.skus)?snapshot.skus:[];
  const destinations=mapped.map((field,i)=>field?.supportRemark===true&&field.supportDiy===true&&
    !(Array.isArray(field.measureTemplates)&&field.measureTemplates.length)?i:null).filter(i=>i!==null);
  if(!['属性','备注','描述'].includes(nameOf(group.name))||values.length!==1||!text(values[0]?.id)||!note||note.length>18||
    text(values[0]?.url)||destinations.length!==1||!rows.length||
    rows.some(row=>!Array.isArray(row.specIds)||row.specIds.length!==groups.length||
      String(row.specIds[index])!==String(values[0]?.id)))return {snapshot:{...snapshot,specGroups:nextGroups},notes:[]};
  const destination=destinations[0],destValues=nextGroups[destination].values||[];
  if(destValues.some(value=>text(value.labelNote)))return {snapshot:{...snapshot,specGroups:nextGroups},notes:[]};
  const skus=rows.map(row=>({...row,specIds:row.specIds.filter((_,i)=>i!==index)}));
  if(new Set(skus.map(row=>JSON.stringify(row.specIds))).size!==skus.length)
    return {snapshot:{...snapshot,specGroups:nextGroups},notes:[]};
  const nextIndex=destination-(index<destination?1:0);
  return {snapshot:{...snapshot,specGroups:nextGroups.filter((_,i)=>i!==index),skus},
    notes:destValues.map((_,valueIndex)=>({index:nextIndex,valueIndex,note}))};
}

// The result is a plan, rather than a mutation: preflight and actual publishing
// use exactly the same rules, and all unresolved problems can be reported at once.
export function planSkuRules(snapshot,productRule){
  const rule=productRule?.productSpecRule;
  if(!rule || typeof rule!=='object' || Array.isArray(rule))
    return {snapshot,issues:[],unverified:['平台未返回销售规格规则'],measures:[],notes:[],standards:[],dimensions:[]};
  const rawFields=Array.isArray(rule.requiredSpecDetails)?rule.requiredSpecDetails:[];
  const fields=rawFields.filter(field=>field&&typeof field==='object'&&!Array.isArray(field));
  const issues=[],unverified=[],measures=[],standards=[],dimensions=[],used=new Set();
  if(!Array.isArray(rule.requiredSpecDetails))unverified.push('平台未返回完整的销售规格字段');
  if(typeof rule.supportPropertyDiy!=='boolean')unverified.push('平台未返回规格类型的自定义规则');
  if(fields.length!==rawFields.length || fields.some(field=>!text(field.sellPropertyName) || typeof field.required!=='boolean'))
    unverified.push('平台未完整返回规格字段名称或必填规则');
  const restricted=rule.supportPropertyDiy===false || (rule.skuStandardization===true&&rule.supportPropertyDiy!==true);
  const prepared=prepareGenericGroups(snapshot,fields,restricted);snapshot=prepared.snapshot;
  const groups=Array.isArray(snapshot?.specGroups)?snapshot.specGroups:[];
  if(!groups.length)unverified.push('商品没有可核对的规格类型');
  const max=Number(rule.maxSpecNumLimit),maxRows=Number(rule.specCombinationLimit);
  if(max>0&&groups.length>max)issues.push(`规格维度 ${groups.length} 个，平台最多允许 ${max} 个`);
  if(maxRows>0&&(snapshot?.skus||[]).length>maxRows)issues.push(`SKU 数量 ${(snapshot?.skus||[]).length} 个，平台最多允许 ${maxRows} 个`);
  if(restricted&&!fields.length)unverified.push('平台未返回可用的标准规格字段');
  const adaptedGroups=groups.map((group,index)=>{
    const source=nameOf(group.name),target=aliases.get(source);
    const values=Array.isArray(group.values)?group.values:[];
    if(!values.length)unverified.push(`规格“${source}”没有可核对的规格值`);
    const dimension={sourceName:source,platformName:null,platformId:null,required:null,allowCustom:null,
      values:values.map(value=>({name:clean(value.name),status:'unknown',optionId:null}))};
    dimensions.push(dimension);
    let matches=fields.filter(field=>text(field.sellPropertyName)===source);
    if(!matches.length&&target)matches=fields.filter(field=>text(field.sellPropertyName)===target);
    if(matches.length!==1){
      if(matches.length>1)unverified.push(`规格“${source}”对应了多个平台字段`);
      else if(restricted&&fields.length)issues.push(`规格“${source}”无法对应平台标准字段`);
      else unverified.push(`规格“${source}”的值规则未返回`);
      return group;
    }
    const field=matches[0],name=text(field.sellPropertyName);
    dimension.platformName=name;
    dimension.platformId=validPlatformId(field.sellPropertyId)?String(field.sellPropertyId):null;
    dimension.required=typeof field.required==='boolean'?field.required:null;
    dimension.allowCustom=typeof field.supportDiy==='boolean'?field.supportDiy:null;
    if(used.has(name)){issues.push(`多个规格对应平台字段“${name}”`);return group;}
    used.add(name);
    const adaptedValues=values.slice();
    let valuesChanged=false;
    if(Array.isArray(field.measureTemplates)&&field.measureTemplates.length){
      for(const [valueIndex,value] of values.entries()){
        const result=measurement(value.name,field);
        if(!result)unverified.push(`“${name}”的值“${clean(value.name)}”无法确认平台数值和单位规则`);
        else{
          dimension.values[valueIndex].status='measure';
          measures.push({index,valueIndex,info:result.info});
          if(result.label!==clean(value.name)){adaptedValues[valueIndex]={...value,name:result.label};valuesChanged=true;}
        }
      }
      if(new Set(adaptedValues.map(value=>clean(value.name))).size!==adaptedValues.length)
        issues.push(`“${name}”的数值转换后出现重复规格`);
    }else{
      const rawOptions=Array.isArray(field.propertyValues)?field.propertyValues:[];
      const options=rawOptions.filter(option=>option&&typeof option==='object'&&!Array.isArray(option));
      const complete=field.needPagingQueryValue===false && Array.isArray(field.propertyValues) && options.length>0 &&
        options.length===rawOptions.length && options.every(option=>text(option.sellPropertyValueName)&&validPlatformId(option.sellPropertyValueId));
      const invalid=[];
      for(const [valueIndex,value] of values.entries()){
        const label=clean(value.name),matches=options.filter(option=>text(option.sellPropertyValueName)===label);
        if(matches.length===1){
          const id=matches[0].sellPropertyValueId;
          if(validPlatformId(id)){standards.push({index,valueIndex,id});dimension.values[valueIndex].status='standard';
            dimension.values[valueIndex].optionId=String(id);}
          else if(field.supportDiy===true)dimension.values[valueIndex].status='custom';
          else unverified.push(`“${name}”的标准值“${label}”缺少有效的平台选项 ID`);
        }else if(matches.length>1){
          unverified.push(`“${name}”的标准值“${label}”对应多个平台选项`);
        }else if(field.supportDiy===true){
          dimension.values[valueIndex].status='custom';
        }else if(field.supportDiy===false && complete){
          dimension.values[valueIndex].status='invalid';invalid.push(label);
        }else{
          unverified.push(`“${name}”的值“${label}”尚无法确认平台规则或完整选项`);
        }
      }
      if(invalid.length)issues.push(`“${name}”有 ${invalid.length} 个值不在平台标准选项中：${invalid.slice(0,3).join('、')}`);
    }
    return name===source&&!valuesChanged?group:{...group,name,...(valuesChanged?{values:adaptedValues}:{})};
  });
  for(const field of fields){
    const name=text(field.sellPropertyName);
    if(field.required===true&&name&&!used.has(name))issues.push(`缺少平台必填规格“${name}”`);
  }
  return {snapshot:{...snapshot,specGroups:adaptedGroups},issues:[...new Set(issues)],unverified:[...new Set(unverified)],
    measures,notes:prepared.notes,standards,dimensions};
}

export function skuCheckResult(plan,categoryId){
  if(!/^[1-9]\d{0,29}$/.test(String(categoryId??'')))return null;
  return {schemaVersion:1,categoryId:String(categoryId),
    status:plan.issues.length?'invalid':plan.unverified.length?'unknown':'verified',dimensions:plan.dimensions};
}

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
