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
        import json,sqlite3
        from pathlib import Path
        from rpa.douyin import slider_trajectory
        from rpa_aliyun_slider import slider
        db=Path(slider_trajectory.__file__).resolve().parent/'resources'/'slider-trajectories.sqlite'
        with sqlite3.connect(db.as_uri()+'?mode=ro',uri=True) as conn:
            count=conn.execute("SELECT COUNT(*) FROM tracker WHERE source='human_ui' AND (quality IS NULL OR quality='ok')").fetchone()[0]
        points=slider_trajectory.generate_trajectory(180,max_points=10000,probe_dx=0)
        class FakeDriver:
            def call_method(self,method,_timeout=2,**params): return {}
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
        print(json.dumps({'ok':bool(count and points and protocol),'trajectoryCount':count,'points':len(points),
                          'releaseTimestampProtocol':protocol}))
    else:
        from rpa_aliyun_slider.probe import serve
        serve()
