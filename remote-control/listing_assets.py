"""Immutable, public image files uploaded for a scoped listing library."""
from __future__ import annotations

import hashlib
import os
import re
from pathlib import Path
from tempfile import NamedTemporaryFile
from uuid import uuid4

from relay_contract import ApiError

MAX_IMAGE_BODY = 15 * 1024 * 1024
ASSET_NAME = re.compile(r"[a-f0-9]{32}\.(?:jpg|png|gif|webp)")
IMAGE_TYPES = {"jpg": "image/jpeg", "png": "image/png", "gif": "image/gif", "webp": "image/webp"}


def image_extension(content):
    if content.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if content.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if content.startswith((b"GIF87a", b"GIF89a")):
        return "gif"
    if content.startswith(b"RIFF") and content[8:12] == b"WEBP":
        return "webp"
    return None


class ListingAssets:
    def __init__(self, relay, public_prefix):
        self.relay, self.public_prefix = relay, public_prefix
        self.directory = Path(relay.filename).with_suffix(".assets")
        with relay.connection() as db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS listing_assets (
                    name TEXT PRIMARY KEY, library_base TEXT NOT NULL, sha256 TEXT NOT NULL,
                    size INTEGER NOT NULL, UNIQUE(library_base,sha256)
                )
            """)

    def _existing(self, db, base, checksum):
        return db.execute("SELECT name,size FROM listing_assets WHERE library_base=? AND sha256=?",
                          (base,checksum)).fetchone()

    def _view(self, name, size, checksum):
        return {"assetId":name, "url":self.public_prefix+name, "size":size, "sha256":checksum}

    def _reuse(self, row, checksum):
        if row:
            path = self.directory/row["name"]
            if path.is_file() and not path.is_symlink():
                # A fresh upload can precede its package. Renew under the same
                # SQLite writer lock used by dispatch and cover expiry.
                os.utime(path, None)
                return self._view(row["name"],row["size"],checksum)

    def upload(self, library, content, media_type):
        ext = image_extension(content)
        if not ext or media_type not in ("application/octet-stream", IMAGE_TYPES[ext]):
            raise ApiError(415, "请选择 JPG、PNG、GIF 或 WebP 图片")
        checksum = hashlib.sha256(content).hexdigest()
        with self.relay.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            reused = self._reuse(self._existing(db,library,checksum),checksum)
            if reused:
                return reused

        # Complete the file off the SQLite writer, then publish its name atomically.
        self.directory.mkdir(parents=True, exist_ok=True)
        temporary = None
        try:
            with NamedTemporaryFile(dir=self.directory, prefix=".upload-", delete=False) as output:
                temporary = Path(output.name)
                output.write(content)
                output.flush()
                os.fsync(output.fileno())
            with self.relay.connection() as db:
                db.execute("BEGIN IMMEDIATE")
                row = self._existing(db,library,checksum)
                reused = self._reuse(row,checksum)
                if reused:
                    return reused
                name = row["name"] if row else f"{uuid4().hex}.{ext}"
                path = self.directory/name
                os.replace(temporary,path)
                temporary = None
                if row is None:
                    db.execute("INSERT INTO listing_assets VALUES(?,?,?,?)",(name,library,checksum,len(content)))
            return self._view(name,len(content),checksum)
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)

    def require_owned(self, db, library, name):
        if not ASSET_NAME.fullmatch(name):
            raise ApiError(400,"上架素材链接无效")
        row = db.execute("SELECT library_base FROM listing_assets WHERE name=?",(name,)).fetchone()
        if row is None or row["library_base"] != library or not (self.directory/name).is_file():
            raise ApiError(404,"当前商品库范围内没有该素材")

    def read(self, name):
        if not ASSET_NAME.fullmatch(name):
            raise ApiError(404,"上架素材不存在")
        with self.relay.connection() as db:
            row = db.execute("SELECT size FROM listing_assets WHERE name=?",(name,)).fetchone()
        if row is None:
            raise ApiError(404,"上架素材不存在")
        try:
            with (self.directory/name).open("rb") as image:
                content = image.read(row["size"]+1)
        except OSError:
            raise ApiError(404,"上架素材不存在") from None
        if len(content) != row["size"]:
            raise ApiError(404,"上架素材已失效")
        return content,IMAGE_TYPES[name.rsplit(".",1)[1]]
