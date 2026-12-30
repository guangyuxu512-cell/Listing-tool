"""Persist explicit listing attempts and their ordered delivery to a product library."""
from __future__ import annotations

import json
import re
from datetime import datetime, timezone

from listing_packages import MAX_SHOP_PACKAGE_BYTES
from receipt_contract import HASH, SHOP_ID, UUID, library_base, matches
from relay_contract import ApiError, PRODUCT_ID, digest, encoded, validate_job


ATTRIBUTE_REASONS = frozenset({"missing_attribute", "attribute_unmatched"})
RETRY_OUTCOMES = frozenset({"attribute_failed", "failed", "not_submitted"})


def validate_batch(body, *, package_for=None):
    """Extend the usual shop routing with the exact products selected for each shop."""
    if not isinstance(body, dict) or set(body) != {"requestId", "saleType", "targets", "closure"}:
        raise ApiError(400, "闭环任务需要批次和各店确切商品")
    scope = body["closure"]
    if not isinstance(scope, dict) or set(scope) != {"batchId", "libraryBase"} or not matches(UUID, scope["batchId"]):
        raise ApiError(400, "闭环批次无效")
    base = library_base(scope["libraryBase"])
    targets = body["targets"]
    if not isinstance(targets, list) or not 1 <= len(targets) <= 100:
        raise ApiError(400, "闭环任务需要 1 至 100 家店铺")
    routes, selections, total = [], [], 0
    for target in targets:
        if not isinstance(target, dict) or set(target) != {"shopId", "groupId", "freightId", "products"}:
            raise ApiError(400, "闭环店铺任务参数无效")
        products = target["products"]
        if not matches(SHOP_ID, target["shopId"]) or not isinstance(products, list) or not 1 <= len(products) <= 1000:
            raise ApiError(400, "每家店铺需要 1 至 1000 件确切商品")
        ids, items, package_bytes = set(), [], 0
        for item in products:
            if isinstance(item, dict) and "packageId" in item:
                if package_for is None or set(item) - {"packageId","attemptId","retryOfAttemptId"}:
                    raise ApiError(400, "指定资料包时只需提供包编号和尝试编号")
                packet = package_for(item["packageId"],base,scope["batchId"].lower(),target["shopId"],target["groupId"])
                package_bytes += len(encoded(packet).encode("utf-8"))
                if package_bytes > MAX_SHOP_PACKAGE_BYTES:
                    raise ApiError(413, "单店资料包内容过大，请拆成多个任务")
                item = {**item,"productId":packet["productId"],"productVersion":packet["productVersion"]}
            if (not isinstance(item, dict) or set(item) - {"productId", "productVersion", "attemptId", "retryOfAttemptId", "packageId"} or
                not matches(PRODUCT_ID, item.get("productId")) or not item["productId"].isascii() or
                len(item["productId"]) > 128 or not matches(HASH, item.get("productVersion")) or
                not matches(UUID, item.get("attemptId")) or
                ("retryOfAttemptId" in item and not matches(UUID, item["retryOfAttemptId"]))):
                raise ApiError(400, "闭环商品、版本或前次任务无效")
            if item["productId"] in ids:
                raise ApiError(400, "同店商品不能重复")
            ids.add(item["productId"])
            items.append({**item, "attemptId":item["attemptId"].lower(),
                          **({"retryOfAttemptId":item["retryOfAttemptId"].lower()} if "retryOfAttemptId" in item else {})})
        routes.append({key: target[key] for key in ("shopId", "groupId", "freightId")})
        selections.append(items)
        total += len(items)
    if total > 10000:
        raise ApiError(400, "闭环批次最多包含 10000 条店铺商品")
    request_id, payload = validate_job({"requestId": body["requestId"], "saleType": body["saleType"], "targets": routes})
    payload["closure"] = {"batchId": scope["batchId"].lower(), "libraryBase": base}
    for route, products in zip(payload["targets"], selections, strict=True):
        route["products"] = products
    return request_id, payload


class ListingClosure:
    validate_batch = staticmethod(validate_batch)

    def __init__(self, relay, policy):
        self.relay, self.policy = relay, policy
        with relay.connection() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS listing_closure_attempts (
                    library_base TEXT NOT NULL, batch_id TEXT NOT NULL, shop_id TEXT NOT NULL,
                    product_id TEXT NOT NULL, attempt INTEGER NOT NULL, attempt_id TEXT NOT NULL,
                    task_id TEXT NOT NULL REFERENCES tasks(id),
                    worker_id TEXT NOT NULL REFERENCES workers(id), product_version TEXT NOT NULL,
                    group_id TEXT NOT NULL, sale_type INTEGER NOT NULL, outcome TEXT NOT NULL DEFAULT 'waiting',
                    revision INTEGER NOT NULL DEFAULT -1,
                    PRIMARY KEY(library_base,batch_id,shop_id,product_id,attempt),
                    UNIQUE(task_id,shop_id,product_id), UNIQUE(library_base,batch_id,shop_id,product_id,attempt_id)
                );
                CREATE TABLE IF NOT EXISTS listing_closure_events (
                    sequence INTEGER PRIMARY KEY, event_id TEXT NOT NULL UNIQUE,
                    worker_id TEXT NOT NULL, library_base TEXT NOT NULL, shop_id TEXT NOT NULL, body TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS closure_pending_product
                    ON listing_closure_attempts(library_base,shop_id,product_id) WHERE outcome='pending' AND revision=0;
                CREATE INDEX IF NOT EXISTS closure_events_library ON listing_closure_events(library_base,sequence);
            """)

    def assign(self, db, worker, scope, target, sale_type, task_id):
        base, batch, shop = scope["libraryBase"], scope["batchId"], target["shopId"]
        if not self.policy.allows_new(worker, base, shop):
            raise ApiError(403, "此窗口无权为该商品库或店铺派发闭环任务")
        for item in target["products"]:
            product = item["productId"]
            key = (base,batch,shop,product)
            prior = db.execute("""
                SELECT a.attempt,a.attempt_id,a.outcome,a.sale_type,t.status,t.hold,t.stop_requested
                FROM listing_closure_attempts a JOIN tasks t ON t.id=a.task_id
                WHERE a.library_base=? AND a.batch_id=? AND a.shop_id=? AND a.product_id=?
                ORDER BY a.attempt DESC LIMIT 1
                """, key).fetchone()
            retry_of = item.get("retryOfAttemptId")
            if prior is None:
                if retry_of:
                    raise ApiError(409, "重试目标不属于原批次")
                attempt = 1
            else:
                stopped_before_submit = prior["outcome"] == "not_submitted" and prior["stop_requested"]
                if (retry_of != prior["attempt_id"] or item["attemptId"] == retry_of or prior["outcome"] not in RETRY_OUTCOMES or
                    prior["status"] not in ("attention", "completed") or prior["hold"] or stopped_before_submit or
                    prior["sale_type"] != sale_type):
                    raise ApiError(409, "此店铺商品正在执行、已取消、待确认或已成功")
                if db.execute("""SELECT 1 FROM listing_closure_attempts
                    WHERE library_base=? AND batch_id=? AND shop_id=? AND product_id=? AND attempt_id=?""",
                    (*key,item["attemptId"])).fetchone():
                    raise ApiError(409, "闭环尝试编号已经使用")
                attempt = prior["attempt"] + 1
            db.execute("""
                INSERT INTO listing_closure_attempts(library_base,batch_id,shop_id,product_id,attempt,attempt_id,task_id,
                    worker_id,product_version,group_id,sale_type) VALUES(?,?,?,?,?,?,?,?,?,?,?)
                """, (base,batch,shop,product,attempt,item["attemptId"],task_id,worker,item["productVersion"],target["groupId"],sale_type))

    @staticmethod
    def for_receipt(db, worker, row):
        if not row["listingTaskId"]:
            return None
        attempt = db.execute("""
            SELECT a.*,t.lease_hash FROM listing_closure_attempts a JOIN tasks t ON t.id=a.task_id
            WHERE a.task_id=? AND a.shop_id=? AND a.product_id=?
            """, (row["listingTaskId"],row["jstShopId"],row["productId"])).fetchone()
        if attempt is None:
            return None
        if (attempt["worker_id"] != worker or attempt["lease_hash"] is None or row["source"] != "remote" or
            (attempt["library_base"], attempt["group_id"], attempt["sale_type"]) !=
            (row["libraryBase"],row["groupId"],row["saleType"])):
            raise ApiError(403, "此回执不属于已领取的闭环商品与目标店铺")
        if row["status"] == "vendor_success" and row["productVersion"] != attempt["product_version"]:
            raise ApiError(409, "闭环上架回执版本与派单版本不同")
        return attempt

    def record(self, db, attempt, row, status, binding=None):
        if attempt is None:
            return
        revision = 3 if binding else row["revision"]
        if status == "failed" and row["reasonCode"] in ATTRIBUTE_REASONS and row["productVersion"] == attempt["product_version"]:
            status = "attribute_failed"
        submission = ("unknown" if row["status"] == "unconfirmed" else
                      "submitted" if row["submittedAt"] else "not_submitted")
        self._event(db, attempt, revision=revision, status=status, submission=submission,
                    observed_at=binding["confirmedAt"] if binding else row["observedAt"],
                    receipt_id=row["receiptId"], product_version=row["productVersion"] or None,
                    reason=row["reasonCode"] or None, binding=binding)

    def finish_without_receipt(self, db, task_id, now, *, results=(), not_submitted=False, pending_reason="receipt_pending"):
        attempts = db.execute("SELECT * FROM listing_closure_attempts WHERE task_id=? AND revision<1", (task_id,)).fetchall()
        record_states = {(row["shopId"],row["productId"]):row["status"] for row in results}
        observed_at = datetime.fromtimestamp(now, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        for attempt in attempts:
            never_sent = not_submitted or record_states.get((attempt["shop_id"],attempt["product_id"])) == "queued"
            self._event(db, attempt, revision=1 if never_sent else 0,
                        status="not_submitted" if never_sent else "pending",
                        submission="not_submitted" if never_sent else "unknown", observed_at=observed_at,
                        reason=not_submitted or ("stopped_before_submit" if never_sent else pending_reason))

    @staticmethod
    def _event(db, attempt, *, revision, status, submission, observed_at, receipt_id=None, product_version=None,
               reason=None, binding=None):
        if revision <= attempt["revision"]:
            return
        event_id = digest(encoded([attempt["task_id"],attempt["shop_id"],attempt["product_id"],revision]))
        event = {"eventId":event_id, "schemaVersion":1, "batchId":attempt["batch_id"],
                 "taskId":attempt["task_id"], "receiptId":receipt_id, "attemptId":attempt["attempt_id"],
                 "attempt":attempt["attempt"], "workerId":attempt["worker_id"],
                 "revision":revision, "libraryBase":attempt["library_base"], "groupId":attempt["group_id"],
                 "productId":attempt["product_id"], "expectedProductVersion":attempt["product_version"],
                 "productVersion":product_version, "jstShopId":attempt["shop_id"], "saleType":attempt["sale_type"],
                 "outcome":status, "submissionState":submission, "reasonCode":reason,
                 "observedAt":observed_at, "platform":binding}
        db.execute("""
            INSERT INTO listing_closure_events(event_id,worker_id,library_base,shop_id,body) VALUES(?,?,?,?,?)
            """, (event_id,attempt["worker_id"],attempt["library_base"],attempt["shop_id"],encoded(event)))
        db.execute("""
            UPDATE listing_closure_attempts SET revision=?,outcome=? WHERE task_id=? AND shop_id=? AND product_id=?
            """, (revision,status,attempt["task_id"],attempt["shop_id"],attempt["product_id"]))

    def read_events(self, workers, params):
        if set(params) - {"libraryBase","after","limit"} or "libraryBase" not in params or any(len(values) != 1 for values in params.values()):
            raise ApiError(400, "闭环回执查询参数无效")
        base = library_base(params["libraryBase"][0])
        if not any(base in self.policy.scopes(worker, include_automatic=getattr(workers,'include_automatic',False)) for worker in workers):
            raise ApiError(403, "没有该商品库的回执读取权限")
        after, limit = params.get("after", ["0"])[0], params.get("limit", ["100"])[0]
        if not re.fullmatch(r"[0-9]{1,18}", after) or not re.fullmatch(r"[0-9]{1,3}", limit) or not 1 <= int(limit) <= 200:
            raise ApiError(400, "闭环回执分页参数无效")
        scopes = self.policy.filters(workers)
        with self.relay.connection() as db:
            self.relay.expire_due_tasks(db)
            rows = db.execute("""
                SELECT e.sequence,e.body FROM listing_closure_events e
                WHERE e.library_base=? AND e.sequence>? AND EXISTS(
                    SELECT 1 FROM json_each(?) s
                    WHERE json_extract(s.value,'$.worker')=e.worker_id
                      AND json_extract(s.value,'$.base')=e.library_base
                      AND json_extract(s.value,'$.shop')=e.shop_id)
                ORDER BY e.sequence LIMIT ?
                """, (base,int(after),scopes,int(limit)+1)).fetchall()
        page = rows[:int(limit)]
        return {"items":[{**json.loads(row["body"]),"cursor":str(row["sequence"])} for row in page],
                "nextCursor":str(page[-1]["sequence"]) if page else str(int(after)), "hasMore":len(rows)>len(page)}
