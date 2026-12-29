import http.client
import concurrent.futures
import json
import tempfile
import threading
import unittest
from unittest.mock import patch
from pathlib import Path

from cryptography.fernet import Fernet
from relay_contract import ApiError
from relay_http import RelayHTTPServer, make_handler
from relay_store import Store
from receipt_contract import ReceiptPolicy
from receipt_store import ReceiptStore
from scoped_access import ScopedAccess
from installation_access import InstallationAccess


GROUP = '12345678-1234-1234-1234-123456789012'


class ScopedAccessTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.key = Fernet.generate_key()
        self.now = 10000
        self.path = Path(self.tmp.name) / 'listing.sqlite3'
        self.store = Store(self.path, token_key=self.key, now=lambda: self.now)
        self.access = ScopedAccess(self.store)
        self.windows = []
        for n in range(3):
            entry = self.store.create_worker({'name': f'窗口 {n}'})
            paired = self.store.pair({'pairCode': entry['pairCode'], 'profileId': str(n + 1) * 32})
            self.windows.append((entry, paired))

    def tearDown(self):
        self.tmp.cleanup()

    def create(self, ids=None, permissions=None):
        return self.access.create({'name': 'AI 一', 'permissions': permissions or ['window.read', 'task.read', 'task.create'],
                                   'windowIds': ids, 'expiresAt': None})

    def test_unified_key_only_sees_bound_windows_and_still_checks_actions(self):
        first, second, third = [item[0]['workerId'] for item in self.windows]
        key = 'syai_' + 'x' * 43
        rights = {'permissions': ['window.read', 'task.read'], 'windowIds': [first, second]}
        with patch('unified_access.unified_access', return_value=rights):
            self.assertCountEqual([v['windowId'] for v in self.access.windows(key)], [first, second])
            self.assertEqual(self.access.authorize(key, 'task.read', first)['id'], first)
            for operation, window in [('task.read', third), ('task.create', first)]:
                with self.assertRaises(ApiError) as denied:
                    self.access.authorize(key, operation, window)
                self.assertEqual(denied.exception.status, 403)

    def test_multiple_windows_reveal_and_edit_without_replacing_existing_tokens(self):
        first, second, third = [item[0]['workerId'] for item in self.windows]
        issued = self.create([first, second])
        secret, identifier = issued['token'], issued['record']['id']
        self.assertCountEqual([row['windowId'] for row in self.access.windows(secret)], [first, second])
        self.assertEqual(self.access.authorize(secret, 'task.create', second)['id'], second)
        with self.assertRaises(ApiError) as denied:
            self.access.authorize(secret, 'task.create', third)
        self.assertEqual(denied.exception.status, 403)
        self.access.update(identifier, {'windowIds': [second, third]})
        self.assertEqual(self.access.reveal(identifier)['token'], secret)
        self.assertEqual(self.access.authorize(secret, 'task.create', third)['id'], third)
        self.assertEqual(self.store.authenticate(self.windows[0][0]['aiToken'], 'ai')['id'], first)
        self.assertEqual(self.store.authenticate(self.windows[0][1]['workerToken'], 'worker')['id'], first)
        reopened = ScopedAccess(Store(self.path, token_key=self.key, now=lambda: self.now))
        self.assertEqual(reopened.reveal(identifier)['token'], secret)
        self.assertNotIn(secret, json.dumps(reopened.list()))

    def test_legacy_tokens_remain_viewable_without_exposing_them_in_lists(self):
        legacy = self.access.legacy_list()
        self.assertEqual(len(legacy), 3)
        self.assertTrue(all(item['paired'] for item in legacy))
        orphan = self.store.create_worker({'name': '未接入旧窗口'})
        self.assertFalse(next(item for item in self.access.legacy_list() if item['id'] == orphan['workerId'])['paired'])
        for worker, _ in self.windows:
            self.assertNotIn(worker['aiToken'], json.dumps(legacy))
            self.assertEqual(self.access.legacy_reveal(worker['workerId'])['token'], worker['aiToken'])
        with self.assertRaises(ApiError): self.access.legacy_reveal('f' * 32)

    def test_revoke_legacy_keeps_worker_tasks_scoped_access_and_installation(self):
        old, paired = self.windows[0]
        worker_id = old['workerId']
        worker = self.store.authenticate(paired['workerToken'], 'worker')
        installation = InstallationAccess(self.store)
        installed = installation.bootstrap(worker, paired['workerToken'], {
            'installationId': 'e' * 32, 'profileId': '1' * 32, 'accountKey': 'a' * 64,
        })
        token = self.create([worker_id], ['window.read', 'task.read'])['token']
        task, _ = self.store.submit(self.store.authenticate(old['aiToken'], 'ai'), {
            'requestId': 'legacy-revoke-preserve-01', 'saleType': 1,
            'targets': [{'shopId': '123', 'groupId': GROUP, 'freightId': '77', 'count': 1}],
        })
        pending, _ = self.store.submit(self.store.authenticate(old['aiToken'], 'ai'), {
            'requestId': 'legacy-revoke-preserve-02', 'saleType': 1,
            'targets': [{'shopId': '456', 'groupId': GROUP, 'freightId': '77', 'count': 1}],
        })
        with self.store.connection() as db:
            db.execute("UPDATE tasks SET status='attention',hold=1 WHERE id=?", (pending['taskId'],))
            before = [tuple(row) for row in db.execute('SELECT * FROM tasks ORDER BY id')]

        self.access.revoke(worker_id)
        self.access.revoke(worker_id)  # A repeated request is harmless.

        with self.assertRaises(ApiError) as revoked:
            self.store.authenticate(old['aiToken'], 'ai')
        self.assertEqual(revoked.exception.status, 401)
        with self.assertRaises(ApiError): self.access.legacy_reveal(worker_id)
        self.assertNotIn(worker_id, [item['id'] for item in self.access.legacy_list()])
        self.assertEqual(self.store.authenticate(paired['workerToken'], 'worker')['id'], worker_id)
        self.assertEqual(self.access.authorize(token, 'task.read', worker_id)['id'], worker_id)
        self.assertEqual(self.store.get_task(worker_id, task['taskId'])['status'], 'queued')
        self.assertEqual(self.store.get_task(worker_id, pending['taskId'])['status'], 'attention')
        self.assertEqual(self.store.authenticate(self.windows[1][0]['aiToken'], 'ai')['id'], self.windows[1][0]['workerId'])
        extra = installation.register(installed['installationToken'], {
            'installationId': 'e' * 32, 'profileId': 'f' * 32,
            'accountKey': 'b' * 64, 'name': '稍后加入的窗口',
        })
        self.assertEqual(self.store.authenticate(extra['workerToken'], 'worker')['id'], extra['workerId'])
        with self.store.connection() as db:
            self.assertEqual(before, [tuple(row) for row in db.execute('SELECT * FROM tasks ORDER BY id')])
            events = db.execute("SELECT action FROM listing_access_events WHERE token_id=? AND action='legacy_revoke'", (worker_id,)).fetchall()
        self.assertEqual(len(events), 1)

    def test_erase_keeps_window_and_never_reuses_a_rotated_legacy_grant(self):
        old, paired = self.windows[0]
        legacy = next(x for x in self.access.legacy_list() if x['id'] == old['workerId'])
        ref = 'legacy:' + legacy['id'] + ':' + legacy['grantVersion']
        first, second = self.create(), self.create()
        refs = [first['record']['id'], ref]
        check = self.access.delete_grants({'refs': refs, 'checkOnly': True})
        self.assertEqual(check, {'checked': refs, 'absent': []})
        with self.assertRaises(ApiError):
            self.access.delete_grants({'refs': [refs[0], ref[:-32] + '0' * 32], 'checkOnly': False})
        self.access.authorize(first['token'], 'window.read')
        for _ in range(2):
            self.assertEqual(self.access.delete_grants({'refs': refs, 'checkOnly': False}), {'deleted': refs})
        with self.assertRaises(ApiError):
            self.access.authorize(first['token'], 'window.read')
        with self.assertRaises(ApiError):
            self.store.authenticate(old['aiToken'], 'ai')
        self.store.authenticate(paired['workerToken'], 'worker')
        self.access.authorize(second['token'], 'window.read')
        with self.store.connection() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM workers").fetchone()[0], 3)
            self.assertEqual(db.execute("SELECT count(*) FROM listing_access_events WHERE action LIKE '%delete%'").fetchone()[0], 2)

    def test_revoke_unpaired_legacy_invalidates_old_pair_code(self):
        old = self.store.create_worker({'name': '未接入旧窗口'})
        self.access.revoke(old['workerId'])
        with self.assertRaises(ApiError) as denied:
            self.store.pair({'pairCode': old['pairCode'], 'profileId': 'd' * 32})
        self.assertEqual(denied.exception.status, 401)
        self.assertNotIn(old['workerId'], [item['id'] for item in self.access.legacy_list()])

    def test_revoke_rejects_ambiguous_token_id(self):
        worker_id = self.windows[0][0]['workerId']
        scoped = self.create([worker_id])
        with self.store.connection() as db:
            db.execute('UPDATE listing_access_tokens SET id=? WHERE id=?', (worker_id, scoped['record']['id']))
        with self.assertRaises(ApiError) as collision:
            self.access.revoke(worker_id)
        self.assertEqual(collision.exception.status, 409)
        self.assertEqual(self.store.authenticate(self.windows[0][0]['aiToken'], 'ai')['id'], worker_id)
        self.assertEqual(self.access.authorize(scoped['token'], 'task.read', worker_id)['id'], worker_id)

    def test_scope_permissions_expiry_disable_and_revoke(self):
        first = self.windows[0][0]['workerId']
        issued = self.create([first], ['window.read'])
        identifier, secret = issued['record']['id'], issued['token']
        with self.assertRaises(ApiError) as denied:
            self.access.authorize(secret, 'task.create', first)
        self.assertEqual(denied.exception.status, 403)
        self.access.update(identifier, {'enabled': False})
        with self.assertRaises(ApiError): self.access.windows(secret)
        self.access.update(identifier, {'enabled': True, 'expiresAt': self.now + 10})
        self.assertEqual(len(self.access.windows(secret)), 1)
        self.now += 10
        with self.assertRaises(ApiError): self.access.windows(secret)
        self.assertEqual(self.access.reveal(identifier)['token'], secret)
        self.access.revoke(identifier)
        with self.assertRaises(ApiError): self.access.reveal(identifier)

    def test_explicit_all_windows_and_invalid_scopes(self):
        with self.assertRaises(ApiError): self.access.create({'name': 'AI', 'permissions': ['task.read']})
        with self.assertRaises(ApiError): self.create([])
        with self.assertRaises(ApiError): self.create(['f' * 32])
        with self.assertRaises(ApiError): self.create(None, ['unknown'])
        issued = self.create(None)
        self.assertEqual(len(self.access.windows(issued['token'])), 3)
        restricted = self.create([self.windows[0][0]['workerId']])
        added = self.store.create_worker({'name': '稍后接入的窗口'})
        self.store.pair({'pairCode': added['pairCode'], 'profileId': 'e' * 32})
        self.assertEqual(len(self.access.windows(issued['token'])), 4)
        self.assertEqual(len(self.access.windows(restricted['token'])), 1)
        with self.assertRaises(ApiError): self.access.authorize(restricted['token'], 'task.create', added['workerId'])


class ScopedHttpTests(ScopedAccessTests):
    def setUp(self):
        super().setUp()
        self.admin = 'synthetic-listing-admin-key-' + 'x' * 32
        self.origin = 'https://example.test'
        self.server = RelayHTTPServer(('127.0.0.1', 0), make_handler(self.store, self.admin, self.origin))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown(); self.server.server_close(); self.thread.join()
        super().tearDown()

    def call(self, method, path, body=None, bearer=None, admin=False, origin=None):
        headers = {}
        if body is not None: headers['Content-Type'] = 'application/json'; body = json.dumps(body).encode()
        if bearer: headers['Authorization'] = 'Bearer ' + bearer
        if admin: headers['X-Listing-Admin-Key'] = self.admin
        if origin: headers['Origin'] = origin
        connection = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=5)
        connection.request(method, path, body, headers)
        response = connection.getresponse(); data = response.read(); connection.close()
        return response.status, json.loads(data) if data else None

    def test_scoped_api_routes_tasks_to_the_selected_window_and_keeps_legacy_working(self):
        first, second, third = [item[0]['workerId'] for item in self.windows]
        body = {'name': 'AI', 'permissions': ['window.read', 'task.read', 'task.create'], 'windowIds': [first, second]}
        self.assertEqual(self.call('POST', '/listing/admin/ai-tokens', body, admin=True, origin='https://other.test')[0], 403)
        status, issued = self.call('POST', '/listing/admin/ai-tokens', body, admin=True, origin=self.origin)
        self.assertEqual(status, 201)
        secret = issued['token']
        status, listed = self.call('GET', '/listing-api/v1/windows', bearer=secret)
        self.assertEqual(status, 200)
        self.assertCountEqual([row['windowId'] for row in listed['windows']], [first, second])
        payload = {'requestId': 'scope-test-001', 'saleType': 1,
                   'targets': [{'shopId': '123', 'groupId': GROUP, 'freightId': '77', 'count': 1}]}
        status, task = self.call('POST', f'/listing-api/v1/windows/{second}/tasks', payload, bearer=secret)
        self.assertEqual((status, task['status']), (202, 'queued'))
        self.assertEqual(self.call('GET', f'/listing-api/v1/windows/{first}/tasks/{task["taskId"]}', bearer=secret)[0], 404)
        self.assertEqual(self.call('GET', f'/listing-api/v1/windows/{second}/tasks/{task["taskId"]}', bearer=secret)[0], 200)
        self.assertEqual(self.call('POST', f'/listing-api/v1/windows/{third}/tasks', payload, bearer=secret)[0], 403)
        self.assertEqual(self.call('POST', f'/listing-api/v1/windows/{second}/tasks/{task["taskId"]}/stop', {}, bearer=secret)[0], 403)
        self.assertEqual(self.call('GET', '/listing-api/v1/catalog', bearer=self.windows[0][0]['aiToken'])[0], 200)
        identifier = issued['record']['id']
        self.assertEqual(self.call('POST', f'/listing/admin/ai-tokens/{identifier}/reveal', {}, admin=True, origin=self.origin)[1]['token'], secret)
        old = self.windows[0][0]
        self.assertNotIn(old['aiToken'], json.dumps(self.call('GET', '/listing/admin/legacy-ai-tokens', admin=True)[1]))
        self.assertEqual(self.call('POST', f'/listing/admin/legacy-ai-tokens/{old["workerId"]}/reveal', {}, admin=True, origin=self.origin)[1]['token'], old['aiToken'])
        self.assertEqual(self.call('DELETE', f'/listing/admin/ai-tokens/{identifier}', admin=True, origin=self.origin)[0], 204)
        self.assertEqual(self.call('GET', '/listing-api/v1/windows', bearer=secret)[0], 401)
        self.assertEqual(self.store.get_task(second, task['taskId'])['status'], 'queued')

    def test_legacy_revoke_requires_admin_and_keeps_worker_connected(self):
        old, paired = self.windows[0]
        route = f'/listing/admin/ai-tokens/{old["workerId"]}'
        self.assertEqual(self.call('DELETE', route)[0], 401)
        self.assertEqual(self.call('DELETE', route, admin=True, origin='https://other.test')[0], 403)
        self.assertEqual(self.call('DELETE', route, admin=True, origin=self.origin)[0], 204)
        self.assertEqual(self.call('GET', '/listing-api/v1/catalog', bearer=old['aiToken'])[0], 401)
        self.assertEqual(self.call('POST', '/listing-api/v1/worker/heartbeat',
                                   {'profileId': '1' * 32}, bearer=paired['workerToken'])[0], 200)

    def test_many_windows_keep_tasks_and_idempotency_isolated(self):
        ids = [item[0]['workerId'] for item in self.windows]
        for n in range(22):
            worker = self.store.create_worker({'name': f'模拟窗口 {n}'})
            self.store.pair({'pairCode': worker['pairCode'], 'profileId': f'{n + 100:032x}'})
            ids.append(worker['workerId'])
        secret = self.create(ids, ['window.read', 'task.create', 'task.read', 'task.stop'])['token']
        payload = {'requestId': 'scope-many-windows-01', 'saleType': 1,
                   'targets': [{'shopId': '123', 'groupId': GROUP, 'freightId': '77', 'count': 1}]}

        def submit(window_id):
            return self.call('POST', f'/listing-api/v1/windows/{window_id}/tasks', payload, bearer=secret)

        with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
            first = list(pool.map(submit, ids))
            repeated = list(pool.map(submit, ids))
        self.assertTrue(all(status == 202 for status, _ in first))
        self.assertTrue(all(status == 200 for status, _ in repeated))
        task_ids = [task['taskId'] for _, task in first]
        self.assertEqual(len(set(task_ids)), len(ids))
        self.assertEqual(task_ids, [task['taskId'] for _, task in repeated])
        self.assertEqual(self.call('GET', f'/listing-api/v1/windows/{ids[1]}/tasks/{task_ids[0]}', bearer=secret)[0], 404)
        self.assertEqual(self.call('POST', f'/listing-api/v1/windows/{ids[0]}/tasks/{task_ids[0]}/cancel', {}, bearer=secret)[0], 200)
        self.assertEqual(self.call('GET', f'/listing-api/v1/windows/{ids[1]}/tasks/{task_ids[1]}', bearer=secret)[1]['status'], 'queued')

    def test_existing_database_migrates_without_changing_legacy_credential_or_task(self):
        first = self.windows[0][0]
        worker = self.store.authenticate(first['aiToken'], 'ai')
        payload = {'requestId': 'legacy-migration-01', 'saleType': 1,
                   'targets': [{'shopId': '123', 'groupId': GROUP, 'freightId': '77', 'count': 1}]}
        task, _ = self.store.submit(worker, payload)
        # This isolated database simulates a pre-upgrade installation.
        with self.store.connection() as db:
            for name in ('listing_access_events', 'listing_access_tokens', 'listing_installation_windows', 'listing_installations'):
                db.execute('DROP TABLE ' + name)
        upgraded = Store(self.path, token_key=self.key, now=lambda: self.now)
        self.assertEqual(upgraded.authenticate(first['aiToken'], 'ai')['id'], first['workerId'])
        self.assertEqual(upgraded.get_task(first['workerId'], task['taskId'])['status'], 'queued')
        self.assertEqual(ScopedAccess(upgraded).list(), [])

    def test_unconfigured_window_cannot_silently_accept_scoped_tasks(self):
        first, second = [item[0]['workerId'] for item in self.windows[:2]]
        policy = ReceiptPolicy({'workers': {first: {'https://library.example': ['123']}}})
        receipts = ReceiptStore(self.store, policy)
        self.server.shutdown(); self.server.server_close(); self.thread.join()
        self.server = RelayHTTPServer(('127.0.0.1', 0), make_handler(self.store, self.admin, self.origin, receipts))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True); self.thread.start()
        secret = self.create([first, second])['token']
        status, data = self.call('GET', '/listing-api/v1/windows', bearer=secret)
        self.assertEqual(status, 200)
        self.assertEqual({row['windowId']: row['receiptConfigured'] for row in data['windows']}, {first: False, second: False})
        payload = {'requestId': 'receipt-scope-001', 'saleType': 1,
                   'targets': [{'shopId': '123', 'groupId': GROUP, 'freightId': '77', 'count': 1}]}
        # An old or not-yet-synchronized window cannot receive the new token's jobs.
        self.assertEqual(self.call('POST', f'/listing-api/v1/windows/{first}/tasks', payload, bearer=secret)[0], 409)
        for _, paired in self.windows[:2]:
            worker = self.store.authenticate(paired['workerToken'], 'worker')
            self.store.heartbeat(worker, {'profileId': paired['profileId'], 'catalog': {'libraryBase': 'https://library.example'}})
        _, data = self.call('GET', '/listing-api/v1/windows', bearer=secret)
        self.assertEqual({row['windowId']: row['receiptConfigured'] for row in data['windows']}, {first: True, second: False})
        self.assertEqual(self.call('POST', f'/listing-api/v1/windows/{second}/tasks', payload, bearer=secret)[0], 403)
        self.assertEqual(self.store.recent_tasks(second), [])
        status, task = self.call('POST', f'/listing-api/v1/windows/{first}/tasks', payload, bearer=secret)
        self.assertEqual(status, 202)
        paired = self.windows[0][1]
        worker = self.store.authenticate(paired['workerToken'], 'worker')
        self.assertIsNone(self.store.claim(worker, {'profileId': paired['profileId'], 'parallel': True})['task'])
        claim = self.store.claim(worker, {'profileId': paired['profileId'], 'parallel': True, 'scopedLibraryVersion': 1})
        self.assertEqual(claim['task']['payload']['expectedLibraryBase'], 'https://library.example')
        self.assertEqual(claim['task']['taskId'], task['taskId'])
        batch = {'requestId': 'receipt-batch-001', 'saleType': 1,
                 'closure': {'batchId': GROUP, 'libraryBase': 'https://library.example'},
                 'targets': [{'shopId': '123', 'groupId': GROUP, 'freightId': '77',
                              'products': [{'productId': 'manual:12345678', 'productVersion': 'a' * 64,
                                            'attemptId': '22345678-1234-1234-1234-123456789012'}]}]}
        status, result = self.call('POST', f'/listing-api/v1/windows/{first}/tasks/batch', batch, bearer=secret)
        self.assertEqual(status, 202)
        with self.store.connection() as db:
            row = db.execute('SELECT payload FROM tasks WHERE id=?', (result['tasks'][0]['taskId'],)).fetchone()
            self.assertEqual(json.loads(row['payload'])['expectedLibraryBase'], 'https://library.example')
        denied = {**payload, 'requestId': 'receipt-scope-002', 'targets': [{**payload['targets'][0], 'shopId': '456'}]}
        self.assertEqual(self.call('POST', f'/listing-api/v1/windows/{first}/tasks', denied, bearer=secret)[0], 403)
        self.store.heartbeat(worker, {'profileId': paired['profileId'], 'catalog': {'libraryBase': 'https://other-library.example'}})
        denied_base = {**payload, 'requestId': 'receipt-scope-003'}
        self.assertEqual(self.call('POST', f'/listing-api/v1/windows/{first}/tasks', denied_base, bearer=secret)[0], 403)
