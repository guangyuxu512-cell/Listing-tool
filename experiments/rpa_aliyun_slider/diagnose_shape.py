"""Report candidate confidence from in-memory images for adapter development."""
import base64
import io
import json
import sys

import numpy as np
from PIL import Image
from rpa.jushuitan.trim_piece import trim_piece


def erode(mask):
    result=np.zeros_like(mask)
    result[1:-1,1:-1]=(mask[1:-1,1:-1]&mask[:-2,1:-1]&mask[2:,1:-1]&mask[1:-1,:-2]&mask[1:-1,2:])
    return result


def dilate(mask):
    result=mask.copy()
    result[1:-1,1:-1]|=mask[:-2,1:-1]|mask[2:,1:-1]|mask[1:-1,:-2]|mask[1:-1,2:]
    return result


def main():
    data=json.load(sys.stdin)
    bg=base64.b64decode(data['background'],validate=True)
    raw=base64.b64decode(data['piece'],validate=True)
    piece,g=trim_piece(raw,data['geometry'])
    back=np.asarray(Image.open(io.BytesIO(bg)).convert('L'),dtype=np.float32)
    rgba=np.asarray(Image.open(io.BytesIO(piece)).convert('RGBA'),dtype=np.uint8)
    mask=rgba[:,:,3]>220
    h,w=mask.shape
    inner=mask.copy()
    for _ in range(4): inner=erode(inner)
    pad=4
    padded=np.pad(mask,pad)
    outer=padded.copy()
    for _ in range(3): outer=dilate(outer)
    outer &= ~padded
    inner=np.pad(inner,pad)
    boundary=np.pad(mask & ~erode(erode(mask)),pad)
    gradient_x=np.abs(np.diff(back,axis=1,prepend=back[:,:1]))
    gradient_y=np.abs(np.diff(back,axis=0,prepend=back[:1,:]))
    gradient=gradient_x+gradient_y
    target_y=round(g['pieceTopWithinBg']*back.shape[0]/g['bgHeight'])
    candidates=[]
    for y in range(max(pad,target_y-3),min(back.shape[0]-h-pad,target_y+3)+1):
        for x in range(pad,back.shape[1]-w-pad+1):
            patch=back[y-pad:y+h+pad,x-pad:x+w+pad]
            edge=gradient[y-pad:y+h+pad,x-pad:x+w+pad]
            contrast=float(patch[outer].mean()-patch[inner].mean())
            contour=float(edge[boundary].mean()-edge[outer].mean())
            candidates.append({'x':x,'y':y,'contrast':contrast,'contour':contour})
    out={}
    for key in ('contrast','contour'):
        ordered=sorted(candidates,key=lambda x:x[key],reverse=True)
        chosen=[]
        for item in ordered:
            if all(abs(item['x']-old['x'])>=12 for old in chosen):chosen.append(item)
            if len(chosen)>=3:break
        out[key]=[{'x':v['x'],'score':round(v[key],3)} for v in chosen]
    print(json.dumps(out),flush=True)


if __name__=='__main__':
    main()
