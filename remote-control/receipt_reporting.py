"""Project immutable listing observations into the reporting v1 outbox."""
from __future__ import annotations

import json
import time
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPException
from pathlib import Path
from threading import Event, Thread
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from receipt_contract import timestamp
from relay_contract import ApiError, clean_string, encoded, redact

PAUSED = ":work:1"
CLOSED = ":work:2"
RESULT = ":result"
SUCCESS_ACTIONS = ("listing.published", "listing.draft_saved", "listing.warehouse_saved")
FAILURE_ACTIONS = ("listing.publish_failed", "listing.draft_failed", "listing.warehouse_failed")


def create_outbox(db):
    db.execute("""CREATE TABLE IF NOT EXISTS receipt_reporting_outbox (
        event_id TEXT PRIMARY KEY, receipt_id TEXT NOT NULL REFERENCES listing_receipts(receipt_id),
        body TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt REAL NOT NULL DEFAULT 0, last_status INTEGER, accepted_at TEXT
    )""")
    db.execute("CREATE INDEX IF NOT EXISTS receipt_report_due ON receipt_reporting_outbox(state,next_attempt,event_id)")
    db.execute("CREATE INDEX IF NOT EXISTS receipt_report_result ON receipt_reporting_outbox(receipt_id)")
    db.execute("""CREATE TABLE IF NOT EXISTS listing_progress_outbox (
        event_id TEXT PRIMARY KEY, body TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0, next_attempt REAL NOT NULL DEFAULT 0,
        last_status INTEGER, accepted_at TEXT
    )""")
    db.execute("CREATE INDEX IF NOT EXISTS listing_progress_due ON listing_progress_outbox(state,next_attempt,event_id)")


def receipt_shop_name(db, receipt):
    """Only use the reporting window's observed catalog, never infer a name."""
    row = db.execute("""SELECT w.catalog FROM listing_receipts r JOIN workers w ON w.id=r.worker_id
                        WHERE r.receipt_id=?""", (receipt["receiptId"],)).fetchone()
    if row is None:
        return None
    try:
        catalog = json.loads(row["catalog"])
        shops = catalog.get("shops", []) if isinstance(catalog, dict) else []
        for shop in shops:
            if isinstance(shop, dict) and shop.get("id") == receipt["jstShopId"]:
                name = shop.get("name")
                if clean_string(name, 200):
                    return redact(name)
    except (TypeError, ValueError):
        pass
    return None


def outcome(receipt, binding):
    if binding and receipt["saleType"] == 0:
        return "published"
    if receipt["status"] == "failed":
        return "failed"
    if receipt["status"] == "vendor_success" and receipt["saleType"] != 0:
        return ("", "draft_saved", "warehouse_saved")[receipt["saleType"]]
    return "pending"


def enqueue_reporting(db, receipt, binding=None):
    rid, sale = receipt["receiptId"], receipt["saleType"]
    state = outcome(receipt, binding)
    detail = {"receiptId": rid, "jstShopId": receipt["jstShopId"], "libraryBase": receipt["libraryBase"],
              "saleType": sale, "traceState": "verified_product" if binding else "pending",
              "listingSource": receipt["source"]}
    shop_name = receipt_shop_name(db, receipt)
    if shop_name:
        detail["shopName"] = shop_name
    if receipt["listingTaskId"]:
        detail["listingTaskId"] = receipt["listingTaskId"]
    if receipt["productVersion"]:
        detail["productVersion"] = receipt["productVersion"]
    if receipt["reasonCode"] and not binding:
        detail["reasonCode"] = receipt["reasonCode"]
    if binding:
        detail.update(platformShopId=binding["platformShopId"], platformProductId=binding["platformProductId"])
    event = {
        "schemaVersion": "1.0", "source": "listing-tool",
        "occurredAt": binding["confirmedAt"] if binding else receipt["observedAt"],
        "subject": {"type": "product", "id": receipt["productId"]},
        "shopId": "jst:" + receipt["jstShopId"], "taskId": "listing:" + rid,
        "attemptId": receipt["executionId"],
    }
    if receipt["groupId"]:
        event["group"] = {"id": receipt["groupId"]}

    def save(suffix, action, event_type, status, values):
        message = {**event, "eventId": rid + suffix, "eventType": event_type, "status": status,
                   "action": action, "detail": values}
        # The first observation freezes the payload, including its timestamp.
        db.execute("""INSERT OR IGNORE INTO receipt_reporting_outbox(event_id,receipt_id,body)
                      VALUES(?,?,?)""", (message["eventId"], rid, encoded(message)))

    if state == "pending":
        detail.setdefault("reasonCode", "platform_confirmation_required")
        save(PAUSED, "listing.run", "work.status", "paused", {**detail, "stateSequence": 1})
        return
    failed = state == "failed"
    status = "failed" if failed else "completed"
    actions = FAILURE_ACTIONS if failed else SUCCESS_ACTIONS
    save(RESULT, actions[sale], "item.result", status, detail)
    if db.execute("SELECT 1 FROM receipt_reporting_outbox WHERE event_id=?", (rid + PAUSED,)).fetchone():
        save(CLOSED, "listing.run", "work.status", status, {**detail, "stateSequence": 2})


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


def validate_service(base, token, *, allow_loopback=False):
    parsed = urlsplit(base)
    loopback = allow_loopback and parsed.scheme == "http" and parsed.hostname == "127.0.0.1"
    if (not (parsed.scheme == "https" or loopback) or not parsed.hostname or parsed.username is not None or
        parsed.password is not None or parsed.path not in ("", "/") or parsed.query or parsed.fragment or
        not clean_string(token, 4096) or not token.isascii()):
        raise ValueError("服务地址或凭据配置无效")


class ReportingClient:
    def __init__(self, base, token, *, allow_loopback=False, timeout=8):
        validate_service(base, token, allow_loopback=allow_loopback)
        self.url = base.rstrip("/") + "/api/v1/reporting/events"
        self.token = token
        self.timeout = timeout

    @classmethod
    def from_file(cls, base, file):
        return cls(base, Path(file).read_text(encoding="utf-8").strip())

    def deliver(self, event_id, body):
        request = Request(self.url, data=body.encode("utf-8"), method="POST",
                          headers={"Authorization": "Bearer " + self.token,
                                   "Accept": "application/json", "Content-Type": "application/json"})
        try:
            opener = build_opener(ProxyHandler({}), NoRedirect())
            with opener.open(request, timeout=self.timeout) as response:
                status = response.status
                data = response.read(4097)
        except HTTPError as error:
            status = error.code
            error.close()
            state = "conflict" if status == 409 else "rejected" if status in (301, 302, 303, 307, 308, 400, 413, 415, 422) else "pending"
            return state, status, None
        except (OSError, HTTPException, ValueError):
            return "pending", None, None
        try:
            ack = json.loads(data) if len(data) <= 4096 else None
            if (status in (200, 201) and isinstance(ack, dict) and ack.get("eventId") == event_id and
                ack.get("duplicate") is (status == 200)):
                return "delivered", status, timestamp(ack.get("acceptedAt"))
        except (ValueError, ApiError):
            pass
        return "pending", status, None


class ReportingDelivery:
    def __init__(self, connect, client, *, now=time.time):
        self.connect = connect
        self.client = client
        self.now = now
        self.stop = Event()
        self.thread = None

    def drain(self, limit=48):
        with self.connect() as db:
            rows = db.execute("""SELECT event_id,body,attempts,next_attempt,'receipt' AS kind FROM receipt_reporting_outbox
                                 WHERE state='pending' AND next_attempt<=?
                                 UNION ALL
                                 SELECT event_id,body,attempts,next_attempt,'progress' AS kind FROM listing_progress_outbox
                                 WHERE state='pending' AND next_attempt<=?
                                 ORDER BY next_attempt,event_id LIMIT ?""", (self.now(), self.now(), limit)).fetchall()
        if not rows:
            return 0
        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(lambda row: self.client.deliver(row["event_id"], row["body"]), rows))
        with self.connect() as db:
            for row, (state, status, accepted) in zip(rows, results):
                attempts = row["attempts"] + 1
                next_attempt = self.now() + min(900, 5 * 2 ** min(attempts - 1, 8)) if state == "pending" else 0
                table = "listing_progress_outbox" if row["kind"] == "progress" else "receipt_reporting_outbox"
                db.execute(f"""UPDATE {table}
                              SET state=?,attempts=?,next_attempt=?,last_status=?,accepted_at=?
                              WHERE event_id=? AND state='pending' AND attempts=?""",
                           (state, attempts, next_attempt, status, accepted, row["event_id"], row["attempts"]))
        return len(rows)

    def start(self):
        if self.thread:
            return

        def run():
            while not self.stop.is_set():
                try:
                    self.drain()
                except Exception:
                    # The frozen requests remain available after disk or service recovery.
                    pass
                self.stop.wait(2)

        self.thread = Thread(target=run, daemon=True, name="listing-reporting")
        self.thread.start()
