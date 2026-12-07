"""Standalone entry point for the user's existing RPA slider implementation."""
import os
import sys

if hasattr(sys.stdout,'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8')

# The proven path replays the original RPA drag and never takes diagnostic shots.
os.environ['JST_DRAG_MODE']='original'
os.environ.pop('JST_BEFORE_RELEASE_SCREENSHOT',None)
os.environ.pop('JST_BEFORE_RELEASE_HOLD_SECONDS',None)

if __name__=='__main__':
    if sys.argv[1:]==['--self-test']:
        import hashlib,json,sqlite3
        from pathlib import Path
        from rpa.douyin import slider_trajectory
        from rpa_aliyun_slider import slider
        db=Path(slider_trajectory.__file__).resolve().parent/'resources'/'slider-trajectories.sqlite'
        with sqlite3.connect(db.as_uri()+'?mode=ro',uri=True) as conn:
            count=conn.execute("SELECT COUNT(*) FROM tracker WHERE source='human_ui' AND (quality IS NULL OR quality='ok')").fetchone()[0]
        points=slider_trajectory.generate_trajectory(180,max_points=10000,probe_dx=0)
        class FakeDriver:
            def __init__(self): self.inputs=[]
            def call_method(self,method,_timeout=2,**params):
                if method=='Input.dispatchMouseEvent': self.inputs.append(params.get('type'))
                return {}
        def fake_drag(page,start,curve,*_args):
            page.tab.run_cdp('Input.dispatchMouseEvent',type='mousePressed',x=start[0],y=start[1])
            page.tab.run_cdp('Input.dispatchMouseEvent',type='mouseMoved',x=start[0]+curve[-1][0],y=start[1]+curve[-1][1],buttons=1)
            page.tab.run_cdp('Input.dispatchMouseEvent',type='mouseReleased',x=start[0]+curve[-1][0],y=start[1]+curve[-1][1])
        slider._original_rpa_drag=fake_drag
        slider._bezier_approach=lambda *_args:None
        slider._value=lambda *_args:{'left':1}
        movement=slider._original_drag_to_piece(FakeDriver(),(100,200),[(0,0,0),(1,0,10)],1,0,
                                                {'width':600,'height':600},lambda:False,9999999999,lambda:123.456)
        protocol=int(movement.get('releaseCompleted') is True and movement.get('releaseTimestamp')==123.456 and
                     bool(slider._challenge_fingerprint('https://example.test','bg','piece')))
        profile='a'*32
        account='b'*64
        vendor={'vendor':{'profileId':profile,'secret':'test-vendor'}}
        credentials={'autoLogin':{profile:{'accountKey':account,'secret':'test-login','enabled':True,
                                           'unconfirmedRetryUsed':True,'unconfirmedChallengeCleared':False}}}
        guard={'profileId':profile,'accountKey':account,'vendorFile':str(Path.cwd().resolve()/'selftest-vendor'),
               'credentialsFile':str(Path.cwd().resolve()/'selftest-credentials'),
               'vendorSecretHash':hashlib.sha256(b'test-vendor').hexdigest(),
               'credentialsSecretHash':hashlib.sha256(b'test-login').hexdigest()}
        def read_setting(path): return vendor if path==guard['vendorFile'] else credentials
        accepted=slider._binding_allows_retry(guard,account,read_setting)
        credentials['autoLogin'][profile]['enabled']=False
        denied=not slider._binding_allows_retry(guard,account,read_setting)
        driver=FakeDriver()
        blocked=False
        try:
            slider._original_drag_to_piece(driver,(100,200),[(0,0,0),(1,0,10)],1,0,
                                           {'width':600,'height':600},lambda:False,9999999999,
                                           before_press=lambda:False)
        except slider._PrePressChanged:
            blocked='mousePressed' not in driver.inputs
        guard_protocol=int(accepted and denied and blocked)
        print(json.dumps({'ok':bool(count and points and protocol and guard_protocol),'trajectoryCount':count,'points':len(points),
                          'releaseTimestampProtocol':protocol,'bindingGuardProtocol':guard_protocol}))
    else:
        from rpa_aliyun_slider.probe import serve
        serve()
