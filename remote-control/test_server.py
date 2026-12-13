import concurrent.futures
import http.client
import json
import tempfile
import threading
import unittest
from pathlib import Path
from http.server import ThreadingHTTPServer
from cryptography.fernet import Fernet

from server import ApiError, Store, make_handler

PROFILE='a'*32
GROUP='12345678-1234-1234-1234-123456789012'

def payload(request='request-0001'):
    return {'requestId':request,'saleType':1,'targets':[{'shopId':'123','groupId':GROUP,'freightId':'77','count':1}]}

def result(status='success'):
    return {'shopId':'123','shopName':'店铺','productId':'manual:123456789','title':'测试商品',
            'status':status,'message':'','result':{'productId':'987654321'} if status=='success' else None}

class StoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.now=10000
        self.token_key=Fernet.generate_key()
        self.store=Store(Path(self.tmp.name)/'listing.sqlite3',token_key=self.token_key,now=lambda:self.now)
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

    def test_visible_token_remains_encrypted_and_survives_restart(self):
        self.assertEqual(self.store.workers()[0]['aiToken'],self.created['aiToken'])
        reopened=Store(Path(self.tmp.name)/'listing.sqlite3',token_key=self.token_key)
        self.assertEqual(reopened.workers()[0]['aiToken'],self.created['aiToken'])
        with self.assertRaises(ValueError):Store(Path(self.tmp.name)/'listing.sqlite3',token_key=Fernet.generate_key())
        self.assertEqual(self.store.authenticate(self.created['aiToken'],'ai')['id'],self.ai['id'])

    def test_existing_visible_token_database_migrates_without_losing_tasks(self):
        task,_=self.store.submit(self.ai,payload())
        with self.store.connection() as db:db.execute('ALTER TABLE tasks DROP COLUMN stop_requested')
        updated=Store(Path(self.tmp.name)/'listing.sqlite3',token_key=self.token_key)
        self.assertEqual(updated.workers()[0]['aiToken'],self.created['aiToken'])
        saved=updated.get_task(self.ai['id'],task['taskId'])
        self.assertEqual(saved['status'],'queued');self.assertFalse(saved['stopRequested'])
        self.assertEqual(updated.authenticate(self.created['aiToken'],'ai')['id'],self.ai['id'])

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

    def test_unpaired_legacy_token_cannot_create_new_stranded_tasks(self):
        existing,_=self.store.submit(self.ai,payload())
        with self.store.connection() as db:
            db.execute('UPDATE workers SET worker_hash=NULL,profile_id=NULL WHERE id=?',(self.ai['id'],))
        old_ai=self.store.authenticate(self.created['aiToken'],'ai')
        repeated,created=self.store.submit(old_ai,payload())
        self.assertFalse(created);self.assertEqual(repeated['taskId'],existing['taskId'])
        for submit in (self.store.submit,self.store.submit_batch):
            with self.assertRaises(ApiError) as error:submit(old_ai,payload('new-unpaired-task'))
            self.assertEqual(error.exception.status,409)
        self.assertEqual(self.store.get_task(old_ai['id'],existing['taskId'])['status'],'queued')

    def test_parallel_claims_different_stores_while_same_store_waits(self):
        def for_shop(request,shop):
            body=payload(request);body['targets'][0]['shopId']=shop;return body
        first,_=self.store.submit(self.ai,for_shop('first-0001','123'))
        same,_=self.store.submit(self.ai,for_shop('same-00001','123'))
        other,_=self.store.submit(self.ai,for_shop('other-0001','456'))
        mode={'profileId':PROFILE,'parallel':True}
        a=self.store.claim(self.worker,mode)['task']
        b=self.store.claim(self.worker,mode)['task']
        self.assertEqual((a['taskId'],b['taskId']),(first['taskId'],other['taskId']))
        self.assertIsNone(self.store.claim(self.worker,mode)['task'])
        self.assertEqual(self.store.get_task(self.ai['id'],same['taskId'])['status'],'queued')
        self.store.update(self.worker,first['taskId'],{'profileId':PROFILE,'lease':a['lease'],
            'sequence':1,'status':'completed','results':[result()]})
        self.assertEqual(self.store.claim(self.worker,mode)['task']['taskId'],same['taskId'])

    def test_batch_creates_independent_shop_tasks_atomically_and_idempotently(self):
        body=payload('batch-000001');body['targets']=[{'shopId':str(1000+i),'groupId':GROUP,'freightId':str(2000+i),'count':300} for i in range(50)]
        body['candidates']={GROUP:[str(100000000+i) for i in range(300)]}
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            responses=list(pool.map(lambda _:self.store.submit_batch(self.ai,body),range(2)))
        self.assertEqual(sorted(created for _,created in responses),[False,True])
        a,b=(response[0]['tasks'] for response in responses)
        self.assertEqual([row['taskId'] for row in a],[row['taskId'] for row in b]);self.assertEqual(len(a),50)
        self.assertTrue(all(len(row['targets'])==1 for row in a))
        changed={**body,'targets':body['targets'][:-1]}
        with self.assertRaises(ApiError) as error:self.store.submit_batch(self.ai,changed)
        self.assertEqual(error.exception.status,409)
        with self.assertRaises(ApiError):self.store.submit(self.ai,payload('batch-000001'))
        mode={'profileId':PROFILE,'parallel':True}
        first=self.store.claim(self.worker,mode)['task'];second=self.store.claim(self.worker,mode)['task']
        self.assertEqual(len(first['payload']['candidates'][GROUP]),300)
        self.assertNotEqual(first['payload']['targets'][0]['shopId'],second['payload']['targets'][0]['shopId'])
        self.store.request_stop(first['taskId'],self.ai['id'])
        self.assertTrue(self.store.heartbeat(self.worker,{'profileId':PROFILE,'taskId':first['taskId'],'lease':first['lease']})['task']['stopRequested'])
        self.assertFalse(self.store.heartbeat(self.worker,{'profileId':PROFILE,'taskId':second['taskId'],'lease':second['lease']})['task']['stopRequested'])
        self.assertIsNotNone(self.store.claim(self.worker,mode)['task'])

    def test_reported_item_does_not_reserve_this_shop_or_another_shop(self):
        first,_=self.store.submit(self.ai,payload())
        claimed=self.store.claim(self.worker,{'profileId':PROFILE,'parallel':True})['task']
        self.store.update(self.worker,first['taskId'],{'profileId':PROFILE,'lease':claimed['lease'],
            'sequence':1,'status':'attention','results':[result('uncertain')]})
        same,_=self.store.submit(self.ai,payload('same-00001'))
        other=payload('other-0001');other['targets'][0]['shopId']='456'
        other,_=self.store.submit(self.ai,other)
        claim=self.store.claim(self.worker,{'profileId':PROFILE,'parallel':True})['task']
        self.assertEqual(claim['taskId'],same['taskId'])
        self.assertEqual(self.store.claim(self.worker,{'profileId':PROFILE,'parallel':True})['task']['taskId'],other['taskId'])
        self.assertEqual(self.store.recent_tasks()[-1]['summary'],{'uncertain':1})

    def test_parallel_claim_respects_locally_running_store(self):
        first,_=self.store.submit(self.ai,payload())
        other=payload('other-0001');other['targets'][0]['shopId']='456'
        other,_=self.store.submit(self.ai,other)
        claim=self.store.claim(self.worker,{'profileId':PROFILE,'parallel':True,'busyShops':['123']})['task']
        self.assertEqual(claim['taskId'],other['taskId'])
        self.assertEqual(self.store.get_task(self.ai['id'],first['taskId'])['status'],'queued')

    def test_other_browser_same_shop_waits_and_reads_shared_outcome(self):
        other=self.store.create_worker({'name':'另一浏览器'})
        paired=self.store.pair({'pairCode':other['pairCode'],'profileId':'b'*32})
        other_ai=self.store.authenticate(other['aiToken'],'ai')
        other_worker=self.store.authenticate(paired['workerToken'],'worker')
        first,_=self.store.submit(self.ai,payload('global-first'))
        same,_=self.store.submit(other_ai,payload('global-second'))
        another=payload('global-third');another['targets'][0]['shopId']='456'
        another,_=self.store.submit(other_ai,another)
        a=self.store.claim(self.worker,{'profileId':PROFILE,'parallel':True})['task']
        b=self.store.claim(other_worker,{'profileId':'b'*32,'parallel':True})['task']
        self.assertEqual((a['taskId'],b['taskId']),(first['taskId'],another['taskId']))
        self.assertEqual(self.store.get_task(other_ai['id'],same['taskId'])['status'],'queued')
        self.store.update(self.worker,first['taskId'],{'profileId':PROFILE,'lease':a['lease'],
            'sequence':1,'status':'completed','results':[result()]})
        shared=self.store.listing_history(other_worker,{'profileId':'b'*32,'shopId':'123','productIds':['manual:123456789']})
        self.assertEqual(shared['items'],[{'productId':'manual:123456789','state':'success'}])
        self.assertEqual(self.store.claim(other_worker,{'profileId':'b'*32,'parallel':True})['task']['taskId'],same['taskId'])

    def test_outcome_migration_preserves_existing_successes(self):
        task,_=self.store.submit(self.ai,payload())
        lease=self.store.claim(self.worker,{'profileId':PROFILE})['task']['lease']
        self.store.update(self.worker,task['taskId'],{'profileId':PROFILE,'lease':lease,
            'sequence':1,'status':'completed','results':[result()]})
        with self.store.connection() as db:db.execute('DROP TABLE listing_outcomes')
        updated=Store(Path(self.tmp.name)/'listing.sqlite3',token_key=self.token_key)
        shared=updated.listing_history(self.worker,{'profileId':PROFILE,'shopId':'123','productIds':['manual:123456789']})
        self.assertEqual(shared['items'],[{'productId':'manual:123456789','state':'success'}])

    def test_stop_is_scoped_to_one_task_and_preserves_uncertain_results(self):
        first,_=self.store.submit(self.ai,payload())
        other=payload('other-stop-1');other['targets'][0]['shopId']='456'
        other,_=self.store.submit(self.ai,other)
        a=self.store.claim(self.worker,{'profileId':PROFILE,'parallel':True})['task']
        b=self.store.claim(self.worker,{'profileId':PROFILE,'parallel':True})['task']
        stopped=self.store.request_stop(first['taskId'],self.ai['id'])
        self.assertTrue(stopped['stopRequested'])
        self.assertTrue(self.store.heartbeat(self.worker,{'profileId':PROFILE,'taskId':first['taskId'],'lease':a['lease']})['task']['stopRequested'])
        self.assertFalse(self.store.heartbeat(self.worker,{'profileId':PROFILE,'taskId':other['taskId'],'lease':b['lease']})['task']['stopRequested'])
        report={'profileId':PROFILE,'lease':a['lease'],'sequence':1,'status':'attention','results':[result('uncertain')]}
        self.assertFalse(self.store.update(self.worker,first['taskId'],report)['requiresReview'])
        self.assertEqual(self.store.get_task(self.ai['id'],first['taskId'])['results'][0]['status'],'uncertain')
        self.assertEqual(self.store.get_task(self.ai['id'],other['taskId'])['status'],'running')
        queued,_=self.store.submit(self.ai,payload('queued-stop1'))
        self.assertEqual(self.store.request_stop(queued['taskId'],self.ai['id'])['status'],'cancelled')
        other_worker=self.store.create_worker({'name':'其他窗口'})
        other_ai=self.store.authenticate(other_worker['aiToken'],'ai')
        with self.assertRaises(ApiError):self.store.request_stop(other['taskId'],other_ai['id'])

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

    def test_finished_item_review_is_not_a_store_lock_after_restart(self):
        first,_=self.store.submit(self.ai,payload());self.store.submit(self.ai,payload('request-0002'))
        claimed=self.store.claim(self.worker,{'profileId':PROFILE})['task']
        body={'profileId':PROFILE,'lease':claimed['lease'],'sequence':1,'status':'attention','results':[result('uncertain')]}
        body['requiresReview']=True
        saved=self.store.update(self.worker,first['taskId'],body)
        self.assertFalse(saved['requiresReview'])
        self.assertEqual(saved['status'],'attention')
        self.assertEqual(saved['results'][0]['status'],'uncertain')
        self.store=Store(self.store.filename,token_key=self.token_key,now=lambda:self.now)
        self.assertEqual(self.store.update(self.worker,first['taskId'],body),saved)
        self.assertEqual(self.store.listing_history(self.worker,{'profileId':PROFILE,'shopId':'123',
            'productIds':['manual:123456789']})['items'],[{'productId':'manual:123456789','state':'uncertain'}])
        self.assertIsNotNone(self.store.claim(self.worker,{'profileId':PROFILE})['task'])
        body['sequence']=2;body['status']='completed';body['results']=[result()]
        with self.assertRaises(ApiError):self.store.update(self.worker,first['taskId'],body)

    def test_interruption_without_item_evidence_still_blocks_until_recovery(self):
        first,_=self.store.submit(self.ai,payload())
        self.store.submit(self.ai,payload('request-0002'))
        claim=self.store.claim(self.worker,{'profileId':PROFILE})['task']
        body={'profileId':PROFILE,'lease':claim['lease'],'sequence':1,'status':'attention','requiresReview':True}
        self.assertTrue(self.store.update(self.worker,first['taskId'],body)['requiresReview'])
        self.assertIsNone(self.store.claim(self.worker,{'profileId':PROFILE,'parallel':True})['task'])
        self.store.acknowledge(first['taskId'])
        self.assertIsNotNone(self.store.claim(self.worker,{'profileId':PROFILE})['task'])

    def test_previous_item_hold_and_expired_worker_survive_upgrade_differently(self):
        original,_=self.store.submit(self.ai,payload())
        task=self.store.claim(self.worker,{'profileId':PROFILE})['task']
        self.store.update(self.worker,task['taskId'],{'profileId':PROFILE,'lease':task['lease'],
            'sequence':1,'status':'attention','results':[result('uncertain')]})
        with self.store.connection() as db:
            db.execute("UPDATE tasks SET hold=1 WHERE id=?",(original['taskId'],))
        other=self.store.create_worker({'name':'其他窗口'})
        pair=self.store.pair({'pairCode':other['pairCode'],'profileId':'b'*32})
        worker=self.store.authenticate(pair['workerToken'],'worker')
        ai=self.store.authenticate(other['aiToken'],'ai')
        next_task,_=self.store.submit(ai,payload('other-queued-1'))
        for _ in range(2):
            self.store=Store(self.store.filename,token_key=self.token_key,now=lambda:self.now)
        self.assertEqual(self.store.claim(worker,{'profileId':'b'*32,'parallel':True})['task']['taskId'],next_task['taskId'])
        self.assertEqual(self.store.listing_history(worker,{'profileId':'b'*32,'shopId':'123',
            'productIds':['manual:123456789']})['items'][0]['state'],'uncertain')
        self.now+=121
        self.store.submit(self.ai,payload('queued-after-expiry'))
        self.store=Store(self.store.filename,token_key=self.token_key,now=lambda:self.now)
        self.assertIsNone(self.store.claim(self.worker,{'profileId':PROFILE,'parallel':True})['task'])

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
        self.tmp=tempfile.TemporaryDirectory();self.store=Store(Path(self.tmp.name)/'http.sqlite3',token_key=Fernet.generate_key())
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
        status,paired=self.call('POST','/listing-api/v1/worker/pair',{'pairCode':created['pairCode'],'profileId':PROFILE})
        self.assertEqual(status,200)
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

    def test_http_batch_returns_one_task_per_shop_with_same_ai_token(self):
        _,created=self.call('POST','/listing/admin/workers',{'name':'窗口'},admin=True,origin=self.origin)
        body=payload('http-batch01');body['targets'].append({'shopId':'456','groupId':GROUP,'freightId':'88','count':2})
        status,_=self.call('POST','/listing-api/v1/tasks/batch',body,auth=created['aiToken'])
        self.assertEqual(status,409)
        status,_=self.call('POST','/listing-api/v1/worker/pair',{'pairCode':created['pairCode'],'profileId':PROFILE})
        self.assertEqual(status,200)
        status,first=self.call('POST','/listing-api/v1/tasks/batch',body,auth=created['aiToken'])
        self.assertEqual(status,202);self.assertEqual(len(first['tasks']),2)
        self.assertNotEqual(first['tasks'][0]['taskId'],first['tasks'][1]['taskId'])
        status,repeated=self.call('POST','/listing-api/v1/tasks/batch',body,auth=created['aiToken'])
        self.assertEqual(status,200);self.assertEqual(first,repeated)
        status,_=self.call('POST','/listing-api/v1/tasks/batch',body)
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
