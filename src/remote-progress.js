const messages={
  checking:'正在检查聚水潭安全验证',
  automatic:'正在自动验证',
  waiting:'等待聚水潭安全验证',
  cooldown:'聚水潭限频，等待后自动继续',
  resolved:'验证完成，继续处理'
};

export function verificationProgress(previous,state){
  const current=messages[state];
  if(!current)return null;
  return {...previous,phase:previous?.phase||'check',current};
}
