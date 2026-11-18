// 聚水潭抖音上架设置：0 立即上架，1 草稿箱，2 放入仓库。
export function validSaleType(value){return Number.isInteger(value)&&[0,1,2].includes(value);}

// 转换组件以立即上架为默认值；只在提交前应用用户明确选定的方式。
export function applySaleType(payload,saleType){
  if(!validSaleType(saleType))throw new Error('请选择上架方式');
  if(!payload||typeof payload!=='object'||!payload.upsertDouYinData||typeof payload.upsertDouYinData!=='object')
    throw new Error('上架数据格式无效');
  payload.saleType=saleType;
  payload.upsertDouYinData.saleType=saleType;
  return payload;
}
