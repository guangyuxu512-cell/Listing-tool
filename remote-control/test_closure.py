import json
import unittest
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlencode
from uuid import uuid4

import test_receipts as fixture
from receipt_store import ReceiptStore
from relay_http import make_handler
from relay_store import Store

LIBRARY, OTHER, GROUP = fixture.LIBRARY, fixture.OTHER_LIBRARY, fixture.GROUP
VERSION, UPDATED = "a" * 64, "b" * 64
PRODUCT = "manual:12345678"


class ProductLibraryConsumer:
    """An isolated consumer for the protocol, with the original target matrix."""
    def __init__(self, attempts):
        self.attempts, self.seen, self.current = attempts, set(), {}
        self.cursor = "0"

    def accept(self, event):
        if event["eventId"] in self.seen:
            return
        self.seen.add(event["eventId"])
        key = (event["libraryBase"], event["batchId"], event["jstShopId"], event["productId"])
        expected = self.attempts.get(key)
        if expected != (event["attemptId"], event["expectedProductVersion"]):
            return
        before = self.current.get(key)
        if not before or before["attemptId"] != event["attemptId"] or before["revision"] < event["revision"]:
            self.current[key] = event

    def published(self, base, batch, product):
        cells = [key for key in self.attempts if (key[0], key[1], key[3]) == (base, batch, product)]
        return bool(cells) and all(
            self.current.get(key, {}).get("outcome") == "published" and
            self.current[key]["attemptId"] == self.attempts[key][0] for key in cells)


class ClosureTests(unittest.TestCase):
    setUp = fixture.ReceiptTests.setUp
    start_server = fixture.ReceiptTests.start_server
    worker = fixture.ReceiptTests.worker
    http = fixture.ReceiptTests.http
    push = fixture.ReceiptTests.push
    shop = fixture.ReceiptTests.shop
    verify = fixture.ReceiptTests.verify

    @staticmethod
    def item(product=PRODUCT, version=VERSION, retry=None):
        item = {"productId": product, "productVersion": version, "attemptId": str(uuid4())}
        if retry:
            item["retryOfAttemptId"] = retry
        return item

    def request(self, shops, *, batch=None, base=LIBRARY, sale=0):
        return {"requestId": str(uuid4()), "saleType": sale,
                "closure": {"batchId": batch or str(uuid4()), "libraryBase": base},
                "targets": [{"shopId": str(shop), "groupId": GROUP, "freightId": "77", "products": items}
                            for shop, items in shops]}

    def send(self, request, *, worker=None, expect=202):
        owner = worker or self.workers[0]
        status, response = self.http("POST", "/tasks/batch", owner["aiToken"], request)
        self.assertEqual(status, expect, response)
        return response.get("tasks", [])

    def claim(self, worker=None, *, capable=True):
        owner = worker or self.workers[0]
        status, body = self.http("POST", "/worker/claim", owner["workerToken"], {
            "profileId": owner["profileId"], "parallel": True,
            **({"closureVersion": 1} if capable else {})})
        self.assertEqual(status, 200, body)
        return body.get("task")

    def finish(self, task, state, *, worker=None, not_started=False, product=PRODUCT):
        owner = worker or self.workers[0]
        target = task["payload"]["targets"][0]
        return self.http("POST", "/worker/tasks/" + task["taskId"], owner["workerToken"], {
            "profileId": owner["profileId"], "lease": task["lease"], "sequence": 1,
            "status": "completed" if state == "success" else "attention",
            "results": [] if not_started else [{"shopId": target["shopId"], "productId": product, "status": state}],
            **({"notSubmitted": True} if not_started else {})})

    def feed(self, *, base=LIBRARY, after="0", limit=100, token=None):
        query = urlencode({"libraryBase": base, "after": after, "limit": limit})
        return self.http("GET", "/closure/receipts?" + query, token or self.read)

    def observe(self, task, *, status="vendor_success", version=VERSION, product=PRODUCT, prior=None, reason=None,
                worker=None, candidate="3800000000000000001"):
        row = fixture.entry(shop=task["payload"]["targets"][0]["shopId"], product=product,
                            base=task["payload"]["closure"]["libraryBase"], task_id=task["taskId"],
                            version=version, sale=task["payload"]["saleType"], state=status,
                            execution=prior and prior["executionId"], candidate=candidate)
        if reason:
            row.update(reasonCode=reason, submittedAt=None, vendorProgressId="")
        code, result = self.push([row], worker)
        self.assertEqual(code, 200, result)
        return row, result["items"][0]["status"]

    def poll(self, consumer, *, first_page=None):
        rows = []
        while True:
            status, page = self.feed(after=consumer.cursor, limit=1)
            self.assertEqual(status, 200)
            for row in page["items"]:
                consumer.accept(row)
                consumer.accept(row)
            if first_page is not None:
                self.assertEqual(first_page["items"], page["items"])
                first_page = None
            rows += page["items"]
            consumer.cursor = page["nextCursor"]
            if not page["hasMore"]:
                return rows

    def test_ledger_reader_uses_assigned_attempt_and_verified_sku(self):
        selected = self.item()
        self.send(self.request([("11",[selected])]))
        task = self.claim()
        sku = {"librarySkuId":"sample","specIds":["A"],"merchantCodeDigest":fixture.digest("a")}
        row = fixture.entry(shop="11", task_id=task["taskId"], version=VERSION, skus=[sku])
        self.assertEqual(self.push([row])[1]["items"][0]["status"], "saved")
        self.assertEqual(self.shop()[0],200)
        self.assertEqual(self.verify(row,skuRows=[{"platformSkuId":"901","merchantCode":"a"}],
                                     skuSnapshotComplete=True)[0],200)
        path = "/trace/ledger?" + urlencode(dict(libraryBase=LIBRARY,after=0))
        status, page = self.http("GET",path,self.read)
        self.assertEqual(status,200)
        item, = page["items"]
        self.assertEqual((item["attemptId"],item["expectedVersion"]),(selected["attemptId"],VERSION))
        self.assertEqual(item["platform"]["platformProductId"],row["vendorProductId"])
        self.assertEqual(item["skuLinks"][0]["platformSkuId"],"901")
        self.assertNotIn("merchantCode",json.dumps(page))
        self.assertEqual(self.http("GET",path,self.read)[1],page)

    def test_three_stores_consumer_restart_late_verification_and_only_failed_target_retry(self):
        selected = {str(shop): self.item() for shop in (11, 12, 13)}
        request = self.request([(shop, [item]) for shop,item in selected.items()])
        batch = request["closure"]["batchId"]
        attempt_keys = {(LIBRARY,batch,shop,PRODUCT):(item["attemptId"], VERSION) for shop,item in selected.items()}
        consumer = ProductLibraryConsumer(attempt_keys)
        created = self.send(request)
        self.assertEqual(self.send(request, expect=200), created)
        self.assertIsNone(self.claim(capable=False))
        tasks = {row["payload"]["targets"][0]["shopId"]:row for row in [self.claim(),self.claim(),self.claim()]}
        self.assertEqual(set(tasks), set(selected))
        a, b, c = (tasks[str(shop)] for shop in (11,12,13))
        ok, _ = self.observe(a)
        stale, denied = self.observe(b, version=UPDATED)
        self.assertEqual(denied, "conflict")
        failure, saved = self.observe(b, status="failed", reason="missing_attribute")
        self.assertEqual(saved, "saved")
        self.send(self.request([("12",[self.item(retry=selected["12"]["attemptId"])])], batch=batch), expect=409)
        unknown, _ = self.observe(c, status="unconfirmed")
        for task,state in [(a,"success"),(b,"failed"),(c,"uncertain")]:
            self.assertEqual(self.finish(task,state)[0], 200)
        self.assertEqual(self.shop()[0], 200)
        self.assertEqual(self.verify(ok)[0], 200)
        _, first = self.feed(limit=1)
        start = self.poll(consumer, first_page=first)
        self.assertEqual([row["outcome"] for row in start], ["pending","attribute_failed","pending","published"])
        self.assertEqual(start[1]["submissionState"], "not_submitted")
        self.assertFalse(consumer.published(LIBRARY,batch,PRODUCT))
        for shop in ("11","13"):
            invalid = self.request([(shop,[self.item(retry=selected[shop]["attemptId"])])], batch=batch)
            self.send(invalid, expect=409)
        invalid = self.request([("12",[self.item(retry=selected["11"]["attemptId"])])], batch=batch)
        self.send(invalid, expect=409)

        reopened = Store(self.filename, token_key=self.key)
        receipt_store = ReceiptStore(reopened, self.policy)
        self.port = self.start_server(make_handler(reopened, "a"*32, "https://relay.example", receipt_store))
        self.assertEqual(self.poll(consumer), [])
        found, _ = self.observe(c, prior=unknown)
        self.assertEqual(self.shop(shop="13",platform="103")[0], 200)
        self.assertEqual(self.verify(found,platformShopId="103")[0], 200)
        self.assertEqual(self.push([unknown])[1]["items"][0]["status"], "duplicate")
        first_retry = self.item(version=UPDATED,retry=selected["12"]["attemptId"])
        retry = self.request([("12",[first_retry])], batch=batch)
        retried = self.send(retry)
        self.assertEqual(self.send(retry,expect=200), retried)
        attempt_keys[(LIBRARY,batch,"12",PRODUCT)] = (first_retry["attemptId"], UPDATED)
        consumer.accept(start[1])
        # A late, distinct old event also cannot change the current attempt.
        consumer.accept({**start[1],"eventId":"late-replay","revision":99})
        self.assertFalse(consumer.published(LIBRARY,batch,PRODUCT))
        task = self.claim()
        self.assertEqual(task["payload"]["targets"][0]["shopId"],"12")
        self.assertEqual(task["payload"]["targets"][0]["products"][0]["productVersion"],UPDATED)
        self.assertIsNone(self.claim())
        updated, _ = self.observe(task,version=UPDATED,candidate="3800000000000000002")
        self.assertEqual(self.push([failure])[1]["items"][0]["status"], "duplicate")
        self.assertEqual(self.finish(task,"success")[0], 200)
        self.assertEqual(self.shop(shop="12",platform="102")[0], 200)
        self.assertEqual(self.verify(updated,platformShopId="102")[0], 200)
        end = self.poll(consumer)
        self.assertEqual([(item["jstShopId"],item["outcome"]) for item in end],
                         [("13","pending"),("13","published"),("12","pending"),("12","published")])
        self.assertTrue(consumer.published(LIBRARY,batch,PRODUCT))
        self.assertEqual(consumer.current[(LIBRARY,batch,"11",PRODUCT)]["productVersion"], VERSION)
        self.assertEqual(consumer.current[(LIBRARY,batch,"12",PRODUCT)]["productVersion"], UPDATED)
        self.assertEqual(self.feed(token=self.bind)[0],403)
        self.assertEqual(self.feed(token=self.workers[0]["aiToken"])[0],401)
        self.assertEqual(self.feed(base=OTHER,token=self.narrow)[0],403)

    def test_cancel_before_claim_preparation_failure_and_expired_lease(self):
        now = [1796250000]
        self.relay.now = lambda: now[0]
        selected = {str(shop):self.item() for shop in (11,12,13)}
        request = self.request([(shop,[item]) for shop,item in selected.items()])
        batch = request["closure"]["batchId"]
        created = self.send(request)
        owner = self.workers[0]
        self.assertEqual(self.http("POST", "/worker/claim", owner["workerToken"],
                                  {"profileId":owner["profileId"], "closureVersion":1})[0],400)
        self.assertEqual(self.http("POST",f"/tasks/{created[0]['taskId']}/cancel",owner["aiToken"],{})[0],200)
        ready = self.claim()
        self.assertEqual(self.finish(ready,"failed",not_started=True)[0],200)
        expired = self.claim()
        now[0] += 121
        rows=self.feed()[1]["items"]
        self.assertEqual([(row["outcome"], row["reasonCode"], row["revision"], row["receiptId"]) for row in rows],
                         [("not_submitted","cancelled_before_claim",1,None),
                          ("not_submitted","preparation_not_started",1,None),
                          ("pending","lease_expired",0,None)])
        self.assertEqual(self.http("GET",f"/tasks/{expired['taskId']}",owner["aiToken"])[1]["status"],"attention")
        for shop in ("11","13"):
            self.send(self.request([(shop,[self.item(retry=selected[shop]["attemptId"])])], batch=batch), expect=409)
        item = self.item(version=UPDATED, retry=selected["12"]["attemptId"])
        retry_request = self.request([("12",[item])], batch=batch)
        retry_tasks = self.send(retry_request)
        self.assertEqual(self.send(retry_request,expect=200),retry_tasks)
        task = self.claim()
        self.assertEqual(task["payload"]["targets"][0]["products"], [item])
        self.assertEqual(self.http("POST",f"/tasks/{task['taskId']}/stop",owner["aiToken"],{})[0],200)
        self.assertEqual(self.finish(task,"failed",not_started=True)[0],200)
        for old_attempt in (selected["12"]["attemptId"],item["attemptId"]):
            self.send(self.request([("12",[self.item(retry=old_attempt)])], batch=batch), expect=409)
        replacement = self.feed(after=rows[-1]["cursor"])[1]["items"]
        self.assertEqual([(row["jstShopId"],row["attempt"],row["expectedProductVersion"],row["reasonCode"]) for row in replacement],
                         [("12",2,UPDATED,"stopped_before_submit")])
        missing, state = self.observe(expired,status="failed",version="",reason="listing_precheck_failed")
        self.assertEqual(state,"saved")
        late = self.feed(after=replacement[-1]["cursor"])[1]["items"]
        self.assertEqual([(row["outcome"],row["productVersion"],row["submissionState"]) for row in late],
                         [("failed",None,"not_submitted")])
        self.assertEqual(self.finish(expired,"failed")[1]["requiresReview"],False)

    def test_item_review_followed_by_200_and_100_and_late_receipt(self):
        owner=self.workers[0]
        old=[self.item(),self.item("manual:98765432")]
        req=self.request([("11",old)],sale=2)
        self.send(req)
        first=self.claim()
        pending,_=self.observe(first,status="unconfirmed")
        self.observe(first,status="failed",reason="missing_attribute",product=old[1]["productId"])
        def batch(start,n):
            return self.send(self.request([("11",[self.item(f"manual:{x}") for x in range(start,start+n)])],sale=2))[0]
        large,small=batch(12345678,200),batch(12345878,100)
        self.assertIsNone(self.claim())
        def finish(task,states):
            items=task["payload"]["targets"][0]["products"]
            body={"profileId":owner["profileId"],"lease":task["lease"],"sequence":1,
                  "status":"attention","requiresReview":True,
                  "results":[{"shopId":"11","productId":i["productId"],"status":s}
                             for i,s in zip(items,states,strict=True)]}
            code,reply=self.http("POST","/worker/tasks/"+task["taskId"],owner["workerToken"],body)
            self.assertEqual(code,200)
            self.assertFalse(reply["requiresReview"])
        finish(first,["uncertain","failed"])
        def lookup():
            code,body=self.http("POST","/worker/listing-history",owner["workerToken"],
                {"profileId":owner["profileId"],"shopId":"11","libraryBase":LIBRARY,"productIds":[PRODUCT]})
            self.assertEqual(code,200)
            return body["items"]
        self.assertEqual(lookup(),[{"productId":PRODUCT,"state":"uncertain"}])
        self.send(self.request([("11",[self.item(retry=old[0]["attemptId"])])],
                               batch=req["closure"]["batchId"],sale=2),expect=409)
        self.send(self.request([("11",[self.item(old[1]["productId"],retry=old[1]["attemptId"])])],
                               batch=req["closure"]["batchId"],sale=2))
        with ThreadPoolExecutor(max_workers=4) as pool:
            claims=list(pool.map(lambda _:self.claim(),range(4)))
        active,=[c for c in claims if c]
        self.assertEqual(active["taskId"],large["taskId"])
        self.assertIsNone(self.claim())
        failed={**pending,"revision":2,"status":"failed","reasonCode":"listing_rejected"}
        self.assertEqual(self.push([failed])[1]["items"][0]["status"],"saved")
        self.assertEqual(self.push([pending])[1]["items"][0]["status"],"duplicate")
        self.assertEqual(lookup(),[])
        task=self.relay.get_task(owner["workerId"],first["taskId"])
        self.assertEqual([r["status"] for r in task["results"]],["failed","failed"])
        finish(active,["deferred","uncertain"]+["failed"]*198)
        self.assertEqual(self.claim()["taskId"],small["taskId"])

    def test_worker_ends_without_rows_after_46_receipts_only_missing_four_stay_pending(self):
        owner=self.workers[0]
        products=[self.item(f"manual:{n}") for n in range(10000000,10000050)]
        self.send(self.request([("11",products)],sale=2))
        first=self.claim()
        next_task=self.send(self.request([("11",[self.item()])],sale=2))[0]
        receipts=[fixture.entry(shop="11",product=p["productId"],task_id=first["taskId"],
                  version=VERSION,sale=2,state="vendor_success" if i<40 else "failed")
                  for i,p in enumerate(products[:46])]
        self.assertEqual([r["status"] for r in self.push(receipts)[1]["items"]],["saved"]*46)
        self.assertIsNone(self.claim())
        body={"profileId":owner["profileId"],"lease":first["lease"],"sequence":1,
              "status":"attention","requiresReview":True,"results":[],"message":"上架资料占用尚未释放"}
        code,reply=self.http("POST","/worker/tasks/"+first["taskId"],owner["workerToken"],body)
        self.assertEqual(code,200)
        self.assertFalse(reply["requiresReview"])
        self.assertEqual(self.claim()["taskId"],next_task["taskId"])
        self.assertEqual(self.relay.recent_tasks()[-1]["summary"],{"success":40,"failed":6,"uncertain":4})
        code,history=self.http("POST","/worker/listing-history",owner["workerToken"],
            {"profileId":owner["profileId"],"shopId":"11","libraryBase":LIBRARY,
             "productIds":[p["productId"] for p in products]})
        self.assertEqual(code,200)
        self.assertEqual({i["productId"] for i in history["items"] if i["state"]=="uncertain"},
                         {p["productId"] for p in products[-4:]})
        self.assertEqual(sum(i["state"]=="success" for i in history["items"]),40)
        self.observe(first,product=products[-1]["productId"])
        self.assertEqual(self.relay.recent_tasks()[-1]["summary"],{"success":41,"failed":6,"uncertain":3})

    def test_fifty_store_load_and_origin_scopes(self):
        batches, assignments = [], {}
        group_batch = str(uuid4())
        for index, worker in enumerate(self.workers):
            shops = [str(11+index*10+shop) for shop in range(10)]
            base = LIBRARY if index % 2 == 0 else OTHER
            picks = [(shop,[self.item(f"manual:{23100000+i}") for i in range(80)]) for shop in shops]
            request = self.request(picks,batch=group_batch,base=base,sale=1 if index % 2 == 0 else 2)
            self.send(request,worker=worker)
            for _ in shops:
                task=self.claim(worker)
                target=task["payload"]["targets"][0]
                rows=[]
                for item in target["products"]:
                    row=fixture.entry(shop=target["shopId"],product=item["productId"],base=base,task_id=task["taskId"],
                                      version=VERSION,sale=request["saleType"])
                    rows.append(row)
                    assignments[row["receiptId"]]=(base,target["shopId"],item["productId"],item["attemptId"])
                batches.append((worker,rows))
        with ThreadPoolExecutor(max_workers=12) as pool:
            results = list(pool.map(lambda pair:self.push(pair[1],pair[0]),reversed(batches)))
        self.assertTrue(all(code==200 and all(r["status"]=="saved" for r in result["items"]) for code,result in results))
        with ThreadPoolExecutor(max_workers=8) as pool:
            duplicates = list(pool.map(lambda pair:self.push(pair[1],pair[0]),batches[::5]))
        self.assertTrue(all(code==200 and all(r["status"]=="duplicate" for r in result["items"]) for code,result in duplicates))
        identifiers=set()
        for base,count,outcome in [(LIBRARY,2400,"draft_saved"),(OTHER,1600,"warehouse_saved")]:
            cursor="0"
            actual=0
            while True:
                http,page=self.feed(base=base,after=cursor,limit=137)
                self.assertEqual(http,200)
                for event in page["items"]:
                    route=(event["libraryBase"],event["jstShopId"],event["productId"],event["attemptId"])
                    self.assertEqual(route,assignments[event["receiptId"]])
                    self.assertEqual(event["outcome"],outcome)
                    identifiers.add(event["eventId"])
                    actual+=1
                cursor=page["nextCursor"]
                if not page["hasMore"]:
                    break
            self.assertEqual(actual,count)
        self.assertEqual(len(identifiers),len(assignments))


if __name__ == "__main__":
    unittest.main()
