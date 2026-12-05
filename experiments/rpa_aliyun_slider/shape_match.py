"""Identify the visible cutout only when its contour is unambiguous."""
import io
import math

import numpy as np
from PIL import Image


def _erode(mask):
    out=np.zeros_like(mask)
    out[1:-1,1:-1]=(mask[1:-1,1:-1]&mask[:-2,1:-1]&mask[2:,1:-1]&mask[1:-1,:-2]&mask[1:-1,2:])
    return out


def _dilate(mask):
    out=mask.copy()
    out[1:-1,1:-1]|=mask[:-2,1:-1]|mask[2:,1:-1]|mask[1:-1,:-2]|mask[1:-1,2:]
    return out


def _ambiguous(best,alternative,login=False):
    if alternative is None or best[0]<12:
        return True
    margin=best[0]-alternative[0]
    if margin>=8 and best[0]>=alternative[0]*1.5:
        return False
    # Some login images have a clear proportional lead despite a lower
    # absolute margin. Retain the stronger rule on other platform pages.
    return not (login and margin>=5 and best[0]>=alternative[0]*1.65)


def estimate_aliyun_drag(background_bytes,piece_bytes,geometry,*,login=False):
    if not all(isinstance(v,bytes) and 100<=len(v)<=2_000_000 for v in (background_bytes,piece_bytes)):
        raise ValueError('验证图片无效')
    keys=('bgWidth','bgHeight','pieceWidth','pieceHeight','pieceTopWithinBg','pieceLeftWithinBg')
    if any(not isinstance(geometry.get(k),(int,float)) or not math.isfinite(geometry[k]) for k in keys):
        raise ValueError('验证位置无效')
    if min(geometry[k] for k in keys[:4])<=0:
        raise ValueError('验证尺寸无效')
    with Image.open(io.BytesIO(background_bytes)) as image:
        if not 1<=image.width<=1200 or not 1<=image.height<=1200:raise ValueError('验证图片尺寸无效')
        back=np.asarray(image.convert('L'),dtype=np.float32)
    with Image.open(io.BytesIO(piece_bytes)) as image:
        if not 1<=image.width<=500 or not 1<=image.height<=500:raise ValueError('验证拼图尺寸无效')
        mask=np.asarray(image.convert('RGBA'),dtype=np.uint8)[:,:,3]>220
    height,width=mask.shape
    if height>=back.shape[0] or width>=back.shape[1]:raise ValueError('验证拼图尺寸无效')
    pad=5;padded=np.pad(mask,pad);outer=padded.copy()
    for _ in range(5):outer=_dilate(outer)
    middle=padded.copy()
    for _ in range(2):middle=_dilate(middle)
    outer &= ~middle
    inner=padded.copy()
    for _ in range(4):inner=_erode(inner)
    inner_edge=padded.copy()
    for _ in range(2):inner_edge=_erode(inner_edge)
    band=middle & ~inner_edge
    if band.sum()<30 or outer.sum()<30 or inner.sum()<30:raise ValueError('验证轮廓不足')
    gx=np.abs(np.diff(back,axis=1,prepend=back[:,:1]))
    gy=np.abs(np.diff(back,axis=0,prepend=back[:1,:]))
    gradient=gx+gy
    expected_y=round(geometry['pieceTopWithinBg']*back.shape[0]/geometry['bgHeight'])
    scores=[]
    for y in range(max(pad,expected_y-3),min(back.shape[0]-height-pad,expected_y+3)+1):
        for x in range(pad,back.shape[1]-width-pad+1):
            patch=gradient[y-pad:y+height+pad,x-pad:x+width+pad]
            scores.append((float(patch[band].mean()-(patch[outer].mean()+patch[inner].mean())/2),x))
    scores.sort(reverse=True)
    if not scores:raise ValueError('验证位置不足')
    best=scores[0]
    alternative=next((item for item in scores if abs(item[1]-best[1])>=12),None)
    primary_x=best[1]
    if _ambiguous(best,alternative,login):
        # Some images have a narrow light rim, so compare the inner boundary
        # against a nearby outer band before rejecting an otherwise clear gap.
        pad=4;padded=np.pad(mask,pad);outside=padded.copy()
        for _ in range(3):outside=_dilate(outside)
        outside &= ~padded
        boundary=np.pad(mask & ~_erode(_erode(mask)),pad)
        scores=[]
        for y in range(max(pad,expected_y-3),min(back.shape[0]-height-pad,expected_y+3)+1):
            for x in range(pad,back.shape[1]-width-pad+1):
                patch=gradient[y-pad:y+height+pad,x-pad:x+width+pad]
                scores.append((float(patch[boundary].mean()-patch[outside].mean()),x))
        scores.sort(reverse=True)
        if not scores:raise ValueError('验证位置不足')
        best=scores[0]
        alternative=next((item for item in scores if abs(item[1]-best[1])>=12),None)
        if _ambiguous(best,alternative,login) or (login and abs(best[1]-primary_x)>6):
            raise ValueError('验证轮廓不明确')
    scale_x=back.shape[1]/geometry['bgWidth']
    distance=best[1]/scale_x-geometry['pieceLeftWithinBg']
    if not math.isfinite(distance) or not 15<=distance<=geometry['bgWidth']-geometry['pieceWidth']+3:
        raise ValueError('验证距离无效')
    return distance
