import json
import os
import subprocess
import sys
import unittest
from pathlib import Path


class JushuitanSliderCliTests(unittest.TestCase):
    def test_invalid_target_fails_without_touching_a_browser(self):
        worker=Path(__file__).resolve().parent/'listing_worker.py'
        if not worker.exists():
            self.skipTest('适用于 RPA 工作树中的执行器')
        result=subprocess.run([sys.executable,str(worker),'--jst-slider-stdio'],input='{"port":1,"targetId":"invalid"}',
            text=True,encoding='utf-8',capture_output=True,env={**os.environ,'PYTHONUTF8':'1'},timeout=15)
        line=next(line for line in result.stdout.splitlines() if line.startswith('JSTSLIDER:'))
        self.assertFalse(json.loads(line[len('JSTSLIDER:'):])['attempted'])
        self.assertNotEqual(result.returncode,0)


if __name__=='__main__':unittest.main()
