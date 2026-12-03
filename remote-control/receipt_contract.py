"""Listing receipt input and scoped service credentials."""
from __future__ import annotations

import hmac
import json
import re
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

from relay_contract import ApiError, HEX_ID, PRODUCT_ID, clean_string, digest

HASH = re.compile(r"^[a-f0-9]{64}$")
SHOP_ID = re.compile(r"^[1-9]\d{0,31}$", re.ASCII)
UUID = re.compile(r"^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$", re.I)
VERSION = re.compile(r"^[a-zA-Z0-9._-]{1,200}$")
CODE = re.compile(r"^[a-z][a-z0-9_.-]{0,63}$")
REFERENCE = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")
RECEIPT_FIELDS = frozenset({
    "receiptId", "revision", "executionId", "libraryBase", "source", "listingTaskId",
    "productId", "productVersion", "jstShopId", "groupId", "saleType", "status",
    "observedAt", "submittedAt", "reasonCode", "vendorProgressId", "vendorProductId",
    "vendorEvidence", "skuCount", "skuInputs",
})


def matches(pattern, value):
    return isinstance(value, str) and bool(pattern.fullmatch(value))


def timestamp(value):
    if not clean_string(value, 40):
        raise ApiError(400, "需要含时区的时间")
    try:
        parsed = datetime.fromisoformat(value)
        if parsed.utcoffset() is None:
            raise ValueError()
        return parsed.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    except (ValueError, OverflowError):
        raise ApiError(400, "需要含时区的时间") from None


def library_base(value):
    if not clean_string(value, 300) or not value.isascii() or "\\" in value or value.endswith("/"):
        raise ApiError(400, "商品库地址无效")
    try:
        parsed = urlsplit(value)
        if (parsed.scheme == "https" and parsed.hostname and parsed.username is None and
            parsed.password is None and not parsed.query and not parsed.fragment and
            not any(char.isspace() for char in value)):
            _ = parsed.port
            return value
    except ValueError:
        pass
    raise ApiError(400, "商品库地址无效")


def clean_receipt(row):
    if not isinstance(row, dict) or set(row) != RECEIPT_FIELDS:
        raise ApiError(400, "上架回执字段无效")
    execution, product, shop = (row[key] for key in ("executionId", "productId", "jstShopId"))
    base = library_base(row["libraryBase"])
    if (not matches(UUID, execution) or not matches(SHOP_ID, shop) or
        not matches(PRODUCT_ID, product) or not product.isascii() or len(product) > 128):
        raise ApiError(400, "上架回执标识无效")
    expected = digest("\0".join((execution, base, shop, product)))
    if row["receiptId"] != expected:
        raise ApiError(400, "上架回执标识与商品或店铺不一致")
    mode, status, rev = row["saleType"], row["status"], row["revision"]
    if (type(mode) is not int or mode not in (0, 1, 2) or status not in (
        "unconfirmed", "vendor_success", "failed") or type(rev) is not int or
        rev != (1 if status == "unconfirmed" else 2)):
        raise ApiError(400, "上架回执状态无效")
    if (row["source"] not in ("desktop", "remote") or
        (row["listingTaskId"] != "" and not matches(HEX_ID, row["listingTaskId"])) or
        (row["source"] == "remote" and not row["listingTaskId"]) or
        (row["groupId"] != "" and not matches(UUID, row["groupId"])) or
        (row["productVersion"] != "" and not matches(VERSION, row["productVersion"])) or
        (row["reasonCode"] != "" and not matches(CODE, row["reasonCode"]))):
        raise ApiError(400, "上架回执来源或版本无效")
    observed = timestamp(row["observedAt"])
    submitted = None if row["submittedAt"] is None else timestamp(row["submittedAt"])
    if (submitted and observed < submitted) or (status == "vendor_success" and (
        not submitted or row["vendorEvidence"] not in ("progress", "batch_log") or
        not matches(REFERENCE, row["vendorProgressId"]))):
        raise ApiError(400, "上架回执缺少可核对的提交记录")
    if ((row["vendorProgressId"] != "" and not matches(REFERENCE, row["vendorProgressId"])) or
        (row["vendorProductId"] != "" and not matches(SHOP_ID, row["vendorProductId"])) or
        (status != "vendor_success" and (row["vendorEvidence"] != "" or row["vendorProductId"] != "")) or
        (row["vendorEvidence"] == "batch_log" and row["vendorProductId"] != "")):
        raise ApiError(400, "聚水潭回执证据无效")
    count, inputs = row["skuCount"], row["skuInputs"]
    if type(count) is not int or not 0 <= count <= 1000 or not isinstance(inputs, list) or len(inputs) > count:
        raise ApiError(400, "SKU 回执格式无效")
    seen_specs, seen_codes, seen_skus = set(), set(), set()
    for item in inputs:
        if not isinstance(item, dict) or set(item) != {"specIds", "librarySkuId", "merchantCodeDigest"}:
            raise ApiError(400, "SKU 回执字段无效")
        specs, sku, code = item["specIds"], item["librarySkuId"], item["merchantCodeDigest"]
        if (not isinstance(specs, list) or not 1 <= len(specs) <= 3 or
            not all(clean_string(value, 200) for value in specs) or len(set(specs)) != len(specs) or
            (sku != "" and not clean_string(sku, 200)) or not matches(HASH, code)):
            raise ApiError(400, "SKU 回执标识无效")
        key = tuple(specs)
        if key in seen_specs or code in seen_codes or (sku and sku in seen_skus):
            raise ApiError(400, "SKU 回执标识重复")
        seen_specs.add(key)
        seen_codes.add(code)
        if sku:
            seen_skus.add(sku)
    return {**row, "observedAt": observed, "submittedAt": submitted}


class ReceiptPolicy:
    """Per-worker library/shop access plus separate read and reconciliation roles."""
    def __init__(self, raw):
        self.workers = {}
        self.credentials = {}
        if not isinstance(raw, dict) or set(raw) - {"workers", "readers", "binders"}:
            raise ValueError("上架回执授权配置无效")
        workers = raw.get("workers", {})
        if not isinstance(workers, dict):
            raise ValueError("上架回执窗口配置无效")
        for worker, libraries in workers.items():
            if not matches(HEX_ID, worker) or not isinstance(libraries, dict) or not libraries:
                raise ValueError("上架回执窗口配置无效")
            scopes = {}
            for base, shops in libraries.items():
                try:
                    library_base(base)
                except ApiError:
                    raise ValueError("上架回执商品库配置无效") from None
                if not isinstance(shops, list) or not shops or not all(matches(SHOP_ID, shop) for shop in shops):
                    raise ValueError("上架回执店铺配置无效")
                scopes[base] = frozenset(shops)
            self.workers[worker] = scopes
        for field, role in (("readers", "read"), ("binders", "bind")):
            entries = raw.get(field, [])
            if not isinstance(entries, list):
                raise ValueError("上架溯源凭据配置无效")
            for entry in entries:
                if (not isinstance(entry, dict) or set(entry) != {"tokenSha256", "workerIds"} or
                    not matches(HASH, entry["tokenSha256"]) or entry["tokenSha256"] in self.credentials or
                    not isinstance(entry["workerIds"], list) or not entry["workerIds"] or
                    not all(matches(HEX_ID, worker) and worker in self.workers for worker in entry["workerIds"])):
                    raise ValueError("上架溯源凭据配置无效")
                self.credentials[entry["tokenSha256"]] = (role, frozenset(entry["workerIds"]))

    @classmethod
    def read(cls, file):
        return cls(json.loads(Path(file).read_text(encoding="utf-8")) if file else {})

    def allows(self, worker, base, shop):
        return shop in self.workers.get(worker, {}).get(base, ())

    def authenticate(self, header, role):
        if not header.startswith("Bearer ") or not clean_string(header[7:], 200):
            raise ApiError(401, "未授权")
        hashed = digest(header[7:])
        for expected, (allowed_role, workers) in self.credentials.items():
            if hmac.compare_digest(hashed, expected):
                if allowed_role != role:
                    raise ApiError(403, "上架溯源权限不足")
                return workers
        raise ApiError(401, "未授权")

    def filters(self, workers):
        return json.dumps([{"worker": worker, "base": base, "shop": shop}
                           for worker in workers for base, shops in self.workers[worker].items()
                           for shop in sorted(shops)])
