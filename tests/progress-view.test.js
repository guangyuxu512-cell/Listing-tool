import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

test('50 店进度独立更新，不重建其他店或清空正在输入的控件',()=>{
  const document={createElement:tag=>({tag,children:[],append(...nodes){this.children.push(...nodes);}})};
  const source=fs.readFileSync(new URL('../ui/progress-view.js',import.meta.url),'utf8');
  const create=vm.runInNewContext(source+'\ncreateProgressView',{}),view=create(document);
  const rows=Array.from({length:50},(_,i)=>({shopId:String(i+1),controls:{value:'正在输入'},children:[],
    append(...nodes){this.children.push(...nodes);}}));
  for(const row of rows)view.bind(row.shopId,row,null);
  view.update('3',{phase:'publish',completed:1,total:10,success:1,failed:0});
  view.update('40',{phase:'publish',completed:2,total:20,success:1,failed:1,current:'测试商品'});
  const line=rows[2].children[0],other=rows[39].children[0];
  assert.equal(line.children[0].value,1);assert.equal(other.children[0].value,2);
  assert.equal(rows[2].controls.value,'正在输入');assert.equal(rows[1].children.length,0);
  view.update('3',{phase:'publish',completed:3,total:10,success:2,failed:1});
  assert.equal(rows[2].children[0],line);assert.equal(line.children[0].value,3);
  assert.equal(other.children[0].value,2);assert.equal(rows[2].controls.value,'正在输入');
});
