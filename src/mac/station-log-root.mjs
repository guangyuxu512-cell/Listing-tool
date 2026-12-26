import {readdirSync,readFileSync,realpathSync} from 'node:fs';
import {join} from 'node:path';

// Look only at the public device route. The station owns authentication and forwarding.
export function stationLogRoot(appData,provided){
  const home=join(appData,'店群工作站','data','workstation');
  try{
    const roots=[];
    for(const entry of readdirSync(home,{withFileTypes:true})){
      if(!entry.isDirectory()||!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(entry.name))continue;
      const root=join(home,entry.name);
      const file=join(root,'execution-v1','route.json');
      try{
        if(realpathSync.native(file)!==file)continue;
        const route=JSON.parse(readFileSync(file,'utf8'));
        if(route.version===1&&route.deviceId===entry.name)roots.push(root);
      }catch{ /* No active route here. Missing telemetry never prevents startup. */ }
    }
    if(roots.length===1&&(!provided||provided===roots[0]))return roots[0];
  }catch{ /* This Mac can also run without a paired station. */ }
  return null;
}
