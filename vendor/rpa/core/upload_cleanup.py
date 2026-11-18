"""Own and safely recover temporary files used by image uploads."""

import json
import math
import os
import shutil
import tempfile
import time
from pathlib import Path

import psutil

STALE_GRACE_SECONDS = 300


def upload_root():
    parent = Path(tempfile.gettempdir()).resolve()
    root = parent / 'shopfleet-rpa-uploads'
    root.mkdir(exist_ok=True)
    if root.is_symlink() or getattr(root, 'is_junction', lambda: False)() or root.resolve().parent != parent:
        raise ValueError('上传临时目录无效')
    return root


def owner_alive(pid, started):
    try:
        return abs(psutil.Process(pid).create_time() - started) < 0.01
    except psutil.NoSuchProcess:
        return False
    except (psutil.AccessDenied, OSError):
        return True


def cleanup_stale_uploads(root=None):
    """Only remove marked directories whose exact owning process has exited."""
    root = Path(root) if root is not None else upload_root()
    if root.is_symlink() or getattr(root, 'is_junction', lambda: False)() or not root.is_dir():
        return
    root = root.resolve()
    for folder in root.iterdir():
        try:
            if (not folder.name.startswith('worker-') or folder.is_symlink() or
                    getattr(folder, 'is_junction', lambda: False)() or not folder.is_dir() or
                    folder.resolve().parent != root):
                continue
            marker = folder / 'owner.json'
            if marker.is_symlink() or not marker.is_file() or marker.stat().st_size > 1024:
                continue
            owner = json.loads(marker.read_text(encoding='utf-8'))
            pid, started = owner.get('pid'), owner.get('started')
            if (owner.get('kind') != 'shopfleet-image-upload-v1' or type(pid) is not int or pid < 1 or
                    not isinstance(started, (int, float)) or isinstance(started, bool) or not math.isfinite(started) or started <= 0):
                continue
            # Chromium can still be completing an upload shortly after a worker dies.
            if time.time() - folder.stat().st_mtime >= STALE_GRACE_SECONDS and not owner_alive(pid, started):
                shutil.rmtree(folder)
        except (OSError, ValueError, TypeError, AttributeError):
            continue


def create_upload_directory():
    root = upload_root()
    folder = tempfile.TemporaryDirectory(prefix='worker-', dir=root, ignore_cleanup_errors=True)
    try:
        owner = {'kind': 'shopfleet-image-upload-v1', 'pid': os.getpid(), 'started': psutil.Process().create_time()}
        Path(folder.name, 'owner.json').write_text(json.dumps(owner), encoding='utf-8')
    except Exception:
        folder.cleanup()
        raise
    return folder
