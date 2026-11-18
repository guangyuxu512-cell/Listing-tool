"""Selectors for the 聚水潭 page's own verification component."""
import json

MASK = '#aliyunCaptcha-mask'
BACKGROUND = '#aliyunCaptcha-img'
PIECE = '#aliyunCaptcha-puzzle'
HANDLE = '#aliyunCaptcha-sliding-slider'
TRACK = '#aliyunCaptcha-sliding-body'

GEOMETRY = r'''(() => {
  if (!['https://gyl.scm121.com','https://account.scm121.com','https://gyl.ttdahuo.com','https://pinpai-jteyamg1.scm121.com','https://innerorder.scm121.com'].includes(location.origin)) return null;
  const mask=document.querySelector(__MASK__);
  const bg=document.querySelector(__BACKGROUND__);
  const piece=document.querySelector(__PIECE__);
  const handle=document.querySelector(__HANDLE__);
  const track=document.querySelector(__TRACK__);
  const visible=e=>{if(!e)return false;const r=e.getBoundingClientRect(),s=getComputedStyle(e);
    return r.width>1&&r.height>1&&s.display!=='none'&&s.visibility!=='hidden'&&Number(s.opacity||1)!==0;};
  if(!visible(mask)||!visible(bg)||!visible(piece)||!visible(handle)||!visible(track)||!bg.complete||!piece.complete||
     !bg.naturalWidth||!piece.naturalWidth)return null;
  const a=bg.getBoundingClientRect(),b=piece.getBoundingClientRect(),h=handle.getBoundingClientRect(),t=track.getBoundingClientRect();
  const x=h.x+h.width/2,y=h.y+h.height/2,hit=document.elementFromPoint(x,y);
  if(!hit||!(handle.contains(hit)||hit.contains(handle)))return null;
  return {origin:location.origin,background:bg.currentSrc,piece:piece.currentSrc,dpr:devicePixelRatio,
    viewport:{width:innerWidth,height:innerHeight},handle:{x,y,width:h.width},track:{x:t.x,width:t.width},
    geometry:{bgWidth:a.width,bgHeight:a.height,pieceWidth:b.width,pieceHeight:b.height,
      pieceTopWithinBg:b.top-a.top,pieceLeftWithinBg:b.left-a.left}};
})()'''
for _name in ('MASK','BACKGROUND','PIECE','HANDLE','TRACK'):
    GEOMETRY=GEOMETRY.replace('__'+_name+'__',json.dumps(globals()[_name]))

PIECE_POSITION = r'''(() => {
  const bg=document.querySelector(__BACKGROUND__),piece=document.querySelector(__PIECE__);
  if(!bg||!piece)return null;
  const a=bg.getBoundingClientRect(),b=piece.getBoundingClientRect();
  return {left:b.left-a.left, cssLeft:parseFloat(piece.style.left)||0};
})()'''
for _name in ('BACKGROUND','PIECE'):
    PIECE_POSITION=PIECE_POSITION.replace('__'+_name+'__',json.dumps(globals()[_name]))
