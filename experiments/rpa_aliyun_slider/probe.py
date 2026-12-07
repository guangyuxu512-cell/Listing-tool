"""Run one explicitly requested attempt against a selected local browser tab."""
import json
import re
import sys
from urllib.parse import urlparse

from rpa.core.drission_connection import _SafeDriver, _read_json
from .profile_lock import slider_profile_lock
from .slider import try_slider


class _FrameDriver:
    def __init__(self, driver, frame_id):
        self.driver=driver
        tree=driver.call_method('Page.getFrameTree',_timeout=2)['frameTree']
        def frames(node):
            yield node
            for child in node.get('childFrames',[]):
                yield from frames(child)
        node=next((node for node in frames(tree) if node['frame']['id']==frame_id),None)
        if not node or urlparse(node['frame']['url']).hostname!='innerorder.scm121.com':
            raise ValueError('验证页面不受支持')
        self.frame_id=frame_id
        self.context=driver.call_method('Page.createIsolatedWorld',_timeout=2,frameId=frame_id,worldName='jst-test')['executionContextId']
        owner=driver.call_method('DOM.getFrameOwner',_timeout=2,frameId=frame_id)
        box=driver.call_method('DOM.getBoxModel',_timeout=2,backendNodeId=owner['backendNodeId'])
        self.offset_x,self.offset_y=box['model']['content'][:2]

    def call_method(self, method, _timeout=2, **params):
        if method=='Runtime.evaluate':
            params['contextId']=self.context
        elif method=='Input.dispatchMouseEvent':
            params['x']+=self.offset_x
            params['y']+=self.offset_y
        elif method=='Page.captureScreenshot' and 'clip' in params:
            params['clip']={**params['clip'],'x':params['clip']['x']+self.offset_x,
                            'y':params['clip']['y']+self.offset_y}
        elif method=='Page.getResourceTree':
            return {'frameTree':{'frame':{'id':self.frame_id}}}
        return self.driver.call_method(method,_timeout=_timeout,**params)


def main():
    request=json.load(sys.stdin)
    port=request.get('port')
    target_id=request.get('targetId')
    frame_id=request.get('frameId') or ''
    expected_key=request.get('expectedKey') or ''
    expected_account_key=request.get('expectedAccountKey') or ''
    binding_guard=request.get('bindingGuard')
    if not isinstance(port,int) or not 1024<=port<=65535 or not isinstance(target_id,str) or not re.fullmatch(r'[A-Fa-f0-9]{32}',target_id):
        raise ValueError('无效的浏览器窗口')
    if frame_id and not re.fullmatch(r'[A-Fa-f0-9]{32}',frame_id):
        raise ValueError('无效的验证页面')
    if expected_key and (not isinstance(expected_key,str) or not re.fullmatch(r'[a-f0-9]{64}',expected_key)):
        raise ValueError('无效的验证图片标识')
    if expected_account_key and (not isinstance(expected_account_key,str) or not re.fullmatch(r'[a-f0-9]{64}',expected_account_key)):
        raise ValueError('无效的验证账号标识')
    if binding_guard is not None and (not isinstance(binding_guard,dict) or not expected_account_key):
        raise ValueError('无效的验证绑定')
    with slider_profile_lock(port) as acquired:
        if not acquired:
            print('JSTSLIDER:'+json.dumps({'attempted':False,'reason':'同一窗口的验证组件仍在运行'},ensure_ascii=False),flush=True)
            return
        _run_locked(port,target_id,frame_id,expected_key,expected_account_key,binding_guard)


def _run_locked(port,target_id,frame_id,expected_key,expected_account_key,binding_guard):
    targets=_read_json(port,'/json/list')
    target=next((item for item in targets if item.get('id')==target_id and item.get('type')=='page'),None)
    if not target:
        raise ValueError('验证页面不存在')
    url=urlparse(target.get('url',''))
    ws=urlparse(target.get('webSocketDebuggerUrl',''))
    if (url.scheme!='https' or url.hostname not in ('gyl.scm121.com','account.scm121.com','gyl.ttdahuo.com','pinpai-jteyamg1.scm121.com') or ws.scheme!='ws' or
        ws.hostname not in ('127.0.0.1','localhost') or ws.port!=port or ws.path!='/devtools/page/'+target_id or
        ws.query or ws.fragment):
        raise ValueError('验证页面不受支持')
    driver=_SafeDriver(target_id,'page',f'127.0.0.1:{port}')
    try:
        driver.start()
        try:
            result=try_slider(_FrameDriver(driver,frame_id) if frame_id else driver,expected_key=expected_key,
                              expected_account_key=expected_account_key,binding_guard=binding_guard)
        except Exception:
            # Once the component was entered, an unexpected exception cannot
            # prove that a mouse event was never sent.
            result={'attempted':True,'reason':'拖动结果待确认'}
    finally:
        try:
            driver.stop()
        except Exception:
            pass
    try:
        output=json.dumps(result,ensure_ascii=False)
    except Exception:
        output=json.dumps({'attempted':True,'reason':'拖动结果待确认'},ensure_ascii=False)
    print('JSTSLIDER:'+output,flush=True)


def serve():
    try:
        main()
    except Exception:
        print('JSTSLIDER:'+json.dumps({'attempted':False,'reason':'验证测试组件不可用'},ensure_ascii=False),flush=True)
        sys.exit(1)


if __name__=='__main__':
    serve()
