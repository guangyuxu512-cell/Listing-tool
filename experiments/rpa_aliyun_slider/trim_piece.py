"""Remove transparent canvas margins while preserving displayed coordinates."""
import io
import math

from PIL import Image


def trim_piece(piece_bytes, geometry):
    if not isinstance(piece_bytes,bytes) or not 100<=len(piece_bytes)<=2_000_000 or not isinstance(geometry,dict):
        raise ValueError('验证图片无效')
    for key in ('pieceWidth','pieceHeight','pieceTopWithinBg','pieceLeftWithinBg'):
        value=geometry.get(key)
        if not isinstance(value,(int,float)) or not math.isfinite(value):
            raise ValueError('验证位置无效')
    if geometry['pieceWidth']<=0 or geometry['pieceHeight']<=0:
        raise ValueError('验证尺寸无效')
    with Image.open(io.BytesIO(piece_bytes)) as image:
        if not 1<=image.width<=500 or not 1<=image.height<=1200:
            raise ValueError('验证图片尺寸无效')
        rgba=image.convert('RGBA')
        bounds=rgba.getchannel('A').getbbox()
        if not bounds:
            raise ValueError('验证图片为空')
        left,top,right,bottom=bounds
        scale_x=geometry['pieceWidth']/image.width
        scale_y=geometry['pieceHeight']/image.height
        adjusted=dict(geometry)
        adjusted['pieceLeftWithinBg']+=left*scale_x
        adjusted['pieceTopWithinBg']+=top*scale_y
        adjusted['pieceWidth']=(right-left)*scale_x
        adjusted['pieceHeight']=(bottom-top)*scale_y
        output=io.BytesIO()
        rgba.crop(bounds).save(output,format='PNG')
        return output.getvalue(),adjusted
