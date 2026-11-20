import concurrent.futures
import base64
import http.client
import hashlib
import json
import sqlite3
import tempfile
import threading
import unittest
from pathlib import Path
from http.server import ThreadingHTTPServer

from server import ApiError, Store, make_handler

PROFILE='a'*32
GROUP='12345678-1234-1234-1234-123456789012'
TEST_KEY=base64.urlsafe_b64encode(bytes([1])*32)

def payload(request='request-0001'):
    return {'requestId':request,'saleType':1,'targets':[{'shopId':'123','groupId':GROUP,'freightId':'77','count':1}]}

def result(status='success'):
    return {'shopId':'123','shopName':'店铺','productId':'manual:123456789','title':'测试商品',
            'status':status,'message':'','result':{'productId':'987654321'} if status=='success' else None}

class StoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.now=10000
        self.store=Store(Path(self.tmp.name)/'listing.sqlite3',token_key=TEST_KEY,now=lambda:self.now)
        self.created=self.store.create_worker({'name':'窗口一'})
        self.paired=self.store.pair({'pairCode':self.created['pairCode'],'profileId':PROFILE})
        self.ai=self.store.authenticate(self.created['aiToken'],'ai')
        self.worker=self.store.authenticate(self.paired['workerToken'],'worker')

    def tearDown(self): self.tmp.cleanup()

    def test_tokens_pair_once_and_do_not_cross_roles_or_windows(self):
        with self.assertRaises(ApiError): self.store.pair({'pairCode':self.created['pairCode'],'profileId':PROFILE})
        with self.assertRaises(ApiError): self.store.authenticate(self.created['aiToken'],'worker')
        other=self.store.create_worker({'name':'窗口二'})
        self.store.pair({'pairCode':other['pairCode'],'profileId':'b'*32})
        other_ai=self.store.authenticate(other['aiToken'],'ai')
        task,_=self.store.submit(self.ai,payload())
        with self.assertRaises(ApiError): self.store.get_task(other_ai['id'],task['taskId'])
        data=(Path(self.tmp.name)/'listing.sqlite3').read_bytes()
        self.assertNotIn(self.created['aiToken'].encode(),data)
        self.assertNotIn(self.paired['workerToken'].encode(),data)
        self.assertNotIn(self.created['pairCode'].encode(),data)

    def test_ai_tokens_remain_visible_after_restart_and_are_encrypted_at_rest(self):
        other=self.store.create_worker({'name':'窗口二'})
        visible={row['workerId']:row['aiToken'] for row in self.store.workers()}
        self.assertEqual(visible[self.ai['id']],self.created['aiToken'])
        self.assertEqual(visible[other['workerId']],other['aiToken'])
        reopened=Store(Path(self.tmp.name)/'listing.sqlite3',token_key=TEST_KEY,now=lambda:self.now)
        self.assertEqual({row['workerId']:row['aiToken'] for row in reopened.workers()},visible)
        for file in Path(self.tmp.name).glob('listing.sqlite3*'):
            self.assertNotIn(self.created['aiToken'].encode(),file.read_bytes())
            self.assertNotIn(other['aiToken'].encode(),file.read_bytes())
        with self.assertRaisesRegex(ValueError,'不匹配'):
            Store(Path(self.tmp.name)/'listing.sqlite3',token_key=base64.urlsafe_b64encode(bytes([2])*32))
        self.assertEqual(self.store.authenticate(self.created['aiToken'],'ai')['id'],self.ai['id'])

    def test_existing_hash_only_token_remains_valid_until_explicit_rotation(self):
        path=Path(self.tmp.name)/'legacy.sqlite3';old_token='lst_ai_'+'a'*43;worker_id='d'*32
        db=sqlite3.connect(path)
        db.execute('''CREATE TABLE workers(id TEXT PRIMARY KEY,name TEXT NOT NULL,ai_hash TEXT NOT NULL UNIQUE,
                   pair_hash TEXT,pair_until INTEGER,worker_hash TEXT UNIQUE,profile_id TEXT,
                   created_at INTEGER NOT NULL,last_seen INTEGER,catalog TEXT NOT NULL DEFAULT '{}',enabled INTEGER NOT NULL DEFAULT 1)''')
        db.execute('INSERT INTO workers(id,name,ai_hash,created_at) VALUES(?,?,?,?)',
                   (worker_id,'旧窗口',hashlib.sha256(old_token.encode()).hexdigest(),1))
        db.commit();db.close()
        migrated=Store(path,token_key=TEST_KEY)
        self.assertEqual(migrated.authenticate(old_token,'ai')['id'],worker_id)
        self.assertIsNone(migrated.workers()[0]['aiToken'])
        replacement=migrated.rotate(worker_id,'ai')['aiToken']
        self.assertEqual(migrated.workers()[0]['aiToken'],replacement)
        with self.assertRaises(ApiError):migrated.authenticate(old_token,'ai')

    def test_idempotent_submit_and_transactional_single_claim(self):
        first,created=self.store.submit(self.ai,payload());self.assertTrue(created)
        same,created=self.store.submit(self.ai,payload());self.assertFalse(created);self.assertEqual(first['taskId'],same['taskId'])
        changed=payload();changed['saleType']=0
        with self.assertRaises(ApiError) as error:self.store.submit(self.ai,changed)
        self.assertEqual(error.exception.status,409)
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            claims=list(pool.map(lambda _:self.store.claim(self.worker,{'profileId':PROFILE}),range(2)))
        self.assertEqual(sum(bool(x['task']) for x in claims),1)
        self.assertEqual(sum(bool(x.get('blocked')) for x in claims),1)

    def test_expired_lease_does_not_requeue_and_late_result_can_resolve(self):
        first,_=self.store.submit(self.ai,payload());second,_=self.store.submit(self.ai,payload('request-0002'))
        claimed=self.store.claim(self.worker,{'profileId':PROFILE})['task']
        self.now+=121
        blocked=self.store.claim(self.worker,{'profileId':PROFILE})
        self.assertIsNone(blocked['task']);self.assertEqual(blocked['blocked']['status'],'attention')
        self.assertTrue(self.store.get_task(self.ai['id'],first['taskId'])['requiresReview'])
        self.assertEqual(self.store.get_task(self.ai['id'],second['taskId'])['status'],'queued')
        body={'profileId':PROFILE,'lease':claimed['lease'],'sequence':1,'status':'completed','results':[result()]}
        done=self.store.update(self.worker,first['taskId'],body)
        self.assertEqual(done['status'],'completed');self.assertFalse(done['requiresReview'])
        self.assertEqual(self.store.update(self.worker,first['taskId'],body)['status'],'completed')
        self.assertEqual(self.store.claim(self.worker,{'profileId':PROFILE})['task']['taskId'],second['taskId'])

    def test_uncertain_result_blocks_new_task_until_acknowledged(self):
        first,_=self.store.submit(self.ai,payload());self.store.submit(self.ai,payload('request-0002'))
        claimed=self.store.claim(self.worker,{'profileId':PROFILE})['task']
        body={'profileId':PROFILE,'lease':claimed['lease'],'sequence':1,'status':'attention','results':[result('uncertain')]}
        self.assertTrue(self.store.update(self.worker,first['taskId'],body)['requiresReview'])
        self.assertIsNone(self.store.claim(self.worker,{'profileId':PROFILE})['task'])
        self.store.acknowledge(first['taskId'])
        self.assertIsNotNone(self.store.claim(self.worker,{'profileId':PROFILE})['task'])
        body['sequence']=2;body['status']='completed';body['results']=[result()]
        with self.assertRaises(ApiError):self.store.update(self.worker,first['taskId'],body)

    def test_repair_refused_for_running_task_and_wrong_profile(self):
        self.store.submit(self.ai,payload())
        with self.assertRaises(ApiError):self.store.rotate(self.ai['id'],'pair')
        self.store.claim(self.worker,{'profileId':PROFILE})
        with self.assertRaises(ApiError):self.store.rotate(self.ai['id'],'pair')
        with self.assertRaises(ApiError):self.store.claim(self.worker,{'profileId':'b'*32})

    def test_repair_rotates_ai_token_to_prevent_old_callers_reaching_new_account(self):
        replacement=self.store.rotate(self.ai['id'],'pair')
        with self.assertRaises(ApiError):self.store.authenticate(self.created['aiToken'],'ai')
        self.assertEqual(self.store.authenticate(replacement['aiToken'],'ai')['id'],self.ai['id'])

    def test_only_queued_task_can_be_cancelled(self):
        queued,_=self.store.submit(self.ai,payload())
        self.assertEqual(self.store.cancel(queued['taskId'],self.ai['id'])['status'],'cancelled')
        self.assertIsNone(self.store.claim(self.worker,{'profileId':PROFILE})['task'])
        running,_=self.store.submit(self.ai,payload('request-0002'))
        self.store.claim(self.worker,{'profileId':PROFILE})
        with self.assertRaises(ApiError):self.store.cancel(running['taskId'],self.ai['id'])

    def test_results_redact_credentials_and_reject_unexpected_progress(self):
        task,_=self.store.submit(self.ai,payload());claimed=self.store.claim(self.worker,{'profileId':PROFILE})['task']
        row=result();row['message']='Bearer hidden-token\nCookie: session=private'
        body={'profileId':PROFILE,'lease':claimed['lease'],'sequence':1,'status':'completed',
              'progress':{'phase':'Bearer hidden-token'},'results':[row]}
        stored=self.store.update(self.worker,task['taskId'],body)
        self.assertNotIn('hidden-token',json.dumps(stored));self.assertNotIn('session=private',json.dumps(stored))
        other,_=self.store.submit(self.ai,payload('request-0002'));claim=self.store.claim(self.worker,{'profileId':PROFILE})['task']
        bad={'profileId':PROFILE,'lease':claim['lease'],'sequence':1,'status':'running','progress':{'cookie':'private'}}
        with self.assertRaises(ApiError):self.store.update(self.worker,other['taskId'],bad)


class HttpTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.store=Store(Path(self.tmp.name)/'http.sqlite3',token_key=TEST_KEY)
        self.secret='test-proxy-secret-'+'x'*32;self.origin='https://example.test'
        self.server=ThreadingHTTPServer(('127.0.0.1',0),make_handler(self.store,self.secret,self.origin))
        self.thread=threading.Thread(target=self.server.serve_forever,daemon=True);self.thread.start()

    def tearDown(self):self.server.shutdown();self.server.server_close();self.thread.join();self.tmp.cleanup()

    def call(self,method,path,body=None,auth=None,admin=False,origin=None):
        headers={}
        if body is not None:headers['Content-Type']='application/json';body=json.dumps(body).encode()
        if auth:headers['Authorization']='Bearer '+auth
        if admin:headers['X-Listing-Admin-Key']=self.secret
        if origin:headers['Origin']=origin
        connection=http.client.HTTPConnection('127.0.0.1',self.server.server_port,timeout=5)
        connection.request(method,path,body,headers);response=connection.getresponse();data=response.read();connection.close()
        return response.status,json.loads(data)

    def test_http_ai_to_worker_round_trip_and_admin_origin(self):
        status,_=self.call('POST','/listing/admin/workers',{'name':'test'},admin=True,origin='https://other.test')
        self.assertEqual(status,403)
        status,created=self.call('POST','/listing/admin/workers',{'name':'测试窗口'},admin=True,origin=self.origin)
        self.assertEqual(status,201)
        status,visible=self.call('GET','/listing/admin/workers',admin=True)
        self.assertEqual((status,visible['workers'][0]['aiToken']),(200,created['aiToken']))
        status,_=self.call('GET','/listing/admin/workers',auth=created['aiToken'])
        self.assertEqual(status,401)
        status,paired=self.call('POST','/listing-api/v1/worker/pair',{'pairCode':created['pairCode'],'profileId':PROFILE})
        self.assertEqual(status,200)
        status,catalog=self.call('GET','/listing-api/v1/catalog',auth=created['aiToken'])
        self.assertEqual(status,200);self.assertNotIn('aiToken',catalog)
        status,task=self.call('POST','/listing-api/v1/tasks',payload(),auth=created['aiToken'])
        self.assertEqual((status,task['status']),(202,'queued'))
        status,claimed=self.call('POST','/listing-api/v1/worker/claim',{'profileId':PROFILE},auth=paired['workerToken'])
        self.assertEqual(status,200);lease=claimed['task']['lease']
        report={'profileId':PROFILE,'lease':lease,'sequence':1,'status':'completed','results':[result()]}
        status,_=self.call('POST','/listing-api/v1/worker/tasks/'+task['taskId'],report,auth=paired['workerToken'])
        self.assertEqual(status,200)
        status,finished=self.call('GET','/listing-api/v1/tasks/'+task['taskId'],auth=created['aiToken'])
        self.assertEqual((status,finished['status'],finished['results'][0]['result']['productId']),(200,'completed','987654321'))
        status,listing=self.call('GET','/listing-api/v1/tasks',auth=created['aiToken'])
        self.assertEqual((status,listing['tasks'][0]['summary']['success']),(200,1))
        self.assertNotIn('results',listing['tasks'][0])
        status,admin_detail=self.call('GET','/listing/admin/tasks/'+task['taskId'],admin=True)
        self.assertEqual((status,len(admin_detail['results'])),(200,1))
        status,_=self.call('GET','/listing-api/v1/tasks/'+task['taskId'],auth=paired['workerToken'])
        self.assertEqual(status,401)

    def test_large_multi_store_result_is_accepted_from_authenticated_worker(self):
        _,created=self.call('POST','/listing/admin/workers',{'name':'窗口'},admin=True,origin=self.origin)
        _,paired=self.call('POST','/listing-api/v1/worker/pair',{'pairCode':created['pairCode'],'profileId':PROFILE})
        _,task=self.call('POST','/listing-api/v1/tasks',payload(),auth=created['aiToken'])
        _,claimed=self.call('POST','/listing-api/v1/worker/claim',{'profileId':PROFILE},auth=paired['workerToken'])
        rows=[{**result(),'productId':str(100000000+i),'message':'x'*400} for i in range(1500)]
        report={'profileId':PROFILE,'lease':claimed['task']['lease'],'sequence':1,'status':'completed','results':rows}
        self.assertGreater(len(json.dumps(report).encode()),512000)
        status,finished=self.call('POST','/listing-api/v1/worker/tasks/'+task['taskId'],report,auth=paired['workerToken'])
        self.assertEqual(status,200);self.assertEqual(len(finished['results']),1500)

if __name__=='__main__':unittest.main()
