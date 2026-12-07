import contextlib
import io
import json
import subprocess
import sys
import unittest
from unittest.mock import MagicMock, patch

from rpa_aliyun_slider import probe
from rpa_aliyun_slider.profile_lock import slider_profile_lock


class SliderProbeTests(unittest.TestCase):
    def run_probe(self, driver, attempt):
        target_id='A'*32
        target={'id':target_id,'type':'page','url':'https://gyl.scm121.com/login',
                'webSocketDebuggerUrl':f'ws://127.0.0.1:9222/devtools/page/{target_id}'}
        output=io.StringIO()
        with patch.object(probe.sys,'stdin',io.StringIO(json.dumps({'port':9222,'targetId':target_id}))), \
             patch.object(probe,'_read_json',return_value=[target]), \
             patch.object(probe,'_SafeDriver',return_value=driver), \
             patch.object(probe,'try_slider',side_effect=attempt), \
             contextlib.redirect_stdout(output):
            probe.main()
        return json.loads(output.getvalue().removeprefix('JSTSLIDER:'))

    def test_stop_error_cannot_turn_attempt_into_not_attempted(self):
        driver=MagicMock()
        driver.stop.side_effect=RuntimeError('disconnected')
        result=self.run_probe(driver,lambda *_args,**_kwargs:{'attempted':True,'movement':{'releaseCompleted':True}})
        self.assertTrue(result['attempted'])
        self.assertTrue(result['movement']['releaseCompleted'])

    def test_unexpected_component_error_stays_unconfirmed(self):
        def failed(*_args,**_kwargs):
            raise RuntimeError('unknown after dispatch')
        result=self.run_probe(MagicMock(),failed)
        self.assertTrue(result['attempted'])
        self.assertNotIn('movement',result)

    def test_invalid_result_serialization_stays_unconfirmed(self):
        result=self.run_probe(MagicMock(),lambda *_args,**_kwargs:{'attempted':True,'movement':object()})
        self.assertTrue(result['attempted'])
        self.assertNotIn('movement',result)

    def test_busy_profile_exits_without_contacting_or_changing_browser(self):
        request={'port':9222,'targetId':'A'*32};output=io.StringIO()
        with patch.object(probe.sys,'stdin',io.StringIO(json.dumps(request))), \
             patch.object(probe,'slider_profile_lock',return_value=contextlib.nullcontext(False)), \
             patch.object(probe,'_read_json') as read,contextlib.redirect_stdout(output):
            probe.main()
        result=json.loads(output.getvalue().removeprefix('JSTSLIDER:'))
        self.assertFalse(result['attempted']);read.assert_not_called()

    def test_profile_lock_excludes_same_port_across_processes_but_not_other_ports(self):
        code=('from rpa_aliyun_slider.profile_lock import slider_profile_lock\n'
              'import sys\n'
              'with slider_profile_lock(int(sys.argv[1])) as held:\n'
              ' print("HELD="+str(int(held)),flush=True)\n')
        with slider_profile_lock(62221) as held:
            self.assertTrue(held)
            same=subprocess.run([sys.executable,'-c',code,'62221'],capture_output=True,text=True,check=True,timeout=10)
            other=subprocess.run([sys.executable,'-c',code,'62222'],capture_output=True,text=True,check=True,timeout=10)
        self.assertEqual(same.stdout.strip(),'HELD=0')
        self.assertEqual(other.stdout.strip(),'HELD=1')

    def test_profile_lock_is_owned_by_worker_until_worker_exits(self):
        code=('from rpa_aliyun_slider.profile_lock import slider_profile_lock\n'
              'import sys\n'
              'with slider_profile_lock(62223) as held:\n'
              ' print("HELD="+str(int(held)),flush=True)\n'
              ' sys.stdin.read(1)\n')
        worker=subprocess.Popen([sys.executable,'-u','-c',code],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True)
        try:
            self.assertEqual(worker.stdout.readline().strip(),'HELD=1')
            with slider_profile_lock(62223) as held:
                self.assertFalse(held)
            worker.stdin.write('x');worker.stdin.flush()
            self.assertEqual(worker.wait(timeout=10),0)
            with slider_profile_lock(62223) as held:
                self.assertTrue(held)
        finally:
            if worker.poll() is None:
                worker.terminate();worker.wait(timeout=10)
            worker.stdin.close();worker.stdout.close()


if __name__=='__main__':
    unittest.main()
