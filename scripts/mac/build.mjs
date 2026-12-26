import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import buildUi from '../build-ui.cjs';
import {buildSync} from 'esbuild';

const dir=path.dirname(fileURLToPath(import.meta.url));
const project=path.resolve(dir,'../..');
const deps=createRequire(path.join(project,'package.json'));
const out=process.env.LISTING_MAC_OUT;
if(!out||!path.isAbsolute(out)||path.basename(out)!=='app')throw new Error('LISTING_MAC_OUT 须为隔离构建目录下的 app 绝对路径');
if(process.platform==='win32'&&!process.env.CI&&!/^D:\\DevTest\\Listing-tool\\[^\\]+\\out\\app$/i.test(out))throw new Error('请在 D 盘构建');
fs.mkdirSync(out,{recursive:true});
const common={bundle:true,target:'node24',platform:'node',format:'cjs',external:['electron','bufferutil','utf-8-validate'],
  absWorkingDir:project,legalComments:'eof',minifyWhitespace:true,charset:'utf8'};
const server=buildSync({...common,metafile:true,entryPoints:['src/mac/main.mjs'],outfile:path.join(out,'main.cjs')});
const contents=fs.readFileSync(path.join(out,'main.cjs'),'utf8');
for(const bad of ['singleShelvesDouDian','upsertPlatformData','/imageToOss','/imageResize','/worker/claim',
  'watchdog-activity.json','remote-agent.js','jst-slider.exe','publisher-engine.exe','listing-api/v1/'])
  if(contents.includes(bad))throw new Error('Mac 包包含非预检入口 '+bad);
const {version}=JSON.parse(fs.readFileSync(path.join(dir,'package.json'),'utf8'));
await buildUi({project,deps,depsRoot:project,dist:out,version,preflightOnly:true});
const notices=new Map();
for(const name of ['lucide','@fontsource/inter','@fontsource/noto-sans-sc']){
  notices.set(name,fs.readFileSync(path.join(project,'node_modules',name,'LICENSE'),'utf8'));
}
for(const file of Object.keys(server.metafile.inputs)){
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
fs.copyFileSync(path.join(dir,'package.json'),path.join(out,'package.json'));
fs.copyFileSync(path.join(project,'src/mac/preload.cjs'),path.join(out,'preload.cjs'));
if(process.argv.includes('--qa')){
  const qa=path.join(out,'..','qa');
  fs.mkdirSync(qa,{recursive:true});
  buildSync({...common,entryPoints:['tests/mac/accept.mjs'],outfile:path.join(qa,'accept.cjs')});
  fs.writeFileSync(path.join(qa,'package.json'),JSON.stringify({name:'siyu-listing-mac-test',main:'accept.cjs'}));
}
console.log('Mac bundle',JSON.parse(fs.readFileSync(path.join(out,'package.json'))).version);
