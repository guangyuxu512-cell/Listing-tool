// Interpret numeric category measurements from the target shop's own template.
// Return only an in-memory form value; the product-library data is never edited.
const escapeRegex=value=>String(value).replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const text=value=>String(value??'').normalize('NFKC').trim().replace(/\s+/g,'');
const hasRules=value=>value!=null&&(!Array.isArray(value)||value.length>0);
const id=value=>{
  if(!/^\d+$/.test(String(value??'')))return null;
  const number=Number(value);
  return Number.isSafeInteger(number)&&number>0?number:null;
};

function allowsNumber(raw,module,unit){
  const rule=module.validate_rule||{};
  if(!['float','int','integer','number'].includes(String(rule.data_type||'').toLowerCase()))return false;
  const number=Number(raw);
  if(!Number.isFinite(number)||number<0)return false;
  const precision=rule.precision==null?NaN:Number(rule.precision);
  if(Number.isInteger(precision)&&precision>=0 && (raw.split('.')[1]||'').length>precision)return false;
  if(['int','integer'].includes(String(rule.data_type).toLowerCase())&&!Number.isInteger(number))return false;
  const rules=Array.isArray(rule.unit_rules)?rule.unit_rules:[];
  const matching=rules.filter(item=>String(item?.unit_id)===String(unit.unit_id));
  if(rules.length&&matching.length!==1)return false;
  const limits=matching[0]||rule;
  const min=Number(limits.min),max=Number(limits.max);
  if(Number.isFinite(min)&&number<min)return false;
  if(Number.isFinite(max)&&max>0&&number>max)return false;
  return true;
}

export function categoryMeasureValue(property,raw){
  const source=text(raw),matches=[];
  if(!source || !Array.isArray(property?.measure_templates))return null;
  for(const template of property.measure_templates){
    const modules=template?.value_modules,rule=template?.input_rule||{};
    if(!id(template?.template_id)||!Array.isArray(modules)||!modules.length||modules.length>3||
      hasRules(rule.global_check_rules)||hasRules(rule.dependency_check_rules)||template.measure_unit)continue;
    const units=modules.map(module=>Array.isArray(module?.units)?module.units.filter(unit=>id(unit?.unit_id)&&text(unit?.unit_name)):[]);
    if(modules.some((module,index)=>!id(module?.module_id)||!units[index].length||module?.values?.length))continue;
    const pattern=modules.map((module,index)=>{
      const choices=[...new Set(units[index].map(unit=>text(unit.unit_name)))].sort((a,b)=>b.length-a.length);
      return escapeRegex(text(module.prefix))+'(\\d+(?:\\.\\d+)?)('+choices.map(escapeRegex).join('|')+')'+escapeRegex(text(module.suffix));
    }).join('');
    let matched;try{matched=new RegExp('^'+pattern+'$','i').exec(source);}catch{continue;}
    if(!matched)continue;
    const moduleList=[];let valid=true;
    for(let i=0;i<modules.length;i++){
      const value=matched[i*2+1],name=matched[i*2+2];
      const candidates=units[i].filter(unit=>text(unit.unit_name).toLowerCase()===name.toLowerCase());
      if(candidates.length!==1||!allowsNumber(value,modules[i],candidates[0])){valid=false;break;}
      const unit=candidates[0];
      moduleList.push({moduleId:modules[i].module_id,prefix:modules[i].prefix||'',suffix:modules[i].suffix||'',
        unitValue:value,unit:{value:id(unit.unit_id),label:unit.unit_name}});
    }
    if(valid)matches.push({templateId:template.template_id,moduleList});
  }
  return matches.length===1?matches[0]:null;
}
