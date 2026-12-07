"""Verify the bundled helper uses the repository's RPA trajectory set."""
import json
import sqlite3
import subprocess
import sys
from pathlib import Path

root=Path(__file__).resolve().parent.parent
database=root/'vendor/rpa/douyin/resources/slider-trajectories.sqlite'
with sqlite3.connect(database.resolve().as_uri()+'?mode=ro',uri=True) as conn:
    expected=conn.execute("SELECT COUNT(*) FROM tracker WHERE source='human_ui' AND (quality IS NULL OR quality='ok')").fetchone()[0]
if len(sys.argv)>2:raise SystemExit('用法：python scripts/check-slider.py [滑块组件路径]')
executable=Path(sys.argv[1]) if len(sys.argv)==2 else root/'runtime/jst-slider.exe'
result=subprocess.run([str(executable),'--self-test'],check=True,capture_output=True,
                      text=True,encoding='utf8',timeout=120)
value=json.loads(result.stdout)
if not value.get('ok') or value.get('trajectoryCount')!=expected or not value.get('points') or value.get('releaseTimestampProtocol')!=1 or value.get('bindingGuardProtocol')!=1:
    raise SystemExit('轨迹库与打包组件不一致')
print(json.dumps({'ok':True,'trajectoryCount':expected}))
