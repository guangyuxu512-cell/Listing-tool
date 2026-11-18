"""Report contour-band confidence from in-memory verification images."""
import base64
import io
import json
import sys

import numpy as np
from PIL import Image
from rpa.jushuitan.trim_piece import trim_piece


def _erode(mask):
    out=np.zeros_like(mask)
    out[1:-1,1:-1]=(mask[1:-1,1:-1]&mask[:-2,1:-1]&mask[2:,1:-1]&mask[1:-1,:-2]&mask[1:-1,2:])
    return out


def _dilate(mask):
    out=mask.copy()
    out[1:-1,1:-1]|=mask[:-2,1:-1]|mask[2:,1:-1]|mask[1:-1,:-2]|mask[1:-1,2:]
    return out


def main():
    data=json.load(sys.stdin)
    bg=base64.b64decode(data['background'],validate=True)
    piece=base64.b64decode(data['piece'],validate=True)
    piece,g=trim_piece(piece,data['geometry'])
    back=np.asarray(Image.open(io.BytesIO(bg)).convert('L'),dtype=np.float32)
    mask=np.asarray(Image.open(io.BytesIO(piece)).convert('RGBA'),dtype=np.uint8)[:,:,3]>220
    h,w=mask.shape;pad=5;p=np.pad(mask,pad);outer=p.copy()
    for _ in range(5):outer=_dilate(outer)
    mid=p.copy()
    for _ in range(2):mid=_dilate(mid)
    outer &= ~mid;inner=p.copy()
    for _ in range(4):inner=_erode(inner)
    edge_in=p.copy()
    for _ in range(2):edge_in=_erode(edge_in)
    band=mid & ~edge_in
    gx=np.abs(np.diff(back,axis=1,prepend=back[:,:1]));gy=np.abs(np.diff(back,axis=0,prepend=back[:1,:]));gradient=gx+gy
    expected_y=round(g['pieceTopWithinBg']*back.shape[0]/g['bgHeight']);scores=[]
    for y in range(max(pad,expected_y-3),min(back.shape[0]-h-pad,expected_y+3)+1):
        for x in range(pad,back.shape[1]-w-pad+1):
            patch=gradient[y-pad:y+h+pad,x-pad:x+w+pad]
            scores.append((float(patch[band].mean()-(patch[outer].mean()+patch[inner].mean())/2),x,y))
    scores.sort(reverse=True);best=scores[0];alt=next((v for v in scores if abs(v[1]-best[1])>=12),None)
    print(json.dumps({'best':{'score':round(best[0],3),'x':best[1],'y':best[2]},
        'alternative':{'score':round(alt[0],3),'x':alt[1],'y':alt[2]} if alt else None}),flush=True)


if __name__=='__main__':main()
