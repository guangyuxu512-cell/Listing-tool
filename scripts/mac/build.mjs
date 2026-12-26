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
  absWorkingDir:project,preserveSymlinks:true,legalComments:'eof',minifyWhitespace:true,charset:'utf8'};
const server=buildSync({...common,metafile:true,entryPoints:['src/mac/main.mjs'],outfile:path.join(out,'main.cjs')});
for(const module of ['main','workspace','local-store-tasks','cloud','login-recovery','listing-inspector']){
  if(!Object.hasOwn(server.metafile.inputs,'src/'+module+'.js'))throw new Error('缺少共用模块 '+module);
}
buildSync({...common,entryPoints:['src/publisher-child.js'],outfile:path.join(out,'publisher-child.cjs')});
fs.mkdirSync(path.join(out,'engine'),{recursive:true});
fs.copyFileSync(path.join(project,'engine/shelves_target.json'),path.join(out,'engine/shelves_target.json'));
const {version}=JSON.parse(fs.readFileSync(path.join(dir,'package.json'),'utf8'));
await buildUi({project,deps,depsRoot:project,dist:out,version});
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
fs.copyFileSync(path.join(project,'src/preload.cjs'),path.join(out,'preload.cjs'));
if(process.argv.includes('--qa')){
  const qa=path.join(out,'..','qa');
  fs.mkdirSync(qa,{recursive:true});
  buildSync({...common,entryPoints:['tests/mac/accept.mjs'],outfile:path.join(qa,'accept.cjs')});
  buildSync({...common,format:'esm',entryPoints:['tests/production-worker-50.test.js'],outfile:path.join(qa,'workers.mjs'),
    banner:{js:"import {createRequire as testRequire} from 'node:module'; const require=testRequire(import.meta.url);"}});
  fs.mkdirSync(path.join(qa,'fixtures'),{recursive:true});
  fs.copyFileSync(path.join(project,'tests/fixtures/production-worker-cloud-mock.cjs'),path.join(qa,'fixtures/production-worker-cloud-mock.cjs'));
  fs.writeFileSync(path.join(qa,'package.json'),JSON.stringify({name:'siyu-listing-mac-test',main:'accept.cjs'}));
}
console.log('Mac bundle',JSON.parse(fs.readFileSync(path.join(out,'package.json'))).version);
