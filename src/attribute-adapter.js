// Convert only unambiguous spelling/unit variants already present in platform
// options. Values are changed on an in-memory copy for this submission only.
function canonical(value){
  const text=String(value??'').normalize('NFKC').trim().replace(/\s+/g,'').toLowerCase();
  const match=text.match(/^(\d+(?:\.\d+)?)(毫升|ml|升|l|千克|公斤|kg|克|g|毫米|mm|厘米|cm|米|m)$/);
  if(!match)return text;
  const unit={毫升:'ml',ml:'ml',升:'l',l:'l',千克:'kg',公斤:'kg',kg:'kg',克:'g',g:'g',
    毫米:'mm',mm:'mm',厘米:'cm',cm:'cm',米:'m',m:'m'}[match[2]];
  return String(Number(match[1]))+unit;
}

export function adaptAttributes(detail,properties){
  const source=Array.isArray(detail?.targetAttributes)&&detail.targetAttributes.length?'targetAttributes':'sourceAttributes';
  const attributes=Array.isArray(detail?.[source])?detail[source]:[];
  const adjusted=attributes.map(attr=>{
    const matches=(properties||[]).filter(prop=>String(prop.property_id)===String(attr.id??'') ||
      String(prop.property_name||'').trim()===String(attr.name||'').trim());
    if(matches.length!==1)return attr;
    const prop=matches[0];
    if(!['select','multi_select'].includes(prop.type)||String(prop.diy_type||0)==='1')return attr;
    const options=(prop.options||[]).map(option=>String(option?.name||'').trim()).filter(Boolean);
    const values=(Array.isArray(attr.values)&&attr.values.some(value=>String(value??'').trim())?attr.values:
      (attr.valueItems||[]).map(value=>value?.name)).map(value=>String(value??'').trim());
    const mapped=values.map(value=>{
      if(options.includes(value))return value;
      const equivalent=options.filter(option=>canonical(option)===canonical(value));
      return equivalent.length===1?equivalent[0]:value;
    });
    return mapped.some((value,index)=>value!==values[index])?{...attr,values:mapped}:attr;
  });
  return {...detail,[source]:adjusted};
}
