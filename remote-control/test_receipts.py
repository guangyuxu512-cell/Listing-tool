import json
import tempfile
import threading
import unittest
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from cryptography.fernet import Fernet

from receipt_contract import ReceiptPolicy
from receipt_reporting import ReportingClient, ReportingDelivery
from receipt_store import ReceiptStore
from progress_reporting import clean_snapshot
from relay_contract import API, digest, token
from relay_http import RelayHTTPServer, make_handler
from relay_store import Store

LIBRARY = "https://library.example"
OTHER_LIBRARY = "https://other-library.example/catalog"
GROUP = "12345678-1234-1234-1234-123456789012"
SUBMITTED = "2026-12-03T01:00:00.000Z"
OBSERVED = "2026-12-03T01:00:02.000Z"
CONFIRMED = "2026-12-03T01:02:00.000Z"


def entry(*, shop="11", product="manual:12345678", base=LIBRARY, state="vendor_success", sale=0,
          execution=None, task_id="", version="v1", candidate="3800000000000000001", skus=None):
    execution = execution or str(uuid4())
    return {"receiptId": digest("\0".join((execution, base, shop, product))),
            "revision": 1 if state == "unconfirmed" else 2, "executionId": execution,
            "libraryBase": base, "source": "remote" if task_id else "desktop", "listingTaskId": task_id,
            "productId": product, "productVersion": version, "jstShopId": shop, "groupId": GROUP,
            "saleType": sale, "status": state, "observedAt": OBSERVED, "submittedAt": SUBMITTED,
            "reasonCode": "" if state == "vendor_success" else "test_observed",
            "vendorProgressId": "p-71", "vendorProductId": candidate if state == "vendor_success" else "",
            "vendorEvidence": "progress" if state == "vendor_success" else "",
            "skuCount": len(skus or []), "skuInputs": skus or []}


class ReceiptTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="listing-receipt-tests-")
        self.addCleanup(self.tmp.cleanup)
        self.filename = Path(self.tmp.name) / "listing.sqlite3"
        self.key = Fernet.generate_key()
        self.relay = Store(self.filename, token_key=self.key)
        self.workers = [self.worker(f"{index:032x}") for index in range(1, 6)]
        self.read, self.bind, self.narrow = token("trace_read"), token("trace_bind"), token("trace_read")
        ids = [row["workerId"] for row in self.workers]
        scopes = {worker: {LIBRARY if index % 2 == 0 else OTHER_LIBRARY:
                           [str(11 + index * 10 + shop) for shop in range(10)]}
                  for index, worker in enumerate(ids)}
        self.policy = ReceiptPolicy({"workers": scopes, "readers": [
            {"tokenSha256": digest(self.read), "workerIds": ids},
            {"tokenSha256": digest(self.narrow), "workerIds": ids[:1]}],
            "binders": [{"tokenSha256": digest(self.bind), "workerIds": ids}]})
        self.receipts = ReceiptStore(self.relay, self.policy)
        self.port = self.start_server(make_handler(self.relay, "a" * 32, "https://relay.example", self.receipts))

    def start_server(self, handler):
        server = RelayHTTPServer(("127.0.0.1", 0), handler)
        # server_close must wait for request handlers to release SQLite first.
        server.daemon_threads = False
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": .02}, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server.server_port

    def worker(self, profile):
        created = self.relay.create_worker({"name": "测试窗-" + profile[-1]})
        paired = self.relay.pair({"pairCode": created["pairCode"], "profileId": profile})
        return {**created, **paired}

    def http(self, method, path, credential="", body=None, *, timeout=15):
        connection = HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        headers = {"Authorization": "Bearer " + credential}
        if body is not None:
            headers["Content-Type"] = "application/json"
        try:
            connection.request(method, API + path, json.dumps(body, ensure_ascii=True) if body is not None else None, headers)
            response = connection.getresponse()
            return response.status, json.loads(response.read())
        finally:
            connection.close()

    def push(self, rows, worker=None, auth=None, profile=None):
        worker = worker or self.workers[0]
        return self.http("POST", "/worker/receipts", auth or worker["workerToken"],
                         {"profileId": profile or worker["profileId"], "receipts": rows}, timeout=120)

    def put(self, *rows):
        status, result = self.push(list(rows))
        self.assertEqual(status, 200, result)
        return [item["status"] for item in result["items"]]

    def shop(self, shop="11", platform="101", auth=None, **updates):
        request = {"workerId": self.workers[0]["workerId"], "libraryBase": LIBRARY,
                   "jstShopId": shop, "platformShopId": platform, "evidenceType": "verified_store_link",
                   "evidenceRef": "store-audit.7", "observedAt": CONFIRMED}
        return self.http("POST", "/trace/shop-bindings", auth or self.bind, {**request, **updates})

    def verify(self, row, **change):
        proof = {"platformShopId": "101", "platformProductId": row["vendorProductId"], "platformState": "online",
                 "evidenceRef": "authorized-douyin-read.7", "observedAt": CONFIRMED}
        return self.http("POST", "/trace/receipts/" + row["receiptId"] + "/verify", self.bind, {**proof, **change})

    def read_row(self, row, auth=None):
        status, data = self.http("GET", "/trace/receipts?receiptId=" + row["receiptId"], auth or self.read)
        self.assertEqual(status, 200)
        return data["items"][0] if data["items"] else None

    def make_task(self, worker, shops, sale, candidates=None):
        ai = self.relay.authenticate(worker["aiToken"], "ai")
        task, _ = self.relay.submit(ai, {"requestId": str(uuid4()), "saleType": sale,
            "targets": [{"shopId": shop, "freightId": "77", "groupId": GROUP} for shop in shops],
            **({"candidates": {GROUP: candidates}} if candidates else {})})
        return task["taskId"]

    def test_parallel_final_write_guard_and_recovery(self):
        from concurrent.futures import ThreadPoolExecutor
        from threading import Barrier
        worker=self.workers[0]
        def send(action, body):
            return self.http("POST","/worker/carriers/"+action,worker["workerToken"],body)
        common={"profileId":worker["profileId"],"accountHash":"a"*64}
        product="manual:12012345"
        listing={"libraryBase":LIBRARY,"shopId":"11","productId":product,"allowRepeat":False}
        def reserve(n):
            code,result=send("claim",dict(common,carrierHash=f"{n:064x}"))
            self.assertEqual(code,200)
            return dict(common,leaseId=result["leaseId"])
        with self.relay.connection() as db:
            db.execute("INSERT INTO listing_trace_shops VALUES('11','888','proof','2025-01-01')")
            db.execute("INSERT INTO listing_trace_products VALUES('888','9001',?,'manual:12345678')",(LIBRARY,))
        leases=[reserve(n) for n in range(10)]
        barrier=Barrier(8)
        def start(lease):
            barrier.wait()
            return send("writing",dict(lease,listing=listing))
        with ThreadPoolExecutor(max_workers=8) as pool:
            results=list(pool.map(start,leases[:8]))
        self.assertEqual(results.count((200,{"ok":True})),1)
        self.assertEqual(results.count((200,{"ok":False,"existing":True})),7)
        active=leases[results.index((200,{"ok":True}))]
        self.assertEqual(send("writing",dict(active,listing=listing))[0],409)
        self.assertEqual(send("writing",dict(leases[8],listing=dict(listing,shopId="12"))),(200,{"ok":True}))
        self.assertEqual(send("release",dict(active,confirmed=False))[1]["released"],False)
        self.assertFalse(send("writing",dict(leases[9],listing=dict(listing,allowRepeat=True)))[1]["ok"])
        self.assertTrue(send("release",dict(active,confirmed=True))[1]["released"])
        self.assertFalse(send("writing",dict(leases[9],listing=dict(listing,productId="manual:12345678")))[1]["ok"])
        self.assertEqual(send("writing",dict(leases[9],listing=dict(listing,shopId="54")))[0],403)
        self.assertEqual(send("writing",dict(leases[9],listing=listing)),(200,{"ok":True}))
        # A receipt arriving after preview must still prevent writing once the lease is gone.
        self.assertEqual(self.push([entry(product=product,sale=2)])[0],200)
        self.assertTrue(send("release",dict(leases[9],confirmed=True))[1]["released"])
        self.assertFalse(send("writing",dict(reserve(42),listing=listing))[1]["ok"])
        # Success was persisted locally but the desktop outbox has not yet reached the relay.
        other = dict(listing, shopId="12")
        self.assertTrue(send("release",dict(leases[8],confirmed=True,succeeded=True))[1]["released"])
        self.assertFalse(send("writing",dict(reserve(43),listing=other))[1]["ok"])
        retry=reserve(44)
        self.assertTrue(send("writing",dict(retry,listing=dict(other,allowRepeat=True)))[1]["ok"])
        self.assertTrue(send("release",dict(retry,confirmed=True))[1]["released"])
        self.assertFalse(send("writing",dict(reserve(45),listing=other))[1]["ok"])

    def test_shop_history_unifies_ordinary_and_receipts_without_writing(self):
        from scoped_access import ScopedAccess
        owner = self.workers[0]
        window = owner["workerId"]
        ids = ["manual:" + str(12000000+i) for i in range(8)]
        catalog = {"libraryBase": LIBRARY, "shops": [{"id": shop, "name": shop} for shop in ("11","12","33")]}
        self.assertEqual(200, self.http("POST", "/worker/heartbeat", owner["workerToken"],
            {"profileId": owner["profileId"], "catalog": catalog})[0])
        rows = [entry(product=ids[0], sale=2), entry(product=ids[1], sale=1),
                entry(product=ids[2], state="unconfirmed"), entry(product=ids[3], state="failed"),
                entry(product=ids[4], sale=0), entry(product=ids[5], shop="12", sale=2)]
        self.assertEqual(200, self.push(rows)[0])
        self.assertEqual(200, self.push(rows)[0])
        with self.relay.connection() as db:
            db.executemany("INSERT INTO listing_outcomes VALUES('11',?,?,?,1)",
                           [(ids[6],"success","a"*32),(ids[7],"uncertain","b"*32)])
        body = {"shopId":"11","productIds":ids}
        ordinary = dict(body, profileId=owner["profileId"])
        for query in (ordinary, dict(ordinary, libraryBase=LIBRARY)):
            code, result = self.http("POST", "/worker/listing-history", owner["workerToken"], query)
            self.assertEqual(200, code)
            self.assertEqual([i["productId"] for i in result["items"]], [ids[i] for i in (0,1,2,4,6,7)])
        auth = ScopedAccess(self.relay)
        def issue(perm):
            return auth.create({"name":"历史核验", "permissions":[perm], "windowIds":[window], "expiresAt":None})["token"]
        key = issue("task.read")
        route = "/windows/" + window + "/listing-history"
        code, reply = self.http("POST", route, key, body)
        self.assertEqual(200, code)
        via_library=dict(body,libraryBase=LIBRARY,windowId=window)
        self.assertEqual((200,reply),self.http("POST","/trace/shop-history",self.read,via_library))
        self.assertEqual(403,self.http("POST","/trace/shop-history",self.read,dict(via_library,libraryBase=OTHER_LIBRARY))[0])
        self.assertNotEqual(200,self.http("POST","/trace/shop-history",key,via_library)[0])
        self.assertEqual([i["state"] for i in reply["items"]], ["warehouse_saved","draft_saved","uncertain",
                         "failed","success","no_record","success","uncertain"])
        code, other = self.http("POST",route,key,dict(body,shopId="12"))
        self.assertEqual(200,code)
        self.assertEqual([i["productId"] for i in other["items"] if i["state"]!="no_record"],[ids[5]])
        self.assertEqual(403,self.http("POST",route,key,dict(body,shopId="33"))[0])
        self.assertEqual(403,self.http("POST",route,key,dict(body,shopId="13"))[0])
        self.assertEqual(403,self.http("POST",route,issue("window.read"),body)[0])
        self.assertEqual(403,self.http("POST",route.replace(window,self.workers[1]["workerId"]),key,body)[0])
        self.assertEqual(400,self.http("POST",route,key,dict(body,libraryBase=OTHER_LIBRARY))[0])
        with self.relay.connection() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM listing_receipts").fetchone()[0],6)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM tasks").fetchone()[0],0)

    def test_legacy_and_new_records_across_three_windows_and_fourteen_shops(self):
        # Synthetic counts only. No production IDs, ledger rows or live shop operations.
        ids = [f"manual:{17000000+i}" for i in range(367)]
        owners = {str(start+i): self.workers[index]
                  for start, index, size in [(11,0,6),(31,2,3),(51,4,5)] for i in range(size)}
        for index in (0,2,4):
            worker = self.workers[index]
            catalog = dict(libraryBase=LIBRARY, shops=[dict(id=k,name=k) for k,v in owners.items() if v is worker])
            self.assertEqual(self.http("POST","/worker/heartbeat",worker["workerToken"],
                dict(profileId=worker["profileId"],catalog=catalog))[0],200)
        saved = {"11":range(281),"12":range(13,297),"31":range(297,320),"51":[320]}
        legacy = {"11":range(241),"12":range(13,297),"31":range(297,310)}
        expected = {(shop,ids[i]): "draft_saved" if shop=="51" else "warehouse_saved"
                    for shop,products in saved.items() for i in products}
        expected.update({("52",pid):"failed" for pid in ids[:137]})
        for shop, worker in owners.items():
            rows = [entry(product=pid,shop=shop,sale=1 if state=="draft_saved" else 2,
                          state="failed" if state=="failed" else "vendor_success")
                    for (sid,pid),state in expected.items() if sid==shop]
            for offset in range(0,len(rows),90):
                chunk = rows[offset:offset+90]
                for status in ("saved","duplicate"):
                    code, result = self.push(chunk,worker=worker)
                    self.assertEqual(200,code)
                    self.assertEqual([status]*len(chunk),[item["status"] for item in result["items"]])
        old = {(shop,ids[i]):"success" for shop,products in legacy.items() for i in products}
        extra = {(shop,ids[i]):"success" for shop,i in [("11",321),("12",321),("31",322),("31",323),("31",324)]}
        extra.update({("53",pid):"uncertain" for pid in ids[325:329]})
        old.update(extra)
        expected.update(extra)
        with self.relay.connection() as db:
            db.executemany("INSERT INTO listing_outcomes VALUES(?,?,?,?,1)",
                           [(shop,pid,state,uuid4().hex) for (shop,pid),state in old.items()])
        counts = Counter()
        for shop, worker in owners.items():
            query = dict(shopId=shop,productIds=ids)
            code, view = self.http("POST","/trace/shop-history",self.read,
                                   dict(query,windowId=worker["workerId"],libraryBase=LIBRARY))
            self.assertEqual(200,code)
            self.assertEqual([dict(productId=p,state=expected.get((shop,p),"no_record")) for p in ids],view["items"])
            counts.update(row["state"] for row in view["items"])
            code, compact = self.http("POST","/worker/listing-history",worker["workerToken"],
                                      dict(query,profileId=worker["profileId"],libraryBase=LIBRARY))
            self.assertEqual(200,code)
            self.assertEqual([dict(productId=p,state="uncertain" if expected[shop,p]=="uncertain" else "success")
                              for p in ids if expected.get((shop,p)) not in (None,"failed")],compact["items"])
        self.assertEqual(counts,dict(warehouse_saved=588,draft_saved=1,success=5,uncertain=4,failed=137,no_record=4403))
        with self.relay.connection() as db:
            self.assertEqual(726,db.execute("SELECT count(*) FROM listing_receipts").fetchone()[0])
            self.assertEqual(0,db.execute("SELECT count(*) FROM tasks").fetchone()[0])

    def test_ledger_cursor_keeps_first_sequence_and_authority(self):
        first = entry(state="unconfirmed")
        self.assertEqual(self.put(first), ["saved"])
        other = entry(shop="31")
        self.assertEqual(self.push([other],worker=self.workers[2])[1]["items"][0]["status"],"saved")
        path = "/trace/ledger?libraryBase=https%3A%2F%2Flibrary.example&after="
        self.assertNotEqual(self.http("GET",path+"0",self.workers[0]["workerToken"])[0],200)
        self.assertEqual(self.http("GET",path+"0&after=1",self.read)[0],400)
        old, = self.http("GET",path+"0",self.narrow)[1]["items"]
        self.assertEqual(old["status"],"unconfirmed")
        self.assertNotIn("skuInputs",old)
        self.assertNotIn("vendorProgressId",old)
        self.assertEqual(self.put(entry(execution=first["executionId"])),["saved"])
        self.assertEqual(self.shop()[0],200)
        self.assertEqual(self.http("GET",path+str(old["cursor"]),self.narrow)[1]["items"],[])
        latest, = self.http("GET",path+"0&receiptId="+old["receiptId"],self.narrow)[1]["items"]
        self.assertEqual((latest["status"],latest["verifiedShopId"],latest["cursor"]),("vendor_success","101",old["cursor"]))
        self.assertEqual(self.http("GET",path+"0&receiptId="+other["receiptId"],self.narrow)[1]["items"],[])
        self.assertEqual(len(self.http("GET",path+"0",self.read)[1]["items"]),2)

    def test_receipt_shop_name_comes_from_its_own_window_and_is_frozen(self):
        worker = self.workers[0]
        with self.relay.connection() as db:
            db.execute("UPDATE workers SET catalog=? WHERE id=?", (json.dumps({"shops": [
                {"id": "11", "name": "水物语"}, {"id": "12", "name": "其他店"}]}), worker["workerId"]))
        row = entry(shop="11", state="failed")
        self.assertEqual(self.put(row), ["saved"])
        with self.relay.connection() as db:
            before = db.execute("SELECT body FROM receipt_reporting_outbox WHERE receipt_id=?",
                                (row["receiptId"],)).fetchone()["body"]
            db.execute("UPDATE workers SET catalog=? WHERE id=?", (json.dumps({"shops": [
                {"id": "11", "name": "更名后的店"}]}), worker["workerId"]))
        self.assertEqual(json.loads(before)["detail"]["shopName"], "水物语")
        self.assertEqual(self.put(row), ["duplicate"])
        with self.relay.connection() as db:
            after = db.execute("SELECT body FROM receipt_reporting_outbox WHERE receipt_id=?",
                               (row["receiptId"],)).fetchone()["body"]
        self.assertEqual(before, after)

    def test_store_progress_is_scoped_idempotent_and_isolated_across_fifty_shops(self):
        requests = []
        for index, worker in enumerate(self.workers):
            base = LIBRARY if index % 2 == 0 else OTHER_LIBRARY
            for offset in range(10):
                shop = str(11 + index * 10 + offset)
                row = {"taskId": "f" * 32, "shopId": shop, "shopName": "店铺" + shop,
                       "libraryBase": base, "sequence": 1, "occurredAt": OBSERVED,
                       "status": "working", "completedCount": 2, "totalCount": 10}
                requests.append((worker, row))

        def send(pair):
            worker, row = pair
            return self.http("POST", "/worker/progress", worker["workerToken"],
                             {"profileId": worker["profileId"], "progress": [row]})

        with ThreadPoolExecutor(max_workers=10) as pool:
            responses = list(pool.map(send, requests))
        self.assertTrue(all(code == 200 and data["items"][0]["status"] == "saved" for code, data in responses))
        self.assertEqual(send(requests[0])[1]["items"][0]["status"], "duplicate")
        worker, row = requests[0]
        _, _, source = clean_snapshot(worker["workerId"], worker["profileId"], row)
        _, _, other_worker = clean_snapshot(self.workers[1]["workerId"], worker["profileId"], row)
        self.assertNotEqual(source["taskId"], other_worker["taskId"])
        self.assertEqual(send((worker, {**row, "completedCount": 3}))[1]["items"][0]["status"], "conflict")
        self.assertEqual(send((worker, {**row, "shopId": "999"}))[1]["items"][0]["status"], "denied")
        self.assertEqual(self.http("POST", "/worker/progress", worker["aiToken"],
                                  {"profileId": worker["profileId"], "progress": [row]})[0], 401)
        self.assertEqual(self.http("POST", "/worker/progress", worker["workerToken"],
                                  {"profileId": self.workers[1]["profileId"], "progress": [row]})[0], 403)
        finished = {**row, "sequence": 3, "status": "completed", "completedCount": 10}
        self.assertEqual(send((worker, finished))[1]["items"][0]["status"], "saved")
        emitted = {}

        class Receiver:
            def deliver(self, event_id, body):
                emitted[event_id] = json.loads(body)
                return "delivered", 201, CONFIRMED

        delivery = ReportingDelivery(self.relay.connection, Receiver())
        while delivery.drain():
            pass
        self.assertEqual(len(emitted), 51)
        active = [event for event in emitted.values() if event["status"] == "working"]
        self.assertEqual(len({event["taskId"] for event in active}), 50)
        for event in active:
            self.assertEqual(event["action"], "listing.progress")
            self.assertEqual(event["subject"], {"type": "listing_task", "id": event["taskId"]})
            self.assertEqual(event["detail"]["shopName"], "店铺" + event["shopId"][4:])
            self.assertEqual(event["detail"]["leaseUntil"], "2026-12-03T01:01:02.000Z")

    def test_authority_duplicate_and_out_of_order(self):
        own = self.workers[0]
        task_id = self.make_task(own, ["11"], 0, ["manual:12345678"])
        remote = entry(task_id=task_id)
        paused = entry(task_id=task_id, state="unconfirmed", execution=remote["executionId"])
        disallowed_store = entry(shop="12", task_id=task_id)
        wrong_candidate = entry(product="manual:22222222", task_id=task_id)
        other_origin = entry(base=OTHER_LIBRARY)
        malformed = {**entry(), "rawLog": "mock"}
        self.assertEqual(self.put(remote, paused, remote, disallowed_store, wrong_candidate, other_origin, malformed),
                         ["saved", "stale", "duplicate", "denied", "denied", "denied", "invalid"])
        self.assertEqual(self.put({**remote, "productVersion": "v2"}), ["conflict"])
        for unauthorized in (own["aiToken"], self.bind, self.read):
            self.assertEqual(self.push([remote], auth=unauthorized)[0], 401)
        self.assertEqual(self.push([remote], profile=self.workers[1]["profileId"])[0], 403)
        self.assertEqual(self.http("GET", "/trace/pending", own["aiToken"])[0], 401)
        self.assertEqual(self.http("GET", "/trace/pending", self.bind)[0], 403)
        self.assertEqual(self.shop(auth=self.read)[0], 403)
        self.assertEqual(self.verify(remote)[0], 409)
        visible = self.read_row(remote)
        self.assertEqual(visible["outcome"], "pending")
        self.assertIsNone(visible["platform"])
        self.assertEqual(visible["productVersion"], "v1")
        self.assertEqual(visible["listingTaskId"], task_id)
        with self.relay.connection() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM listing_receipt_observations").fetchone()[0], 2)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM tasks").fetchone()[0], 1)
        # A restarted relay uses the same observations, including the first body.
        again = ReceiptStore(Store(self.filename, token_key=self.key), self.policy)
        worker = again.relay.authenticate(own["workerToken"], "worker")
        result = again.ingest(worker, {"profileId": own["profileId"], "receipts": [remote]})
        self.assertEqual(result["items"][0]["status"], "duplicate")

    def test_receipt_batch_reuses_task_assignments_and_checks_each_row(self):
        worker, other = self.workers[:2]
        product_ids = [f"manual:{23100000+index}" for index in range(1000)]
        first = self.make_task(worker, ["11"], 1, product_ids)
        second = self.make_task(worker, ["12"], 2, product_ids[-1:])
        open_task = self.make_task(worker, ["13"], 0)
        foreign = self.make_task(other, ["11"], 1, product_ids[-1:])
        same = entry(task_id=first, product=product_ids[-1], sale=1)
        other_shop = entry(shop="12", task_id=second, product=product_ids[-1], sale=2)
        wrong_group = "22345678-1234-1234-1234-123456789012"
        with patch.object(self.receipts, "_load_task_assignment", wraps=self.receipts._load_task_assignment) as load:
            self.assertEqual(self.put(
                same,
                other_shop,
                entry(task_id=first, product=product_ids[0], sale=1),
                {**other_shop, "groupId": wrong_group},
                entry(shop="12", task_id=first, product=product_ids[-1], sale=1),
                entry(task_id=first, product="manual:99999999", sale=1),
                entry(task_id=first, product=product_ids[-1], sale=2),
                entry(task_id=foreign, product=product_ids[-1], sale=1),
                entry(task_id=foreign, product=product_ids[0], sale=1),
                entry(shop="13", task_id=open_task, product="manual:99999999"),
                same,
            ), ["saved", "saved", "saved", "denied", "denied", "denied", "denied", "denied", "denied", "saved", "duplicate"])
            self.assertEqual(Counter(call.args[1:] for call in load.call_args_list),
                             {(worker["workerId"], task): 1 for task in (first, second, open_task, foreign)})
            load.reset_mock()
            self.assertEqual(self.put(same), ["duplicate"])
            self.assertEqual([call.args[1:] for call in load.call_args_list], [(worker["workerId"], first)])
        with self.relay.connection() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM listing_receipts").fetchone()[0], 4)

    def test_confirm_product_and_only_unambiguous_skus_preserve_all_stores_and_versions(self):
        skus = [{"librarySkuId": "local-" + code.lower(), "specIds": [code], "merchantCodeDigest": digest(code)}
                for code in ("S", "M", "L")]
        first = entry(skus=skus)
        second = entry(shop="12", candidate=first["vendorProductId"], sale=1)
        wrong_origin = entry(shop="21", base=OTHER_LIBRARY, candidate=first["vendorProductId"])
        self.assertEqual(self.put(first, second), ["saved", "saved"])
        self.assertEqual(self.push([wrong_origin], self.workers[1])[1]["items"][0]["status"], "saved")
        self.assertIsNone(self.read_row(wrong_origin, self.narrow))
        self.assertEqual(self.shop(evidenceType="matched_listing_product", receiptId=first["receiptId"],
                                   platformProductId="3800000000000000999")[0], 409)
        self.assertEqual(self.shop(evidenceType="matched_listing_product", receiptId=first["receiptId"],
                                   platformProductId=first["vendorProductId"])[0], 200)
        self.assertEqual(self.shop(platform="102")[0], 409)
        self.assertEqual(self.verify(first, platformShopId="102")[0], 409)
        self.assertEqual(self.verify(first, platformState="offline")[0], 409)
        self.assertEqual(self.verify(first, observedAt="2026-12-03T00:00:00Z")[0], 409)
        rows = [{"platformSkuId": "999", "merchantCode": "L"},
                {"platformSkuId": "102", "merchantCode": "M"},
                {"platformSkuId": "103", "merchantCode": "L"},
                {"platformSkuId": "101", "merchantCode": "S"}]
        result = self.verify(first, skuRows=rows, skuSnapshotComplete=True)
        self.assertEqual(result[0], 200, result)
        self.assertEqual(result[1]["outcome"], "published")
        self.assertEqual(result[1]["traceState"], "partial")
        self.assertEqual({x["librarySkuId"]: x["platformSkuId"] for x in result[1]["skuLinks"]},
                         {"local-s": "101", "local-m": "102"})
        pending = self.http("GET", "/trace/pending", self.read)[1]["items"]
        self.assertIn(first["receiptId"], {row["receiptId"] for row in pending})
        self.assertNotIn("skuInputs", result[1])
        changed = [{"platformSkuId": "201", "merchantCode": "S"}]
        self.assertEqual(self.verify(first, skuRows=changed, skuSnapshotComplete=True)[0], 409)
        self.assertEqual(self.verify(first, skuRows=rows[1:], skuSnapshotComplete=True)[1]["traceState"], "verified")
        pending = self.http("GET", "/trace/pending", self.read)[1]["items"]
        self.assertNotIn(first["receiptId"], {row["receiptId"] for row in pending})
        self.assertEqual(self.shop(shop="12", platform="102")[0], 200)
        self.assertEqual(self.verify(second, platformShopId="102", platformState="draft")[1]["outcome"], "draft_saved")
        third = entry(version="v2", candidate=first["vendorProductId"])
        self.assertEqual(self.put(third), ["saved"])
        self.assertEqual(self.verify(third)[1]["productVersion"], "v2")
        mismatch = entry(product="manual:19999999", candidate=first["vendorProductId"])
        self.assertEqual(self.put(mismatch), ["saved"])
        self.assertEqual(self.verify(mismatch)[0], 409)
        status, reverse = self.http("GET", "/trace/receipts?platformShopId=101&platformProductId="+first["vendorProductId"], self.read)
        self.assertEqual(status, 200)
        self.assertEqual({x["productVersion"] for x in reverse["items"]}, {"v1", "v2"})
        status, forward = self.http("GET", "/trace/receipts?libraryBase=https%3A%2F%2Flibrary.example&productId="+first["productId"], self.read)
        self.assertEqual(status, 200)
        self.assertEqual({x["jstShopId"] for x in forward["items"]}, {"11", "12"})
        self.assertEqual(len(forward["items"]), 3)
        self.assertEqual(self.http("GET", "/trace/pending?limit=1", self.read)[1]["next"], "3")

    def test_reporting_http_durable_retry_conflict_and_mode_counts(self):
        sink_token = token("reporting_test")
        delivered = {}
        requests = []
        injected = {"fail": True, "lost_ack": set(), "conflicts": set()}

        class Sink(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                raw = self.rfile.read(int(self.headers["Content-Length"]))
                event = json.loads(raw)
                event_id = event["eventId"]
                requests.append((self.path, self.headers.get("Authorization") == "Bearer " + sink_token, event_id, raw))
                duplicate = event_id in delivered
                if injected["fail"]:
                    status, body = 503, {}
                elif event_id in injected["conflicts"]:
                    status, body = 409, {}
                elif duplicate and delivered[event_id] != raw:
                    status, body = 409, {}
                else:
                    delivered[event_id] = raw
                    status, body = (200 if duplicate else 201), {"eventId": event_id, "acceptedAt": CONFIRMED, "duplicate": duplicate}
                    if event_id in injected["lost_ack"] and not duplicate:
                        body["eventId"] = "bad-ack"
                encoded = json.dumps(body).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

        port = self.start_server(Sink)
        publish, draft, warehouse, failed = (entry(), entry(sale=1), entry(sale=2), entry(state="failed"))
        unknown = entry(state="unconfirmed")
        no_id = entry(candidate="")
        self.assertEqual(self.put(publish, draft, warehouse, failed, unknown, no_id), ["saved"] * 6)
        now = [1000]
        client = ReportingClient("http://127.0.0.1:" + str(port), sink_token, allow_loopback=True)
        sender = ReportingDelivery(self.relay.connection, client, now=lambda: now[0])
        self.assertEqual(sender.drain(), 6)
        self.assertEqual(sender.drain(), 0)
        self.assertEqual(delivered, {})
        self.assertEqual(self.shop()[0], 200)
        self.assertEqual(self.verify(no_id, platformProductId=publish["vendorProductId"])[0], 409)
        self.assertEqual(self.verify(publish)[0], 200)
        reconciled = entry(execution=unknown["executionId"], state="failed")
        self.assertEqual(self.put(reconciled), ["saved"])
        injected["fail"] = False
        injected["lost_ack"].add(draft["receiptId"]+":result")
        injected["conflicts"].add(warehouse["receiptId"]+":result")
        now[0] += 10
        restarted = Store(self.filename, token_key=self.key)
        sender = ReportingDelivery(restarted.connection, client, now=lambda: now[0])
        self.assertEqual(sender.drain(), 10)
        self.assertEqual(sender.drain(), 0)
        now[0] += 20
        self.assertEqual(sender.drain(), 1)
        self.assertEqual(sender.drain(), 0)
        self.assertTrue(all(path == "/api/v1/reporting/events" and authorized for path, authorized, _, _ in requests))
        for event_id, raw in delivered.items():
            self.assertEqual({request for _, _, i, request in requests if i == event_id}, {raw})
        events = [json.loads(raw) for raw in delivered.values()]
        statuses = {(row["action"], row["status"]) for row in events}
        self.assertIn(("listing.published", "completed"), statuses)
        self.assertIn(("listing.draft_saved", "completed"), statuses)
        self.assertIn(("listing.publish_failed", "failed"), statuses)
        self.assertEqual(sum(row["action"]=="listing.published" for row in events), 1)
        self.assertTrue(all(row["shopId"] == "jst:11" for row in events))
        self.assertTrue(all("skuInputs" not in row["detail"] and "vendorProductId" not in row["detail"] for row in events))
        self.assertEqual(self.read_row(warehouse)["reporting"][0]["state"], "conflict")
        self.assertEqual(self.read_row(draft)["reporting"][0]["state"], "delivered")
        self.assertEqual(self.read_row(unknown)["outcome"], "failed")
        self.assertEqual(self.read_row(no_id)["outcome"], "pending")

    def test_large_two_rounds_multi_window_multi_store_mixed_results(self):
        expected, batches = {}, []
        for turn in range(2):
            for index, worker in enumerate(self.workers):
                base = LIBRARY if index % 2 == 0 else OTHER_LIBRARY
                shops = [str(11 + index * 10 + shop) for shop in range(10)]
                ids = [f"manual:{14000000+i}" for i in range(40)]
                sale = 1 + turn
                remote = self.make_task(worker, shops, sale, ids)
                rows = []
                for shop in shops:
                    for i, product in enumerate(ids):
                        state = ("vendor_success", "failed", "unconfirmed")[i % 3]
                        row = entry(shop=shop, product=product, base=base, task_id=remote if i % 2 else "",
                                    sale=sale, version=f"version{turn}", state=state)
                        expected[row["receiptId"]] = (base, shop, product, state, turn)
                        rows.append(row)
                batches.extend((worker, rows[i:i+95]) for i in range(0, len(rows), 95))
        with ThreadPoolExecutor(max_workers=12) as pool:
            responses = list(pool.map(lambda pair: self.push(pair[1], pair[0]), reversed(batches)))
        self.assertTrue(all(code == 200 and all(x["status"] == "saved" for x in result["items"])
                            for code, result in responses))
        with ThreadPoolExecutor(max_workers=8) as pool:
            repeats = list(pool.map(lambda pair: self.push(pair[1], pair[0]), batches[::4]))
        self.assertTrue(all(code == 200 and all(x["status"] == "duplicate" for x in result["items"])
                            for code, result in repeats))
        emitted = {}

        class Receiver:
            def deliver(self, event_id, body):
                emitted[event_id] = json.loads(body)
                return "delivered", 201, CONFIRMED

        delivery = ReportingDelivery(self.relay.connection, Receiver())
        while delivery.drain():
            pass
        self.assertEqual(len(emitted), 4000)
        with self.relay.connection() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM listing_receipts").fetchone()[0], 4000)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM tasks").fetchone()[0], 10)
        for event in emitted.values():
            base, shop, product, state, turn = expected[event["detail"]["receiptId"]]
            self.assertEqual((event["detail"]["libraryBase"], event["shopId"], event["subject"]["id"]),
                             (base, "jst:" + shop, product))
            self.assertEqual(event["detail"]["productVersion"], f"version{turn}")
            self.assertNotEqual(event["action"], "listing.published")
            self.assertEqual(event["status"], {"vendor_success":"completed","failed":"failed","unconfirmed":"paused"}[state])


if __name__ == "__main__":
    unittest.main()
