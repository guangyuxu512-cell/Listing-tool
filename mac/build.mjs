import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {buildSync} from 'esbuild';

const dir=path.dirname(fileURLToPath(import.meta.url));
const project=path.dirname(dir);
const out=process.env.LISTING_MAC_OUT;
if(!out||!path.isAbsolute(out)||path.basename(out)!=='app')throw new Error('LISTING_MAC_OUT 须为隔离构建目录下的 app 绝对路径');
if(process.platform==='win32'&&!process.env.CI&&!/^D:\\DevTest\\Listing-tool\\[^\\]+\\out\\app$/i.test(out))throw new Error('请在 D 盘构建');
fs.mkdirSync(out,{recursive:true});
const common={bundle:true,target:'node24',platform:'node',format:'cjs',external:['electron','bufferutil','utf-8-validate'],
  absWorkingDir:project,legalComments:'eof',minifyWhitespace:true,charset:'utf8'};
const server=buildSync({...common,metafile:true,entryPoints:['mac/main.mjs'],outfile:path.join(out,'main.cjs')});
const contents=fs.readFileSync(path.join(out,'main.cjs'),'utf8');
for(const bad of ['singleShelvesDouDian','upsertPlatformData','/imageToOss','/imageResize','/worker/claim',
  'watchdog-activity.json','remote-agent.js','jst-slider.exe','publisher-engine.exe','listing-api/v1/'])
  if(contents.includes(bad))throw new Error('Mac 包包含非预检入口 '+bad);
const client=buildSync({...common,metafile:true,entryPoints:['mac/renderer.mjs'],outfile:path.join(out,'renderer.js'),platform:'browser',target:'chrome130',format:'iife'});
const notices=new Map();
for(const bundle of [server,client])for(const file of Object.keys(bundle.metafile.inputs)){
  if(!file.includes('node_modules/'))continue;
  let folder=path.dirname(path.resolve(project,file));
  while(folder!==path.dirname(folder)){
    const copyright=fs.readdirSync(folder).find(f=>/^licen[cs]e(\..*)?$/i.test(f));
    if(copyright){
      notices.set(path.basename(folder),fs.readFileSync(path.join(folder,copyright),'utf8'));
      break;
    }
    folder=path.dirname(folder);
  }
}
fs.writeFileSync(path.join(out,'..','dependencies.txt'),Array.from(notices,([pkg,license])=>pkg+'\n'+license).sort().join('\n\n'));
for(const name of ['package.json','preload.cjs','index.html','app.css'])fs.copyFileSync(path.join(dir,name),path.join(out,name));
if(process.argv.includes('--qa')){
  const qa=path.join(out,'..','qa');
  fs.mkdirSync(qa,{recursive:true});
  buildSync({...common,entryPoints:['mac/qa/accept.mjs'],outfile:path.join(qa,'accept.cjs')});
  fs.writeFileSync(path.join(qa,'package.json'),JSON.stringify({name:'siyu-listing-mac-test',main:'accept.cjs'}));
}
console.log('Mac bundle',JSON.parse(fs.readFileSync(path.join(out,'package.json'))).version);
