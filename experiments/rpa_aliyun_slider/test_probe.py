import contextlib
import io
import json
import unittest
from unittest.mock import MagicMock, patch

from rpa_aliyun_slider import probe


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


if __name__=='__main__':
    unittest.main()
