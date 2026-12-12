"""Short-lived listing copies, separate from library images and AI assets."""
import hashlib
import json
import os
import re
import shutil
import time
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import Lock, Thread

from listing_assets import IMAGE_TYPES, image_extension
from relay_contract import API, ApiError

COPY_LIMIT = 4_800_000
LIFETIME = 24 * 60 * 60
NAME = re.compile(r'[0-9a-f]{64}\.(?:jpg|png)')


class ImageCopies:
    def __init__(self, store, policy, origin):
        self.directory = Path(store.filename).with_suffix('.image-copies')
        self.prefix = origin + API + '/image-copies/'
        self.policy = policy
        self.lock = Lock()
        self.next_sweep = 0

    def authorize(self, worker, headers):
        base, shop = headers.get('X-Library-Base'), headers.get('X-Shop-Id')
        catalog = json.loads(worker['catalog'])
        if (not base or not shop or not worker['profile_id'] or worker['profile_id'] != headers.get('X-Profile-Id')
                or catalog.get('libraryBase') != base
                or not any(row['id'] == shop and row['enabled'] for row in catalog.get('shops', []))
                or not self.policy.allows_new(worker['id'], base, shop)):
            raise ApiError(403, '图片与当前窗口、商品库或店铺范围不匹配')
        return '\0'.join((worker['id'], base, shop))

    def upload(self, scope, content, media_type):
        ext = image_extension(content)
        if (not 0 < len(content) < COPY_LIMIT or ext not in ('jpg', 'png') or IMAGE_TYPES[ext] != media_type
                or not content.endswith(b'\xff\xd9' if ext == 'jpg' else b'IEND\xaeB\x60\x82')):
            raise ApiError(415, '需要小于 4800000 字节的 JPEG 或 PNG 图片')
        checksum = hashlib.sha256(content).hexdigest()
        name = hashlib.sha256((scope + '\0' + checksum).encode()).hexdigest() + '.' + ext
        path = self.directory / name
        self.directory.mkdir(mode=0o700, exist_ok=True)
        with self.lock:
            usage = shutil.disk_usage(self.directory)
            if usage.free - len(content) < usage.total * 0.10:
                raise ApiError(507, '上架图片临时空间不足')
            with NamedTemporaryFile(dir=self.directory, prefix='.writing-', delete=False) as file:
                file.write(content)
                file.flush()
                os.fsync(file.fileno())
            os.replace(file.name, path)
            if hashlib.sha256(path.read_bytes()).hexdigest() != checksum:
                raise ApiError(500, '图片写入回读不一致')
        return {'url': self.prefix + name, 'size': len(content), 'sha256': checksum}

    def read(self, name):
        if NAME.fullmatch(name):
            path = self.directory / name
            try:
                if time.time() - path.stat().st_mtime < LIFETIME:
                    return path.read_bytes(), IMAGE_TYPES[path.suffix[1:]]
            except FileNotFoundError:
                pass
        raise ApiError(404, '上架图片副本不存在或已过期')

    def poll(self):
        if time.monotonic() >= self.next_sweep:
            self.next_sweep = time.monotonic() + 3600
            if self.directory.exists():
                Thread(target=self.sweep, daemon=True).start()

    def sweep(self):
        cutoff = time.time() - LIFETIME
        for path in self.directory.iterdir():
            if not (NAME.fullmatch(path.name) or path.name.startswith('.writing-')):
                continue
            with self.lock:
                if not path.is_symlink() and path.is_file() and path.stat().st_mtime <= cutoff:
                    path.unlink()
