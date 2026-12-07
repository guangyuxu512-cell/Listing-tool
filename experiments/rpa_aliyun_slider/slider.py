"""One bounded attempt using the existing RPA image and motion components."""
import base64
import hashlib
import json
import math
import os
import random
import re
import time
from pathlib import Path
from urllib.parse import urlparse

from rpa.core.errors import Stopped
from rpa.core.bezier_pointer import cubic_bezier
from rpa.douyin.slider_automation import _call, _value, _resource, _check, _pause, _drag as _original_rpa_drag
from rpa.douyin.slider_images import estimate_drag
from rpa.douyin.slider_trajectory import generate_trajectory, y_gain_for_dpr

from .elements import GEOMETRY, PIECE_POSITION
from .trim_piece import trim_piece
from .shape_match import estimate_aliyun_drag


class _PrePressChanged(Exception):
    pass


class _Tab:
    def __init__(self, driver):
        self.driver=driver

    def run_cdp(self, method, _timeout=2, **params):
        return self.driver.call_method(method, _timeout=_timeout, **params)


class _Page:
    def __init__(self, driver):
        self.tab=_Tab(driver)


def _pointer_distance_for_piece(distance, travel):
    """Experimental fit from this browser's recorded pointer/piece measurements."""
    a,b=.003594483717125894,.06590959175920076
    pointer=(math.sqrt(b*b+4*a*distance)-b)/(2*a)
    if not 15<pointer<=travel:
        raise ValueError('拼图距离超出已测轨道')
    return pointer


def _bezier_approach(driver,start,viewport,cancelled,deadline):
    """Use the RPA Bezier function before pressing, leaving the drag intact."""
    x,y=start
    origin=(viewport['width']/2,viewport['height']/2)
    dx,dy=x-origin[0],y-origin[1]
    length=max(math.hypot(dx,dy),1)
    side=(-dy/length,dx/length)
    rng=random.SystemRandom()
    offset1=rng.uniform(-.15,.15)*length
    offset2=rng.uniform(-.15,.15)*length
    control1=(origin[0]+dx/3+side[0]*offset1,origin[1]+dy/3+side[1]*offset1)
    control2=(origin[0]+dx*2/3+side[0]*offset2,origin[1]+dy*2/3+side[1]*offset2)
    steps=max(8,min(24,int(length/35)+8))
    for px,py in cubic_bezier(origin,control1,control2,start,steps)[1:]:
        _check(cancelled,deadline)
        _call(driver,'Input.dispatchMouseEvent',type='mouseMoved',
              x=min(max(px,0),viewport['width']-1),y=min(max(py,0),viewport['height']-1),
              button='none',buttons=0)
        _pause(rng.randint(6,18)/1000,cancelled,deadline)


def _original_drag_to_piece(driver,start,curve,target,initial_left,viewport,cancelled,deadline,release_clock=None,before_press=None):
    """Replay RPA's unchanged drag; observe and optionally capture just before release."""
    state={'screenshot':False,'pieceMoved':None,'pointerMoved':None,'releaseCompleted':False,
           'pressAttempted':False,'pressConfirmed':False,'releaseAttempted':False,'releaseConfirmed':False,
           'motionFailed':False,'last':start}
    class CaptureBeforeRelease:
        def call_method(self,method,_timeout=2,**params):
            if method=='Input.dispatchMouseEvent' and params.get('type')=='mouseReleased':
                state['releaseAttempted']=True
                state['pointerMoved']=round(params['x']-start[0],2)
                complete=(state['pressConfirmed'] and not state['motionFailed'] and
                          abs(params['x']-start[0]-curve[-1][0])<=.05 and
                          abs(params['y']-start[1]-curve[-1][1])<=.05)
                try:
                    observed=_value(driver,PIECE_POSITION)
                    if observed and isinstance(observed.get('left'),(int,float)):
                        state['pieceMoved']=round(observed['left']-initial_left,2)
                    filename=os.environ.get('JST_BEFORE_RELEASE_SCREENSHOT')
                    if filename:
                        clip=_value(driver,'''(() => {
                          const e=document.querySelector('#aliyunCaptcha-window-popup');
                          if(!e)return null;
                          const r=e.getBoundingClientRect();
                          if(r.left<0||r.top<0||r.right>innerWidth||r.bottom>innerHeight)return null;
                          return {x:r.left+scrollX,y:r.top+scrollY,width:r.width,height:r.height,scale:1};
                        })()''')
                        if clip:
                            capture=_call(driver,'Page.captureScreenshot',format='png',fromSurface=True,clip=clip)
                            with open(filename,'wb') as output:
                                output.write(base64.b64decode(capture['data'],validate=True))
                            state['screenshot']=True
                            hold=float(os.environ.get('JST_BEFORE_RELEASE_HOLD_SECONDS','0'))
                            if 0<hold<=10:
                                _pause(hold,cancelled,deadline)
                except Exception:
                    pass
                timestamp=None
                if complete and release_clock:
                    try: timestamp=release_clock()
                    except Exception: pass
                result=driver.call_method(method,_timeout=_timeout,**params)
                state['releaseConfirmed']=isinstance(result,dict) and 'error' not in result
                if complete and state['releaseConfirmed']:
                    state['releaseCompleted']=True
                    if isinstance(timestamp,(int,float)) and math.isfinite(timestamp) and timestamp>0:
                        state['releaseTimestamp']=timestamp
                return result
            is_input=method=='Input.dispatchMouseEvent'
            if is_input:
                if params.get('type')=='mousePressed' and before_press and not before_press():
                    raise _PrePressChanged()
                state['last']=(params.get('x',state['last'][0]),params.get('y',state['last'][1]))
                if params.get('type')=='mousePressed':state['pressAttempted']=True
            try: result=driver.call_method(method,_timeout=_timeout,**params)
            except Exception:
                if is_input:state['motionFailed']=True
                raise
            if is_input:
                ok=isinstance(result,dict) and 'error' not in result
                if not ok:state['motionFailed']=True
                if params.get('type')=='mousePressed':state['pressConfirmed']=ok
            return result
    _bezier_approach(driver,start,viewport,cancelled,deadline)
    try:
        _original_rpa_drag(_Page(CaptureBeforeRelease()),start,curve,cancelled,deadline)
    finally:
        if state['pressAttempted'] and not state['releaseConfirmed']:
            try:
                driver.call_method('Input.dispatchMouseEvent',_timeout=2,type='mouseReleased',
                                   x=state['last'][0],y=state['last'][1],button='left',buttons=0,clickCount=1)
            except Exception:
                pass
    state['target']=round(target,2)
    state['reached']=state['pieceMoved'] is not None and abs(state['pieceMoved']-target)<=2
    state['mode']='原 RPA 轨迹直接回放'
    for key in ('pressAttempted','pressConfirmed','releaseAttempted','releaseConfirmed','motionFailed','last'):
        del state[key]
    return state


def _bezier_segment(curve, index, steps):
    """Smooth between recorded points without replacing their coordinates or timing."""
    previous, current = curve[index-1], curve[index]
    before = curve[index-2] if index > 1 else previous
    after = curve[index+1] if index+1 < len(curve) else current
    dx = current[0]-previous[0]
    low, high = min(previous[1], current[1])-.25, max(previous[1], current[1])+.25
    y1 = max(low, min(high, previous[1]+(current[1]-before[1])/6))
    y2 = max(low, min(high, current[1]-(after[1]-previous[1])/6))
    return cubic_bezier(previous[:2], (previous[0]+dx/3,y1),
                        (previous[0]+dx*2/3,y2), current[:2], steps)


def _drag_to_piece(driver, start, curve, target, initial_left, cancelled, deadline, before_press=None):
    """Follow an RPA sample until the puzzle itself reaches the target."""
    x,y=start
    pressed=False
    last_x=0.0
    last_piece=0.0
    reached=False
    samples=[]
    try:
        _call(driver,'Input.dispatchMouseEvent',type='mouseMoved',x=x,y=y,button='none',buttons=0)
        _pause(.15,cancelled,deadline)
        if before_press and not before_press(): raise _PrePressChanged()
        _call(driver,'Input.dispatchMouseEvent',type='mousePressed',x=x,y=y,button='left',buttons=1,clickCount=1)
        pressed=True
        _pause(.08,cancelled,deadline)
        origin=time.monotonic()
        previous=(0.0,0.0,0.0)
        for index,current in enumerate(curve[1:],1):
            steps=max(2,math.ceil(abs(current[0]-previous[0])/3.0))
            for j,(dx,dy) in enumerate(_bezier_segment(curve,index,steps)[1:],1):
                part=j/steps
                ms=previous[2]+(current[2]-previous[2])*part
                _pause(max(0,origin+ms/1000-time.monotonic()),cancelled,deadline)
                _check(cancelled,deadline)
                x,y=start[0]+dx,start[1]+dy
                _call(driver,'Input.dispatchMouseEvent',type='mouseMoved',x=x,y=y,button='left',buttons=1)
                observed=_value(driver,PIECE_POSITION)
                if not observed or not isinstance(observed.get('left'),(int,float)):
                    raise ValueError('拼图位置不可用')
                moved=observed['left']-initial_left
                if len(samples)<5 and dx >= (len(samples)+1)*50:
                    samples.append({'pointer':round(dx,2),'piece':round(moved,2),
                                    'style':round(observed.get('cssLeft',0),2)})
                if moved>=target-1:
                    if moved>target+1 and moved>last_piece and dx>last_x:
                        ratio=max(0,min(1,(target-last_piece)/(moved-last_piece)))
                        x=start[0]+last_x+(dx-last_x)*ratio
                        _call(driver,'Input.dispatchMouseEvent',type='mouseMoved',x=x,y=y,button='left',buttons=1)
                    reached=True
                    break
                last_x,last_piece=dx,moved
            if reached:break
            previous=current
        _pause(.1,cancelled,deadline)
        actual=_value(driver,PIECE_POSITION)
        screenshot=False
        filename=os.environ.get('JST_BEFORE_RELEASE_SCREENSHOT')
        if filename:
            clip=_value(driver,'''(() => {
              const e=document.querySelector('#aliyunCaptcha-window-popup');
              if(!e)return null;
              const r=e.getBoundingClientRect();
              if(r.left<0||r.top<0||r.right>innerWidth||r.bottom>innerHeight)return null;
              return {x:r.left+scrollX,y:r.top+scrollY,width:r.width,height:r.height,scale:1};
            })()''')
            if clip:
                capture=_call(driver,'Page.captureScreenshot',format='png',fromSurface=True,clip=clip)
                with open(filename,'wb') as output:
                    output.write(base64.b64decode(capture['data'],validate=True))
                screenshot=True
                hold=float(os.environ.get('JST_BEFORE_RELEASE_HOLD_SECONDS','0'))
                if 0 < hold <= 10:
                    _pause(hold,cancelled,deadline)
        return {'reached':reached,'target':round(target,2),
                'pieceMoved':round(actual['left']-initial_left,2) if actual else None,
                'pointerMoved':round(x-start[0],2),'samples':samples,'screenshot':screenshot}
    finally:
        if pressed:
            _call(driver,'Input.dispatchMouseEvent',type='mouseReleased',x=x,y=y,button='left',buttons=0,clickCount=1)


def _image(driver, frame_id, url):
    if not isinstance(url, str) or len(url)>2_700_000:
        raise ValueError('验证图片不可用')
    if url.startswith('data:image/') and ';base64,' in url:
        value=base64.b64decode(url.split(',',1)[1],validate=True)
        if not 100<=len(value)<=2_000_000:
            raise ValueError('验证图片不可用')
        return value
    parsed=urlparse(url)
    if parsed.scheme!='https' or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError('验证图片地址无效')
    return _resource(driver,frame_id,url)


def _challenge_fingerprint(origin,background,piece):
    if not all(isinstance(value,str) and value for value in (origin,background,piece)):
        return ''
    return hashlib.sha256((origin+'\n'+background+'\n'+piece).encode('utf-8')).hexdigest()


def _current_challenge_matches(driver,expected_key):
    current=_value(driver,'''(() => {
      const a=document.querySelector('#aliyunCaptcha-img'),b=document.querySelector('#aliyunCaptcha-puzzle');
      return a&&b?{origin:location.origin,background:a.currentSrc,piece:b.currentSrc}:null;
    })()''')
    return bool(current and _challenge_fingerprint(current.get('origin'),current.get('background'),current.get('piece'))==expected_key)


def _release_timestamp(driver,expected_key):
    if not _current_challenge_matches(driver,expected_key):
        return None
    metrics=_call(driver,'Performance.getMetrics').get('metrics',[])
    return next((item.get('value') for item in metrics if item.get('name')=='Timestamp'),None)


def _session_allows_retry(driver, expected_account_key):
    """An unconfirmed retry may act only while this same account is expired."""
    try:
        cookies=_call(driver,'Network.getCookies',urls=['https://gyl.scm121.com']).get('cookies')
        if not isinstance(cookies,list): return False
        tokens={item.get('value') for item in cookies if isinstance(item,dict) and
                item.get('name')=='DISTRYBUTION_TOKEN' and item.get('value')}
        if not tokens: return True
        if len(tokens)!=1: return False
        token=next(iter(tokens))
        if not isinstance(token,str): return False
        if token.lower().startswith('bearer '): token=token[7:].strip()
        section=token.split('.')[1]
        payload=json.loads(base64.urlsafe_b64decode(section+'='*(-len(section)%4)))
        def identifier(value):
            if isinstance(value,str): return value
            if isinstance(value,bool): return ''
            if isinstance(value,int) and value and abs(value)<=9007199254740991: return str(value)
            if isinstance(value,float) and value and math.isfinite(value) and value.is_integer() and abs(value)<=9007199254740991:
                return str(int(value))
            return ''
        co,uid=identifier(payload.get('coId')),identifier(payload.get('uid'))
        if not co or not uid or hashlib.sha256((co+'\n'+uid).encode('utf-8')).hexdigest()!=expected_account_key:
            return False
        expires=payload.get('exp')
        return isinstance(expires,(int,float)) and not isinstance(expires,bool) and math.isfinite(expires) and expires<=time.time()
    except Exception:
        return False


def _binding_allows_retry(guard, expected_account_key, read=None):
    """Recheck persisted configuration immediately before sending input."""
    try:
        if not isinstance(guard,dict) or set(guard)!={'profileId','accountKey','vendorFile','credentialsFile',
                                                    'vendorSecretHash','credentialsSecretHash'}:
            return False
        profile=guard['profileId']
        if not isinstance(profile,str) or not re.fullmatch(r'[a-fA-F0-9]{32}',profile) or guard['accountKey']!=expected_account_key:
            return False
        for field in ('vendorSecretHash','credentialsSecretHash'):
            if not isinstance(guard[field],str) or not re.fullmatch(r'[a-f0-9]{64}',guard[field]): return False
        for field in ('vendorFile','credentialsFile'):
            if not isinstance(guard[field],str) or not Path(guard[field]).is_absolute(): return False
        load=read or (lambda filename:json.loads(Path(filename).read_text(encoding='utf-8')))
        vendor=load(guard['vendorFile']).get('vendor') or {}
        settings=(load(guard['credentialsFile']).get('autoLogin') or {}).get(profile) or {}
        def digest(value):
            return hashlib.sha256(value.encode('utf-8')).hexdigest() if isinstance(value,str) and value else ''
        return (vendor.get('profileId')==profile and digest(vendor.get('secret'))==guard['vendorSecretHash'] and
                settings.get('enabled') is True and settings.get('accountKey')==expected_account_key and
                settings.get('unconfirmedRetryUsed') is True and not settings.get('unconfirmedChallengeCleared') and
                digest(settings.get('secret'))==guard['credentialsSecretHash'])
    except Exception:
        return False


def try_slider(driver, cancelled=lambda:False, expected_key='', expected_account_key='', binding_guard=None):
    """Attempt at most once; a submitted motion is not itself proof of success."""
    deadline=time.monotonic()+25
    stage='page'
    dispatched=False
    try:
        _check(cancelled,deadline)
        _call(driver,'Page.enable')
        before=_value(driver,GEOMETRY)
        if not before or before.get('origin') not in ('https://gyl.scm121.com','https://account.scm121.com','https://gyl.ttdahuo.com','https://pinpai-jteyamg1.scm121.com','https://innerorder.scm121.com'):
            return {'attempted':False,'reason':'未发现可用的验证窗口'}
        if expected_key and _challenge_fingerprint(before['origin'],before['background'],before['piece'])!=expected_key:
            return {'attempted':False,'reason':'验证窗口已变化'}
        dpr=before.get('dpr')
        if not isinstance(dpr,(int,float)) or not math.isfinite(dpr) or not .5<=dpr<=4:
            return {'attempted':False,'reason':'验证页面缩放无效'}
        stage='images'
        tree=_call(driver,'Page.getResourceTree')
        frame_id=tree['frameTree']['frame']['id']
        background=_image(driver,frame_id,before['background'])
        piece=_image(driver,frame_id,before['piece'])
        _check(cancelled,deadline)
        stage='match'
        piece,geometry=trim_piece(piece,before['geometry'])
        try:
            distance=estimate_drag(background,piece,geometry)
        except ValueError:
            distance=estimate_aliyun_drag(background,piece,geometry,login=before['origin']=='https://account.scm121.com')
        stage='trajectory'
        track=before.get('track') or {}
        width=before['handle'].get('width')
        track_x,track_width=track.get('x'),track.get('width')
        if not all(isinstance(v,(int,float)) and math.isfinite(v) for v in (width,track_x,track_width)):
            return {'attempted':False,'reason':'滑块轨道不可用'}
        travel=min(track_x+track_width-before['handle']['x']-width/2,
                   before['viewport']['width']-before['handle']['x']-2)
        if travel<=15:
            return {'attempted':False,'reason':'滑块轨道空间不足'}
        original=os.environ.get('JST_DRAG_MODE')=='original'
        trajectory_distance=_pointer_distance_for_piece(distance,travel) if original else travel
        points=None
        for _ in range(4):
            gain=y_gain_for_dpr(dpr) if original else min(.5,y_gain_for_dpr(dpr))
            candidate=[(0.0,0.0,0.0)]+generate_trajectory(trajectory_distance,max_points=10000,probe_dx=0,y_gain=gain)
            if original or all(abs(point[1])<=12 for point in candidate):
                points=candidate
                break
        if points is None:
            return {'attempted':False,'reason':'没有适合当前滑块的原始轨迹'}
        if (not 4<=len(points)<=250 or any(len(p)!=3 or not all(math.isfinite(v) for v in p) for p in points) or
            any(points[i][2]<points[i-1][2] for i in range(1,len(points))) or
            abs(points[-1][0]-trajectory_distance)>.02 or points[-1][2]>5000):
            return {'attempted':False,'reason':'验证轨迹无效'}
        stage='position'
        after=_value(driver,GEOMETRY)
        if (not after or after.get('origin')!=before['origin'] or after.get('background')!=before['background'] or
            after.get('piece')!=before['piece'] or abs(after['handle']['x']-before['handle']['x'])>2 or
            abs(after['handle']['y']-before['handle']['y'])>2 or
            any(abs(after['geometry'][key]-before['geometry'][key])>2 for key in before['geometry'])):
            return {'attempted':False,'reason':'验证窗口已变化'}
        start=(after['handle']['x'],after['handle']['y'])
        if (not all(math.isfinite(v) for v in start) or not 0<=start[0]<after['viewport']['width'] or
            not 0<=start[1]<after['viewport']['height']):
            return {'attempted':False,'reason':'验证控件位置无效'}
        if any(not (0<=start[0]+dx<after['viewport']['width'] and 0<=start[1]+dy<after['viewport']['height'])
               for dx,dy,_ in points):
            return {'attempted':False,'reason':'验证轨迹超出页面'}
        if expected_account_key and not _session_allows_retry(driver,expected_account_key):
            return {'attempted':False,'reason':'登录状态已变化'}
        if binding_guard is not None and not _binding_allows_retry(binding_guard,expected_account_key):
            return {'attempted':False,'reason':'登录设置已变化'}
        stage='drag'
        timing_ready=False
        try:
            _call(driver,'Performance.enable',timeDomain='timeTicks')
            timing_ready=True
        except Exception:
            pass
        fingerprint=_challenge_fingerprint(before['origin'],before['background'],before['piece'])
        def release_clock():
            return _release_timestamp(driver,fingerprint) if timing_ready else None
        def before_press():
            return _current_challenge_matches(driver,fingerprint) and \
                   (not expected_account_key or _session_allows_retry(driver,expected_account_key)) and \
                   (binding_guard is None or _binding_allows_retry(binding_guard,expected_account_key))
        prepress=before_press if expected_account_key or binding_guard is not None else None
        dispatched=True
        if original:
            movement=_original_drag_to_piece(driver,start,points,distance,before['geometry']['pieceLeftWithinBg'],
                                             after['viewport'],cancelled,deadline,release_clock,prepress)
        else:
            movement=_drag_to_piece(driver,start,points,distance,before['geometry']['pieceLeftWithinBg'],cancelled,deadline,prepress)
        return {'attempted':True,'reason':'已完成一次拖动，等待平台结果','movement':movement}
    except _PrePressChanged:
        return {'attempted':False,'reason':'登录设置已变化'}
    except Stopped:
        if not dispatched: raise
        return {'attempted':True,'stage':stage,'reason':'拖动中断，需确认平台结果'}
    except Exception:
        return {'attempted':dispatched,'stage':stage,'reason':'拖动结果待确认' if dispatched else '验证图片或窗口无法可靠识别'}
