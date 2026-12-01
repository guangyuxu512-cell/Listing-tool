import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {categoryMeasureValue} from '../src/category-measure.js';
import {inspectCategoryAttributes} from '../src/category-attributes.js';

const cases=JSON.parse(readFileSync(new URL('./fixtures/category-measure.json',import.meta.url),'utf8'));

test('真实规则形状下保留商品尺寸、直径和保质期的数值与单位',()=>{
  for(const {property,value,plan} of cases){
    const before=JSON.stringify(property);
    assert.deepEqual(categoryMeasureValue(property,value),plan);
    const detail={sourceAttributes:[{id:String(property.property_id),name:property.property_name,values:[value]}]};
    const result=inspectCategoryAttributes(detail,[property]);
    assert.deepEqual(result.issues,[]);
    assert.deepEqual(result.measurePlans[String(property.property_id)],plan);
    assert.equal(JSON.stringify(property),before);
  }
  assert.equal(categoryMeasureValue(cases[0].property,'8cm').moduleList[0].unitValue,'8');
});

test('超出规则、缺少尺寸或存在歧义时不能猜测',()=>{
  assert.equal(categoryMeasureValue(cases[0].property,'6.123cm'),null);
  assert.equal(categoryMeasureValue(cases[0].property,'6.1寸'),null);
  assert.equal(categoryMeasureValue(cases[1].property,'长16.5cm×宽16.5cm'),null);
  assert.equal(categoryMeasureValue(cases[2].property,'6年'),null);
  const ambiguous=structuredClone(cases[0].property);
  ambiguous.measure_templates.push(structuredClone(ambiguous.measure_templates[0]));
  assert.equal(categoryMeasureValue(ambiguous,'6.1cm'),null);
  const conditional=structuredClone(cases[0].property);
  conditional.measure_templates[0].input_rule.global_check_rules=[{type:'unsupported'}];
  assert.equal(categoryMeasureValue(conditional,'6.1cm'),null);
});

test('新数值模板不拦截原来支持的材质百分比',()=>{
  const property={property_id:20,property_name:'面料',type:'measure',required:true};
  const detail={sourceAttributes:[{id:'20',name:'面料',values:['棉100%']}]};
  assert.deepEqual(inspectCategoryAttributes(detail,[property]).issues,[]);
});
