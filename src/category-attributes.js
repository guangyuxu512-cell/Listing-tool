import {adaptAttributes} from './attribute-adapter.js';
import {categoryMeasureValue} from './category-measure.js';

// Check against the target shop's current category schema. The adapter only
// builds an in-memory view; it never edits the product-library record.
export function inspectCategoryAttributes(detail,properties){
  const adapted=adaptAttributes(detail,properties),issues=[],issueDetails=[],warnings=[],measurePlans={};
  const attributes=(Array.isArray(adapted.targetAttributes)&&adapted.targetAttributes.length)?adapted.targetAttributes:
    (Array.isArray(adapted.sourceAttributes)?adapted.sourceAttributes:[]);
  const missing=[],invalid=[],omitted=[];
  for(const prop of properties){
    const pid=String(prop.property_id),name=String(prop.property_name||pid);
    const related=attributes.filter(attr=>String(attr.id??'')===pid || String(attr.name||'').trim()===name.trim());
    let values=related.flatMap(attr=>Array.isArray(attr.values)?attr.values:[]).map(x=>String(x||'').trim()).filter(Boolean);
    if(!values.length)values=related.flatMap(attr=>Array.isArray(attr.valueItems)?attr.valueItems:[])
      .map(x=>String(x.name||'').trim()).filter(Boolean);
    if(!values.length){if(prop.required){missing.push(name);issueDetails.push({kind:'product',code:'missing_attribute',
      message:'缺少必填属性：'+name,tab:'attributes',fieldId:pid});}continue;}
    if(pid==='0')continue;
    const kind=prop.type||'text',allowed=new Set((prop.options||[]).map(x=>String(x.name||'').trim()));
    if(kind==='multi_select')values=values.flatMap(value=>{
      const parts=value.split(/[|,，]/).map(x=>x.trim()).filter(Boolean);
      return !allowed.has(value)&&parts.length>1&&parts.every(x=>allowed.has(x))?parts:[value];
    });
    const invalidSelect=['select','multi_select'].includes(kind)&&String(prop.diy_type||0)!=='1'&&values.some(x=>!allowed.has(x));
    const measure=kind==='measure'&&values.length===1?categoryMeasureValue(prop,values[0]):null;
    if(measure)measurePlans[pid]=measure;
    // Preserve the existing material-plus-percentage converter alongside the
    // new numeric-template path; it has a different platform value shape.
    const legacyMeasure=/\d+(?:\.\d+)?\s*%\s*$/.test(values[0]);
    const invalidMeasure=kind==='measure'?!(measure||legacyMeasure):
      ['multi_value_measure','multi_value'].includes(kind)&&!(/\d+(?:\.\d+)?\s*%\s*$/.test(values[0]));
    if(invalidSelect||invalidMeasure){(prop.required?invalid:omitted).push(name);
      if(prop.required)issueDetails.push({kind:'compatibility',code:'attribute_unmatched',
        message:'必填属性无法匹配：'+name,tab:'attributes',fieldId:pid});}
  }
  if(missing.length)issues.push('缺少必填属性：'+missing.join('、'));
  if(invalid.length)issues.push('必填属性无法匹配：'+invalid.join('、'));
  if(omitted.length)warnings.push('可选属性无法转换，将留空：'+omitted.join('、'));
  return {detail:adapted,issues,issueDetails,warnings,measurePlans};
}
