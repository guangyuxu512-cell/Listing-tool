const text=value=>String(value??'').trim();

// Match 聚水潭's single-product progress UI: exceptionStatus ends a task
// independently of isEnd. A missing result is deliberately left unresolved.
export function readProgress(data){
  const info=Array.isArray(data?.progressInfo)?data.progressInfo:[];
  if(!info.length)return {state:'missing',message:'聚水潭未返回任务进度记录'};
  const last=info.at(-1)||{};
  if(last.exceptionStatus || (last.isEnd && last.errorMsg)){
    const reason=text(last.errorMsg).replace(/<[^>]*>/g,'').replace(/&nbsp;/gi,' ');
    return {state:'failed',message:'上架失败：'+(reason||'聚水潭未提供失败原因').slice(0,200)};
  }
  if(last.isEnd){
    const result=last.successInfo||{};
    if(result.productId || result.link)return {state:'success',result:{productId:text(result.productId),link:text(result.link)}};
    return {state:'unresolved',message:'已结束，商品结果待确认'};
  }
  return {state:'pending',message:text(last.picMsg).slice(0,100)};
}
