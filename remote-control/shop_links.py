"""Match active JST shops to the workstation inventory without changing authorizations."""
from collections import defaultdict
from datetime import datetime, timezone
import logging
from threading import Event, Thread

from receipt_contract import SHOP_ID, matches
from relay_contract import ApiError, digest, encoded

log = logging.getLogger(__name__)


def _index(rows):
    by_name, by_id = defaultdict(set), defaultdict(set)
    for shop_id, name in rows:
        if matches(SHOP_ID, shop_id) and isinstance(name, str) and name.strip():
            by_name[name].add(shop_id)
            by_id[shop_id].add(name)
    return by_name, by_id


def match_shops(catalog, inventory, bindings):
    """Existing identities win. Offline names participate in ambiguity checks only."""
    inventory = list(inventory)
    local_names, local_ids = _index(catalog)
    platform_names, platform_ids = _index((sid, name) for sid, name, _ in inventory)
    available = {sid for sid, _, live in inventory if live is True}
    assigned = set(bindings.values())
    proposals, skipped = {}, {}
    for shop, names in local_ids.items():
        if shop in bindings:
            continue
        name = next(iter(names))
        candidates = platform_names.get(name)
        if len(names) != 1 or len(local_names[name]) != 1:
            skipped[shop] = "聚水潭店名不唯一"
        elif not candidates:
            skipped[shop] = "工作站未同步同名店"
        elif len(candidates) != 1:
            skipped[shop] = "工作站店名不唯一"
        else:
            platform = next(iter(candidates))
            if len(platform_ids[platform]) != 1 or platform in assigned:
                skipped[shop] = "抖店编号冲突"
            elif platform not in available:
                skipped[shop] = "工作站店铺未就绪"
            else:
                proposals[shop] = platform
    return proposals, skipped


def save_shop_binding(db, shop, platform, reference, when):
    db.execute("INSERT OR IGNORE INTO listing_trace_shops VALUES(?,?,?,?)", (shop, platform, reference, when))
    row = db.execute("SELECT platform_shop_id FROM listing_trace_shops WHERE shop_id=?", (shop,)).fetchone()
    if row is None or row[0] != platform:
        raise ApiError(409, "聚水潭店铺已有不同的抖店绑定")


def _snapshot(auto, db):
    catalog = set(auto.shop_catalog(db))
    links = dict(db.execute("SELECT shop_id,platform_shop_id FROM listing_trace_shops"))
    return catalog, links


def reconcile(auto, read_inventory):
    """Fetch the inventory outside SQLite and recheck active scopes before saving."""
    with auto.store.connection() as db:
        db.execute("BEGIN")
        before, known = _snapshot(auto, db)
    if not any(live and shop not in known for shop, _, _, _, live in before):
        return {}, {}
    inventory = list(read_inventory())
    stamp = datetime.fromtimestamp(auto.store.now(), timezone.utc).isoformat(timespec="milliseconds")
    with auto.store.connection() as db:
        db.execute("BEGIN IMMEDIATE")
        current, bindings = _snapshot(auto, db)
        names = [(shop, name) for shop, name, *_ in current]
        proposals, skipped = match_shops(names, inventory, bindings)
        linked = {}
        for shop, name, worker, base, live in sorted(before & current):
            if not live or shop not in proposals:
                continue
            platform = proposals.pop(shop)
            ref = "catalog-v1:" + digest(encoded([worker, base, shop, name, platform]))
            save_shop_binding(db, shop, platform, ref, stamp)
            linked[shop] = platform
        return linked, skipped


class ShopLinkSync:
    """Poll independently of heartbeat and submission. Never call the reader for an already linked fleet."""

    def __init__(self, auto, read_inventory, interval):
        self.auto, self.read_inventory, self.interval = auto, read_inventory, interval
        self.stop = Event()
        self.thread = Thread(target=self.run, daemon=True, name="listing-shop-links")

    def run(self):
        previous = {}
        while not self.stop.is_set():
            try:
                linked, pending = reconcile(self.auto, self.read_inventory)
                for shop, platform in linked.items():
                    log.info("已核对聚水潭店铺 %s 对应抖店 %s", shop, platform)
            except Exception as exc:
                # Network errors may contain credentials. Only log the class.
                pending = {"同步": type(exc).__name__}
            if pending != previous:
                if pending:
                    log.warning("店铺编号待核对 %s", pending)
                else:
                    log.info("店铺编号待核对项已清空")
                previous = pending
            self.stop.wait(self.interval)
