"""Persist desktop/AI listing observations and independently verified platform links."""
from __future__ import annotations

import json
from collections import Counter
from threading import Lock

from receipt_contract import HASH, REFERENCE, SHOP_ID, clean_receipt, library_base, matches, timestamp
from receipt_reporting import create_outbox, enqueue_reporting, outcome
from listing_closure import ListingClosure
from progress_reporting import ProgressStore
from relay_contract import ApiError, HEX_ID, PRODUCT_ID, clean_string, digest, encoded

MAX_RECEIPT_BODY = 2 * 1024 * 1024
STABLE_FIELDS = ("executionId", "libraryBase", "source", "listingTaskId", "productId", "jstShopId", "groupId", "saleType")
SCOPE_SQL = """EXISTS (SELECT 1 FROM json_each(?) AS scope
    WHERE json_extract(scope.value,'$.worker')=r.worker_id
      AND json_extract(scope.value,'$.base')=r.library_base
      AND json_extract(scope.value,'$.shop')=r.shop_id)"""


class ReceiptStore:
    def __init__(self, relay, policy):
        policy.attach(relay)
        self.relay, self.policy = relay, policy
        self._receipt_writer = Lock()
        with relay.connection() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS listing_receipts (
                    sequence INTEGER PRIMARY KEY, receipt_id TEXT NOT NULL UNIQUE,
                    worker_id TEXT NOT NULL REFERENCES workers(id),
                    library_base TEXT NOT NULL, product_id TEXT NOT NULL, shop_id TEXT NOT NULL,
                    remote_task_id TEXT, revision INTEGER NOT NULL, body TEXT NOT NULL,
                    outcome TEXT NOT NULL, platform_shop_id TEXT, platform_product_id TEXT, binding TEXT,
                    sku_links TEXT NOT NULL DEFAULT '{}'
                );
                CREATE UNIQUE INDEX IF NOT EXISTS receipt_task_product
                    ON listing_receipts(remote_task_id,shop_id,product_id) WHERE remote_task_id IS NOT NULL;
                CREATE INDEX IF NOT EXISTS receipt_shop_product ON listing_receipts(library_base,shop_id,product_id);
                CREATE INDEX IF NOT EXISTS receipt_source_product ON listing_receipts(library_base,product_id,sequence);
                CREATE INDEX IF NOT EXISTS receipt_platform_product
                    ON listing_receipts(platform_shop_id,platform_product_id,sequence);
                CREATE TABLE IF NOT EXISTS listing_receipt_observations (
                    receipt_id TEXT NOT NULL REFERENCES listing_receipts(receipt_id),
                    revision INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(receipt_id,revision)
                );
                CREATE TABLE IF NOT EXISTS listing_trace_shops (
                    shop_id TEXT PRIMARY KEY, platform_shop_id TEXT NOT NULL,
                    evidence_ref TEXT NOT NULL, observed_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS listing_trace_products (
                    platform_shop_id TEXT NOT NULL, platform_product_id TEXT NOT NULL,
                    library_base TEXT NOT NULL, product_id TEXT NOT NULL,
                    PRIMARY KEY(platform_shop_id,platform_product_id)
                );
                CREATE INDEX IF NOT EXISTS trace_by_library_product
                    ON listing_trace_products(library_base,platform_shop_id,product_id);
            """)
            create_outbox(db)
        self.closure = ListingClosure(relay, policy)
        relay.closure = self.closure
        self.progress = ProgressStore(relay, policy)

    def _require_scope(self, worker, base, shop):
        if not self.policy.allows(worker, base, shop):
            raise ApiError(403, "该窗口无权回传这个商品库或店铺")

    @staticmethod
    def _load_task_assignment(db, worker, task_id):
        task = db.execute("SELECT payload FROM tasks WHERE id=? AND worker_id=?",
                          (task_id, worker)).fetchone()
        if task is None:
            return None
        payload = json.loads(task["payload"])
        routes = {(target["shopId"], target["groupId"]) for target in payload["targets"]}
        candidates = {group: frozenset(products) for group, products in payload.get("candidates", {}).items()
                      if products is not None}
        return payload["saleType"], routes, candidates

    def _remote_task(self, db, worker, row, assignments):
        if row["source"] != "remote":
            return None
        key = (worker, row["listingTaskId"])
        if key not in assignments:
            assignments[key] = self._load_task_assignment(db, *key)
        task = assignments[key]
        if task is None:
            raise ApiError(403, "远程任务不属于该窗口")
        sale_type, routes, candidates = task
        explicit = candidates.get(row["groupId"])
        if ((row["jstShopId"], row["groupId"]) not in routes or sale_type != row["saleType"] or
            (explicit is not None and row["productId"] not in explicit)):
            raise ApiError(403, "上架回执与远程任务分配不一致")
        return row["listingTaskId"]

    def ingest(self, worker, body):
        if (not isinstance(body, dict) or set(body) != {"profileId", "receipts"} or
            not matches(HEX_ID, body["profileId"]) or not isinstance(body["receipts"], list) or
            not 1 <= len(body["receipts"]) <= 100):
            raise ApiError(400, "上架回执批次格式无效")
        items, assignments = [], {}
        error_status = {400: "invalid", 403: "denied", 409: "conflict"}
        # SQLite allows one writer. Queue receipt batches here so each handler
        # does not back off and compete separately for the same database lock.
        with self._receipt_writer, self.relay.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            self.relay._check_worker(db, worker, body["profileId"])
            for item in body["receipts"]:
                rid = item.get("receiptId") if isinstance(item, dict) else None
                rev = item.get("revision") if isinstance(item, dict) else None
                ack = {"receiptId": rid if matches(HASH, rid) else None,
                       "revision": rev if type(rev) is int and rev in (1, 2) else None}
                try:
                    row = clean_receipt(item)
                    self._require_scope(worker["id"], row["libraryBase"], row["jstShopId"])
                    remote_id = self._remote_task(db, worker["id"], row, assignments)
                    attempt = self.closure.for_receipt(db, worker["id"], row)
                    status = self._save(db, worker["id"], remote_id, row)
                    if status == "saved":
                        self.closure.record(db, attempt, row, outcome(row, None))
                except ApiError as error:
                    status = error_status.get(error.status, "invalid")
                items.append({**ack, "status": status})
        return {"items": items}

    @staticmethod
    def _save(db, worker, remote_id, row):
        rid, revision, raw = row["receiptId"], row["revision"], encoded(row)
        saved = db.execute("SELECT * FROM listing_receipts WHERE receipt_id=?", (rid,)).fetchone()
        if saved is not None:
            old = json.loads(saved["body"])
            if saved["worker_id"] != worker or any(old[key] != row[key] for key in STABLE_FIELDS):
                raise ApiError(409, "回执与已保存的来源或任务不一致")
            known = db.execute("SELECT body FROM listing_receipt_observations WHERE receipt_id=? AND revision=?",
                               (rid, revision)).fetchone()
            if known is not None:
                if known["body"] != raw:
                    raise ApiError(409, "同一回执版本内容冲突")
                return "duplicate"
            different_submission = (old["submittedAt"] and row["submittedAt"] and
                                    any(old[key] != row[key] for key in ("submittedAt", "skuInputs", "skuCount")))
            if (old["productVersion"] and row["productVersion"] and old["productVersion"] != row["productVersion"] or
                different_submission or
                old["vendorProgressId"] and row["vendorProgressId"] and old["vendorProgressId"] != row["vendorProgressId"]):
                raise ApiError(409, "回执版本或提交证据冲突")
        elif remote_id is not None and db.execute(
            "SELECT 1 FROM listing_receipts WHERE remote_task_id=? AND shop_id=? AND product_id=?",
            (remote_id, row["jstShopId"], row["productId"])).fetchone():
            raise ApiError(409, "该远程任务已有这件商品的回执")

        if saved is None:
            db.execute("""INSERT INTO listing_receipts(receipt_id,worker_id,library_base,product_id,shop_id,
                          remote_task_id,revision,body,outcome) VALUES(?,?,?,?,?,?,?,?,?)""",
                       (rid, worker, row["libraryBase"], row["productId"], row["jstShopId"],
                        remote_id, revision, raw, outcome(row, None)))
        db.execute("INSERT INTO listing_receipt_observations VALUES(?,?,?)", (rid, revision, raw))
        if saved is not None:
            if revision < saved["revision"]:
                return "stale"
            db.execute("UPDATE listing_receipts SET revision=?,body=?,outcome=? WHERE receipt_id=?",
                       (revision, raw, outcome(row, None), rid))
        enqueue_reporting(db, row)
        return "saved"

    def shop_history(self, workers, body):
        if not isinstance(body, dict) or set(body) != {"libraryBase", "windowId", "shopId", "productIds"}:
            raise ApiError(400, "请提供商品库、窗口、店铺和商品清单")
        base, shop, window = library_base(body["libraryBase"]), body["shopId"], body["windowId"]
        if not matches(SHOP_ID, shop) or not isinstance(window, str) or not self.policy.allows_principal(
                workers, window, base, shop):
            raise ApiError(403, "店铺不在读取范围内")
        with self.relay.connection() as db:
            worker = db.execute("SELECT id,worker_hash,profile_id FROM workers WHERE id=? AND enabled=1",
                                (window,)).fetchone()
        if not worker:
            raise ApiError(403, "窗口未接入")
        return self.relay.listing_history(worker, {"shopId":shop,"productIds":body["productIds"]},
                                          policy=self.policy, for_ai=True, expected_base=base)

    def active_shop(self, workers, params):
        """Resolve the existing binding only inside the reader's active library scope."""
        if set(params) != {"libraryBase", "jstShopId"} or any(len(v) != 1 for v in params.values()):
            raise ApiError(400, "请提供唯一的商品库和聚水潭店铺")
        shop = params["jstShopId"][0]
        base = library_base(params["libraryBase"][0])
        if not matches(SHOP_ID, shop):
            raise ApiError(400, "店铺标识无效")
        if not any(self.policy.allows_principal(workers, worker, base, shop)
                   and self.policy.allows_new(worker, base, shop) for worker in workers):
            raise ApiError(403, "店铺不在当前授权内")
        with self.relay.connection() as db:
            row = db.execute("SELECT platform_shop_id FROM listing_trace_shops WHERE shop_id=?", (shop,)).fetchone()
        return {"jstShopId": shop, "platformShopId": row["platform_shop_id"] if row else None}

    def bind_shop(self, workers, body):
        fields = {"workerId", "libraryBase", "jstShopId", "platformShopId", "evidenceType",
                  "evidenceRef", "observedAt"}
        if not isinstance(body, dict) or set(body) - (fields | {"receiptId", "platformProductId"}) or not fields <= set(body):
            raise ApiError(400, "店铺绑定证据格式无效")
        worker, shop, platform = body["workerId"], body["jstShopId"], body["platformShopId"]
        base = library_base(body["libraryBase"])
        when = timestamp(body["observedAt"])
        if not matches(HEX_ID, worker) or not matches(SHOP_ID, shop) or not matches(SHOP_ID, platform):
            raise ApiError(400, "店铺标识无效")
        if not self.policy.allows_principal(workers, worker, base, shop):
            raise ApiError(403, "没有该窗口或店铺的绑定权限")
        method, reference = body["evidenceType"], body["evidenceRef"]
        if method not in ("verified_store_link", "matched_listing_product") or not matches(REFERENCE, reference):
            raise ApiError(400, "需要可核对的店铺证据")
        with self.relay.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            if method == "matched_listing_product":
                rid, product = body.get("receiptId"), body.get("platformProductId")
                if not matches(HASH, rid) or not matches(SHOP_ID, product):
                    raise ApiError(400, "需要可核对的商品回执")
                saved = self._scoped_row(db, workers, rid)
                row = json.loads(saved["body"])
                if (saved["worker_id"] != worker or row["libraryBase"] != base or row["jstShopId"] != shop or
                    row["vendorProductId"] != product):
                    raise ApiError(409, "商品回执不能确认这个店铺")
            old = db.execute("SELECT platform_shop_id FROM listing_trace_shops WHERE shop_id=?", (shop,)).fetchone()
            if old is not None and old["platform_shop_id"] != platform:
                raise ApiError(409, "聚水潭店铺已有不同的抖店绑定")
            db.execute("INSERT OR IGNORE INTO listing_trace_shops VALUES(?,?,?,?)", (shop, platform, reference, when))
        return {"jstShopId": shop, "platformShopId": platform}

    def _scoped_row(self, db, workers, receipt_id):
        row = db.execute(f"SELECT r.* FROM listing_receipts r WHERE r.receipt_id=? AND {SCOPE_SQL}",
                         (receipt_id, self.policy.filters(workers))).fetchone()
        if row is None:
            raise ApiError(404, "未找到可访问的上架回执")
        return row

    def verify(self, workers, receipt_id, body):
        required = {"platformShopId", "platformProductId", "platformState", "evidenceRef", "observedAt"}
        if not isinstance(body, dict) or not required <= set(body) or set(body) - (required | {"skuRows", "skuSnapshotComplete"}):
            raise ApiError(400, "商品核对证据格式无效")
        shop, product, status = body["platformShopId"], body["platformProductId"], body["platformState"]
        when, reference = timestamp(body["observedAt"]), body["evidenceRef"]
        if (not matches(SHOP_ID, shop) or not matches(SHOP_ID, product) or
            status not in ("online", "draft", "offline") or not matches(REFERENCE, reference)):
            raise ApiError(400, "需要抖店商品的独立核对证据")
        sku_rows, complete = body.get("skuRows", []), body.get("skuSnapshotComplete", False)
        if (type(complete) is not bool or not isinstance(sku_rows, list) or len(sku_rows) > 1000 or
            any(not isinstance(row, dict) or set(row) != {"platformSkuId", "merchantCode"} or
                not matches(SHOP_ID, row["platformSkuId"]) or
                (row["merchantCode"] != "" and not clean_string(row["merchantCode"], 200)) for row in sku_rows)):
            raise ApiError(400, "抖店 SKU 证据格式无效")
        with self.relay.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            saved = self._scoped_row(db, workers, receipt_id)
            row = json.loads(saved["body"])
            target = db.execute("SELECT platform_shop_id FROM listing_trace_shops WHERE shop_id=?",
                                (row["jstShopId"],)).fetchone()
            if target is None or target["platform_shop_id"] != shop:
                raise ApiError(409, "抖店店铺与已核实的目标店铺不一致")
            if (row["status"] != "vendor_success" or row["vendorProductId"] != product or
                status != ("online", "draft", "offline")[row["saleType"]] or when < row["submittedAt"]):
                raise ApiError(409, "抖店商品与该次上架回执无法核对")
            link = db.execute("SELECT library_base,product_id FROM listing_trace_products WHERE platform_shop_id=? AND platform_product_id=?",
                              (shop, product)).fetchone()
            if link is not None and (link["library_base"], link["product_id"]) != (row["libraryBase"], row["productId"]):
                raise ApiError(409, "该抖店商品已对应另一条商品库来源")
            db.execute("INSERT OR IGNORE INTO listing_trace_products VALUES(?,?,?,?)",
                       (shop, product, row["libraryBase"], row["productId"]))
            binding = json.loads(saved["binding"]) if saved["binding"] else None
            if binding and (binding["platformShopId"], binding["platformProductId"]) != (shop, product):
                raise ApiError(409, "已确认的商品绑定不能被覆盖")
            if not binding:
                binding = {"platformShopId": shop, "platformProductId": product, "platformState": status,
                           "confirmedAt": when, "evidenceRef": reference}
            sku_links = json.loads(saved["sku_links"])
            if complete:
                self._bind_skus(sku_links, row["skuInputs"], sku_rows, reference)
            db.execute("""UPDATE listing_receipts SET binding=?,sku_links=?,platform_shop_id=?,
                          platform_product_id=?,outcome=? WHERE receipt_id=?""",
                       (encoded(binding), encoded(sku_links), shop, product, outcome(row, binding), receipt_id))
            if row["saleType"] == 0:
                enqueue_reporting(db, row, binding)
            attempt = self.closure.for_receipt(db, saved["worker_id"], row)
            self.closure.record(db, attempt, row, outcome(row, binding), binding)
            return self._view(db, self._scoped_row(db, workers, receipt_id))

    @staticmethod
    def _bind_skus(links, submitted, platform, reference):
        known = {row["merchantCodeDigest"]: row for row in submitted}
        observed = [(digest(row["merchantCode"]), row["platformSkuId"]) for row in platform if row["merchantCode"]]
        code_counts = Counter(code for code, _ in observed)
        id_counts = Counter(row["platformSkuId"] for row in platform)
        used_ids = {row["platformSkuId"]: key for key, row in links.items()}
        for code, platform_id in observed:
            if code not in known or code_counts[code] != 1 or id_counts[platform_id] != 1:
                continue
            source = known[code]
            key = encoded(source["specIds"])
            old = links.get(key)
            if (old and old["platformSkuId"] != platform_id) or (platform_id in used_ids and used_ids[platform_id] != key):
                raise ApiError(409, "已确认的 SKU 绑定与新证据冲突")
            if not old:
                links[key] = {"librarySkuId": source["librarySkuId"] or None, "specIds": source["specIds"],
                              "platformSkuId": platform_id, "evidenceRef": reference}
                used_ids[platform_id] = key

    @staticmethod
    def _view(db, saved):
        row = json.loads(saved["body"])
        sku_links = list(json.loads(saved["sku_links"]).values())
        binding = json.loads(saved["binding"]) if saved["binding"] else None
        trace_state = ("verified" if row["skuCount"] > 0 and len(sku_links) == row["skuCount"] else "partial") if binding else "pending"
        if saved["outcome"] == "failed":
            trace_state = "not_applicable"
        report = db.execute("""SELECT event_id AS eventId,state,attempts,last_status AS lastHttpStatus
                                FROM receipt_reporting_outbox WHERE receipt_id=? ORDER BY event_id""",
                            (saved["receipt_id"],)).fetchall()
        return {**{key: value for key, value in row.items() if key != "skuInputs"},
                "workerId": saved["worker_id"], "outcome": saved["outcome"], "traceState": trace_state,
                "platform": binding, "skuLinks": sku_links, "reporting": [dict(item) for item in report]}

    def ledger_page(self, workers, params):
        """Read-only projection. Cursor is the *first* receipt, even after reconciliation."""
        if set(params) not in ({"libraryBase","after"}, {"libraryBase","after","receiptId"}) or any(
                len(v) != 1 for v in params.values()):
            raise ApiError(400, "请选择商品库和首次回执范围")
        after = params["after"][0]
        rid = params.get("receiptId", [None])[0]
        if not after.isascii() or not after.isdigit() or len(after)>18 or rid is not None and not matches(HASH,rid):
            raise ApiError(400, "回执范围无效")
        base = library_base(params["libraryBase"][0])
        clause = "AND r.receipt_id=?" if rid else ""
        # Use the INTEGER PRIMARY KEY range for the forward scan. The library/product
        # index would sort every product in the library on every idle heartbeat.
        by_sequence = "" if rid else "NOT INDEXED"
        args = [int(after), base, self.policy.filters(workers)] + ([rid] if rid else [])
        with self.relay.connection() as db:
            db.execute("BEGIN")
            rows = db.execute(f"""SELECT r.*, a.attempt_id, a.product_version AS expected_version,
                        s.platform_shop_id AS verified_shop
                FROM listing_receipts r {by_sequence}
                LEFT JOIN listing_closure_attempts a ON a.task_id=r.remote_task_id AND a.shop_id=r.shop_id
                    AND a.product_id=r.product_id AND a.library_base=r.library_base AND a.worker_id=r.worker_id
                LEFT JOIN listing_trace_shops s ON s.shop_id=r.shop_id
                WHERE r.sequence>? AND r.library_base=? AND {SCOPE_SQL} {clause}
                ORDER BY r.sequence LIMIT 17""", args)
            items, size = [], 0
            for row in rows:
                body = json.loads(row["body"])
                item = {k:body[k] for k in ("receiptId","executionId","listingTaskId","libraryBase","productId",
                        "productVersion","groupId","jstShopId","saleType","status","submittedAt","observedAt",
                        "vendorProductId","skuCount","reasonCode")}
                item.update(cursor=row["sequence"], workerId=row["worker_id"],
                            attemptId=row["attempt_id"] or body["executionId"], expectedVersion=row["expected_version"],
                            verifiedShopId=row["verified_shop"], platform=json.loads(row["binding"] or "null"),
                            skuLinks=list(json.loads(row["sku_links"]).values()))
                length = len(encoded(item).encode("utf8"))
                if len(items)==16 or items and size+length>1500000:
                    return {"items":items,"more":True}
                size += length
                items.append(item)
            return {"items":items,"more":False}

    def query(self, workers, params, *, pending=False):
        allowed = {"receiptId", "libraryBase", "productId", "platformShopId", "platformProductId", "after", "limit"}
        if set(params) - allowed or any(len(values) != 1 for values in params.values()):
            raise ApiError(400, "查询参数无效")
        args = {key: values[0] for key, values in params.items()}
        after, limit = args.pop("after", "0"), args.pop("limit", "50")
        if (not after.isascii() or not after.isdigit() or len(after) > 18 or not limit.isascii() or
            not limit.isdigit() or len(limit) > 3 or not 1 <= int(limit) <= 100):
            raise ApiError(400, "分页参数无效")
        conditions, values = [SCOPE_SQL, "r.sequence>?"], [self.policy.filters(workers), int(after)]
        if pending and set(args) <= {"libraryBase"}:
            conditions.append("""r.outcome<>'failed' AND (
                r.binding IS NULL OR (SELECT COUNT(*) FROM json_each(r.sku_links)) <
                json_extract(r.body,'$.skuCount'))""")
            if "libraryBase" in args:
                conditions.append("r.library_base=?")
                values.append(library_base(args["libraryBase"]))
        elif not pending and set(args) == {"receiptId"} and matches(HASH, args["receiptId"]):
            conditions.append("r.receipt_id=?")
            values.append(args["receiptId"])
        elif not pending and set(args) == {"libraryBase", "productId"} and matches(PRODUCT_ID, args["productId"]):
            conditions.extend(("r.library_base=?", "r.product_id=?"))
            values.extend((library_base(args["libraryBase"]), args["productId"]))
        elif not pending and set(args) == {"platformShopId", "platformProductId"} and all(matches(SHOP_ID, x) for x in args.values()):
            conditions.extend(("r.platform_shop_id=?", "r.platform_product_id=?"))
            values.extend((args["platformShopId"], args["platformProductId"]))
        else:
            raise ApiError(400, "请选择一种上架溯源查询方式")
        with self.relay.connection() as db:
            db.execute("BEGIN")
            clause = " AND ".join(conditions)
            rows = db.execute(f"SELECT r.* FROM listing_receipts r WHERE {clause} ORDER BY r.sequence LIMIT ?",
                              [*values, int(limit) + 1]).fetchall()
            page = rows[:int(limit)]
            return {"items": [self._view(db, row) for row in page],
                    "next": str(page[-1]["sequence"]) if len(rows) > len(page) else None}
