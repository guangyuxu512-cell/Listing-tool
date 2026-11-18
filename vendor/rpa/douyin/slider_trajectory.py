"""Select a bounded trajectory from the packaged, read-only sample set."""

import math, random, sqlite3, json
from pathlib import Path
from contextlib import closing
_used = {}
_WEIGHTS = (-0.21, 0.21, -0.23, 0.35, 0.26)
_GAIN_TABLE = ((0.583, 3.0), (0.875, 2.0), (1.0, 1.75), (1.167, 2.5), (1.3125, 1.33), (1.4, 1.0), (1.5, 1.0), (1.575, 1.0), (1.75, 1.25))

def _shape_features(pts):
    """Return the shape features used for sample selection."""
    dxs = [float(p[0]) for p in pts]
    dts = [float(p[2]) for p in pts]
    total_t = math.fsum(dts)
    net = math.fsum(dxs)
    if total_t <= 0 or net <= 0:
        return None
    ys = [0.0]
    for p in pts:
        ys.append(ys[-1] + float(p[1]))
    n = len(dxs)
    micro = sum(1 for d in dxs if 0 < abs(d) <= 1.5)
    zeros = sum(1 for d in dxs if abs(d) < 1e-9)
    mean_y = math.fsum(ys) / len(ys)
    var_y = math.fsum((v - mean_y) ** 2 for v in ys) / len(ys)
    return (total_t, net / total_t * 1000.0, micro / n, math.sqrt(var_y), zeros / n)

def _pool_stats(rows):
    """rows 为 (tid, distance, pts, ...) 元组列表, pts 恒在索引 2。"""
    feats = []
    for row in rows:
        f = _shape_features(row[2])
        if f is not None:
            feats.append(f)
    if len(feats) < 2:
        return None
    cols = list(zip(*feats))
    stats = []
    for col in cols:
        mean = math.fsum(col) / len(col)
        var = math.fsum((v - mean) ** 2 for v in col) / len(col)
        stats.append((mean, math.sqrt(var) or 1.0))
    return stats

def y_gain_for_dpr(dpr):
    """按当前页面 devicePixelRatio 查实测最优 Y 抖动补偿系数。"""
    if not (isinstance(dpr, (int, float)) and math.isfinite(dpr) and dpr > 0):
        raise ValueError('dpr 必须是正的有限数')
    table = _GAIN_TABLE
    if dpr <= table[0][0]:
        return table[0][1]
    if dpr >= table[-1][0]:
        return table[-1][1]
    for (d0, g0), (d1, g1) in zip(table, table[1:]):
        if d0 <= dpr <= d1:
            return g0 + (g1 - g0) * (dpr - d0) / (d1 - d0)
    return 1.0

def _clip_prefix(pts, travel):
    """截取覆盖 travel 净位移的源前缀; 末步内插, 保留原始 dy/dt。"""
    out = [[0.0, 0.0, 0.0]]
    x = 0.0
    for p in pts[1:]:
        dx, dy, dt = float(p[0]), float(p[1]), float(p[2])
        if x >= travel:
            break
        if x + dx >= travel:
            remain = travel - x
            if remain > 0.0 and dx > 0.0:
                frac = remain / dx
                out.append([remain, dy * frac, dt * frac])
            break
        out.append([dx, dy, dt])
        x += dx
    if sum(p[0] for p in out) < travel - 1e-9:
        raise ValueError('源轨迹无法覆盖目标位移')
    return out

def generate_trajectory(distance, db_path=None, max_points=14, probe_dx=8.0, y_gain=1.0):
    """Return cumulative x, y and milliseconds for the given distance."""
    target = float(distance)
    wanted = round(target)
    if not math.isfinite(target) or target <= 0:
        raise ValueError('invalid target distance')
    path = Path(db_path) if db_path is not None else Path(__file__).resolve().parent / 'resources' / 'slider-trajectories.sqlite'
    path = path.resolve()
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as conn:
        columns = {row[1] for row in conn.execute("PRAGMA table_info(tracker)")}
        query = "SELECT id, distance, data FROM tracker"
        if "source" in columns:
            query += " WHERE source='human_ui'"
            if "quality" in columns:
                query += " AND (quality IS NULL OR quality='ok')"
        rows = conn.execute(query).fetchall()

    trajectories = []
    for tid, recorded_distance, data in rows:
        try:
            pts = [tuple(map(float, row)) for row in json.loads(data)]
            if len(pts) < 8 or any(len(p) != 3 for p in pts):
                continue
            if any(not math.isfinite(v) for p in pts for v in p):
                continue
            if any(p[2] < 0 for p in pts) or not 100 <= sum(p[2] for p in pts) <= 10000:
                continue
            if [float(v) for v in pts[0]] != [0.0, 0.0, 0.0]:
                continue
            net = math.fsum(p[0] for p in pts)
            if net <= 1e-9:
                continue
            # strict 形状过滤: 过冲/总回撤超过 max(20px, 净位移50%) 的剔除
            x = peak = 0.0
            for p in pts:
                x += p[0]
                peak = max(peak, x)
            backtrack = math.fsum(-p[0] for p in pts if p[0] < 0)
            limit = max(20.0, 0.5 * net)
            if peak - net > limit or backtrack > limit:
                continue
            if wanted / net > 1.25:  # 缩放不超过 1.25 倍
                continue
            trajectories.append((tid, int(recorded_distance), pts, net))
        except (ValueError, TypeError, OverflowError):
            continue
    if not trajectories:
        raise ValueError("没有可用的轨迹")

    used = _used.setdefault(str(path), set())
    available = [t for t in trajectories if t[0] not in used]
    if not available:
        used.clear()
        available = trajectories
    # 时长带优选: 优先 ≤1250ms 的快轨迹候选, 空带时回退全池, 不阻断选样。
    fast = [t for t in available
            if (_shape_features(t[2]) or (1e9,))[0] <= 1250.0]
    if fast:
        available = fast
    # 按实际净位移 ±3px 匹配, 无候选时取最近净位移
    near = [t for t in available if abs(t[3] - wanted) <= 3]
    if not near:
        closest = min(abs(t[3] - wanted) for t in available)
        near = [t for t in available if abs(t[3] - wanted) == closest]

    # Weight samples by the recorded movement features.
    stats = _pool_stats(available)
    if stats is not None:
        scored = []
        for item in near:
            f = _shape_features(item[2])
            z = 0.0 if f is None else sum(
                w * (v - mean) / std
                for w, v, (mean, std) in zip(_WEIGHTS, f, stats))
            scored.append((z, item))
        weights = [math.exp(s) for s, _ in scored]
        tid, _, pts, total = random.choices(scored, weights=weights, k=1)[0][1]
    else:
        tid, _, pts, total = random.choice(near)

    k = wanted / total
    if k < 1.0 / 1.25:
        # 源轨迹远长于目标: 截前缀而不是整体压扁长手势
        points = _clip_prefix(pts, float(wanted))
    else:
        points = [[round(dx * k, 2), dy, dt] for dx, dy, dt in pts]
        points[0] = [0.0, 0.0, 0.0]
    if y_gain != 1.0:
        # Y 抖动随 ~1/dpr 放大(真人抖动是物理尺度的); 时间轴不动
        points = [[p[0], round(float(p[1]) * y_gain, 2), p[2]] for p in points]
    result = build_waypoints(points, max_points, probe_dx, target)
    used.add(tid)
    return result

def build_waypoints(points, max_points=14, probe_dx=8.0, target_distance=None):
    """将 [dx, dy, dt_ms] 增量流变为累计轨迹。"""
    if not isinstance(max_points, int) or max_points < 1:
        raise ValueError("max_points must be a positive integer")
    rows = [tuple(float(v) for v in row) for row in points]
    if len(rows) < 2 or any(len(row) != 3 for row in rows):
        raise ValueError("expected origin followed by dx/dy/dt rows")
    if any(not math.isfinite(v) for row in rows for v in row):
        raise ValueError("trajectory must contain finite values")
    if rows[0] != (0.0, 0.0, 0.0) or any(row[2] < 0 for row in rows):
        raise ValueError("expected zero origin and nonnegative time increments")
    total_x = math.fsum(row[0] for row in rows[1:])
    target = total_x if target_distance is None else float(target_distance)
    probe = float(probe_dx)
    if not math.isfinite(target) or not math.isfinite(probe) or abs(total_x) < 1e-9:
        raise ValueError("invalid target, probe or zero displacement")
    if target <= probe or probe < 0:
        raise ValueError("rightward target must exceed nonnegative probe")
    scale = (target - probe) / total_x
    cumulative = []
    x = y = elapsed = 0.0
    for dx, dy, dt in rows[1:]:
        x += dx
        y += dy
        elapsed += dt
        cumulative.append((probe + x * scale, y, elapsed))
    count = len(cumulative)
    n = min(max_points, count)
    indices = [math.ceil((i + 1) * count / n) - 1 for i in range(n)]
    result = [cumulative[i] for i in indices]
    result[-1] = (target, result[-1][1], result[-1][2])
    return result
