"""3D 복원에 쓰는 지표: 화면 글자(시각·속도·좌표) + 허브가 준 기록(테슬라·대시캠·폰 GPS)을 영상 시각에 맞춰 하나로 모은다.
 속도는 크기 맞추기·정차 판단에, 좌표는 실제 지도에 겹치기에, 기어·다음 움직임은 '주차인지 신호 대기인지'에 쓴다"""
import calendar, math, re
import cv2
import numpy as np


# ============================== 화면 글자 ==============================
def parse_osd(txt):
    """'2026-12-2818:46:43' '0km/h' "127°2.562'E,37°27.952'N" → {epoch, kmh, lat, lon} 중 읽힌 것만"""
    o = {}; s = ' '.join(txt)
    m = re.search(r'(20\d\d)\D?(\d\d)\D?(\d\d)\D?\s*(\d\d)\D?(\d\d)\D?(\d\d)', s)
    if m:
        Y, M, D, h, mi, x = map(int, m.groups())
        if 1 <= M <= 12 and 1 <= D <= 31 and h < 24 and mi < 60 and x < 60: o['epoch'] = calendar.timegm((Y, M, D, h, mi, x, 0, 0, 0)) - 9 * 3600
    m = re.search(r'(?<![\d.])(\d{1,3})\s*[kK][mnM]', s.replace('O', '0').replace('o', '0') if re.search(r'(^| )[Oo][kK][mn]', s) else s)
    if m and int(m.group(1)) <= 220: o['kmh'] = int(m.group(1))
    m = re.search(r"(1[23]\d)\D{1,2}(\d{1,2}\.\d{2,4})\D{1,4}(3[3-9])\D{1,2}(\d{1,2}\.\d{2,4})", s)
    if m:
        a, b, c, d = map(float, m.groups())
        if b < 60 and d < 60: o['lon'], o['lat'] = round(a + b / 60, 6), round(c + d / 60, 6)
    return o


def read_osd(path, dur, every=1.0, top=.92):
    """초마다 맨 아래 줄을 읽는다. 처음 여덟 장에서 하나도 안 읽히면 글자가 없는 영상으로 본다"""
    from rapidocr import RapidOCR
    eng = RapidOCR(params={'Global.log_level': 'critical', 'Global.use_cls': False, 'Det.limit_type': 'max', 'Det.limit_side_len': 1280}); c = cv2.VideoCapture(path); fps = c.get(cv2.CAP_PROP_FPS) or 15; out = []; n = i = 0; every = max(every, dur / 90); nx = 0.0
    while c.grab():
        t = i / fps; i += 1
        if t < nx: continue
        nx = t + (every * 4 if n >= 6 and all('kmh' not in x and 'lat' not in x for x in out[-3:]) else every); _, f = c.retrieve(); H = f.shape[0]; r = eng(f[int(H * top):]); n += 1; o = parse_osd(r.txts) if r.txts is not None else {}
        if o: out.append({'t': round(t, 2), **o})
        if n == 8 and not out: break
    ep = [o for o in out if 'epoch' in o]; k = 0      # 시각이 건너뛴 곳(영상이 빠진 곳)은 반씩 좁혀 0.3초 안으로 찾는다
    for a, b in zip(ep[:-1], ep[1:]):
        if b['epoch'] - a['epoch'] - (b['t'] - a['t']) < 5 or k >= 6: continue
        k += 1
        while b['t'] - a['t'] > .3:
            m = (a['t'] + b['t']) / 2; c.set(cv2.CAP_PROP_POS_FRAMES, int(m * fps)); ok, f = c.read()
            if not ok: break
            r = eng(f[int(f.shape[0] * top):]); o = parse_osd(r.txts) if r.txts is not None else {}
            if 'epoch' not in o: break
            o = {'t': round(m, 2), **o}; out.append(o)
            if o['epoch'] - a['epoch'] - (o['t'] - a['t']) > 2.5: b = o
            else: a = o
    out.sort(key=lambda o: o['t'])
    return out


# ============================== 하나로 모으기 ==============================
def gaps(seg, osd):
    """영상에 빠진 시간이 있는 곳 → [(영상 초, 빠진 초)]. 허브가 아는 조각 사이와 화면 시각이 건너뛴 곳"""
    g = [(b[0], b[1] - a[1] - (b[0] - a[0])) for a, b in zip(seg[:-1], seg[1:]) if b[1] - a[1] - (b[0] - a[0]) > 4]; e = [o for o in osd if 'epoch' in o]
    for a, b in zip(e[:-1], e[1:]):
        d = b['epoch'] - a['epoch'] - (b['t'] - a['t']); t = (a['t'] + b['t']) / 2
        if 4 < d < 43200 and not any(abs(t - x) < 3 for x, _ in g): g.append((round(t, 2), float(round(d))))
    return sorted(g)


def shifts(seg, osd):
    """조각마다: 화면 시각이 파일 시각보다 얼마나 앞서는지(초). 두 번 넘게 같은 값이 나온 때만"""
    r = []
    for vt, ts, ln in seg:
        d = sorted(o['epoch'] + .5 - (ts + o['t'] - vt) for o in osd if 'epoch' in o and vt <= o['t'] <= vt + ln); m = d[len(d) // 2] if d else 0
        r.append(m if len(d) >= 3 and abs(m) <= 900 and sum(abs(x - m) < 2 for x in d) >= .6 * len(d) else 0.0)
    return r


def lag(t, v, a):
    """기준 속도 a[[t, kmh]]에 (t, v)를 맞추는 데 필요한 밀림(초, -6~6). 속도가 변하지 않으면 0"""
    if len(a) < 10 or len(t) < 8 or np.std(a[:, 1]) < 4: return 0.0
    best = (1e9, 0.0); base = None
    for s in np.arange(-6, 6.1, .5):
        x = a[(a[:, 0] >= t[0] + s) & (a[:, 0] <= t[-1] + s)]
        if len(x) < 8: continue
        e = float(np.abs(np.interp(x[:, 0], t + s, v) - x[:, 1]).mean()); base = e if s == 0 else base
        if e < best[0]: best = (e, float(s))
    return best[1] if base is None or best[0] < base * .8 else 0.0


def fuse(seg, rows, osd, dur):
    """→ {t[], kmh[], src, gear[], brk[], pow[], alt[], fix[[t, lat, lon]], off} : 0.5초 간격, 없는 값은 nan"""
    T = np.arange(0, dur + 1e-6, .5); sh = shifts(seg, osd) if seg else []; nan = np.full(len(T), np.nan); o = {'t': T, 'kmh': nan.copy(), 'src': None, 'alt': nan.copy(), 'brk': nan.copy(), 'pow': nan.copy(), 'gear': [None] * len(T), 'fix': [], 'shift': [round(x, 1) for x in sh]}
    by = {}
    for r in rows or []:
        for (vt, ts, ln), s in zip(seg, sh):
            v = vt + r['ts'] - (ts + s)
            if vt - 1 <= v <= vt + ln + 1: by.setdefault(r['src'], []).append((v, r)); break
    a = np.array([(x['t'], x['kmh']) for x in osd if 'kmh' in x], float).reshape(-1, 2)
    if len(a) >= 5:      # 한 번 튄 숫자(잘못 읽음)는 버린다
        m = np.array([np.median(a[max(0, i - 2):i + 3, 1]) for i in range(len(a))]); a = a[np.abs(a[:, 1] - m) < 15]
    cand = []
    for src in ('tesla', 'cam', 'phone'):
        l = sorted(((v, r) for v, r in by.get(src, []) if r.get('kmh') is not None), key=lambda x: x[0])
        if len(l) < 5: continue
        t = np.array([v for v, _ in l]); v = np.array([float(r['kmh']) for _, r in l]); s = lag(t, v, a); by[src] = [(x + s, r) for x, r in by[src]]; cand.append((src, np.stack([t + s, v], 1)))
    if len(a) >= 5: cand.insert(1 if cand and cand[0][0] == 'tesla' else 0, ('osd', a))
    for src, q in cand:      # 앞선 것부터, 빈 시각은 다음 것으로
        near = np.abs(q[:, 0][None] - T[:, None]).min(1) < 1.6; use = near & np.isnan(o['kmh'])
        if use.any(): o['kmh'][use] = np.interp(T[use], q[:, 0], q[:, 1]); o['src'] = o['src'] or src
    import track; o['kmh'] = track.despike(o['kmh'])
    for v, r in sorted(by.get('tesla', []), key=lambda x: x[0]):
        i = int(round(v * 2))
        for j in range(max(0, i - 1), min(len(T), i + 2)):
            if r.get('gear'): o['gear'][j] = r['gear']
            if r.get('brk') is not None: o['brk'][j] = r['brk']
            if r.get('pow') is not None: o['pow'][j] = r['pow']
    g = None
    for j, x in enumerate(o['gear']): g = x or g; o['gear'][j] = g
    al = sorted((v, r['alt']) for s in ('cam', 'phone') for v, r in by.get(s, []) if r.get('alt') is not None)[:4000]
    if len(al) >= 5: q = np.array(al); near = np.abs(q[:, 0][None] - T[:, None]).min(1) < 3; o['alt'][near] = np.interp(T[near], q[:, 0], q[:, 1])
    fx = [(v, r['lat'], r['lon']) for s in ('tesla', 'cam', 'phone') for v, r in by.get(s, []) if r.get('lat') is not None][:2000] or [(x['t'], x['lat'], x['lon']) for x in osd if 'lat' in x]
    o['fix'] = [f for f in fx if -.5 <= f[0] <= dur + .5]; return o


def pairs(o): return [[float(t), float(v)] for t, v in zip(o['t'], o['kmh']) if not np.isnan(v)] or None


# ============================== 실제 지도에 겹치기 ==============================
def georef(fix, t, C):
    """복원한 길(미터, 크기는 그대로)을 좌표에 겹치는 자리와 방향. → {lat, lon: 길의 (0,0), rot: 동쪽 기준 라디안, rms}"""
    f = sorted({(round(a, 1), b, c) for a, b, c in fix})
    if len(f) < 8: return None
    f = np.array(f); la, lo = np.median(f[:, 1]), np.median(f[:, 2]); kx = 111320 * math.cos(math.radians(la)); E = np.stack([(f[:, 2] - lo) * kx, (f[:, 1] - la) * 110574], 1); ok0 = np.hypot(*E.T) < 5000; best = None
    for s in np.arange(-3, 3.1, .5):      # GPS는 1~2초 늦다
        tt = f[:, 0] - s; in_ = ok0 & (tt >= t[0]) & (tt <= t[-1])
        if in_.sum() < 8: continue
        A = np.stack([np.interp(tt, t, C[:, i]) for i in (0, 1)], 1); k = in_.copy()
        for _ in range(4):
            a, b = A[k], E[k]; ma, mb = a.mean(0), b.mean(0); U, S, V = np.linalg.svd((a - ma).T @ (b - mb)); R = (U @ np.diag([1, np.sign(np.linalg.det(U @ V))]) @ V).T; e = np.hypot(*((A - ma) @ R.T + mb - E).T); k2 = in_ & (e < max(4, 2.2 * np.median(e[in_])))
            if k2.sum() < 8 or (k2 == k).all(): break
            k = k2
        rms = float(np.sqrt((e[k] ** 2).mean())); sp = float(np.hypot(*np.ptp(A[k], 0)))
        if best is None or rms < best[0]: best = (rms, R, mb - R @ ma, sp, int(k.sum()))
    if not best or best[3] < 25 or best[0] > min(14, .25 * best[3]): return None
    rms, R, o, sp, n = best; return {'lat': round(float(la + o[1] / 110574), 7), 'lon': round(float(lo + o[0] / kx), 7), 'rot': round(math.atan2(R[1, 0], R[0, 0]), 4), 'rms': round(rms, 1), 'n': n}


# ============================== 신호등 ==============================
def light(f, b):
    """신호등 상자 안의 켜진 색: 'r'·'g'·'y'·None"""
    x1, y1, x2, y2 = (int(v) for v in b); c = f[max(0, y1):y2 + 1, max(0, x1):x2 + 1]
    if c.size < 60: return None
    h = cv2.cvtColor(c, cv2.COLOR_BGR2HSV).reshape(-1, 3).astype(int); p = h[(h[:, 2] >= max(120, np.percentile(h[:, 2], 80))) & (h[:, 1] > 90)]
    if len(p) < max(3, .03 * len(h)): return None
    n = {'r': int(((p[:, 0] <= 9) | (p[:, 0] >= 168)).sum()), 'y': int(((p[:, 0] > 13) & (p[:, 0] < 32)).sum()), 'g': int(((p[:, 0] >= 42) & (p[:, 0] <= 100)).sum())}; k = max(n, key=n.get); return k if n[k] >= .55 * len(p) else None


# ============================== 움직이는 차 ==============================
def place(cam, R, C, b, h, zg, W, H, W0):
    """상자 하나 → 바닥 위 자리. 가까우면 바퀴가 닿은 곳, 멀수록 키로 잰 거리를 섞는다. → (x, y, 거리) 또는 None"""
    s = W0 / W; u = (b[0] + b[2]) / 2 * s; dn = R.T @ cam.ray(u, b[3] * s); up = R.T @ cam.ray(u, b[1] * s); L = math.hypot(dn[0], dn[1]); cut = b[3] > H * .9 or b[1] < 3; ds = []; hc = C[2] - zg
    if dn[2] < -.012 and not (b[3] > H * .9): ds.append((hc / (-dn[2] / L), 'g'))
    tu, td = up[2] / math.hypot(up[0], up[1]), dn[2] / L
    if not cut and tu - td > .004: ds.append((h / (tu - td), 'h'))
    if not ds: return None
    if len(ds) == 2: g, k = ds[0][0], ds[1][0]; w = min(1, max(0, (24 - min(g, k)) / 14)); d = g * w + k * (1 - w) if .5 < g / k < 2 else k
    else: d = ds[0][0]
    return (C[0] + dn[0] / L * d, C[1] + dn[1] / L * d, d) if 2 < d < 70 else None


def smooth(t, P, w):
    """시각마다 앞뒤 w초를 직선으로 맞춰 (자리, 속도)"""
    Q, V = np.zeros_like(P), np.zeros_like(P)
    for i, x in enumerate(t):
        k = np.abs(t - x) <= w
        if k.sum() < 3: k = np.argsort(np.abs(t - x))[:3]
        g = np.exp(-((t[k] - x) / (w * .6)) ** 2); d = t[k] - x; A = np.stack([np.ones(len(d)), d], 1) * g[:, None]; s = np.linalg.lstsq(A, P[k] * g[:, None], rcond=None)[0]; Q[i], V[i] = s
    return Q, V


def movers(trs, dets, pose, size, W0, SIZE, zgat, yawat):
    """제자리에 서 있는 차로 풀리지 않은 차들의 시각별 자리·방향·속도. → {id(tr): {'c', 'sz', 'p': [[t, x, y, yaw, km/h]]}}"""
    W, H = size; out = {}
    for tr in trs:
        if tr['c'] == 'person' or tr.get('fit') or tr.get('same'): continue
        sz = SIZE[tr['c']]; t, P = [], []
        for n, d in tr['o']:
            if pose[n] is None: continue
            R, C, cam = pose[n]; q = place(cam, R, C, d['b'], sz[2], zgat(dets[n][0]), W, H, W0)
            if q: t.append(dets[n][0]); P.append((*q[:2], *C[:2]))
        if len(t) < 4 or t[-1] - t[0] < .7: continue
        t, P = np.array(t), np.array(P); dist = np.hypot(P[:, 0] - P[:, 2], P[:, 1] - P[:, 3]); wd = .8 + float(np.median(dist)) / 30; Q, V = smooth(t, P[:, :2], wd); v = np.hypot(*V.T); gone = float(np.hypot(*(Q[-1] - Q[0]))); err = .8 + float(np.median(dist)) * .06
        mv = len(t) >= 5 and t[-1] - t[0] > 1.1 and gone > max(2.5, 2.5 * err) and np.median(v) > 1.2 and v.max() < 45; p = []
        hd = math.atan2(*(Q[-1] - Q[0])[::-1]) if mv else None
        for i, x in enumerate(t):
            y = yawat(x); w = math.atan2(V[i][1], V[i][0]) if mv and v[i] > 1.6 else hd if hd is not None else y; a = P[i, :2] - P[i, 2:]; a = a / max(1e-6, np.hypot(*a)); c = abs(a[0] * math.cos(w) + a[1] * math.sin(w)); off = .5 * (c * sz[0] + math.sqrt(max(0, 1 - c * c)) * sz[1]) * .85
            p.append([round(float(x), 2), round(float(Q[i][0] + a[0] * off), 2), round(float(Q[i][1] + a[1] * off), 2), round(w, 3), round(float(v[i]) * 3.6) if mv else 0])
        if mv and len(p) >= 6:      # 처음 멀리서 튄 자리는 버린다
            md = max(8, float(np.median([q[4] for q in p])))
            while len(p) > 5 and p[0][4] > 1.8 * md: p.pop(0)
            while len(p) > 5 and p[-1][4] > 1.8 * md: p.pop()
        out[id(tr)] = {'c': tr['c'], 'sz': [round(float(z), 2) for z in sz], 'mv': bool(mv), 'p': p}
    return out


def lead(mv, path):
    """앞차: 내가 갈 길(±1.7m) 위, 3~60m 앞에서 가장 가까운 차(마주 오는 차는 빼고). path = [t, x, y, yaw] → [[t, 거리(범퍼 기준), id]]"""
    o = []; pt = np.array([p[0] for p in path])
    for k, m in mv.items():
        for t, x, y, w, v in m['p']:
            i = int(np.abs(pt - t).argmin()); _, a, b, h = path[i][:4]; dx, dy = x - a, y - b; f = dx * math.cos(h) + dy * math.sin(h); s = dy * math.cos(h) - dx * math.sin(h)
            if 3 < f < 60 and abs(s) < 1.7 + f * .012 and abs(math.sin(w - h)) < .5 and not (m['mv'] and math.cos(w - h) < 0): o.append((round(t, 2), round(max(0.0, f - m['sz'][0] / 2 - 1.9), 1), k))      # 카메라에서 앞범퍼까지 약 1.9m
    o.sort(); r = []
    for x in o:
        if r and r[-1][0] == x[0]:
            if x[1] < r[-1][1]: r[-1] = x
        else: r.append(x)
    return [list(x) for x in r]
