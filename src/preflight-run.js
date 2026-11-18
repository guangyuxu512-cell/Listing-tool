// Limit read-only checks while keeping the original random publishing order.
export async function inspectProducts(ids,inspect,{cancelled=()=>false,onResult=()=>{},concurrency=3}={}){
  const reports=new Array(ids.length);
  let next=0,completed=0,failure=null;
  async function worker(){
    while(!cancelled() && !failure){
      const index=next++;
      if(index>=ids.length)return;
      let report;
      try {report=await inspect(ids[index],index);}
      catch(error){failure ||= error;return;}
      if(cancelled())return;
      reports[index]=report;
      onResult(report,++completed);
    }
  }
  await Promise.all(Array.from({length:Math.min(concurrency,ids.length)},()=>worker()));
  if(failure)throw failure;
  if(cancelled())throw new Error('已停止');
  return reports;
}
