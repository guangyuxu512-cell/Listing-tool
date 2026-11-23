import test from 'node:test';
import assert from 'node:assert/strict';
import {adaptAttributes} from '../src/attribute-adapter.js';

test('仅在平台选项唯一等价时转换已有单位，不改商品库输入',()=>{
  const detail={targetAttributes:[{id:'1',name:'容量',values:['５００ 毫升']},
    {id:'2',name:'重量',values:['1公斤']},{id:'3',name:'产地',values:['未知']}]};
  const before=structuredClone(detail);
  const result=adaptAttributes(detail,[{property_id:'1',property_name:'容量',type:'select',options:[{name:'500mL'}]},
    {property_id:'2',property_name:'重量',type:'select',options:[{name:'1kg'},{name:'1千克'}]},
    {property_id:'3',property_name:'产地',type:'select',options:[{name:'浙江'}]}]);
  assert.equal(result.targetAttributes[0].values[0],'500mL');
  assert.equal(result.targetAttributes[1].values[0],'1公斤');
  assert.equal(result.targetAttributes[2].values[0],'未知');
  assert.deepEqual(detail,before);
});
