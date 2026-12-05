"""Validate per-store task snapshots and stage them for the reporting service."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

from receipt_contract import SHOP_ID, library_base, matches, timestamp
from relay_contract import ApiError, HEX_ID, clean_string, digest, encoded, redact


def clean_snapshot(worker, profile, item):
    fields = {"taskId", "shopId", "shopName", "libraryBase", "sequence", "occurredAt",
              "status", "completedCount", "totalCount"}
    if not isinstance(item, dict) or set(item) != fields:
        raise ApiError(400, "店铺进度字段无效")
    task, shop = item["taskId"], item["shopId"]
    if not matches(HEX_ID, task) or not matches(SHOP_ID, shop):
        raise ApiError(400, "店铺任务标识无效")
    name = item["shopName"]
    if name != "" and not clean_string(name, 200):
        raise ApiError(400, "店铺名称无效")
    base = library_base(item["libraryBase"])
    seq, completed, total = item["sequence"], item["completedCount"], item["totalCount"]
    if (type(seq) is not int or not 1 <= seq <= 1_000_000_000 or
        type(completed) is not int or type(total) is not int or not 0 <= completed <= total <= 100_000):
        raise ApiError(400, "店铺进度数量无效")
    status = item["status"]
    if status not in ("waiting", "working", "completed", "failed", "paused"):
        raise ApiError(400, "店铺进度状态无效")
    observed = timestamp(item["occurredAt"])
    # The authenticated server-side worker identity namespaces the window;
    # it cannot be supplied or changed by the progress payload.
    batch = "listing-batch:" + digest("\0".join((worker, profile, task, shop)))
    event_id = "listing-progress:" + digest("\0".join((batch, str(seq))))
    detail = {"shopName": redact(name), "completedCount": completed, "totalCount": total,
              "stateSequence": seq}
    if status == "working":
        at = datetime.fromisoformat(observed.replace("Z", "+00:00"))
        detail["leaseUntil"] = (at + timedelta(seconds=60)).astimezone(timezone.utc).isoformat(
            timespec="milliseconds").replace("+00:00", "Z")
    event = {"schemaVersion": "1.0", "eventId": event_id, "eventType": "work.status",
             "source": "listing-tool", "occurredAt": observed,
             "subject": {"type": "listing_task", "id": batch}, "shopId": "jst:" + shop,
             "taskId": batch, "action": "listing.progress", "status": status, "detail": detail}
    return base, shop, event


class ProgressStore:
    def __init__(self, relay, policy):
        self.relay, self.policy = relay, policy

    def ingest(self, worker, body):
        if (not isinstance(body, dict) or set(body) != {"profileId", "progress"} or
            not matches(HEX_ID, body["profileId"]) or not isinstance(body["progress"], list) or
            not 1 <= len(body["progress"]) <= 100):
            raise ApiError(400, "店铺进度批次格式无效")
        items = []
        with self.relay.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            self.relay._check_worker(db, worker, body["profileId"])
            for value in body["progress"]:
                task = value.get("taskId") if isinstance(value, dict) else None
                shop = value.get("shopId") if isinstance(value, dict) else None
                sequence = value.get("sequence") if isinstance(value, dict) else None
                ack = {"taskId": task if matches(HEX_ID, task) else None,
                       "shopId": shop if matches(SHOP_ID, shop) else None,
                       "sequence": sequence if type(sequence) is int else None}
                try:
                    base, shop, event = clean_snapshot(worker["id"], body["profileId"], value)
                    if not self.policy.allows(worker["id"], base, shop):
                        raise ApiError(403, "该窗口无权回传此店铺")
                    raw = encoded(event)
                    old = db.execute("SELECT body FROM listing_progress_outbox WHERE event_id=?",
                                     (event["eventId"],)).fetchone()
                    if old is not None:
                        status = "duplicate" if old["body"] == raw else "conflict"
                    else:
                        db.execute("INSERT INTO listing_progress_outbox(event_id,body) VALUES(?,?)",
                                   (event["eventId"], raw))
                        status = "saved"
                except ApiError as error:
                    status = {403: "denied", 409: "conflict"}.get(error.status, "invalid")
                items.append({**ack, "status": status})
        return {"items": items}
