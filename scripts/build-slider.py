"""Bundle the existing RPA code and trajectory database into a portable helper."""
from pathlib import Path
import os
import subprocess
import sys

project=Path(__file__).resolve().parent.parent
rpa=Path(os.environ.get('JST_RPA_ROOT',project/'vendor')).resolve()
database=rpa/'rpa/douyin/resources/slider-trajectories.sqlite'
dist=Path(os.environ.get('JST_SLIDER_DIST',project/'runtime')).resolve()
if not (rpa/'rpa').is_dir() or not database.is_file():
    raise SystemExit('未找到 RPA 代码或轨迹库，请检查 JST_RPA_ROOT')
subprocess.run([sys.executable,'-m','PyInstaller','--noconfirm','--clean','--onefile','--name','jst-slider',
    '--paths',str(rpa),'--paths',str(project/'experiments'),
    '--add-data',str(database)+os.pathsep+'rpa/douyin/resources','--copy-metadata','DrissionPage',
    '--distpath',str(dist),'--workpath',str(project/'build/slider-worker/work'),
    '--specpath',str(project/'build/slider-worker'),str(project/'engine/slider_worker.py')],check=True)
