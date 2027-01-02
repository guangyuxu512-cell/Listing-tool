"""Match active JST shops to the workstation inventory without changing authorizations."""
from collections import defaultdict
from datetime import datetime, timezone
import logging
import json
from pathlib import Path
from threading import Event, Thread
from urllib.request import ProxyHandler, Request, build_opener

from receipt_contract import SHOP_ID, matches
from receipt_reporting import NoRedirect, validate_service
from relay_contract import ApiError, digest, encoded

log = logging.getLogger(__name__)


class ShopDirectory:
    """Use only the operations center's read-only workstation inventory."""

    def __init__(self, base, token_file):
        token = Path(token_file).read_text(encoding="utf-8").strip()
        validate_service(base, token, allow_loopback=True)
        self.request = Request(base.rstrip("/") + "/api/v1/marketing/shops",
                               headers={"Authorization": "Bearer " + token}, method="GET")
        self.opener = build_opener(ProxyHandler({}), NoRedirect())

    def __call__(self):
        with self.opener.open(self.request, timeout=8) as response:
            if response.status != 200:
                raise ValueError("运营中心店铺名单不完整")
            data = json.load(response)
        if not isinstance(data, dict) or not isinstance(data.get("shops"), list):
            raise ValueError("运营中心店铺名单格式错误")
        inventory = []
        for row in data["shops"]:
            if (not isinstance(row, dict) or not matches(SHOP_ID, row.get("platformShopId"))
                    or not isinstance(row.get("shopName"), str) or not row["shopName"].strip()
                    or type(row.get("available")) is not bool):
                raise ValueError("运营中心店铺信息不完整")
            inventory.append((row["platformShopId"], row["shopName"], row["available"]))
        return inventory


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

    @classmethod
    def configured(cls, auto, env):
        base = env.get("LISTING_SHOP_DIRECTORY_BASE")
        credential = env.get("LISTING_SHOP_DIRECTORY_TOKEN_FILE")
        if not base and not credential:
            return None
        if not (base and credential and auto):
            raise ValueError("店铺核对缺少名单配置或受信任的上架设备")
        interval = int(env.get("LISTING_SHOP_DIRECTORY_INTERVAL", "60"))
        if interval <= 0:
            raise ValueError("店铺核对周期须为正数")
        return cls(auto, ShopDirectory(base, credential), interval)

    def run(self):
        previous = {}
        while not self.stop.is_set():
            try:
                linked, pending = reconcile(self.auto, self.read_inventory)
                for shop, platform in linked.items():
                    log.info("已核对聚水潭店铺 %s 对应抖店 %s", shop, platform)
            except Exception as exc:
                # Network errors may contain credentials. Only log the class.
                pending = {"同步": type(exc).__name__, "状态": getattr(exc, "code", None)}
            if pending != previous:
                if pending:
                    log.warning("店铺编号待核对 %s", pending)
                else:
                    log.info("店铺编号待核对项已清空")
                previous = pending
            self.stop.wait(self.interval)
