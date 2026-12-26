const tokens=require('./theme-tokens.cjs');
module.exports = {
  content:['./ui/index.html','./ui/components.js','./ui/app.js','./ui/preflight.js','./ui/result-drawer.js','./ui/publishing.js'],
  theme:{extend:{
    fontFamily:{sans:tokens.fontFamily},boxShadow:tokens.shadows,
    spacing:{13:tokens.spacing.titleBar},
    colors:{brand:{DEFAULT:tokens.colors.brand,hover:tokens.colors.brandHover,active:tokens.colors.brandActive},
      'app-surface':tokens.colors.appSurface,'shell-edge':tokens.colors.shellEdge,'shell-middle':tokens.colors.shellMiddle},
    keyframes:{shimmer:{'0%':{transform:'translateX(-100%)'},'100%':{transform:'translateX(100%)'}}},
    animation:{shimmer:'shimmer 2s infinite linear'}
  }}
};
