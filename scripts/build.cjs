const fs = require('node:fs');
const path = require('node:path');
const {createRequire} = require('node:module');
const project = path.resolve(__dirname,'..');
const depsRoot = process.env.JST_DEPS_ROOT || project;
if(!fs.existsSync(path.join(depsRoot,'node_modules','esbuild')))
  throw new Error('缺少构建依赖，请在项目目录执行 npm ci');
const deps = createRequire(path.join(depsRoot,'package.json'));
const esbuild = deps('esbuild');
const dist = path.join(project,'dist');
fs.mkdirSync(dist,{recursive:true});
esbuild.buildSync({entryPoints:[path.join(project,'src/main.js')],bundle:true,platform:'node',format:'cjs',
  target:'node20',nodePaths:[path.join(depsRoot,'node_modules')],external:['electron','bufferutil','utf-8-validate'],
  outfile:path.join(dist,'main.cjs'),logLevel:'info'});
esbuild.buildSync({entryPoints:[path.join(project,'src/publisher-child.js')],bundle:true,platform:'node',format:'cjs',
  target:'node20',nodePaths:[path.join(depsRoot,'node_modules')],external:['electron','bufferutil','utf-8-validate'],
  outfile:path.join(dist,'publisher-child.cjs'),logLevel:'info'});
esbuild.buildSync({entryPoints:[path.join(project,'scripts/resume-legacy-job.js')],bundle:true,platform:'node',format:'cjs',
  target:'node20',nodePaths:[path.join(depsRoot,'node_modules')],
  outfile:path.join(dist,'maintenance','resume-legacy-job.cjs'),logLevel:'info'});
fs.copyFileSync(path.join(project,'src/preload.cjs'),path.join(dist,'preload.cjs'));
fs.cpSync(path.join(project,'ui'),path.join(dist,'ui'),{recursive:true});
const index=path.join(dist,'ui','index.html');
const version=JSON.parse(fs.readFileSync(path.join(project,'package.json'),'utf8')).version;
if(!/^\d+\.\d+\.\d+$/.test(version))throw new Error('版本号无效');
fs.writeFileSync(index,fs.readFileSync(index,'utf8').replace('__APP_VERSION__',version));
const engine=path.join(dist,'engine');fs.mkdirSync(engine,{recursive:true});
fs.copyFileSync(path.join(project,'engine/shelves_target.json'),path.join(engine,'shelves_target.json'));
const binary=path.join(project,'runtime/publisher-engine.exe');
if(!fs.existsSync(binary))throw new Error('上架转换组件不存在，请准备对应版本的 publisher-engine.exe');
fs.copyFileSync(binary,path.join(engine,'publisher-engine.exe'));
const slider=path.join(project,'runtime/jst-slider.exe');
if(!fs.existsSync(slider))throw new Error('自动验证组件不存在，请先构建 jst-slider.exe');
fs.copyFileSync(slider,path.join(engine,'jst-slider.exe'));
