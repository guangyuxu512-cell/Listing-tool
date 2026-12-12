import hashlib
import json
import os
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
from urllib.parse import urlsplit

import test_receipts as fixture
from image_copies import ImageCopies, LIFETIME, COPY_LIMIT
from relay_contract import API
from test_listing_packages import PNG


class CopyTests(unittest.TestCase):
    worker = fixture.ReceiptTests.worker
    start_server = fixture.ReceiptTests.start_server
    http = fixture.ReceiptTests.http

    def setUp(self):
        fixture.ReceiptTests.setUp(self)
        self.disk = SimpleNamespace(total=10**9, free=5*10**8)
        self.enterContext(patch('image_copies.shutil.disk_usage', return_value=self.disk))
        self.owner = self.workers[0]
        self.copies = ImageCopies(self.relay, self.policy, 'https://relay.example')
        self.body = {'profileId': self.owner['profileId'], 'catalog': {'libraryBase': fixture.LIBRARY,
                     'shops': [{'id': '11', 'name': 'A'}, {'id': '12', 'name': 'B', 'enabled': False},
                               {'id': '88', 'name': 'C'}]}}
        self.assertEqual(self.http('POST', '/worker/heartbeat', self.owner['workerToken'], self.body)[0], 200)

    def send(self, url='', data=PNG, **overrides):
        headers = {'Content-Type': 'image/png', 'Authorization': 'Bearer ' + self.owner['workerToken'],
                   'X-Library-Base': fixture.LIBRARY, 'X-Shop-Id': '11', 'X-Profile-Id': self.owner['profileId']}
        conn = HTTPConnection('127.0.0.1', self.port, timeout=10)
        try:
            if url:
                conn.request('GET', urlsplit(url).path)
            else:
                conn.request('POST', API + '/worker/image-copies', data, {**headers, **overrides})
            response = conn.getresponse()
            return response.status, response.read()
        finally:
            conn.close()

    def test_only_paired_active_shop_can_write(self):
        for key, value in [('X-Shop-Id', '12'), ('X-Shop-Id', '88'), ('X-Shop-Id', '13'),
                           ('X-Profile-Id', self.workers[1]['profileId']), ('X-Library-Base', fixture.OTHER_LIBRARY)]:
            self.assertEqual(self.send(**{key: value})[0], 403)
        self.assertEqual(self.send(Authorization='Bearer ' + self.owner['aiToken'])[0], 401)
        self.assertEqual(self.send(data=b'invalid')[0], 415)
        self.assertEqual(self.send(data=PNG[:-1])[0], 415)
        self.assertEqual(self.send(**{'Content-Type': 'image/jpeg'})[0], 415)
        self.assertFalse(self.copies.directory.exists())
        self.assertLess(len(PNG), COPY_LIMIT)
        self.disk.free = self.disk.total // 10
        self.assertEqual(self.send()[0], 507)

    def test_concurrent_copy_retry_reopen_expiry_and_original_isolation(self):
        with ThreadPoolExecutor(6) as pool:
            results = list(pool.map(lambda _: self.send(), range(10)))
        self.assertEqual(set(code for code, _ in results), {201})
        self.assertEqual(len(set(results)), 1)
        result = json.loads(results[0][1])
        self.assertEqual(result['sha256'], hashlib.sha256(PNG).hexdigest())
        self.assertEqual(result['size'], len(PNG))
        self.assertEqual(self.send(result['url']), (200, PNG))
        with self.relay.connection() as db:
            for table in ['tasks', 'listing_assets', 'listing_packages']:
                self.assertEqual(db.execute('SELECT COUNT(*) FROM ' + table).fetchone()[0], 0)
        path = self.copies.directory / result['url'].split('/')[-1]
        self.assertEqual(self.copies.read(path.name), (PNG, 'image/png'))
        old = time.time() - LIFETIME - 60
        os.utime(path, (old, old))
        self.assertEqual(self.send(result['url'])[0], 404)
        self.assertEqual(self.send(), results[0])
        self.copies.sweep()
        self.assertTrue(path.exists())
        os.utime(path, (old, old))
        self.copies.sweep()
        self.assertFalse(path.exists())
        self.assertEqual(self.send(result['url'])[0], 404)
