import base64
import io
import json
import sys
import types
from pathlib import Path
sys.path.insert(0, r'D:\店群自动化软件\worker')
import rpa
pkg=types.ModuleType('rpa.jushuitan')
pkg.__path__=[str(Path(__file__).resolve().parent)]
sys.modules['rpa.jushuitan']=pkg
from rpa.core.drission_connection import _SafeDriver
from rpa.douyin.slider_automation import _call,_value
from rpa.douyin.slider_images import estimate_drag
from rpa.jushuitan.elements import GEOMETRY
from rpa.jushuitan.slider import _image
from rpa.jushuitan.trim_piece import trim_piece
from rpa.jushuitan.shape_match import estimate_aliyun_drag
from PIL import Image
driver=_SafeDriver('49CC4063016920AE1F94E5404AAF92C5','page','127.0.0.1:36353')
try:
    driver.start()
    _call(driver,'Page.enable')
    g=_value(driver,GEOMETRY)
    if not g: raise RuntimeError('未找到可用验证框')
    frame=_call(driver,'Page.getResourceTree')['frameTree']['frame']['id']
    bg=_image(driver,frame,g['background'])
    raw=_image(driver,frame,g['piece'])
    back_image=Image.open(io.BytesIO(bg)).convert('RGBA')
    piece_image=Image.open(io.BytesIO(raw)).convert('RGBA')
    canvas=Image.new('RGBA',(max(back_image.width,piece_image.width),back_image.height+piece_image.height),(245,245,245,255))
    canvas.alpha_composite(back_image,(0,0));canvas.alpha_composite(piece_image,(0,back_image.height))
    canvas.convert('RGB').save(str(Path(__file__).resolve().parent / 'local-challenge-preview.png'))
    out={'geometry':g['geometry'],'backgroundSize':Image.open(io.BytesIO(bg)).size,'pieceSize':Image.open(io.BytesIO(raw)).size}
    try:
        piece,geometry=trim_piece(raw,g['geometry'])
        out['trimmedGeometry']=geometry
        for name,fn in [('template',estimate_drag),('shape',estimate_aliyun_drag)]:
            try: out[name]={'distance':fn(bg,piece,geometry)}
            except Exception as e: out[name]={'error':str(e)}
        from rpa.jushuitan import diagnose_shape
        sys.stdin=io.StringIO(json.dumps({'background':base64.b64encode(bg).decode(),'piece':base64.b64encode(raw).decode(),'geometry':g['geometry']}))
        sys.stdout=buf=io.StringIO()
        diagnose_shape.main()
        sys.stdout=sys.__stdout__
        out['candidates']=json.loads(buf.getvalue())
    except Exception as e:
        out['trimError']=str(e)
    print(json.dumps(out,ensure_ascii=False))
finally:
    driver.stop()
