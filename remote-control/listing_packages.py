"""Store the AI's immutable product, target and main-image references."""
from __future__ import annotations

import json
import posixpath
import re
from urllib.parse import unquote, urlsplit

from listing_assets import ListingAssets
from receipt_contract import HASH, SHOP_ID, UUID, library_base, matches
from relay_contract import API, PRODUCT_ID, ApiError, clean_string, digest, encoded

MAX_PACKAGES = 200
MAX_SHOP_PACKAGE_BYTES = 2 * 1024 * 1024
SOURCE = re.compile(r"[a-z][a-z0-9_-]{0,39}")
PUBLIC_HOST = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}")
LOCAL_SUFFIXES = (".local", ".localhost", ".internal", ".lan", ".home", ".onion")
PACKAGE_FIELDS = {"shopId","groupId","productId","productVersion","sourcePlatform","sourceProductId","mainImageUrls"}


def clean_image_urls(urls):
    if not isinstance(urls,list) or not 3 <= len(urls) <= 5:
        raise ApiError(400,"资料包需要 3 至 5 张有序主图")
    keys = set()
    for url in urls:
        if not isinstance(url,str) or not 1 <= len(url) <= 4096 or re.search(r"[\s\x00-\x1f\x7f|\\#]",url):
            raise ApiError(400,"主图需要有效的公网 HTTPS 地址")
        try:
            parsed = urlsplit(url)
            host = parsed.hostname or ""
            valid = (parsed.scheme == "https" and PUBLIC_HOST.fullmatch(host) and not host.endswith(LOCAL_SUFFIXES)
                     and parsed.port in (None,443) and parsed.username is None and parsed.password is None)
        except ValueError:
            valid = False
        if not valid:
            raise ApiError(400,"主图需要有效的公网 HTTPS 地址")
        key = ("ecombdimg",re.sub(r"~tplv-.*$","",parsed.path,flags=re.IGNORECASE)) if (
            host == "ecombdimg.com" or host.endswith(".ecombdimg.com")) else (host,parsed.path or "/",parsed.query)
        if key in keys:
            raise ApiError(400,"主图清单包含重复图片")
        keys.add(key)
    return urls


class ListingPackages:
    def __init__(self, relay, policy, public_origin):
        self.relay, self.policy = relay, policy
        self.asset_prefix = public_origin+API+"/assets/"
        self.relay_host = urlsplit(public_origin).hostname
        self.assets = ListingAssets(relay,self.asset_prefix)
        with relay.connection() as db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS listing_packages (
                    package_id TEXT PRIMARY KEY, library_base TEXT NOT NULL, batch_id TEXT NOT NULL,
                    shop_id TEXT NOT NULL, body TEXT NOT NULL
                )
            """)

    def _require_scope(self, worker, library, shop, *, active=False):
        if not (self.policy.allows_new(worker,library,shop) if active else self.policy.allows(worker,library,shop)):
            raise ApiError(403,"此窗口无权准备或使用该商品库的店铺资料包")

    def upload(self, worker, base, content, media_type):
        library = library_base(base)
        if library not in self.policy.scopes(worker,active=True):
            raise ApiError(403,"此窗口无权为该商品库上传素材")
        return self.assets.upload(library,content,media_type)

    def prepare(self, worker, body):
        if not isinstance(body,dict) or set(body) != {"batchId","libraryBase","packages"} or not matches(UUID,body["batchId"]):
            raise ApiError(400,"资料批次格式无效")
        library,batch,raw = library_base(body["libraryBase"]),body["batchId"].lower(),body["packages"]
        if not isinstance(raw,list) or not 1 <= len(raw) <= MAX_PACKAGES:
            raise ApiError(400,"每次需要提交 1 至 200 个资料包")
        staged = []
        for item in raw:
            if not isinstance(item,dict) or set(item) != PACKAGE_FIELDS:
                raise ApiError(400,"资料包商品及店铺字段不完整")
            if (not matches(SHOP_ID,item["shopId"]) or not matches(UUID,item["groupId"]) or
                not matches(PRODUCT_ID,item["productId"]) or not item["productId"].isascii() or len(item["productId"])>128 or
                not matches(HASH,item["productVersion"]) or not matches(SOURCE,item["sourcePlatform"]) or
                (item["sourceProductId"] != "" and not clean_string(item["sourceProductId"],200))):
                raise ApiError(400,"资料包的商品、来源或店铺标识无效")
            self._require_scope(worker,library,item["shopId"],active=True)
            clean_image_urls(item["mainImageUrls"])
            packet = {**item,"batchId":batch,"libraryBase":library,"schemaVersion":1}
            staged.append((digest(encoded(packet)),packet))
        with self.relay.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            for package_id,packet in staged:
                for name in self.asset_names(packet):
                    self.assets.require_owned(db,library,name)
                db.execute("INSERT OR IGNORE INTO listing_packages VALUES(?,?,?,?,?)",
                           (package_id,library,batch,packet["shopId"],encoded(packet)))
        return {"packages":[{**packet,"packageId":package_id} for package_id,packet in staged]}

    def get(self, db, worker, package_id):
        if not matches(HASH,package_id):
            raise ApiError(400,"资料包编号无效")
        row = db.execute("SELECT * FROM listing_packages WHERE package_id=?",(package_id,)).fetchone()
        if row is None:
            raise ApiError(404,"上架资料包不存在")
        self._require_scope(worker,row["library_base"],row["shop_id"])
        return {**json.loads(row["body"]),"packageId":package_id}

    def read(self, worker, package_id):
        with self.relay.connection() as db:
            return self.get(db,worker,package_id)

    def for_dispatch(self, db, worker, package_id, library, batch, shop, group):
        packet = self.get(db,worker,package_id)
        self._require_scope(worker,packet["libraryBase"],packet["shopId"],active=True)
        if (packet["libraryBase"],packet["batchId"],packet["shopId"],packet["groupId"]) != (library,batch,shop,group):
            raise ApiError(409,"资料包与本次商品库、批次、店铺或分组不一致")
        return packet

    def asset_names(self, packet):
        for url in packet["mainImageUrls"]:
            parsed = urlsplit(url)
            if url.startswith(self.asset_prefix):
                yield url[len(self.asset_prefix):]
            elif parsed.hostname == self.relay_host and posixpath.normpath("/"+unquote(parsed.path).lstrip("/")).startswith(API+"/"):
                raise ApiError(400,"中转地址只能使用规范的公开素材链接")

    def hydrate(self, db, worker, payload):
        # The stored task contains only package IDs. Load each immutable package
        # once for the authorized window that actually claims the task.
        for target in payload["targets"]:
            for item in target["products"]:
                if "packageId" in item:
                    item["listingPackage"] = self.get(db,worker,item["packageId"])
        return payload
