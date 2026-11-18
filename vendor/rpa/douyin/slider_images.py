"""Estimate a puzzle offset from two already-loaded, in-memory images."""

import io
import math
import os

os.environ.setdefault('OPENBLAS_NUM_THREADS', '1')

import numpy as np
from PIL import Image


def estimate_drag(background_bytes, piece_bytes, geometry):
    if not all(isinstance(value, bytes) and 100 <= len(value) <= 2_000_000
               for value in (background_bytes, piece_bytes)):
        raise ValueError('无效的图片')
    keys = ('bgWidth', 'bgHeight', 'pieceWidth', 'pieceHeight', 'pieceTopWithinBg', 'pieceLeftWithinBg')
    if any(not isinstance(geometry.get(k), (int, float)) or not math.isfinite(geometry[k]) for k in keys):
        raise ValueError('无效的图片位置')
    if min(geometry[k] for k in keys[:4]) <= 0:
        raise ValueError('无效的图片尺寸')

    with Image.open(io.BytesIO(background_bytes)) as bg_image, Image.open(io.BytesIO(piece_bytes)) as piece_image:
        if (not 1 <= bg_image.width <= 1200 or not 1 <= bg_image.height <= 1200 or
                not 1 <= piece_image.width <= 500 or not 1 <= piece_image.height <= 500):
            raise ValueError('不支持的图片尺寸')
        back = np.asarray(bg_image.convert('L'), dtype=np.float32)
        piece = piece_image.convert('RGBA')
        patch = np.asarray(piece, dtype=np.uint8)
        gray_piece = np.asarray(piece.convert('L'), dtype=np.float32)

    height, width = patch.shape[:2]
    if height >= back.shape[0] or width >= back.shape[1]:
        raise ValueError('无效的滑块图片')
    mask = patch[:, :, 3] > 220
    for _ in range(3):
        inner = np.zeros_like(mask)
        inner[1:-1, 1:-1] = (mask[1:-1, 1:-1] & mask[:-2, 1:-1] & mask[2:, 1:-1] &
                              mask[1:-1, :-2] & mask[1:-1, 2:])
        mask = inner
    pixels = int(mask.sum())
    if pixels < 200 or (back.shape[1] - width + 1) * pixels * 7 > 120_000_000:
        raise ValueError('无法识别的图片')

    template = gray_piece[mask]
    template = template - template.mean()
    template_norm = float(np.linalg.norm(template))
    if template_norm < 1:
        raise ValueError('图片纹理不足')
    scale_x = back.shape[1] / geometry['bgWidth']
    scale_y = back.shape[0] / geometry['bgHeight']
    expected_y = int(round(geometry['pieceTopWithinBg'] * scale_y))
    scores = []
    for y in range(max(0, expected_y - 3), min(back.shape[0] - height, expected_y + 3) + 1):
        for x in range(back.shape[1] - width + 1):
            crop = back[y:y + height, x:x + width][mask]
            normalized = crop - crop.mean()
            norm = float(np.linalg.norm(normalized))
            score = float(np.dot(template, normalized) / (template_norm * norm)) if norm > 1 else -1.0
            scores.append((score, x))
    if not scores:
        raise ValueError('没有匹配位置')
    scores.sort(reverse=True)
    best = scores[0]
    alternative = next((item for item in scores if abs(item[1] - best[1]) >= 12), None)
    if alternative is None:
        raise ValueError('无法确认匹配位置')
    score, margin = best[0], best[0] - alternative[0]
    if not ((score >= 0.95 and margin >= 0.10) or (score >= 0.85 and margin >= 0.25)):
        raise ValueError('图片匹配不确定')
    distance = best[1] / scale_x - geometry['pieceLeftWithinBg']
    if not math.isfinite(distance) or not 15 <= distance <= geometry['bgWidth'] - geometry['pieceWidth'] + 3:
        raise ValueError('无效的滑动距离')
    return distance
