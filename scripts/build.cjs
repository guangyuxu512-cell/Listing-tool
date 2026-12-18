const fs = require('node:fs');
const path = require('node:path');
const {createRequire} = require('node:module');
const project = path.resolve(__dirname,'..');
const depsRoot = process.env.JST_DEPS_ROOT || project;
if(!fs.existsSync(path.join(depsRoot,'node_modules','esbuild')))
  throw new Error('缺少构建依赖，请在项目目录执行 npm ci');
const deps = createRequire(path.join(depsRoot,'package.json'));
const esbuild = deps('esbuild');
const dist = process.env.LISTING_DIST_ROOT ? path.resolve(process.env.LISTING_DIST_ROOT) : path.join(project,'dist');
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
// Compile the supplied design locally; the shipped app must not load a CDN.
const postcss=deps('postcss'),tailwind=deps('tailwindcss');
const design=require(path.join(project,'ui','theme.config.cjs'));
const tokens=require(path.join(project,'ui','theme-tokens.cjs'));
design.content=design.content.map(file=>path.resolve(project,file));
async function finishBuild(){
const variableName=name=>name.replace(/[A-Z]/g,letter=>'-'+letter.toLowerCase());
const variables=Object.entries(tokens.colors).map(([name,value])=>`--${variableName(name)}:${value};`).join('');
fs.writeFileSync(path.join(dist,'ui','tokens.css'),`:root{${variables}--font-family:${tokens.fontFamily.join(',')};}`);
let css=(await postcss([tailwind(design)]).process('@tailwind base; @tailwind components; @tailwind utilities;', {from:undefined})).css;
for(let percent=0;percent<=100;percent++)css+=`\n.progress-${percent}{width:${percent}%}`;
fs.writeFileSync(path.join(dist,'ui','design.css'),css);
esbuild.buildSync({entryPoints:[path.join(project,'ui','icons-entry.js')],bundle:true,platform:'browser',format:'iife',
  nodePaths:[path.join(depsRoot,'node_modules')],outfile:path.join(dist,'ui','icons.js'),logLevel:'info'});
const fontDirectory=path.join(dist,'ui','fonts');fs.mkdirSync(fontDirectory,{recursive:true});
let fonts='';
for(const [family,packageName,subset] of [['Inter','@fontsource/inter','latin'],['Noto Sans SC','@fontsource/noto-sans-sc','chinese-simplified']]){
  const packageRoot=path.dirname(deps.resolve(`${packageName}/400.css`));
  for(const weight of [400,500,600,700]){
    const filename=`${packageName.split('/')[1]}-${subset}-${weight}-normal.woff2`;
    fs.copyFileSync(path.join(packageRoot,'files',filename),path.join(fontDirectory,filename));
    fonts+=`@font-face{font-family:'${family}';font-style:normal;font-weight:${weight};font-display:swap;src:url('./fonts/${filename}') format('woff2')}\n`;
  }
}
fs.writeFileSync(path.join(dist,'ui','fonts.css'),fonts);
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
}
finishBuild().catch(error=>{console.error(error);process.exitCode=1;});
