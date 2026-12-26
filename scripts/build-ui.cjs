const fs=require('node:fs');
const path=require('node:path');

// The same HTML, components, icons, fonts and styles ship on both platforms.
module.exports=async function buildUi({project,deps,depsRoot,dist,version,preflightOnly=false}){
  const esbuild=deps('esbuild');
  const excluded=preflightOnly?'publishing.js':'preflight.js';
  fs.cpSync(path.join(project,'ui'),path.join(dist,'ui'),{recursive:true,filter:src=>path.basename(src)!==excluded});
  // Compile the supplied design locally; the shipped app must not load a CDN.
  const postcss=deps('postcss'),tailwind=deps('tailwindcss');
  const design=require(path.join(project,'ui','theme.config.cjs'));
  const tokens=require(path.join(project,'ui','theme-tokens.cjs'));
  design.content=design.content.map(file=>path.resolve(project,file));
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
  if(!/^\d+\.\d+\.\d+$/.test(version))throw new Error('版本号无效');
  fs.writeFileSync(index,fs.readFileSync(index,'utf8')
    .replace(`<script src="${excluded}" defer></script>`,'').replace('__APP_VERSION__',version));
}
