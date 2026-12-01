"""Build the isolated product-conversion process with the active Python."""
import os
import subprocess
import sys
from pathlib import Path

project=Path(__file__).resolve().parent.parent
dist=Path(os.environ.get('JST_ENGINE_DIST',project/'runtime')).resolve()
subprocess.run([sys.executable,'-m','PyInstaller','--noconfirm','--clean','--onefile','--name','publisher-engine',
    '--paths',str(project/'engine'),'--distpath',str(dist),
    '--workpath',str(project/'build/publisher-engine/work'),
    '--specpath',str(project/'build/publisher-engine'),str(project/'engine/worker.py')],check=True)
