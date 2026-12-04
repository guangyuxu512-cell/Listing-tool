import concurrent.futures
import http.client
import json
import tempfile
import threading
import unittest
from pathlib import Path

from cryptography.fernet import Fernet
from installation_access import InstallationAccess
from relay_contract import ApiError
from relay_http import RelayHTTPServer, make_handler
from relay_store import Store
from scoped_access import ScopedAccess


class InstallationAccessTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = Store(Path(self.tmp.name) / 'listing.sqlite3', token_key=Fernet.generate_key())
        self.anchor = self.store.create_worker({'name': '原窗口'})
        self.paired = self.store.pair({'pairCode': self.anchor['pairCode'], 'profileId': 'a' * 32})
        self.worker = self.store.authenticate(self.paired['workerToken'], 'worker')
        self.access = InstallationAccess(self.store)
        self.body = {'installationId': 'b' * 32, 'profileId': 'a' * 32, 'accountKey': 'e' * 64}

    def tearDown(self):
        self.tmp.cleanup()

    def test_existing_window_bootstraps_once_without_changing_its_credentials(self):
        first = self.access.bootstrap(self.worker, self.paired['workerToken'], self.body)
        second = self.access.bootstrap(self.worker, self.paired['workerToken'], self.body)
        self.assertEqual(first, second)
        same = self.access.register(first['installationToken'], {**self.body, 'name': '原窗口'})
        self.assertEqual(same['workerToken'], self.paired['workerToken'])
        self.assertEqual(self.store.authenticate(self.anchor['aiToken'], 'ai')['id'], self.anchor['workerId'])
        with self.assertRaises(ApiError):
            self.access.bootstrap(self.worker, self.paired['workerToken'], {**self.body, 'installationId': 'c' * 32})
        with self.assertRaises(ApiError):
            self.access.bootstrap(self.worker, self.paired['workerToken'], {**self.body, 'profileId': 'c' * 32})

    def test_new_profile_registration_is_idempotent_and_available_for_explicit_scope(self):
        install = self.access.bootstrap(self.worker, self.paired['workerToken'], self.body)
        body = {'installationId': self.body['installationId'], 'profileId': 'c' * 32, 'accountKey': 'f' * 64, 'name': '新窗口'}
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            registered = list(pool.map(lambda _: self.access.register(install['installationToken'], body), range(12)))
        self.assertTrue(all(item == registered[0] for item in registered))
        child = registered[0]
        self.assertEqual(self.store.authenticate(child['workerToken'], 'worker')['id'], child['workerId'])
        issued = ScopedAccess(self.store).create({'name': 'AI', 'permissions': ['window.read'],
                                                  'windowIds': [child['workerId']]})
        self.assertEqual(ScopedAccess(self.store).windows(issued['token'])[0]['windowId'], child['workerId'])
        with self.assertRaises(ApiError): self.access.register('lst_installation_invalid', body)
        with self.assertRaises(ApiError): self.access.register(install['installationToken'], {**body, 'installationId': 'd' * 32})
        with self.assertRaises(ApiError) as conflict:
            self.access.register(install['installationToken'], {**body, 'accountKey': 'a' * 64})
        self.assertEqual(conflict.exception.status, 409)

    def test_old_binding_is_not_silently_replaced(self):
        install = self.access.bootstrap(self.worker, self.paired['workerToken'], self.body)
        body = {'installationId': self.body['installationId'], 'profileId': 'c' * 32, 'accountKey': 'f' * 64, 'name': '新窗口'}
        child = self.access.register(install['installationToken'], body)
        self.store.rotate(child['workerId'], 'pair')
        with self.assertRaises(ApiError) as conflict:
            self.access.register(install['installationToken'], body)
        self.assertEqual(conflict.exception.status, 409)

    def test_rotating_anchor_prevents_new_enrollment_without_replacing_existing_windows(self):
        install = self.access.bootstrap(self.worker, self.paired['workerToken'], self.body)
        body = {'installationId': self.body['installationId'], 'profileId': 'c' * 32, 'accountKey': 'f' * 64, 'name': '新窗口'}
        child = self.access.register(install['installationToken'], body)
        self.store.rotate(self.anchor['workerId'], 'pair')
        with self.assertRaises(ApiError) as conflict:
            self.access.register(install['installationToken'], {**body, 'profileId': 'd' * 32})
        self.assertEqual(conflict.exception.status, 409)
        self.assertEqual(self.store.authenticate(child['workerToken'], 'worker')['id'], child['workerId'])

    def test_adopts_existing_window_without_changing_tokens_or_queued_task(self):
        second = self.store.create_worker({'name': '旧窗口'})
        paired = self.store.pair({'pairCode': second['pairCode'], 'profileId': 'c' * 32})
        old_worker = self.store.authenticate(paired['workerToken'], 'worker')
        old_ai = self.store.authenticate(second['aiToken'], 'ai')
        body = {'requestId': 'existing-window-task-01', 'saleType': 1,
                'targets': [{'shopId': '123', 'groupId': '12345678-1234-1234-1234-123456789012', 'freightId': '77'}]}
        task, _ = self.store.submit(old_ai, body)
        install = self.access.bootstrap(self.worker, self.paired['workerToken'], self.body)
        adoption = {'installationId': self.body['installationId'], 'installationToken': install['installationToken'],
                    'profileId': 'c' * 32, 'accountKey': 'f' * 64}
        first = self.access.adopt(old_worker, paired['workerToken'], adoption)
        self.assertEqual(self.access.adopt(old_worker, paired['workerToken'], adoption), first)
        self.assertEqual(first['workerId'], second['workerId'])
        self.assertEqual(self.store.authenticate(second['aiToken'], 'ai')['id'], second['workerId'])
        self.assertEqual(self.store.authenticate(paired['workerToken'], 'worker')['id'], second['workerId'])
        self.assertEqual(self.store.get_task(second['workerId'], task['taskId'])['status'], 'queued')
        for change in ({'installationToken': 'invalid'}, {'profileId': 'd' * 32}, {'accountKey': 'a' * 64}):
            with self.assertRaises(ApiError):
                self.access.adopt(old_worker, paired['workerToken'], {**adoption, **change})
        self.assertEqual(self.store.get_task(second['workerId'], task['taskId'])['status'], 'queued')


class InstallationHttpTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = Store(Path(self.tmp.name) / 'listing.sqlite3', token_key=Fernet.generate_key())
        self.anchor = self.store.create_worker({'name': '原窗口'})
        self.paired = self.store.pair({'pairCode': self.anchor['pairCode'], 'profileId': 'a' * 32})
        self.server = RelayHTTPServer(('127.0.0.1', 0), make_handler(self.store, 'synthetic-admin-' + 'x' * 32, 'https://example.test'))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True); self.thread.start()

    def tearDown(self):
        self.server.shutdown(); self.server.server_close(); self.thread.join(); self.tmp.cleanup()

    def call(self, path, token, body):
        connection = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=5)
        connection.request('POST', '/listing-api/v1/worker/installation/' + path, json.dumps(body),
                           {'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
        response = connection.getresponse(); data = response.read(); connection.close()
        return response.status, json.loads(data)

    def test_http_bootstrap_and_auto_registration_keep_original_receiver_valid(self):
        body = {'installationId': 'b' * 32, 'profileId': 'a' * 32, 'accountKey': 'e' * 64}
        self.assertEqual(self.call('bootstrap', self.anchor['aiToken'], body)[0], 401)
        status, install = self.call('bootstrap', self.paired['workerToken'], body)
        self.assertEqual(status, 200)
        window = {'installationId': body['installationId'], 'profileId': 'c' * 32, 'accountKey': 'f' * 64, 'name': '自动窗口'}
        status, first = self.call('register', install['installationToken'], window)
        self.assertEqual(status, 200)
        self.assertEqual(self.call('register', install['installationToken'], window)[1], first)
        self.assertEqual(self.store.authenticate(self.paired['workerToken'], 'worker')['id'], self.anchor['workerId'])
        self.assertEqual(self.store.authenticate(first['workerToken'], 'worker')['id'], first['workerId'])

    def test_http_adoption_requires_both_device_and_existing_window_credentials(self):
        body = {'installationId': 'b' * 32, 'profileId': 'a' * 32, 'accountKey': 'e' * 64}
        _, install = self.call('bootstrap', self.paired['workerToken'], body)
        second = self.store.create_worker({'name': '旧窗口'})
        paired = self.store.pair({'pairCode': second['pairCode'], 'profileId': 'c' * 32})
        adoption = {'installationId': body['installationId'], 'installationToken': install['installationToken'],
                    'profileId': 'c' * 32, 'accountKey': 'f' * 64}
        self.assertEqual(self.call('adopt', second['aiToken'], adoption)[0], 401)
        self.assertEqual(self.call('adopt', paired['workerToken'], {**adoption, 'installationToken': 'invalid'})[0], 401)
        self.assertEqual(self.call('adopt', paired['workerToken'], adoption)[0], 200)
        self.assertEqual(self.store.authenticate(second['aiToken'], 'ai')['id'], second['workerId'])
