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
        db=Path(slider_trajectory.__file__).resolve().parent/'resources'/'slider-trajectories.sqlite'
        with sqlite3.connect(db.as_uri()+'?mode=ro',uri=True) as conn:
            count=conn.execute("SELECT COUNT(*) FROM tracker WHERE source='human_ui' AND (quality IS NULL OR quality='ok')").fetchone()[0]
        points=slider_trajectory.generate_trajectory(180,max_points=10000,probe_dx=0)
        print(json.dumps({'ok':bool(count and points),'trajectoryCount':count,'points':len(points)}))
    else:
        from rpa_aliyun_slider.probe import serve
        serve()
