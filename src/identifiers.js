// Validate a platform identifier without performing any network operation.
export const safeId=(value,label='商品 ID')=>{
  if(typeof value==='number' && !Number.isSafeInteger(value))throw new Error(label+'精度不完整');
  const id=String(value??'').trim();if(!id||/[\r\n]/.test(id)||id.length>200)throw new Error(label+'无效');return id;
};
