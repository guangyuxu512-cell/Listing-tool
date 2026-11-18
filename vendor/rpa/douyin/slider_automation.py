"""One bounded attempt against the challenge belonging to one shop page."""

import base64
import json
import math
import random
import time
from urllib.parse import urlparse

from rpa.core.errors import Stopped
from rpa.core.drission_connection import _SafeDriver, _read_json

_FRAME_PATH = '/verifycenter/captcha/v2'
_FRAME_SELECTOR = 'iframe[src*="/verifycenter/captcha/v2"]'

_GEOMETRY = r"""(() => {
  const a=document.querySelector('#captcha_verify_image');
  const b=document.querySelector('#captcha-verify_img_slide');
  const h=document.querySelector('.captcha-slider-btn');
  if (!a || !b || !h || !a.complete || !b.complete || !a.naturalWidth || !b.naturalWidth) return null;
  const A=a.getBoundingClientRect(), B=b.getBoundingClientRect(), H=h.getBoundingClientRect();
  return {bg:a.currentSrc, piece:b.currentSrc, viewportW:innerWidth, viewportH:innerHeight,
    geometry:{bgWidth:A.width,bgHeight:A.height,pieceWidth:B.width,pieceHeight:B.height,
      pieceTopWithinBg:B.top-A.top,pieceLeftWithinBg:B.left-A.left},
    handle:{x:H.x,y:H.y,width:H.width,height:H.height}};
})()"""


def _check(cancelled, deadline):
    if cancelled():
        raise Stopped()
    if time.monotonic() >= deadline:
        raise TimeoutError('验证操作超时')


def _pause(seconds, cancelled, deadline):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        _check(cancelled, deadline)
        time.sleep(min(0.025, max(0, end - time.monotonic())))


def _call(driver, method, **params):
    result = driver.call_method(method, _timeout=2, **params)
    if not isinstance(result, dict) or 'error' in result:
        raise ValueError('浏览器页面不可用')
    return result


def _value(driver, expression):
    result = _call(driver, 'Runtime.evaluate', expression=expression, returnByValue=True)
    if result.get('exceptionDetails'):
        raise ValueError('验证页面不可用')
    return result.get('result', {}).get('value')


def _local_port(page):
    address = urlparse('http://' + str(page.tab.page.address))
    if address.hostname not in ('127.0.0.1', 'localhost') or not address.port or address.username or address.password:
        raise ValueError('无效的浏览器连接')
    return address.port


def _frame_driver(page, index):
    parent = page.tab
    root = parent.run_cdp('DOM.getDocument', _timeout=2)['root']['nodeId']
    nodes = parent.run_cdp('DOM.querySelectorAll', nodeId=root, selector=_FRAME_SELECTOR, _timeout=2)['nodeIds']
    node = nodes[index] if isinstance(index, int) and 0 <= index < len(nodes) else None
    if not node:
        raise ValueError('未找到验证页面')
    frame_id = parent.run_cdp('DOM.describeNode', nodeId=node, _timeout=2)['node'].get('frameId')
    port = _local_port(page)
    targets = _read_json(port, '/json/list')
    target = next((item for item in targets if item.get('id') == frame_id and item.get('type') == 'iframe'), None)
    if not target:
        raise ValueError('验证页面不可用')
    url = urlparse(target.get('url', ''))
    ws = urlparse(target.get('webSocketDebuggerUrl', ''))
    if (url.scheme != 'https' or url.hostname != 'rmc.bytedance.com' or not url.path.startswith(_FRAME_PATH) or
            ws.scheme != 'ws' or ws.hostname not in ('127.0.0.1', 'localhost') or ws.port != port or
            ws.path != '/devtools/page/' + frame_id or ws.query or ws.fragment):
        raise ValueError('验证页面不受支持')
    driver = _SafeDriver(frame_id, 'page', f'127.0.0.1:{port}')
    driver.start()
    return driver


def _resource(driver, frame_id, url):
    if not isinstance(url, str) or len(url) > 8192:
        raise ValueError('图片资源不可用')
    raw = _call(driver, 'Page.getResourceContent', frameId=frame_id, url=url)
    content = raw.get('content')
    if not isinstance(content, str) or len(content) > 2_700_000:
        raise ValueError('图片资源不可用')
    image = base64.b64decode(content, validate=True) if raw.get('base64Encoded') else content.encode('utf-8')
    if not 100 <= len(image) <= 2_000_000:
        raise ValueError('图片资源不可用')
    return image


def _parent_geometry(page):
    return page.evaluate("""() => {
      const all=[...document.querySelectorAll('iframe[src*=\"/verifycenter/captcha/v2\"]')];
      const found=all.filter(x => x.getClientRects().length);
      if(found.length!==1) return null;
      const r=found[0].getBoundingClientRect();
      return {index:all.indexOf(found[0]),outer:{x:r.x,y:r.y,width:r.width,height:r.height},viewportW:innerWidth,viewportH:innerHeight,dpr:devicePixelRatio};
    }""")


def _drag(page, start, curve, cancelled, deadline):
    tab = page.tab
    x, y = start
    down = False
    try:
        _check(cancelled, deadline)
        tab.run_cdp('Input.dispatchMouseEvent', type='mouseMoved', x=x, y=y, button='none', buttons=0, _timeout=2)
        _pause(0.15, cancelled, deadline)
        tab.run_cdp('Input.dispatchMouseEvent', type='mousePressed', x=x, y=y, button='left', buttons=1, clickCount=1, _timeout=2)
        down = True
        _pause(random.uniform(.06, .12), cancelled, deadline)
        origin = time.monotonic()
        for dx, dy, elapsed_ms in curve[1:]:
            _pause(max(0, origin + elapsed_ms / 1000 - time.monotonic()), cancelled, deadline)
            _check(cancelled, deadline)
            x, y = start[0] + dx, start[1] + dy
            tab.run_cdp('Input.dispatchMouseEvent', type='mouseMoved', x=x, y=y, button='left', buttons=1, _timeout=2)
        _pause(random.uniform(.08, .20), cancelled, deadline)
    finally:
        if down:
            tab.run_cdp('Input.dispatchMouseEvent', type='mouseReleased', x=x, y=y, button='left', buttons=0, clickCount=1, _timeout=2)


def try_slider(page, cancelled):
    """Try once. A false result always leaves the caller to request manual help."""
    driver = None
    deadline = time.monotonic() + 15
    try:
        from rpa.douyin.slider_images import estimate_drag
        from rpa.douyin.slider_trajectory import generate_trajectory, y_gain_for_dpr

        _check(cancelled, deadline)
        parent = _parent_geometry(page)
        if not parent or not isinstance(parent.get('dpr'), (int, float)) or not .5 <= parent['dpr'] <= 4:
            return False
        driver = _frame_driver(page, parent['index'])
        _call(driver, 'Page.enable')
        image = _value(driver, _GEOMETRY)
        if not image or not image.get('viewportW') or not image.get('viewportH'):
            return False
        outer = parent['outer']
        scale_x = outer['width'] / image['viewportW']
        scale_y = outer['height'] / image['viewportH']
        if not .2 <= scale_x <= 5 or not .2 <= scale_y <= 5:
            return False
        tree = _call(driver, 'Page.getResourceTree')
        frame_id = tree['frameTree']['frame']['id']
        background = _resource(driver, frame_id, image['bg'])
        piece = _resource(driver, frame_id, image['piece'])
        _check(cancelled, deadline)
        distance = estimate_drag(background, piece, image['geometry']) * scale_x
        points = generate_trajectory(distance, max_points=10000, probe_dx=0, y_gain=y_gain_for_dpr(parent['dpr']))
        curve = [(0.0, 0.0, 0.0)] + points
        if (not 4 <= len(curve) <= 250 or any(len(point) != 3 or not all(math.isfinite(v) for v in point) for point in curve) or
                any(curve[i][2] < curve[i - 1][2] for i in range(1, len(curve))) or
                abs(curve[-1][0] - distance) > .02 or curve[-1][2] > 5000):
            return False
        handle = image['handle']
        start = (outer['x'] + (handle['x'] + handle['width'] * random.uniform(.3, .7)) * scale_x,
                 outer['y'] + (handle['y'] + handle['height'] * random.uniform(.35, .65)) * scale_y)
        if not all(math.isfinite(v) for v in start) or not 0 <= start[0] < parent['viewportW'] or not 0 <= start[1] < parent['viewportH']:
            return False
        frame_hit = page.evaluate("""p => {
          const e=document.elementFromPoint(p.x,p.y);
          return e?.tagName==='IFRAME' && (e.src||'').includes('/verifycenter/captcha/v2');
        }""", {'x': start[0], 'y': start[1]})
        same = _value(driver, """(() => {
          const a=document.querySelector('#captcha_verify_image'), b=document.querySelector('#captcha-verify_img_slide');
          return !!a && !!b && a.currentSrc===%s && b.currentSrc===%s;
        })()""" % (json.dumps(image['bg']), json.dumps(image['piece'])))
        if not frame_hit or not same:
            return False
        _drag(page, start, curve, cancelled, deadline)
        return True
    except Stopped:
        raise
    except Exception:
        return False
    finally:
        if driver is not None:
            try:
                driver.stop()
            except Exception:
                pass
