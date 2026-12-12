import json
import os
import time
import unittest
from datetime import datetime, timezone
from unittest.mock import patch
from urllib.parse import urlsplit
from uuid import uuid4

import cover_retention as retention
import test_closure as closure
import test_listing_packages as fixtures
from relay_contract import API

DAY = retention.DAY


class CoverRetentionTests(unittest.TestCase):
    start_server = fixtures.ListingPackageTests.start_server
    worker = fixtures.ListingPackageTests.worker
    http = fixtures.ListingPackageTests.http
    put = fixtures.ListingPackageTests.put
    sample = fixtures.ListingPackageTests.sample
    binary = fixtures.ListingPackageTests.binary
    reopen = fixtures.ListingPackageTests.reopen
    dispatch = fixtures.ListingPackageTests.dispatch
    send = fixtures.ListingPackageTests.send
    claim = fixtures.ListingPackageTests.claim
    finish = closure.ClosureTests.finish
    push = closure.ClosureTests.push
    shop = closure.ClosureTests.shop
    verify = closure.ClosureTests.verify
    observe = closure.ClosureTests.observe

    def setUp(self):
        fixtures.ListingPackageTests.setUp(self)
        self.asset = self.upload()
        self.path = self.relay.packages.assets.directory / self.asset["assetId"]
        self.start = int(time.time()) + 2
        self.at(self.start)

    def upload(self):
        status, raw, _ = self.binary("POST", API + "/assets", fixtures.PNG)
        self.assertEqual(status, 201)
        return json.loads(raw)

    def at(self, clock):
        self.relay.now = lambda: clock

    def package(self, shop, position=0):
        batch = str(uuid4())
        urls = fixtures.ORIGINAL[:2]
        urls.insert(position,self.asset["url"])
        status, reply = self.put(batch,[self.sample(shop,closure.PRODUCT,urls)])
        self.assertEqual(status,200,reply)
        return self.dispatch(batch,[(shop,reply["packages"])])

    def begin(self, shop="11", sale=2):
        request = self.package(shop)
        request["saleType"] = sale
        self.assertEqual(self.send(request)[0],202)
        return request,self.claim()

    def complete(self, task):
        row, status = self.observe(task)
        self.assertEqual(status,"saved")
        self.assertEqual(self.finish(task,"success")[0],200)
        return row

    def sweep(self, when):
        self.at(when)
        return retention.sweep(self.relay.packages.assets)

    def test_warehouse_old_format_restart_replay_and_restore(self):
        request, task = self.begin()
        self.complete(task)
        self.reopen()
        self.assertEqual(self.sweep(self.start+DAY-1),0)
        self.assertEqual(self.path.read_bytes(),fixtures.PNG)
        self.assertEqual(self.sweep(self.start+DAY),1)
        self.assertEqual(self.sweep(self.start+2*DAY),0)
        self.assertEqual(self.binary("GET",urlsplit(self.asset["url"]).path)[0],404)
        code,reply = self.send(request)
        self.assertEqual((code,reply["tasks"][0]["taskId"]),(200,task["taskId"]))
        # Completed attempts are not retryable. A new batch must prepare a
        # new package, which cannot point to an already expired file.
        self.assertEqual(self.send({**request,"requestId":str(uuid4())})[0],409)
        images = [self.asset["url"],*fixtures.ORIGINAL[:2]]
        self.assertEqual(self.put(str(uuid4()),[self.sample("11",images=images)])[0],404)
        self.assertEqual(self.upload(),self.asset)
        self.assertEqual(self.path.read_bytes(),fixtures.PNG)
        with self.relay.connection() as db:
            for table in ("listing_packages","listing_receipts","tasks","listing_closure_attempts"):
                self.assertEqual(db.execute("SELECT COUNT(*) FROM "+table).fetchone()[0],1)

    def test_shared_until_last_shop_confirmed_and_no_other_positions(self):
        _, first = self.begin(sale=1)
        self.complete(first)
        request = self.package("12")
        self.assertEqual(self.sweep(self.start+2*DAY),0)
        self.assertEqual(self.send(request)[0],202)
        self.assertEqual(self.sweep(self.start+2*DAY),0)
        second = self.claim()
        self.assertEqual(self.sweep(self.start+2*DAY),0)
        self.complete(second)
        self.assertEqual(self.sweep(self.start+3*DAY-1),0)
        self.assertEqual(self.sweep(self.start+3*DAY),1)

    def test_secondary_and_unassigned_upload_never_expire(self):
        self.assertEqual(self.sweep(self.start+DAY),0)
        _,task = self.begin()
        self.complete(task)
        request = self.package("12",1)
        self.assertEqual(self.send(request)[0],202)
        self.complete(self.claim())
        self.assertEqual(self.sweep(self.start+4*DAY),0)
        self.assertTrue(self.path.exists())

    def test_online_requires_platform_binding_and_waits_from_confirmation(self):
        _, task = self.begin(sale=0)
        row = self.complete(task)
        self.assertEqual(self.sweep(self.start+DAY),0)
        self.assertEqual(self.shop()[0],200)
        when = datetime.fromtimestamp(self.start + DAY,timezone.utc).isoformat()
        self.assertEqual(self.verify(row,observedAt=when)[0],200)
        self.assertEqual(self.sweep(self.start+2*DAY-1),0)
        self.assertEqual(self.sweep(self.start+2*DAY),1)

    def test_completed_without_receipt_and_uncertain_block(self):
        _,task = self.begin()
        self.assertEqual(self.finish(task,"success")[0],200)
        self.assertEqual(self.sweep(self.start+DAY),0)
        self.assertEqual(self.observe(task)[1],"saved")
        _,other = self.begin("12")
        self.assertEqual(self.observe(other,status="unconfirmed")[1],"saved")
        self.assertEqual(self.finish(other,"uncertain")[0],200)
        self.assertEqual(self.sweep(self.start+3*DAY),0)
        self.assertTrue(self.path.exists())

    def test_other_store_failed_does_not_expire(self):
        _,done = self.begin()
        self.complete(done)
        _,failed = self.begin("13")
        self.assertEqual(self.observe(failed,status="failed")[1],"saved")
        self.assertEqual(self.finish(failed,"failed")[0],200)
        self.assertEqual(self.sweep(self.start+3*DAY),0)
        self.assertTrue(self.path.exists())

    def test_filesystem_error_retries_without_touching_results(self):
        _,task = self.begin()
        self.complete(task)
        with patch.object(type(self.path),"unlink",side_effect=PermissionError(13,"busy")):
            self.assertEqual(self.sweep(self.start+DAY),0)
        self.assertTrue(self.path.exists())
        self.assertEqual(self.sweep(self.start+DAY+retention.INTERVAL),1)

    def test_reuse_between_check_and_delete_renews_full_day(self):
        _,task = self.begin()
        self.complete(task)
        old = self.start-2*DAY
        os.utime(self.path,(old,old))
        with self.relay.connection() as db:
            db.execute("UPDATE tasks SET updated_at=?",(old,))
        initial = retention.eligible
        def reuse(*args):
            plan = initial(*args)
            self.assertIn(self.path.name,plan)
            self.assertEqual(self.upload(),self.asset)
            return plan
        with patch.object(retention,"eligible",reuse):
            self.assertEqual(self.sweep(self.start),0)
        self.assertEqual(self.sweep(self.start+DAY-5),0)
        self.assertEqual(self.sweep(self.start+DAY),1)

    def test_prepare_during_hash_blocks_until_next_check(self):
        _, task = self.begin()
        self.complete(task)
        digest = retention.hashlib.file_digest
        def prepare(*args):
            self.package("12")
            return digest(*args)
        with patch.object(retention.hashlib,"file_digest",prepare):
            self.assertEqual(self.sweep(self.start+DAY),0)
        self.assertEqual(self.sweep(self.start+2*DAY),0)
        self.assertTrue(self.path.exists())

    def test_changed_bytes_and_unrelated_files_untouched(self):
        _,task = self.begin()
        self.complete(task)
        original = self.path.with_name("original.jpg")
        original.write_bytes(fixtures.PNG)
        self.path.write_bytes(fixtures.PNG[:-1]+b"X")
        self.assertEqual(self.sweep(self.start+DAY),0)
        self.assertTrue(self.path.exists())
        self.assertEqual(original.read_bytes(),fixtures.PNG)
