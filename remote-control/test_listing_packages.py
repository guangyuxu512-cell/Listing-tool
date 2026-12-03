import base64
import json
import random
import unittest
from http.client import HTTPConnection
from urllib.parse import urlsplit
from uuid import uuid4

import test_receipts as fixture
from receipt_store import ReceiptStore
from relay_contract import API
from relay_http import make_handler
from relay_store import Store

VERSION = "a"*64
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0JcAAAAASUVORK5CYII=")
ORIGINAL = ["https://original.example/one.jpg","https://original.example/two.jpg","https://original.example/three.jpg"]


class ListingPackageTests(unittest.TestCase):
    setUp = fixture.ReceiptTests.setUp
    start_server = fixture.ReceiptTests.start_server
    worker = fixture.ReceiptTests.worker
    http = fixture.ReceiptTests.http

    def put(self, batch, items, worker=None, library=fixture.LIBRARY):
        owner = worker or self.workers[0]
        return self.http("POST","/packages",owner["aiToken"],{"batchId":batch,"libraryBase":library,"packages":items})

    def sample(self, shop, product="manual:23300000", images=ORIGINAL):
        return {"shopId":shop,"groupId":fixture.GROUP,"productId":product,"productVersion":VERSION,
                "sourcePlatform":"jushuitan","sourceProductId":"资料-1","mainImageUrls":images}

    def binary(self, method, path, content=None):
        owner = self.workers[0]
        client = HTTPConnection("127.0.0.1",self.port,timeout=15)
        try:
            headers = ({"Authorization":"Bearer "+owner["aiToken"],"Content-Type":"image/png",
                        "X-Library-Base":fixture.LIBRARY} if content is not None else {})
            client.request(method,path,content,headers)
            response = client.getresponse()
            return response.status,response.read(),response.getheader("Content-Type")
        finally:
            client.close()

    def reopen(self):
        self.relay = Store(self.filename,token_key=self.key)
        self.receipts = ReceiptStore(self.relay,self.policy)
        self.port = self.start_server(make_handler(self.relay,"a"*32,"https://relay.example",self.receipts))

    def dispatch(self, batch, packets):
        targets = []
        for shop,items in packets:
            targets.append({"shopId":shop,"groupId":fixture.GROUP,"freightId":"77",
                            "products":[{"packageId":row["packageId"],"attemptId":str(uuid4())} for row in items]})
        return {"requestId":str(uuid4()),"saleType":1,"closure":{"batchId":batch,"libraryBase":fixture.LIBRARY},
                "targets":targets}

    def send(self, body):
        return self.http("POST","/tasks/batch",self.workers[0]["aiToken"],body)

    def claim(self, *, supports=True):
        owner = self.workers[0]
        status,reply = self.http("POST","/worker/claim",owner["workerToken"],
                                 {"profileId":owner["profileId"],"parallel":True,"closureVersion":1,
                                  **({"listingPackageVersion":1} if supports else {})})
        self.assertEqual(status,200,reply)
        return reply["task"]

    def test_prepare_in_parts_then_dispatch_exact_packages_in_ai_order(self):
        batch = str(uuid4())
        candidates = [f"manual:{23300000+n}" for n in range(425)]
        picker = random.Random(104)
        groups = {}
        for shop, images in (("11",ORIGINAL),("12",ORIGINAL[::-1]),("13",ORIGINAL[1:]+ORIGINAL[:1])):
            ai_selection = [candidates[0],*picker.sample(candidates[1:],4)]
            planned = [self.sample(shop,product,images) for product in ai_selection]
            first = self.put(batch,planned[:2])
            self.assertEqual(first[0],200)
            self.assertEqual(self.put(batch,planned[:2]),first)
            status,second = self.put(batch,planned[2:])
            self.assertEqual(status,200)
            groups[shop] = first[1]["packages"]+second["packages"]
        self.assertIsNone(self.claim())
        with self.relay.connection() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM tasks").fetchone()[0],0)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM listing_packages").fetchone()[0],15)
        self.reopen()
        first_wave = self.dispatch(batch,[("11",groups["11"][:2]),("12",groups["12"])])
        later_wave = self.dispatch(batch,[("11",groups["11"][2:]),("13",groups["13"])])
        accepted = self.send(first_wave)
        self.assertEqual(accepted[0],202)
        self.assertEqual(self.send(first_wave),(200,accepted[1]))
        reordered = {**first_wave,"targets":[{**first_wave["targets"][0],"products":first_wave["targets"][0]["products"][::-1]},
                                           first_wave["targets"][1]]}
        self.assertEqual(self.send(reordered)[0],409)
        self.assertEqual(self.send(later_wave)[0],202)
        self.assertIsNone(self.claim(supports=False))
        tasks = [self.claim(),self.claim(),self.claim()]
        self.assertEqual([task["payload"]["targets"][0]["shopId"] for task in tasks],["11","12","13"])
        self.assertIsNone(self.claim())
        for task,expected in zip(tasks,[groups["11"][:2],groups["12"],groups["13"]],strict=True):
            products = task["payload"]["targets"][0]["products"]
            self.assertEqual([row["listingPackage"] for row in products],expected)
            self.assertEqual([row["productId"] for row in products],[row["productId"] for row in expected])
            self.assertTrue(all(row["productVersion"]==VERSION for row in products))
        shop11 = tasks[0]
        owner = self.workers[0]
        fixtures = shop11["payload"]["targets"][0]["products"]
        self.assertEqual(self.http("POST","/worker/tasks/"+shop11["taskId"],owner["workerToken"],{
            "profileId":owner["profileId"],"lease":shop11["lease"],"sequence":1,"status":"completed",
            "results":[{"shopId":"11","productId":row["productId"],"status":"success"} for row in fixtures]})[0],200)
        self.assertEqual([row["listingPackage"] for row in self.claim()["payload"]["targets"][0]["products"]],groups["11"][2:])

    def test_upload_is_durable_and_package_is_bound_to_library_shop_and_batch(self):
        status,raw,_ = self.binary("POST",API+"/assets",PNG)
        self.assertEqual(status,201)
        asset = json.loads(raw)
        self.assertEqual(self.binary("POST",API+"/assets",PNG)[1],raw)
        self.assertEqual(self.binary("POST",API+"/assets",b"invalid")[0],415)
        self.reopen()
        path = urlsplit(asset["url"]).path
        self.assertEqual(self.binary("GET",path),(200,PNG,"image/png"))
        batch = str(uuid4())
        images = [asset["url"],*ORIGINAL[:2]]
        status,reply = self.put(batch,[self.sample("11",images=images),self.sample("12",images=images)])
        self.assertEqual(status,200)
        ready = reply["packages"][0]
        owner,other = self.workers[:2]
        self.assertEqual(self.http("GET","/packages/"+ready["packageId"],owner["aiToken"]),(200,ready))
        self.assertEqual(self.http("GET","/packages/"+ready["packageId"],other["aiToken"])[0],403)
        self.assertEqual(self.put(batch,[self.sample("21",images=images)],other,fixture.OTHER_LIBRARY)[0],404)
        self.assertEqual(self.send(self.dispatch(batch,[("12",[ready])]))[0],409)
        self.assertEqual(self.send(self.dispatch(str(uuid4()),[("11",[ready])]))[0],409)
        invalid = self.sample("11",images=[ORIGINAL[0],ORIGINAL[0],ORIGINAL[1]])
        self.assertEqual(self.put(batch,[invalid])[0],400)
        bad = self.sample("11",images=["http://original.example/image.jpg",*ORIGINAL[:2]])
        self.assertEqual(self.put(batch,[bad])[0],400)
        owner_file = self.filename.with_suffix(".assets") / asset["assetId"]
        owner_file.unlink()
        self.assertEqual(self.binary("GET",path)[0],404)
        self.assertEqual(self.put(batch,[self.sample("11",images=images)])[0],404)
        self.assertEqual(self.binary("POST",API+"/assets",PNG)[1],raw)
        self.assertEqual(self.binary("GET",path)[1],PNG)

    def test_revoked_package_stops_only_its_own_queued_store(self):
        batch = str(uuid4())
        status,reply = self.put(batch,[self.sample("11"),self.sample("12")])
        self.assertEqual(status,200)
        status,enqueued = self.send(self.dispatch(batch,[(row["shopId"],[row]) for row in reply["packages"]]))
        self.assertEqual(status,202)
        owner = self.workers[0]
        self.policy.workers[owner["workerId"]][fixture.LIBRARY]=frozenset({"12"})
        self.assertIsNone(self.claim())
        self.assertEqual(self.claim()["payload"]["targets"][0]["shopId"],"12")
        task_id=enqueued["tasks"][0]["taskId"]
        self.assertEqual(self.http("GET","/tasks/"+task_id,owner["aiToken"])[1]["status"],"attention")
        with self.relay.connection() as db:
            data=json.loads(db.execute("SELECT body FROM listing_closure_events WHERE shop_id='11'").fetchone()[0])
        self.assertEqual((data["outcome"],data["reasonCode"]),("not_submitted","package_unavailable"))
