"""Expire only confirmed temporary AI covers. Keep package and receipt history."""
from __future__ import annotations

import hashlib
import logging
import stat
import threading
import time
from datetime import datetime

from listing_assets import ASSET_NAME, MAX_IMAGE_BODY

DAY = 24 * 3600
INTERVAL = 15 * 60
logger = logging.getLogger(__name__)

# Start from packages, not successes. An unassigned package, a missing receipt
# or a second shop still working must all veto deletion of the same file.
# Successful attempts cannot be retried. A new batch needs a new package,
# whose prepare() checks ownership and existence under the same writer lock.
REFERENCES = """
WITH uses AS (
    SELECT json_extract(item.value,'$.packageId') AS package_id,
           t.updated_at,t.status,t.hold,t.stop_requested,
           a.library_base,a.batch_id,a.shop_id,a.product_id,a.product_version,
           a.outcome AS attempt_outcome, r.outcome, a.sale_type, a.revision,
           json_extract(r.body,'$.observedAt') AS observed,
           json_extract(r.binding,'$.confirmedAt') AS confirmed
    FROM tasks t, json_each(t.payload,'$.targets') target,
         json_each(target.value,'$.products') item
    LEFT JOIN listing_closure_attempts a
      ON a.task_id=t.id AND a.worker_id=t.worker_id
     AND a.shop_id=json_extract(target.value,'$.shopId')
     AND a.product_id=json_extract(item.value,'$.productId')
     AND a.attempt_id=json_extract(item.value,'$.attemptId')
     AND a.sale_type=json_extract(t.payload,'$.saleType')
    LEFT JOIN listing_receipts r ON r.remote_task_id=t.id AND r.shop_id=a.shop_id
     AND r.product_id=a.product_id AND r.worker_id=a.worker_id
     AND r.library_base=a.library_base AND r.revision=2
     AND json_extract(r.body,'$.productVersion')=a.product_version
    WHERE json_extract(item.value,'$.packageId') IS NOT NULL
)
SELECT f.name,f.size,f.sha256,img.key AS position,u.*,
       (f.library_base=p.library_base AND u.library_base=p.library_base AND u.shop_id=p.shop_id
        AND u.batch_id=p.batch_id AND u.product_id=json_extract(p.body,'$.productId')
        AND u.product_version=json_extract(p.body,'$.productVersion')) AS matched
FROM listing_packages p, json_each(p.body,'$.mainImageUrls') img
JOIN listing_assets f ON f.name=substr(img.value,length(:prefix)+1) AND img.value=:prefix||f.name
LEFT JOIN uses u ON u.package_id=p.package_id
"""


def eligible(db, prefix, cutoff):
    files, blocked = {}, set()
    for row in db.execute(REFERENCES, {"prefix":prefix}):
        name = row["name"]
        if name in blocked:
            continue
        expected = {0:"published", 1:"draft_saved", 2:"warehouse_saved"}.get(row["sale_type"])
        confirmed = row["confirmed"]
        if (row["position"] != 0 or not row["matched"] or row["status"] != "completed"
                or row["hold"] or row["stop_requested"] or not expected
                or row["outcome"] != expected or row["attempt_outcome"] != expected
                or row["revision"] != (3 if confirmed else 2)
                or (expected == "published" and not confirmed)
                or row["updated_at"] > cutoff or not row["observed"]
                or datetime.fromisoformat(row["observed"]).timestamp() > cutoff
                or (confirmed and datetime.fromisoformat(confirmed).timestamp() > cutoff)):
            blocked.add(name)
        else:
            files[name] = (row["size"],row["sha256"])
    return {name:info for name,info in files.items() if name not in blocked}


def identity(info):
    # Reading the digest can change atime, even without another reader.
    return (info.st_dev, info.st_ino, info.st_mode, info.st_nlink,
            info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def sweep(assets):
    """Check references and hash outside the writer. Recheck both at unlink."""
    if not assets.directory.is_dir() or assets.directory.is_symlink():
        return 0
    cutoff = assets.relay.now() - DAY
    removed = 0
    with assets.relay.connection() as db:
        version = db.execute("PRAGMA data_version").fetchone()[0]
        files = eligible(db,assets.public_prefix,cutoff)
        for name,(size,checksum) in files.items():
            if not ASSET_NAME.fullmatch(name) or not 0 < size <= MAX_IMAGE_BODY:
                continue
            path = assets.directory / name
            try:
                before = path.lstat()
                if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1
                        or before.st_size != size or before.st_mtime > cutoff):
                    continue
                with path.open("rb") as image:
                    if hashlib.file_digest(image,"sha256").hexdigest() != checksum:
                        logger.warning("AI cover integrity mismatch %.12s",checksum)
                        continue
                # A prepare, receipt or dispatch since the snapshot invalidates
                # this pass. Same-content reuploads also renew the file mtime.
                with db:
                    db.execute("BEGIN IMMEDIATE")
                    if db.execute("PRAGMA data_version").fetchone()[0] != version:
                        break
                    current = path.lstat()
                    if identity(current) == identity(before) and not assets.directory.is_symlink():
                        path.unlink()
                        removed += 1
                        logger.info("Expired AI cover %.12s bytes=%d",checksum,size)
            except FileNotFoundError:
                continue  # Metadata is deliberately retained for idempotent replay.
            except OSError as error:
                logger.warning("AI cover cleanup deferred %.12s errno=%s",checksum,error.errno)
    return removed


def start_cover_retention(assets):
    def run():
        while True:
            time.sleep(INTERVAL)
            try:
                removed = sweep(assets)
                if removed:
                    print(f"AI 首图已到期清理 {removed} 张",flush=True)
            except Exception as error:
                logger.warning("AI cover cleanup deferred (%s)",type(error).__name__)

    threading.Thread(target=run, name="ai-cover-retention", daemon=True).start()
