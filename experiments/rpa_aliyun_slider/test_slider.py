import unittest
import hashlib
import base64
import json
from unittest.mock import MagicMock, patch

from rpa_aliyun_slider import slider


def sample():
    return {'origin':'https://gyl.scm121.com','background':'https://example.test/bg','piece':'https://example.test/piece',
            'dpr':1,'handle':{'x':100,'y':200,'width':40},'track':{'x':80,'width':120},'viewport':{'width':1200,'height':800},
            'geometry':{'bgWidth':300,'bgHeight':150,'pieceWidth':40,'pieceHeight':40,
                        'pieceTopWithinBg':30,'pieceLeftWithinBg':0}}


class AliyunSliderTests(unittest.TestCase):
    def test_retry_cookie_account_and_expiry_are_checked_without_exposing_values(self):
        owner=hashlib.sha256(b'company\nuser').hexdigest()
        def token(uid,exp):
            data=json.dumps({'coId':'company','uid':uid,'exp':exp}).encode()
            return 'x.'+base64.urlsafe_b64encode(data).decode().rstrip('=')+'.x'
        def check(cookies):
            with patch.object(slider,'_call',return_value={'cookies':cookies}),patch.object(slider.time,'time',return_value=100):
                return slider._session_allows_retry(MagicMock(),owner)
        self.assertTrue(check([]))
        self.assertTrue(check([{'name':'DISTRYBUTION_TOKEN','value':token('user',99)}]))
        self.assertFalse(check([{'name':'DISTRYBUTION_TOKEN','value':token('user',101)}]))
        self.assertFalse(check([{'name':'DISTRYBUTION_TOKEN','value':token('other',99)}]))
        self.assertFalse(check([{'name':'DISTRYBUTION_TOKEN','value':'invalid'}]))
        self.assertFalse(check([{'name':'DISTRYBUTION_TOKEN','value':token('user',99)},
                                {'name':'DISTRYBUTION_TOKEN','value':token('other',99)}]))

    def test_retry_binding_is_rechecked_before_input(self):
        profile='a'*32;owner='b'*64
        guard={'profileId':profile,'accountKey':owner,'vendorFile':r'C:\fixture\vendor.json',
               'credentialsFile':r'C:\fixture\credentials.json',
               'vendorSecretHash':hashlib.sha256(b'old-vendor').hexdigest(),
               'credentialsSecretHash':hashlib.sha256(b'old-login').hexdigest()}
        vendor={'vendor':{'profileId':profile,'secret':'old-vendor'}}
        credentials={'autoLogin':{profile:{'accountKey':owner,'secret':'old-login','enabled':True,
                                           'unconfirmedRetryUsed':True,'unconfirmedChallengeCleared':False}}}
        def read(name): return vendor if name==guard['vendorFile'] else credentials
        self.assertTrue(slider._binding_allows_retry(guard,owner,read))
        vendor['vendor']['secret']='changed'
        self.assertFalse(slider._binding_allows_retry(guard,owner,read))
        vendor['vendor']['secret']='old-vendor'
        credentials['autoLogin'][profile]['enabled']=False
        self.assertFalse(slider._binding_allows_retry(guard,owner,read))
        credentials['autoLogin'][profile]['enabled']=True
        credentials['autoLogin'][profile]['unconfirmedChallengeCleared']=True
        self.assertFalse(slider._binding_allows_retry(guard,owner,read))
        self.assertFalse(slider._binding_allows_retry(guard,'c'*64,read))

    def test_changed_binding_after_worker_start_never_presses_mouse(self):
        driver=MagicMock()
        with patch.dict('os.environ',{'JST_DRAG_MODE':'test'}), \
             patch.object(slider,'_call',return_value={'frameTree':{'frame':{'id':'f'}}}), \
             patch.object(slider,'_value',return_value=sample()), \
             patch.object(slider,'_image',return_value=object()), \
             patch.object(slider,'trim_piece',return_value=(object(),sample()['geometry'])), \
             patch.object(slider,'estimate_drag',return_value=30), \
             patch.object(slider,'generate_trajectory',return_value=[(10,0,10),(40,0,20),(80,0,30)]), \
             patch.object(slider,'_session_allows_retry',return_value=True), \
             patch.object(slider,'_binding_allows_retry',return_value=False), \
             patch.object(slider,'_drag_to_piece') as drag:
            result=slider.try_slider(driver,expected_account_key='b'*64,binding_guard={'test':'changed'})
        self.assertEqual(result,{'attempted':False,'reason':'登录设置已变化'})
        drag.assert_not_called();driver.call_method.assert_not_called()

    def test_challenge_fingerprint_matches_page_contract(self):
        item=sample()
        expected=hashlib.sha256((item['origin']+'\n'+item['background']+'\n'+item['piece']).encode()).hexdigest()
        self.assertEqual(slider._challenge_fingerprint(item['origin'],item['background'],item['piece']),expected)
        self.assertEqual(slider._challenge_fingerprint(item['origin'],'',item['piece']),'')

    def test_pointer_fit_tracks_measured_piece_distances(self):
        for pointer,piece in [(51.3,13.15),(102.6,44.78),(152.55,93.71),(200.68,157.39),(250.81,242.98)]:
            self.assertAlmostEqual(slider._pointer_distance_for_piece(piece,260),pointer,delta=1.5)

    @patch.dict('os.environ',{'JST_BEFORE_RELEASE_SCREENSHOT':''})
    @patch('rpa.douyin.slider_automation._check')
    @patch('rpa.douyin.slider_automation._pause')
    @patch.object(slider,'_bezier_approach')
    @patch.object(slider,'_value',return_value={'left':30})
    def test_original_drag_replays_recorded_points_without_interpolation(self,_value,_approach,_pause,_check):
        events=[]
        driver=MagicMock()
        driver.call_method.side_effect=lambda method,_timeout=2,**params: events.append((method,params)) or {}
        points=[(0,0,0),(5,2,50),(20,1,100),(30,0,200)]
        result=slider._original_drag_to_piece(driver,(100,200),points,30,0,{'width':600,'height':600},lambda:False,9999999999)
        moved=[(p['x'],p['y']) for method,p in events if method=='Input.dispatchMouseEvent' and p['type']=='mouseMoved' and p['buttons']==1]
        self.assertEqual(moved,[(105,202),(120,201),(130,200)])
        self.assertTrue(result['reached'])

    @patch.dict('os.environ',{'JST_BEFORE_RELEASE_SCREENSHOT':''})
    @patch('rpa.douyin.slider_automation._check')
    @patch('rpa.douyin.slider_automation._pause')
    @patch.object(slider,'_bezier_approach')
    @patch.object(slider,'_value',return_value={'left':30})
    def test_release_timestamp_is_captured_immediately_before_completed_release(self,_value,_approach,_pause,_check):
        events=[];driver=MagicMock()
        driver.call_method.side_effect=lambda method,_timeout=2,**params: events.append((method,params)) or {}
        def clock():events.append(('clock',{}));return 123.456789
        points=[(0,0,0),(5,2,50),(20,1,100),(30,0,200)]
        result=slider._original_drag_to_piece(driver,(100,200),points,30,0,{'width':600,'height':600},lambda:False,9999999999,clock)
        self.assertTrue(result['releaseCompleted']);self.assertEqual(result['releaseTimestamp'],123.456789)
        self.assertEqual(events[-2][0],'clock');self.assertEqual(events[-1][1]['type'],'mouseReleased')

    @patch.object(slider,'_bezier_approach')
    @patch.object(slider,'_value',return_value={'left':5})
    def test_interrupted_or_failed_release_cannot_produce_a_boundary(self,_value,_approach):
        points=[(0,0,0),(5,0,20),(30,0,100)]
        for mode in ('interrupted','cdp-error'):
            driver=MagicMock();clock=MagicMock(return_value=123.0)
            driver.call_method.side_effect=lambda method,_timeout=2,**params: {'error':{}} if mode=='cdp-error' and params.get('type')=='mouseReleased' else {}
            def drag(page,start,curve,*_args):
                page.tab.run_cdp('Input.dispatchMouseEvent',type='mousePressed',x=start[0],y=start[1])
                page.tab.run_cdp('Input.dispatchMouseEvent',type='mouseReleased',
                                 x=start[0]+(5 if mode=='interrupted' else 30),y=start[1])
            with patch.object(slider,'_original_rpa_drag',side_effect=drag):
                result=slider._original_drag_to_piece(driver,(100,200),points,30,0,{'width':600,'height':600},lambda:False,9999999999,clock)
            self.assertFalse(result['releaseCompleted'],mode);self.assertNotIn('releaseTimestamp',result,mode)
            if mode=='interrupted':clock.assert_not_called()

    @patch('rpa.douyin.slider_automation._check')
    @patch('rpa.douyin.slider_automation._pause')
    @patch.object(slider,'_bezier_approach')
    @patch.object(slider,'_value',return_value={'left':30})
    def test_input_error_never_claims_a_completed_release(self,_value,_approach,_pause,_check):
        points=[(0,0,0),(5,0,50),(20,0,100),(30,0,200)]
        for mode in ('press-error','move-error','press-raises'):
            events=[];driver=MagicMock();clock=MagicMock(return_value=123.0)
            def call(method,_timeout=2,**params):
                kind=params.get('type');events.append(kind)
                if mode=='press-raises' and kind=='mousePressed':raise RuntimeError('lost press response')
                if mode=='press-error' and kind=='mousePressed' or mode=='move-error' and kind=='mouseMoved' and params.get('buttons')==1:
                    return {'error':{}}
                return {}
            driver.call_method.side_effect=call
            if mode=='press-raises':
                with self.assertRaises(RuntimeError):
                    slider._original_drag_to_piece(driver,(100,200),points,30,0,{'width':600,'height':600},lambda:False,9999999999,clock)
            else:
                result=slider._original_drag_to_piece(driver,(100,200),points,30,0,{'width':600,'height':600},lambda:False,9999999999,clock)
                self.assertFalse(result['releaseCompleted'],mode);self.assertNotIn('releaseTimestamp',result,mode)
            self.assertEqual(events.count('mouseReleased'),1,mode);clock.assert_not_called()

    @patch.object(slider,'_call',return_value={})
    @patch.object(slider,'_value',return_value=sample())
    def test_changed_challenge_fingerprint_stops_before_drag(self,_value,_call):
        result=slider.try_slider(MagicMock(),expected_key='0'*64)
        self.assertEqual(result,{'attempted':False,'reason':'验证窗口已变化'})

    @patch.object(slider,'_call',return_value={'metrics':[{'name':'Timestamp','value':123.5}]})
    @patch.object(slider,'_value')
    def test_release_clock_requires_the_same_challenge(self,value,_call):
        item=sample();key=slider._challenge_fingerprint(item['origin'],item['background'],item['piece'])
        value.return_value=item;self.assertEqual(slider._release_timestamp(MagicMock(),key),123.5)
        value.return_value={**item,'background':'https://example.test/changed'}
        self.assertIsNone(slider._release_timestamp(MagicMock(),key))

    def test_bezier_segment_preserves_recorded_waypoints(self):
        curve=[(0,0,0),(10,2,100),(20,2,200),(30,-2,300)]
        points=slider._bezier_segment(curve,2,4)
        self.assertEqual(points[0],curve[1][:2])
        self.assertEqual(points[-1],curve[2][:2])
        self.assertNotEqual(points[2][1],2)

    @patch.object(slider,'_drag_to_piece',return_value={'reached':True})
    @patch.object(slider,'generate_trajectory',return_value=[(20,0,10),(50,1,20),(80,0,30)])
    @patch.object(slider,'estimate_drag',return_value=80)
    @patch.object(slider,'trim_piece',side_effect=lambda piece,geometry:(piece,geometry))
    @patch.object(slider,'_image',return_value=b'x'*200)
    @patch.object(slider,'_call',side_effect=[{}, {'frameTree':{'frame':{'id':'frame'}}}])
    @patch.object(slider,'_value',side_effect=[sample(),sample()])
    def test_reuses_rpa_matcher_and_makes_one_attempt(self,_value,_call,_image,_trim,match,_trajectory,drag):
        result=slider.try_slider(MagicMock())
        self.assertTrue(result['attempted'])
        match.assert_called_once()
        drag.assert_called_once()

    @patch.object(slider,'_drag_to_piece')
    @patch.object(slider,'_call',return_value={})
    @patch.object(slider,'_value',return_value=None)
    def test_does_not_drag_without_a_matching_visible_window(self,_value,_call,drag):
        self.assertFalse(slider.try_slider(MagicMock())['attempted'])
        drag.assert_not_called()

    @patch.object(slider,'_pause')
    def test_follows_piece_position_on_non_linear_track(self,_pause):
        driver=MagicMock()
        position={'x':100}
        def call(_driver,method,**kwargs):
            if method=='Input.dispatchMouseEvent':position['x']=kwargs['x']
            return {}
        def value(_driver,_expression):
            dx=max(0,position['x']-100)
            return {'left':dx*dx/100,'cssLeft':dx*dx/100}
        curve=[(0,0,0),(25,0,100),(50,0,200),(75,0,300),(100,0,400)]
        with patch.object(slider,'_call',side_effect=call),patch.object(slider,'_value',side_effect=value),patch.object(slider,'_check'):
            result=slider._drag_to_piece(driver,(100,200),curve,36,0,lambda:False,9999999999)
        self.assertTrue(result['reached'])
        self.assertAlmostEqual(result['pieceMoved'],36,delta=2)
        self.assertAlmostEqual(result['pointerMoved'],60,delta=2)


if __name__ == '__main__':
    unittest.main()
