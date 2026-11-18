"""Reuse the RPA image matcher and trajectory generator for one puzzle."""
import base64
import json
import math
import sys

from rpa.douyin.slider_images import estimate_drag
from rpa.douyin.slider_trajectory import generate_trajectory, y_gain_for_dpr
try:
    from .trim_piece import trim_piece
    from .shape_match import estimate_aliyun_drag
except ImportError:
    from trim_piece import trim_piece
    from shape_match import estimate_aliyun_drag


def compute(payload):
    if not isinstance(payload, dict):
        raise ValueError('输入格式无效')
    images = []
    for name in ('background', 'piece'):
        raw = payload.get(name)
        if not isinstance(raw, str) or len(raw) > 2_700_000:
            raise ValueError('验证图片无效')
        value = base64.b64decode(raw, validate=True)
        if not 100 <= len(value) <= 2_000_000:
            raise ValueError('验证图片无效')
        images.append(value)
    geometry = payload.get('geometry')
    if not isinstance(geometry, dict):
        raise ValueError('验证位置无效')
    dpr = payload.get('dpr')
    if not isinstance(dpr, (int, float)) or not math.isfinite(dpr) or not .5 <= dpr <= 4:
        raise ValueError('验证页面缩放无效')
    cropped, geometry = trim_piece(images[1], geometry)
    try:
        distance = estimate_drag(images[0], cropped, geometry)
    except ValueError:
        distance = estimate_aliyun_drag(images[0], cropped, geometry)
    points = [(0.0, 0.0, 0.0)] + generate_trajectory(
        distance, max_points=10000, probe_dx=0, y_gain=y_gain_for_dpr(dpr))
    if (not 4 <= len(points) <= 250 or
        any(len(point) != 3 or not all(math.isfinite(v) for v in point) for point in points) or
        any(points[i][2] < points[i - 1][2] for i in range(1, len(points))) or
        abs(points[-1][0] - distance) > .02 or points[-1][2] > 5000):
        raise ValueError('验证轨迹无效')
    return {'distance':distance, 'points':points}


def main():
    try:
        line = sys.stdin.readline(6_000_001)
        if len(line) > 6_000_000:
            raise ValueError('验证图片过大')
        result = compute(json.loads(line))
        print(json.dumps({'ok':True, 'result':result}, ensure_ascii=False), flush=True)
    except Exception:
        print(json.dumps({'ok':False, 'error':'验证图像无法可靠识别'}, ensure_ascii=False), flush=True)
        sys.exit(1)


if __name__ == '__main__':
    if hasattr(sys.stdin, 'reconfigure'):
        sys.stdin.reconfigure(encoding='utf-8')
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')
    main()
