const text=value=>String(value??'').trim();

// Match 聚水潭's single-product progress UI: exceptionStatus ends a task
// independently of isEnd. A missing result is deliberately left unresolved.
export function readProgress(data){
  const info=Array.isArray(data?.progressInfo)?data.progressInfo:[];
  if(!info.length)return {state:'missing',message:'聚水潭未返回任务进度记录'};
  const last=info.at(-1)||{};
  const result=last.successInfo||{};
  const productId=typeof result.productId==='number'&&!Number.isSafeInteger(result.productId)?'':text(result.productId);
  // 聚水潭 can keep the first error in errorMsg after its own repair and
  // successful retry. A completed, non-exception result with a product ID or
  // link is the final result; the old text is not a second failure.
  if(last.isEnd && last.exceptionStatus===false && (result.productId || result.link))
    return {state:'success',result:{productId,link:text(result.link)}};
  // Conflicting success and exception signals need the independent batch log.
  if(last.isEnd && last.exceptionStatus!==false && (last.exceptionStatus||last.errorMsg) && (result.productId || result.link))
    return {state:'unresolved',message:'平台结果存在冲突，等待日志确认'};
  if(last.exceptionStatus || (last.isEnd && last.errorMsg)){
    const reason=text(last.errorMsg).replace(/<[^>]*>/g,'').replace(/&nbsp;/gi,' ');
    return {state:'failed',message:'上架失败：'+(reason||'聚水潭未提供失败原因').slice(0,200)};
  }
  if(last.isEnd){
    if(result.productId || result.link)return {state:'success',result:{productId,link:text(result.link)}};
    return {state:'unresolved',message:'已结束，商品结果待确认'};
  }
  return {state:'pending',message:text(last.picMsg).slice(0,100)};
}
