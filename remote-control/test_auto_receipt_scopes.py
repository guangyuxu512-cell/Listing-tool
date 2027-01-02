import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event

from cryptography.fernet import Fernet
from installation_access import InstallationAccess
from listing_packages import ListingPackages
from receipt_contract import ReceiptPolicy
from receipt_store import ReceiptStore
from relay_contract import ApiError, digest, token
from relay_store import Store
from shop_links import ShopLinkSync, reconcile
from test_receipts import entry, LIBRARY, OTHER_LIBRARY, GROUP


class AutomaticReceiptScopesTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix='listing-auto-scopes-')
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / 'listing.sqlite3'
        self.key = Fernet.generate_key()
        self.store = Store(self.path, token_key=self.key)
        self.anchor = self.store.create_worker({'name': '已授权设备'})
        self.anchor_paired = self.store.pair({'pairCode': self.anchor['pairCode'], 'profileId': 'a' * 32})
        anchor = self.store.authenticate(self.anchor_paired['workerToken'], 'worker')
        self.install = InstallationAccess(self.store).bootstrap(anchor, self.anchor_paired['workerToken'],
            {'installationId': 'b' * 32, 'profileId': 'a' * 32, 'accountKey': 'e' * 64})
        self.child = InstallationAccess(self.store).register(self.install['installationToken'],
            {'installationId': 'b' * 32, 'profileId': 'c' * 32, 'accountKey': 'f' * 64, 'name': '新窗口'})
        self.reader, self.narrow, self.binder = token('trace_read'), token('trace_read'), token('trace_bind')
        self.raw = {'workers': {self.anchor['workerId']: {LIBRARY: ['11']}},
                    'readers': [{'tokenSha256': digest(self.reader), 'workerIds': [self.anchor['workerId']]},
                                {'tokenSha256': digest(self.narrow), 'workerIds': [self.anchor['workerId']]}],
                    'binders': [{'tokenSha256': digest(self.binder), 'workerIds': [self.anchor['workerId']]}],
                    'automatic': {'anchorWorkerIds': [self.anchor['workerId']],
                                  'readerTokenSha256': [digest(self.reader)], 'binderTokenSha256': []}}
        self.policy = ReceiptPolicy(self.raw)
        self.receipts = ReceiptStore(self.store, self.policy)
        self.worker = self.store.authenticate(self.child['workerToken'], 'worker')

    def sync(self, shops, base=LIBRARY):
        self.store.heartbeat(self.worker, {'profileId': 'c' * 32, 'catalog': {'libraryBase': base,
            'shops': [{'id': shop, 'name': '测试店', 'enabled': True} for shop in shops]}})

    def test_reconcile_new_shop_before_receipt_and_after_restart(self):
        self.sync(['12'])
        readers = self.policy.authenticate('Bearer ' + self.reader, 'read')
        params = {'libraryBase': [LIBRARY], 'jstShopId': ['12']}
        self.assertEqual(reconcile(self.policy.auto, lambda: [])[0], {})
        self.assertEqual(reconcile(self.policy.auto, lambda: [('9012', '测试店', True)]), ({'12': '9012'}, {}))
        self.assertEqual(self.receipts.active_shop(readers, params)['platformShopId'], '9012')
        restarted = ReceiptStore(Store(self.path, token_key=self.key), ReceiptPolicy(self.raw))
        self.assertEqual(reconcile(restarted.policy.auto, lambda: self.fail('不重复查名单')), ({}, {}))
        self.assertEqual(restarted.active_shop(readers, params)['platformShopId'], '9012')
        narrow = self.policy.authenticate('Bearer ' + self.narrow, 'read')
        with self.assertRaises(ApiError):
            self.receipts.active_shop(narrow, params)
        with self.store.connection() as db:
            for table in ('tasks', 'listing_receipts', 'receipt_reporting_outbox', 'listing_closure_events'):
                self.assertEqual(db.execute('SELECT count(*) FROM ' + table).fetchone()[0], 0)

    def test_reconcile_ignores_stale_disabled_revoked_and_untrusted_shops(self):
        self.sync(['12'])
        clock = self.store.now
        self.store.now = lambda: clock() + 600
        self.assertEqual(reconcile(self.policy.auto, lambda: self.fail('离线窗口')), ({}, {}))
        self.store.now = clock
        def revoke():
            self.sync([])
            return [('9012', '测试店', True)]
        self.assertFalse(reconcile(self.policy.auto, revoke)[0])
        self.sync(['12'], OTHER_LIBRARY)
        self.assertFalse(reconcile(self.policy.auto, lambda: self.fail('未授权商品库'))[0])
        self.sync(['12'])
        with self.store.connection() as db:
            db.execute("UPDATE workers SET enabled=0 WHERE id=?", (self.anchor['workerId'],))
        self.assertFalse(reconcile(self.policy.auto, lambda: self.fail('设备已停用'))[0])
        with self.store.connection() as db:
            self.assertEqual(db.execute('SELECT count(*) FROM listing_trace_shops').fetchone()[0], 0)

    def test_reconcile_catalog_change_during_fetch_and_concurrent_observations(self):
        self.sync(['12'])
        def change():
            self.sync(['13'])
            return [('9012', '测试店', True)]
        self.assertFalse(reconcile(self.policy.auto, change)[0])
        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(lambda _: reconcile(self.policy.auto, lambda: [('9013', '测试店', True)]), range(4)))
        self.assertEqual([links for links, _ in results if links], [{'13': '9013'}])
        with self.store.connection() as db:
            links = db.execute('SELECT shop_id,platform_shop_id,evidence_ref FROM listing_trace_shops').fetchall()
            self.assertEqual(len(links), 1)
            self.assertEqual(links[0][:2], ('13', '9013'))
            self.assertTrue(links[0][2].startswith('catalog-v1:'))

    def test_reconcile_can_retry_after_inventory_error(self):
        self.sync(['12'])
        def offline():
            raise TimeoutError()
        with self.assertRaises(TimeoutError):
            reconcile(self.policy.auto, offline)
        self.assertEqual(reconcile(self.policy.auto, lambda: [('9012', '测试店', True)])[0], {'12': '9012'})

    def test_background_link_recovers_without_blocking_heartbeat_or_resubmitting(self):
        self.sync(['12'])
        started, resume = Event(), Event()
        def inventory():
            if not started.is_set():
                started.set()
                resume.wait(3)
                raise TimeoutError('private-response')
            return [('9012', '测试店', True)]
        worker = ShopLinkSync(self.policy.auto, inventory, interval=0.01)
        with self.assertLogs('shop_links', level='INFO') as messages:
            worker.thread.start()
            try:
                self.assertTrue(started.wait(3))
                self.sync(['12'])
                resume.set()
                with self.store.connection() as db:
                    for _ in range(150):
                        found = db.execute("SELECT platform_shop_id FROM listing_trace_shops WHERE shop_id='12'").fetchone()
                        if found:
                            break
                        worker.stop.wait(0.02)
                    self.assertEqual(found[0], '9012')
                    self.assertEqual(db.execute("SELECT count(*) FROM tasks").fetchone()[0], 0)
            finally:
                resume.set()
                worker.stop.set()
                worker.thread.join(4)
        self.assertFalse(worker.thread.is_alive())
        self.assertIn('TimeoutError', str(messages.output))
        self.assertNotIn('private-response', str(messages.output))

    def test_reconcile_keeps_existing_shop_proofs_and_receipts_across_new_store(self):
        def heartbeat(count):
            self.store.heartbeat(self.worker, {'profileId': 'c' * 32, 'catalog': {'libraryBase': LIBRARY,
                'shops': [{'id': str(n), 'name': f'模拟店{n}'} for n in range(1, count + 1)]}})

        heartbeat(14)
        inventory = [(str(1000+n), f'模拟店{n}', True) for n in range(1, 16)]
        with self.store.connection() as db:
            db.executemany('INSERT INTO listing_trace_shops VALUES(?,?,?,?)',
                           [(str(n), str(1000+n), 'original', '2026-05-15') for n in range(1, 12)])
        observed = entry(shop='12')
        ack = self.receipts.ingest(self.worker, {'profileId':'c' * 32, 'receipts':[observed]})
        self.assertEqual(ack['items'][0]['status'], 'saved')

        def existing():
            with self.store.connection() as db:
                return [list(map(tuple, db.execute(q))) for q in (
                    "SELECT * FROM listing_trace_shops WHERE evidence_ref='original' ORDER BY shop_id",
                    "SELECT * FROM listing_receipts", "SELECT * FROM receipt_reporting_outbox")]

        original = existing()
        self.assertEqual(len(original[0]), 11)
        self.assertEqual(len(original[1]), 1)
        self.assertEqual(len(original[2]), 1)
        new, skipped = reconcile(self.policy.auto, lambda: inventory)
        self.assertEqual(new, {'12':'1012', '13':'1013', '14':'1014'})
        self.assertFalse(skipped)
        heartbeat(15)
        self.assertEqual(reconcile(self.policy.auto, lambda: inventory), ({'15':'1015'}, {}))
        self.assertEqual(reconcile(self.policy.auto, lambda: inventory), ({}, {}))
        self.assertEqual(existing(), original)

    def test_pricing_lookup_requires_actual_active_shop_and_reader(self):
        self.sync(['12','13'])
        params = {'libraryBase':[LIBRARY], 'jstShopId':['12']}
        readers = self.policy.authenticate('Bearer ' + self.reader, 'read')
        narrow = self.policy.authenticate('Bearer ' + self.narrow, 'read')
        self.assertIsNone(self.receipts.active_shop(readers, params)['platformShopId'])
        with self.store.connection() as db:
            db.execute("INSERT INTO listing_trace_shops VALUES(?,?,?,?)", ('12','9012','fixture',1))
        self.assertEqual(self.receipts.active_shop(readers, params), {'jstShopId':'12','platformShopId':'9012'})
        with self.assertRaises(ApiError):
            self.receipts.active_shop(narrow, params)
        with self.assertRaises(ApiError):
            self.receipts.active_shop(readers, dict(params, libraryBase=[OTHER_LIBRARY]))
        self.sync(['13'])
        with self.assertRaises(ApiError):
            self.receipts.active_shop(readers, params)

    def test_new_window_receipts_and_explicitly_authorized_reader(self):
        self.assertFalse(self.policy.allows_new(self.child['workerId'], LIBRARY, '12'))
        self.sync(['12', '13'])
        self.assertTrue(self.policy.allows_new(self.child['workerId'], LIBRARY, '12'))
        self.assertFalse(self.policy.allows_new(self.child['workerId'], LIBRARY, '14'))
        observed = entry(shop='12')
        result = self.receipts.ingest(self.worker, {'profileId': 'c' * 32, 'receipts': [observed]})
        self.assertEqual(result['items'][0]['status'], 'saved')
        readers = self.policy.authenticate('Bearer ' + self.reader, 'read')
        narrow = self.policy.authenticate('Bearer ' + self.narrow, 'read')
        self.assertIn(self.child['workerId'], readers)
        self.assertNotIn(self.child['workerId'], narrow)
        self.assertEqual(len(self.receipts.query(readers, {'receiptId': [observed['receiptId']]})['items']), 1)
        self.assertEqual(self.receipts.query(narrow, {'receiptId': [observed['receiptId']]})['items'], [])
        self.assertNotIn(self.child['workerId'], self.policy.authenticate('Bearer ' + self.binder, 'bind'))

    def test_existing_window_new_shop_does_not_expand_other_readers_or_binders(self):
        anchor = self.store.authenticate(self.anchor_paired['workerToken'], 'worker')
        self.store.heartbeat(anchor, {'profileId': 'a' * 32, 'catalog': {'libraryBase': LIBRARY,
            'shops': [{'id': '99', 'name': '新店', 'enabled': True}]}})
        self.assertTrue(self.policy.allows_new(self.anchor['workerId'], LIBRARY, '99'))
        observed = entry(shop='99')
        self.assertEqual(self.receipts.ingest(anchor, {'profileId': 'a' * 32, 'receipts': [observed]})['items'][0]['status'], 'saved')
        full = self.policy.authenticate('Bearer ' + self.reader, 'read')
        narrow = self.policy.authenticate('Bearer ' + self.narrow, 'read')
        binder = self.policy.authenticate('Bearer ' + self.binder, 'bind')
        self.assertEqual(len(self.receipts.query(full, {'receiptId': [observed['receiptId']]})['items']), 1)
        self.assertEqual(self.receipts.query(narrow, {'receiptId': [observed['receiptId']]})['items'], [])
        self.assertFalse(self.policy.allows_principal(binder, self.anchor['workerId'], LIBRARY, '99'))

    def test_adopted_existing_window_receipts_use_original_worker(self):
        existing = self.store.create_worker({'name': '旧窗口'})
        paired = self.store.pair({'pairCode': existing['pairCode'], 'profileId': 'd' * 32})
        old_worker = self.store.authenticate(paired['workerToken'], 'worker')
        InstallationAccess(self.store).adopt(old_worker, paired['workerToken'],
            {'installationId': 'b' * 32, 'installationToken': self.install['installationToken'],
             'profileId': 'd' * 32, 'accountKey': '1' * 64})
        self.store.heartbeat(old_worker, {'profileId': 'd' * 32, 'catalog': {'libraryBase': LIBRARY,
            'shops': [{'id': '98', 'name': '新店', 'enabled': True}]}})
        self.assertTrue(self.policy.allows_new(existing['workerId'], LIBRARY, '98'))
        observed = entry(shop='98')
        self.assertEqual(self.receipts.ingest(old_worker, {'profileId': 'd' * 32, 'receipts': [observed]})['items'][0]['status'], 'saved')
        full = self.policy.authenticate('Bearer ' + self.reader, 'read')
        self.assertEqual(len(self.receipts.query(full, {'receiptId': [observed['receiptId']]})['items']), 1)

    def test_removed_shop_cannot_receive_new_tasks_but_pending_receipts_and_history_survive(self):
        self.sync(['12', '13'])
        self.sync(['13'])
        self.assertFalse(self.policy.allows_new(self.child['workerId'], LIBRARY, '12'))
        self.assertTrue(self.policy.allows(self.child['workerId'], LIBRARY, '12'))
        observed = entry(shop='12')
        self.assertEqual(self.receipts.ingest(self.worker, {'profileId': 'c' * 32, 'receipts': [observed]})['items'][0]['status'], 'saved')
        reopened = Store(self.path, token_key=self.key)
        policy = ReceiptPolicy(self.raw); receipts = ReceiptStore(reopened, policy)
        readers = policy.authenticate('Bearer ' + self.reader, 'read')
        self.assertEqual(len(receipts.query(readers, {'receiptId': [observed['receiptId']]})['items']), 1)

    def test_new_window_closed_loop_task_and_result_reach_authorized_reader(self):
        self.sync(['12'])
        body = {'requestId': 'auto-receipt-batch-01', 'saleType': 1,
                'closure': {'batchId': GROUP, 'libraryBase': LIBRARY},
                'targets': [{'shopId': '12', 'groupId': GROUP, 'freightId': '77',
                             'products': [{'productId': 'manual:12345678', 'productVersion': 'a' * 64,
                                           'attemptId': '22345678-1234-1234-1234-123456789012'}]}]}
        batch, created = self.store.submit_batch(self.worker, body, expected_library_base=LIBRARY)
        self.assertTrue(created)
        task_id = batch['tasks'][0]['taskId']
        claimed = self.store.claim(self.worker, {'profileId': 'c' * 32, 'parallel': True,
                                                 'closureVersion': 1, 'scopedLibraryVersion': 1})
        self.assertEqual(claimed['task']['taskId'], task_id)
        observed = entry(shop='12', task_id=task_id, sale=1, version='a' * 64)
        response = self.receipts.ingest(self.worker, {'profileId': 'c' * 32, 'receipts': [observed]})
        self.assertEqual(response['items'][0]['status'], 'saved')
        readers = self.policy.authenticate('Bearer ' + self.reader, 'read')
        result = self.receipts.closure.read_events(readers, {'libraryBase': [LIBRARY]})
        self.assertEqual(len(result['items']), 1)
        self.assertEqual(result['items'][0]['workerId'], self.child['workerId'])
        self.assertEqual(result['items'][0]['productId'], observed['productId'])

    def test_package_permissions_follow_current_shop_while_existing_package_remains_readable(self):
        self.sync(['12'])
        packages = ListingPackages(self.store, self.policy, 'https://relay.example')
        item = {'shopId': '12', 'groupId': GROUP, 'productId': 'manual:12345678',
                'productVersion': 'a' * 64, 'sourcePlatform': 'jushuitan', 'sourceProductId': '',
                'mainImageUrls': ['https://images.example/1.jpg', 'https://images.example/2.jpg', 'https://images.example/3.jpg']}
        body = {'batchId': GROUP, 'libraryBase': LIBRARY, 'packages': [item]}
        package_id = packages.prepare(self.child['workerId'], body)['packages'][0]['packageId']
        self.sync([])
        with self.assertRaises(ApiError): packages.prepare(self.child['workerId'], body)
        self.assertEqual(packages.read(self.child['workerId'], package_id)['packageId'], package_id)
        with self.store.connection() as db:
            with self.assertRaises(ApiError):
                packages.for_dispatch(db, self.child['workerId'], package_id, LIBRARY, GROUP, '12', GROUP)

    def test_ten_windows_and_fifty_shops_each_keep_scopes_separate(self):
        registrations = []
        for index in range(10):
            profile = f'{index + 100:032x}'
            child = InstallationAccess(self.store).register(self.install['installationToken'],
                {'installationId': 'b' * 32, 'profileId': profile, 'accountKey': f'{index + 100:064x}', 'name': f'窗口 {index}'})
            registrations.append((profile, child))

        def report(item):
            index, (profile, child) = item
            worker = self.store.authenticate(child['workerToken'], 'worker')
            shops = [{'id': str(100000 + index * 100 + n), 'name': '测试店', 'enabled': True} for n in range(50)]
            self.store.heartbeat(worker, {'profileId': profile, 'catalog': {'libraryBase': LIBRARY, 'shops': shops}})

        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(report, enumerate(registrations)))
        for index, (_, child) in enumerate(registrations):
            worker_id = child['workerId']
            self.assertEqual(len(self.policy.scopes(worker_id, active=True)[LIBRARY]), 50)
            self.assertTrue(self.policy.allows_new(worker_id, LIBRARY, str(100000 + index * 100)))
            self.assertFalse(self.policy.allows_new(worker_id, LIBRARY, str(100000 + ((index + 1) % 10) * 100)))

        def send(item):
            index, (profile, child) = item
            worker = self.store.authenticate(child['workerToken'], 'worker')
            observation = entry(shop=str(100000 + index * 100))
            result = self.receipts.ingest(worker, {'profileId': profile, 'receipts': [observation]})
            return result['items'][0]['status']

        with ThreadPoolExecutor(max_workers=8) as pool:
            self.assertEqual(list(pool.map(send, enumerate(registrations))), ['saved'] * 10)
        readers = self.policy.authenticate('Bearer ' + self.reader, 'read')
        narrow = self.policy.authenticate('Bearer ' + self.narrow, 'read')
        query = {'libraryBase': [LIBRARY], 'productId': ['manual:12345678']}
        self.assertEqual(len(self.receipts.query(readers, query)['items']), 10)
        self.assertEqual(self.receipts.query(narrow, query)['items'], [])

    def test_unknown_library_wrong_installation_and_changed_binding_are_not_granted(self):
        self.sync(['12'], base=OTHER_LIBRARY)
        self.assertFalse(self.policy.allows_new(self.child['workerId'], OTHER_LIBRARY, '12'))
        outsider = self.store.create_worker({'name': '无授权设备'})
        paired = self.store.pair({'pairCode': outsider['pairCode'], 'profileId': 'd' * 32})
        other = self.store.authenticate(paired['workerToken'], 'worker')
        self.store.heartbeat(other, {'profileId': 'd' * 32, 'catalog': {'libraryBase': LIBRARY,
            'shops': [{'id': '12', 'name': '测试店', 'enabled': True}]}})
        self.assertFalse(self.policy.allows_new(outsider['workerId'], LIBRARY, '12'))
        self.sync(['12'])
        self.assertTrue(self.policy.allows_new(self.child['workerId'], LIBRARY, '12'))
        self.store.rotate(self.child['workerId'], 'pair')
        self.assertFalse(self.policy.allows_new(self.child['workerId'], LIBRARY, '12'))

    def test_invalid_automatic_configuration_is_rejected(self):
        for config in ({'anchorWorkerIds': ['a' * 32]}, {'readerTokenSha256': ['f' * 64]}, {'unknown': []}):
            with self.assertRaises(ValueError): ReceiptPolicy({**self.raw, 'automatic': config})

    def test_catalog_cutover_retains_historical_reads_and_rejects_previous_device(self):
        # Preserve the exact read permissions even when the old installation still sends a heartbeat.
        old = self.store.create_worker({'name': 'Windows'})
        paired = self.store.pair({'pairCode': old['pairCode'], 'profileId': 'e' * 32})
        previous = self.store.authenticate(paired['workerToken'], 'worker')
        InstallationAccess(self.store).bootstrap(previous, paired['workerToken'],
            {'installationId': 'f' * 32, 'profileId': 'e' * 32, 'accountKey': '9' * 64})
        self.raw['workers'][old['workerId']] = {LIBRARY: ['10']}
        self.raw['readers'][0]['workerIds'].append(old['workerId'])
        self.raw['automatic']['anchorWorkerIds'].append(old['workerId'])
        before = ReceiptStore(self.store, ReceiptPolicy(self.raw))
        catalog = {'profileId': 'e' * 32, 'catalog': {'libraryBase': LIBRARY,
            'shops': [{'id': '10', 'name': '原店'}]}}
        self.store.heartbeat(previous, catalog)
        row = entry(shop='10')
        before.ingest(previous, {'profileId': 'e' * 32, 'receipts': [row]})
        self.sync(['12', '13'])
        self.raw['automatic']['anchorWorkerIds'].remove(old['workerId'])
        self.raw['automatic']['catalogOnly'] = True
        policy = ReceiptPolicy(self.raw)
        receipts = ReceiptStore(self.store, policy)
        self.store.heartbeat(previous, catalog)
        self.assertFalse(policy.allows_new(old['workerId'], LIBRARY, '10'))
        self.assertFalse(policy.allows(old['workerId'], LIBRARY, '10'))
        self.assertEqual(policy.scopes(old['workerId'], active=True), {})
        full = policy.authenticate('Bearer ' + self.reader, 'read')
        self.assertEqual(len(receipts.query(full, {'receiptId': [row['receiptId']]})['items']), 1)
        self.assertEqual(policy.scopes(self.child['workerId'], active=True), {LIBRARY: {'12','13'}})

    def test_catalog_add_disable_revoke_retry_restart_preserve_identity(self):
        self.raw['automatic']['catalogOnly'] = True
        policy = ReceiptPolicy(self.raw)
        receipts = ReceiptStore(self.store, policy)
        wid = self.anchor['workerId']
        anchor = self.store.authenticate(self.anchor_paired['workerToken'], 'worker')

        def beat(shops):
            self.store.heartbeat(anchor, {'profileId': 'a' * 32, 'catalog': {'libraryBase': LIBRARY,
                'shops': [{'id': key, 'name': '同名', 'enabled': enabled} for key, enabled in shops]}})

        self.assertFalse(policy.allows_new(wid, LIBRARY, '11'))
        beat([('11', True), ('12', True)])
        self.assertTrue(policy.allows_new(wid, LIBRARY, '11'))
        beat([('11', False), ('12', True), ('13', True)])
        self.assertFalse(policy.allows_new(wid, LIBRARY, '11'))
        self.assertTrue(policy.allows_new(wid, LIBRARY, '13'))
        self.assertEqual(policy.scopes(wid, active=True), {LIBRARY: {'12','13'}})
        body = {'profileId': 'a' * 32, 'receipts': [entry(shop='13')]}
        self.assertEqual(receipts.ingest(anchor, body)['items'][0]['status'], 'saved')
        beat([('12', True)])
        reopened = Store(self.path, token_key=self.key)
        after = ReceiptPolicy(self.raw)
        restarted = ReceiptStore(reopened, after)
        self.assertFalse(after.allows_new(wid, LIBRARY, '13'))
        self.assertFalse(after.allows_new(wid, LIBRARY, '11'))
        self.assertEqual(restarted.ingest(anchor, body)['items'][0]['status'], 'duplicate')
        full = after.authenticate('Bearer ' + self.reader, 'read')
        small = after.authenticate('Bearer ' + self.narrow, 'read')
        query = {'receiptId': [body['receipts'][0]['receiptId']]}
        self.assertEqual(len(restarted.query(full, query)['items']), 1)
        self.assertFalse(restarted.query(small, query)['items'])
        reopened.rotate(wid, 'pair')
        self.assertFalse(after.allows_new(wid, LIBRARY, '12'))
        self.assertEqual(after.scopes(wid, active=True), {})

    def test_catalog_mode_rejects_ambiguous_flag_and_missing_anchor(self):
        for value in (True, 1, 'True'):
            with self.assertRaises(ValueError):
                ReceiptPolicy({**self.raw, 'automatic': {'catalogOnly':value}})
