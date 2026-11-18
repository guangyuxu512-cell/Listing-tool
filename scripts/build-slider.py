"""Bundle the existing RPA code and trajectory database into a portable helper."""
from pathlib import Path
import subprocess

project=Path(__file__).resolve().parent.parent
rpa=Path('D:/店群自动化软件')
python=rpa/'runtime/worker-venv/Scripts/python.exe'
database=rpa/'worker/rpa/douyin/resources/slider-trajectories.sqlite'
if not python.is_file() or not database.is_file():
    raise SystemExit('未找到原 RPA 运行环境或轨迹库')
subprocess.run([str(python),'-m','PyInstaller','--noconfirm','--clean','--onefile','--name','jst-slider',
    '--paths',str(rpa/'worker'),'--paths',str(project/'experiments'),
    '--add-data',str(database)+';rpa/douyin/resources','--copy-metadata','DrissionPage',
    '--distpath',str(project/'runtime'),'--workpath',str(project/'build/slider-worker/work'),
    '--specpath',str(project/'build/slider-worker'),str(project/'engine/slider_worker.py')],check=True)
