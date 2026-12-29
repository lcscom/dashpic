"""서 있는 차 자리 찾기. 주차장에서는 차가 서 있는 것이 기본이다: 내 카메라가 움직인 만큼만 화면에서 움직여야 같은 차로 잇고,
 앞차에 가려진 변은 맞추기에서 빼고, 같은 줄의 차들은 방향·간격을 함께 정한다. 제자리로 설명되지 않는 차만 움직이는 차다"""
import math
import cv2
import numpy as np
import tele

VEH = ('car', 'truck', 'bus')


def iou(a, b):
    w = min(a[2], b[2]) - max(a[0], b[0]); h = min(a[3], b[3]) - max(a[1], b[1])
    if w <= 0 or h <= 0: return 0.0
    i = w * h; return i / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - i)


def clean(ds, H, W):
    """차가 아닌 것 버리기: 다른 차들을 통째로 품은 커다란 상자(유리에 비친 것·화면 전체), 네모반듯한 흐릿한 상자"""
    out = []; veh = [d for d in ds if d['c'] in VEH]
    for d in ds:
        b = d['b']; a = (b[2] - b[0]) * (b[3] - b[1]); inn = sum(1 for e in veh if e is not d and (e['b'][2] - e['b'][0]) * (e['b'][3] - e['b'][1]) < .35 * a and e['b'][0] >= b[0] - 4 and e['b'][2] <= b[2] + 4 and e['b'][1] >= b[1] - 4 and e['b'][3] <= b[3] + 4)
        fill = cv2.contourArea(np.asarray(d['q'], np.float32)) / max(a, 1); big = a / (W * H)
        if d['c'] in VEH and ((big > .08 and inn >= 2) or (big > .1 and fill > .9 and (d['s'] < .6 or inn >= 1)) or big > .75): continue
        out.append(d)
    return out


def hidden(ds):
    """변마다 더 가까운 차에 가려졌는지 → d['oc'] = (왼, 위, 오른, 아래)"""
    V = [d for d in ds if d['c'] in VEH]
    for d in V:
        b = d['b']; w, h = b[2] - b[0], b[3] - b[1]; o = [False] * 4
        for e in V:
            if e is d: continue
            n = e['b']; v = min(b[3], n[3]) - max(b[1], n[1])
            if n[3] < b[3] - .04 * h or v < .3 * h or (n[2] - n[0]) * (n[3] - n[1]) < .5 * w * h: continue
            if n[0] < b[0] and n[2] > b[0] - .06 * w - 3 and n[2] < b[2]: o[0] = True
            if n[2] > b[2] and n[0] < b[2] + .06 * w + 3 and n[0] > b[0]: o[2] = True
            if n[3] > b[3] + .03 * h and min(b[2], n[2]) - max(b[0], n[0]) > .45 * w: o[3] = True
        # 기둥·벽에 가린 변: 차 옆선은 둥근데 윤곽이 위아래로 곧게 잘려 있다
        q = np.asarray(d['q'], float); n_ = np.roll(q, -1, 0); L_ = np.abs(n_[:, 1] - q[:, 1]); up = np.abs(n_[:, 0] - q[:, 0]) < .16 * L_ + 1.5
        if len(q) > 4:
            for i, x in ((0, b[0]), (2, b[2])):
                near = up & (np.abs(q[:, 0] - x) < .035 * w + 3) & (np.abs(n_[:, 0] - x) < .035 * w + 3)
                if L_[near].sum() > .62 * h: o[i] = True
        d['oc'] = tuple(o)


def link(dets, dp, S, zgat, still=True):
    """같은 차 잇기: '제자리에 서 있다면 이번 화면에서 여기 보여야 한다'와 겹치는지가 먼저, 안 되면 화면에서 움직이던 대로"""
    W, H, W0 = S.size[0], S.size[1], S.W0; k = W0 / W; trs = []; grp = lambda c: 'v' if c in VEH else c
    def box(q, n):
        R, C, cam = dp[n]; p, ok = S.project(cam, R, C, q)
        if ok.sum() < 6: return None
        lo, hi = p[ok].min(0) / k, p[ok].max(0) / k; return np.array([*lo, *hi])
    def anchor(n, b):
        if dp[n] is None: return None
        R, C, cam = dp[n]; q = tele.place(cam, R, C, b, 1.55, zgat(dets[n][0]), W, H, W0)
        if not q: return None
        a = np.array(q[:2]) - C[:2]; a = a / max(1e-6, np.hypot(*a)) * 1.3; K = S.corners(q[0] + a[0], q[1] + a[1], 0.0, (2.8, 2.8, 1.5)) + [0, 0, zgat(dets[n][0])]; p = box(K, n); return None if p is None else (K, p)
    for n, (t, ds) in enumerate(dets):
        cand = []
        for a, tr in enumerate(trs):
            g = t - tr['t']
            if g > 2.6: continue
            ps = None; m, d0 = tr['o'][-1]
            if grp(tr['c']) == 'v' and dp[n] is not None:
                if 'an' not in tr: tr['an'] = anchor(m, d0['b'])
                if tr['an']:
                    p = box(tr['an'][0], n)
                    if p is not None: ps = d0['b'] + (p - tr['an'][1]); ps = ps if ps[2] - ps[0] > 6 and ps[3] - ps[1] > 6 else None
            pv = tr['b'] + tr['v'] * g if g <= 1.3 else None
            for b, d in enumerate(ds):
                if grp(d['c']) != grp(tr['c']): continue
                s1 = iou(ps, d['b']) if ps is not None else 0; s2 = max(iou(pv, d['b']), iou(tr['b'], d['b']) * .9) if pv is not None else 0; s = max(s1 + .15 if s1 > .3 else 0, s2 * (.42 if still and ps is not None else 1)); A, B = tr['i'], d.get('i', set())
                if len(A) >= 4 and len(B) >= 4: r = len(A & B) / min(len(A), len(B)); s = max(s, .3 + .7 * r) if r >= .25 else s * .45 if r < .06 and g < .6 else s
                if s > .25: cand.append((s, a, b))
        ua, ub = set(), set()
        for s, a, b in sorted(cand, reverse=True):
            if a in ua or b in ub: continue
            ua.add(a); ub.add(b); tr, d = trs[a], ds[b]; v = (d['b'] - tr['b']) / max(.05, t - tr['t']); tr.update(v=v if tr['n'] == 1 else tr['v'] * .4 + v * .6, b=d['b'], t=t, n=tr['n'] + 1, i=d.get('i') or tr['i']); tr.pop('an', None); tr['o'].append((n, d)); tr['cs'][d['c']] = tr['cs'].get(d['c'], 0) + d['s']
        for b, d in enumerate(ds):
            if b not in ub: trs.append({'c': d['c'], 'cs': {d['c']: d['s']}, 'b': d['b'], 'v': np.zeros(4), 'i': d.get('i', set()), 't': t, 'n': 1, 'o': [(n, d)]})
    for tr in trs: tr['c'] = max(tr['cs'], key=tr['cs'].get)
    return trs


def glued(tr, dets, dp):
    """내 차는 5m 넘게 갔는데 화면 같은 곳에 붙어 있는 것 = 유리에 비친 것"""
    o = [(n, d['b']) for n, d in tr['o'] if dp[n] is not None]
    if len(o) < 5: return False
    go = np.linalg.norm(dp[o[-1][0]][1][:2] - dp[o[0][0]][1][:2]); m = np.median([b for _, b in o], 0); return go > 5 and np.mean([iou(b, m) for _, b in o]) > .8 and (m[2] - m[0]) > 40


def fit(tr, S, dp, X, pts, path, zg):
    """차 한 대: 통로와 나란히(par)·직각으로(perp) 세웠을 때 각각 가장 잘 맞는 자리. → {'par': (값, x, y, yaw, sz), 'perp': …} 또는 None"""
    W, H = S.size; W0 = S.W0; tol = getattr(S, 'tol', .2); k = W0 / W; h0 = H * k; sz = np.array(S.SIZE[tr['c']]); ob = [(dp[n], d['b'] * k, d.get('oc', (0,) * 4)) for n, d in tr['o'] if dp[n] is not None]
    if len(ob) < 2: return None
    if len(ob) > 12:
        A = np.array([(b[2] - b[0]) * (b[3] - b[1]) * (.4 if o[0] or o[2] else 1) for _, b, o in ob]); ob = [ob[i] for i in sorted(set(np.linspace(0, len(ob) - 1, 6).astype(int)) | set(np.argsort(-A)[:6]))]
    Cs = np.array([o[0][1][:2] for o in ob]); base = float(np.hypot(*np.ptp(Cs, 0)))
    q = np.zeros((0, 3))
    if len(pts) >= 6: q = X[pts]; g = S.ground(q, path, zg); q = q[(q[:, 2] - g > .1) & (q[:, 2] - g < 2.6)]
    seeds = [np.median(q[:, :2], 0)] if len(q) >= 5 else []; g = []
    for (R, C, cam), b, oc in ob:
        z = zg[np.argmin(np.hypot(*(path[:, :2] - C[:2]).T))]; r = tele.place(cam, R, C, b / k, sz[2], z, W, H, W0)
        if r: a = np.array(r[:2]) - C[:2]; g.append((r[2] * (1.6 if oc[0] or oc[2] else 1), *(np.array(r[:2]) + a / np.hypot(*a) * 1.5)))
    if g: g.sort(); seeds.append(np.median(np.array(g)[:max(3, len(g) // 2), 1:], 0))
    if not seeds: return None
    i = int(np.argmin(np.hypot(*(path[:, :2] - seeds[0]).T))); z0 = zg[i]; j0, j1 = i, i      # 통로 방향: 그 자리 앞뒤로 3m
    while j0 > 0 and np.hypot(*(path[j0, :2] - path[i, :2])) < 3: j0 -= 1
    while j1 < len(path) - 1 and np.hypot(*(path[j1, :2] - path[i, :2])) < 3: j1 += 1
    dd = path[j1, :2] - path[j0, :2]; h = math.atan2(dd[1], dd[0]) if np.hypot(*dd) > .5 else math.atan2(ob[-1][0][0][2][1], ob[-1][0][0][2][0])
    B = np.array([b for _, b, _ in ob]); OC = np.array([o for _, _, o in ob], bool); bw, bh = B[:, 2] - B[:, 0], B[:, 3] - B[:, 1]; wt = np.sqrt(bw * bh); wt = np.minimum(wt, np.median(wt) * 2) * np.where(OC[:, 0] & OC[:, 2], .3, np.where(OC[:, 0] | OC[:, 2], .7, 1)); wt = wt / wt.sum()
    def cost(P, z, each=False):
        x, y, w = P.T; K = S.corners(x, y, w, z) + [0, 0, z0]; E = []
        for (R, C, cam), b, o, ww, hh in zip([o[0] for o in ob], B, OC, bw, bh):
            p, ok = S.project(cam, R, C, K); lo = np.where(ok[..., None], p, 1e9).min(1).clip(0, [W0, h0]); hi = np.where(ok[..., None], p, -1e9).max(1).clip(0, [W0, h0]); f = lambda e, hid: np.where(e > 0, np.abs(e), np.abs(e) * (.06 if hid else 1))      # 가려진 변은 상자가 더 뻗어 있어도 된다
            rl, rr, rt, rb = f(lo[:, 0] - b[0], o[0]), f(b[2] - hi[:, 0], o[2]), np.abs(lo[:, 1] - b[1]), f(b[3] - hi[:, 1], o[3]); e = (rl + rr) / np.maximum(ww, (hi - lo)[:, 0] * .8) + (rt + rb) / np.maximum(hh, (hi - lo)[:, 1] * .8); E.append(np.where(ok.sum(1) < 5, 1, np.minimum(e, 1)))
        E = np.array(E)
        if each: return E[:, 0]
        m = (E * wt[:, None]).sum(0)
        if len(ob) >= 5: md = np.median(E, 0); c = np.minimum(E, md + .15); m = (c * wt[:, None]).sum(0)      # 섞여 들어온 장면 한두 장에 끌려가지 않게
        if len(q) >= 5: d = q[None, :, :2] - np.stack([x, y], 1)[:, None]; c_, s_ = np.cos(w)[:, None], np.sin(w)[:, None]; lx, ly = np.abs(d[..., 0] * c_ + d[..., 1] * s_), np.abs(d[..., 1] * c_ - d[..., 0] * s_); m = m + .12 * np.clip(np.maximum(lx - z[0] / 2 - .25, ly - z[1] / 2 - .25), 0, 2).mean(1)
        return m
    out = {'h': h, 'base': base, 'n': len(tr['o'])}; Z = np.array([(a, b, c) for a in (-1, 0, 1) for b in (-1, 0, 1) for c in (-1, 0, 1)])
    for name, w0 in (('par', h), ('perp', h + math.pi / 2)):
        best = (9,)
        for sd in seeds:
            G = np.array([(sd[0] + a, sd[1] + b, w0) for a in np.arange(-4, 4.1, 1) for b in np.arange(-4, 4.1, 1)]); v = cost(G, sz)
            for i in np.argsort(v)[:3]:
                c, x, st, z = v[i], G[i], np.array([.6, .6, .12]), sz
                for _ in range(8):
                    n = x + st * Z; n[:, 2] = np.clip(n[:, 2], w0 - tol, w0 + tol); e = cost(n, z); j = int(e.argmin())
                    if e[j] < c - 1e-4: c, x = e[j], n[j]
                    else: st = st / 2
                for f in ((.86, .95, 1), (1.07, 1.03, 1), (1, 1, .93), (1, 1.03, 1.12)):
                    e = cost(x[None], sz * f)[0]
                    if e < c - .012: c, z = e, sz * f
                if c < best[0]: best = (float(c), float(x[0]), float(x[1]), float(x[2]), z)
        out[name] = best
    out['z'] = float(z0); return out


def settle(trs, path, indoor, dbg=False):
    """같은 줄끼리 방향·간격을 함께 정한다 → 자리가 정해진 차들(각 tr['fit']). 같은 화면에 함께 보인 두 차는 다른 차, 아니면 겹치는 것은 같은 차"""
    P = path[:, :2]; s = np.concatenate([[0], np.cumsum(np.hypot(*np.diff(P, axis=0).T))]); L = []
    for x in trs:
        a = x.pop('alt', None); x['fit'] = None
        if not a: continue
        c = min(a['par'][0], a['perp'][0]); i = 0 if a['par'][0] <= a['perp'][0] else 1; b = a[('par', 'perp')[i]]; j = int(np.argmin(np.hypot(*(P - b[1:3]).T))); d = np.array(b[1:3]) - P[j]; f = np.array([math.cos(a['h']), math.sin(a['h'])])
        x['r'] = {'a': a, 'c': c, 's': s[j] + float(d @ f), 'side': 1 if f[0] * d[1] - f[1] * d[0] > 0 else -1, 'fr': {n for n, _ in x['o']}, 'e': float(np.clip(a['par'][0] - a['perp'][0], -.2, .2))}; L.append(x)
    good = [x for x in L if x['r']['c'] < .5]
    for x in good:
        r = x['r']; v = .05 if indoor else 0.0
        for y in good:
            q = y['r']; g = abs(q['s'] - r['s'])
            if q['side'] != r['side'] or g > 14: continue
            w = math.exp(-g / 7) * min(1, q['a']['n'] / 6) * (1.2 - q['c']); v += w * q['e']
            if y is not x and 1.2 < g < 4.3 and q['fr'] & r['fr'] and q['c'] < .35 and r['c'] < .35: v += .12 * w      # 4m 안에 두 대 = 나란히 세울 수 없다
        r['k'] = 'perp' if v > 0 else 'par'
    for x in good:
        r = x['r']; b = r['a'][r['k']]; o = r['a']['perp' if r['k'] == 'par' else 'par']
        L_ = float(np.hypot(*(P - b[1:3]).T).min()); lim = .42 if r['a']['n'] >= 4 else .3
        if b[0] > lim or L_ > 26 or r['a']['base'] < .8 and b[0] > .2 or L_ < (1.9 if r['k'] == 'par' else 2.6): r['bad'] = L_ if b[0] <= lim else 99; continue
        w = r['a']['h'] + (math.pi / 2 if r['k'] == 'perp' else 0); w = b[3] if abs(b[3] - w) > .16 else w
        x['fit'] = {'x': b[1], 'y': b[2], 'z': r['a']['z'], 'yaw': w % math.pi, 'sz': [round(float(v), 2) for v in b[4]], 'fit': 1 - b[0], 'n': r['a']['n'], 'k': r['k'], 'h': r['a']['h']}
    if dbg:
        for x in L: print('차', x['o'][0][0], x['n'], x['r'].get('k'), 'c', round(x['r']['a']['par'][0], 2), round(x['r']['a']['perp'][0], 2), 'base', round(x['r']['a']['base'], 1), 's', round(x['r']['s'], 1), 'bad', x['r'].get('bad'))
    # 기둥·앞차 틈으로 늘 가느다랗게만 보인 차: 옆자리를 가릴 수 없으므로 또렷이 보인 차를 다 놓은 뒤 남는 자리에만 놓는다
    slit = lambda x: (lambda q: len(q) and float(np.median([(d['b'][2] - d['b'][0]) / max(1, d['b'][3] - d['b'][1]) for d in q])) < .5 and np.mean([any(d.get('oc', (0,) * 4)[:3:2]) for d in q]) > .5)([d for _, d in x['o']])
    for x in good: x['slit'] = bool(x['c'] != 'person' and slit(x))
    F = sorted((x for x in good if x['fit']), key=lambda x: (x['slit'], -(x['fit']['fit'] + min(x['n'], 20) * .012))); kept = []
    # 줄 깊이: 같은 줄 직각 주차는 앞이 나란하다
    for x in F:
        f = x['fit']; h = f['h']; N = np.array([-math.sin(h), math.cos(h)])
        if f['k'] != 'perp': continue
        o = [y['fit'] for y in F if y['fit']['k'] == 'perp' and y['r']['side'] == x['r']['side'] and abs(y['r']['s'] - x['r']['s']) < 9 and abs(math.sin(y['fit']['h'] - h)) < .2]
        if len(o) >= 4: m = float(np.median([(np.array([y['x'], y['y']]) - [f['x'], f['y']]) @ N for y in o])); f['m'] = N * (m * .6 if abs(m) < 2 else 0)
    for x in F:
        m = x['fit'].pop('m', None)
        if m is not None: x['fit']['x'] += float(m[0]); x['fit']['y'] += float(m[1])
    Q = lambda f: cv2.boxPoints(((f['x'], f['y']), (f['sz'][0], f['sz'][1]), math.degrees(f['yaw']))).astype(np.float32); area = lambda f: f['sz'][0] * f['sz'][1]
    for x in F:
        f = x['fit']; same = None
        for y in kept:
            g = y['fit']; r, _ = cv2.intersectConvexConvex(Q(f), Q(g)); d = math.hypot(f['x'] - g['x'], f['y'] - g['y']); both = len(x['r']['fr'] & y['fr'])
            along = abs((f['x'] - g['x']) * math.cos(f['h']) + (f['y'] - g['y']) * math.sin(f['h'])); split_ = not both and f['k'] == 'perp' == g['k'] and d < 2.4 and along < 1.5 and f['n'] <= 8      # 기둥에 끊겨 따로 이어진 같은 차
            if r > .3 * min(area(f), area(g)) or d < 1.3 or split_ or x['slit'] and (d < 2.2 or r > .12 * area(f)):
                if not x['slit'] and both >= 2 and d > 1.1 and f['k'] == 'perp' == g['k']: continue
                same = y; break
        if same: x['same'] = same; x['fit'] = None; same['fr'] |= x['r']['fr']
        else: x['fr'] = set(x['r']['fr']); kept.append(x)
    # 나란한 차끼리 2.3m보다 붙어 있으면 벌린다
    K = sorted((x for x in kept if x['fit']['k'] == 'perp'), key=lambda x: x['r']['s'])
    for _ in range(6):
        for i, x in enumerate(K):
            for y in K[i + 1:i + 5]:
                f, g = x['fit'], y['fit']; h = f['h']; D = np.array([math.cos(h), math.sin(h)])
                if x['r']['side'] != y['r']['side'] or abs(math.sin(f['h'] - g['h'])) > .2: continue
                q = np.array([g['x'] - f['x'], g['y'] - f['y']]); u = float(q @ D); v = abs(float(q @ [-D[1], D[0]]))
                if abs(u) < 2.3 and v < 3.5: m = D * (2.3 - abs(u)) / 2 * (1 if u >= 0 else -1); f['x'] -= float(m[0]); f['y'] -= float(m[1]); g['x'] += float(m[0]); g['y'] += float(m[1])
    return kept


def paint(o, img):
    """차 칠 색(대략): 크게 보인 장면 몇 장에서 유리·바퀴를 뺀 가운데 띠의 색. img(n) = BGR. → [r, g, b]"""
    ar = lambda e: (e[1]['b'][2] - e[1]['b'][0]) * (e[1]['b'][3] - e[1]['b'][1]); M = max(map(ar, o)); L = [e for e in o if ar(e) > .3 * M]; L = [L[i] for i in np.unique(np.linspace(0, len(L) - 1, 26).astype(int))]; C = []; W = np.array([.114, .587, .299])      # 조명이 비친 때가 따로 있으므로 여러 때를 본다
    for n, d in L:
        f = img(n); m = np.zeros(f.shape[:2], np.uint8); cv2.fillPoly(m, [d['q'].reshape(-1, 2).astype(np.int32)], 1); h = d['b'][3] - d['b'][1]; m[:max(0, int(d['b'][1] + .3 * h))] = 0; m[int(d['b'][1] + .85 * h):] = 0; wb = f.reshape(-1, 3)[::97].mean(0); wb = wb.mean() / np.maximum(wb, 1); p = f[m > 0].astype(float) * wb
        if len(p) < 60: continue
        g = min(3.0, 215 / max(40, np.percentile(f @ W, 93))); hi, lo = p.max(1), p.min(1); sat = (hi - lo) / np.maximum(hi, 1); xs = np.nonzero(m)[1]; vi = np.nonzero((sat > .4) & (hi > 60))[0]; v = p[vi]      # 어두운 곳은 그 장면의 밝은 곳에 맞춰 올린다
        if len(v) > .08 * len(p):      # 빨강·파랑처럼 뚜렷한 색은 유리·그릴·그림자에 묻히지 않게 그 색만으로
            u = np.median(v / v.sum(1, keepdims=True), 0); ok = np.abs(v / v.sum(1, keepdims=True) - u).sum(1) < .16; same = v[ok]; E = np.linspace(xs.min(), xs.max() + 1, 13); al = np.histogram(xs, E)[0]; wide = (np.histogram(xs[vi[ok]], E)[0] > .06 * al)[al > .3 * al.max()].mean()
            if len(same) > .07 * len(p) and wide >= .5 and d['b'][2] - d['b'][0] > .07 * f.shape[1]:      # 후미등은 양 끝에만 있고, 차체 색은 옆으로 넓게 퍼져 있다
                q = np.percentile(same, 65, axis=0); q = q - .55 * q.min(); C.append((1, q * min(g, 205 / q.max()))); continue
        y = p @ W; C.append((0, np.median(p[(y >= np.percentile(y, 35)) & (y <= np.percentile(y, 90))], 0) * g))
    if not C: return None
    n_ = sum(a for a, _ in C); k = n_ >= min(3, max(2, .3 * len(C))) or n_ == len(C); c = np.median(np.array([q for a, q in C if a == k]), 0)[::-1]; return [int(np.clip(v, 0, 255)) for v in c]


def plate_edges(g, b):
    """번호판 상자 → 밝기가 꺾이는 네 변(소수점 픽셀)"""
    H, W = g.shape; x1, y1, x2, y2 = b; w, h = x2 - x1, y2 - y1; a, c, u, v = int(max(0, x1 - w * .25)), int(min(W, x2 + w * .25)), int(max(0, y1 - h * .4)), int(min(H, y2 + h * .4))
    q = cv2.GaussianBlur(g[u:v, a:c].astype(np.float32), (0, 0), .8)
    if q.shape[0] < 8 or q.shape[1] < 16: return None
    d = np.gradient(q[int(len(q) * .4):int(len(q) * .62)].mean(0)); e = np.gradient(q[:, int(q.shape[1] * .3):int(q.shape[1] * .7)].mean(1)); n, k = len(d), len(e)
    def top(z, lo, hi): i = lo + int(np.argmax(z[lo:hi])); return i if i <= 0 or i >= len(z) - 1 else i + .5 * (z[i - 1] - z[i + 1]) / (z[i - 1] - 2 * z[i] + z[i + 1] - 1e-9)
    r = np.array([a + top(d, 0, int(n * .42)), u + top(e, 0, k // 2), a + top(-d, int(n * .58), n), u + top(-e, k // 2, k)]); f = (r[2] - r[0]) / w; return r if .7 < f < 1.35 else None


def plate_scale(trs, plates, gray, dp, S, true=.52):
    """세워 둔 차의 긴 번호판(52×11cm, 한국·유럽) 폭으로 실제 크기를 맞춘다 → (곱할 값 또는 None, 잰 폭들). 두 대가 7%(아주 여러 번 쟀으면 12%, 모두 한쪽으로 크게 어긋나면 15%) 안에서 같거나 한 대를 아주 여러 자리에서 봤을 때만"""
    s = S.W0 / S.size[0]; imgs, out = {}, []; by = {}
    for x in trs:
        y = x.get('same') or x
        if y['c'] in ('car', 'truck') and y.get('fit'): by.setdefault(id(y), (y['fit'], []))[1].extend(x['o'])
    for f, o in by.values():
        q, seen = [], set()
        for n, d in sorted(o, key=lambda e: e[0]):
            if dp[n] is None or n in seen: continue
            if q and np.linalg.norm(dp[n][1] - q[-1][1]) < .1: continue      # 서 있는 동안은 한 번만
            b = d['b']; P = [p for p in plates[n] if b[0] < (p[0] + p[2]) / 2 < b[2] and b[1] + .3 * (b[3] - b[1]) < (p[1] + p[3]) / 2 < b[3] and p[2] - p[0] > 22 and p[2] - p[0] < .55 * (b[2] - b[0]) + 8]
            if len(P) != 1: continue
            if n not in imgs: imgs[n] = gray(n)
            e = plate_edges(imgs[n], P[0])
            if e is None: continue
            R, C, cam = dp[n]; v = R.T @ cam.ray((e[0] + e[2]) / 2 * s, (e[1] + e[3]) / 2 * s); q.append((n, C, v / np.linalg.norm(v), e)); seen.add(n)
        if len(q) < 5: continue
        def tri(I):
            A, y = np.zeros((3, 3)), np.zeros(3)
            for i in I: Q = np.eye(3) - np.outer(q[i][2], q[i][2]); A += Q; y += Q @ q[i][1]
            return np.linalg.solve(A, y) if np.linalg.cond(A) < 3000 else None
        off = lambda p: np.array([math.degrees(math.acos(float(np.clip((p - C) @ d / np.linalg.norm(p - C), -1, 1)))) for _, C, d, _ in q]); best = None
        for i in range(len(q)):
            for j in range(i + 1, len(q)):
                if np.linalg.norm(q[i][1] - q[j][1]) < .8: continue
                p = tri((i, j))
                if p is not None: k = int((off(p) < .3).sum()); best = (k, p) if best is None or k > best[0] else best
        if best is None: continue
        p = best[1]
        for _ in range(3):
            I = np.where(off(p) < .35)[0]; p2 = tri(I) if len(I) >= 5 else None
            if p2 is None: break
            p = p2
        if len(I) < 5: continue
        N = np.array([math.cos(f['yaw']), math.sin(f['yaw']), 0]); U = np.array([-N[1], N[0], 0]); w, h = [], []
        for i in I:
            n, C, d, e = q[i]; R, _, cam = dp[n]; c = abs((p - C) @ N) / np.linalg.norm(p - C)
            if c < .75: continue
            hit = lambda x, y: (lambda r: C + ((p - C) @ N) / (r @ N) * r)(R.T @ cam.ray(x * s, y * s)); mx, my = (e[0] + e[2]) / 2, (e[1] + e[3]) / 2; w.append(abs((hit(e[2], my) - hit(e[0], my)) @ U)); h.append(abs(hit(mx, e[1])[2] - hit(mx, e[3])[2]))
        if len(w) < 5: continue
        m = float(np.median(w)); sp = float(np.median(np.abs(np.array(w) - m))) / m
        if sp < .06 and 3.1 < m / float(np.median(h)) < 6.6: out.append((m, len(w), sp, math.hypot(p[0] - f['x'], p[1] - f['y'])))      # 옛 짧은 번호판(33.5×17cm)은 뺀다
    note = [(round(a, 3), b, round(c, 3), round(d, 1)) for a, b, c, d in out]
    if not out: return None, note
    out.sort(); g = max(([y for y in out if x[0] <= y[0] <= x[0] * (1.15 if all(z[0] > true * 1.1 for z in out) or all(z[0] < true / 1.1 for z in out) else 1.12 if min(x[1], y[1]) >= 10 else 1.07)] for x in out), key=lambda g: (len(g), sum(y[1] for y in g))); n = sum(y[1] for y in g)
    if not (len(g) >= 2 and len(g) > len(out) / 2 or len(out) == 1 and n >= 12 and g[0][2] < .03): return None, note
    r = true / float(np.average([y[0] for y in g], weights=[min(y[1], 15) for y in g])); return (float(r), note) if .55 < r < 1.8 else (None, note)


def twin(trs, kept, dp, S):
    """기둥에 걸친 차는 '전체'와 '한쪽만' 두 번 잡히기도 한다: 놓인 차의 상자 안에 바닥 높이까지 같게 들어 있는 조각은 그 차다.
    같은 차로 묶였지만 한 화면에 따로 보였고 그 차가 차지할 폭 밖으로 나간 장면(뒤에 선 다른 차가 섞인 것)은 떼어 낸다 → 떼어 낸 차들"""
    out = []; k = S.W0 / S.size[0]
    def fits(n, p, q, y):      # 장면 n에서 상자 p가 차 y(그 장면의 상자 q)의 일부인가
        if (min(p[2], q[2]) - max(p[0], q[0])) > .85 * (p[2] - p[0]) and p[1] > q[1] - 8 and abs(p[3] - q[3]) < .1 * (q[3] - q[1]) + 2 and (p[3] - p[1]) > .7 * (q[3] - q[1]): return 1
        f = y['fit']; R, C, cam = dp[n]; e, ok = S.project(cam, R, C, S.corners(f['x'], f['y'], f['yaw'], f['sz']) + [0, 0, f['z']])
        if ok.sum() < 8: return 0
        a, b = e[:, 0].min() / k, e[:, 0].max() / k; m = .06 * (b - a); a, b = min(a - m, q[0]), max(b + m, q[2]); return 0 if (min(p[2], b) - max(p[0], a)) > .8 * (p[2] - p[0]) else -1
    for x in trs:
        if x.get('fit') or x['c'] == 'person': continue
        a = dict(x['o'])
        for y in ([x['same']] if x.get('same') else kept):
            if not y.get('fit'): continue
            b = dict(y['o']); h = {n: fits(n, a[n]['b'], b[n]['b'], y) for n in a if n in b and dp[n] is not None}
            if not x.get('same') and (len(h) < 3 or sum(v > 0 for v in h.values()) < 3): continue
            off = {n for n, v in h.items() if v < 0}
            if len(off) >= 6:
                rest = [(n, d) for n, d in x['o'] if n in off]; x['o'] = [(n, d) for n, d in x['o'] if n not in off]; x['n'] = len(x['o'])
                out.append({**{q: v for q, v in x.items() if q not in ('fit', 'same', 'r', 'alt', 'fr', 'slit', 'drop')}, 'o': rest, 'n': len(rest), 'i': set()})
            if x['o']: x['same'] = y
            break
    trs[:] = [x for x in trs if x['o']]; return out


def extra(new, kept, F, path, indoor):
    """떼어 낸 차를 놓을 수 있으면 놓는다(이미 놓인 차와 겹치지 않을 때만)"""
    for x in new: x['alt'] = F(x)
    Q = lambda f: cv2.boxPoints(((f['x'], f['y']), (f['sz'][0], f['sz'][1]), math.degrees(f['yaw']))).astype(np.float32); add = []
    for x in settle(new, path, indoor):
        if all(cv2.intersectConvexConvex(Q(x['fit']), Q(y['fit']))[0] < .12 * x['fit']['sz'][0] * x['fit']['sz'][1] for y in kept + add): add.append(x)
        else: x['fit'] = None
    return add


def in_view(f, kept, dp, near=16, need=3):
    """빈칸 바닥이 다른 차에 가려지지 않고 실제로 보인 적이 있는가 (뒷줄은 앞차에 가려 비었는지 알 수 없다)"""
    c, s = math.cos(f['yaw']), math.sin(f['yaw']); q = [(f['x'] + u * c - v * s, f['y'] + u * s + v * c) for u, v in ((0, 0), (1.6, .6), (1.6, -.6), (-1.6, .6), (-1.6, -.6))]; n = 0
    B = [(x['fit'], math.cos(x['fit']['yaw']), math.sin(x['fit']['yaw'])) for x in kept if x['fit'] and abs(x['fit']['z'] - f['z']) < 1.5]; u = np.linspace(.03, .97, 40)[:, None]
    for e in dp:
        if e is None or math.hypot(e[1][0] - f['x'], e[1][1] - f['y']) > near: continue
        R, C, _ = e; ok = 0
        for p in q:
            d = np.array(p) - C[:2]
            if d[0] * R[2][0] + d[1] * R[2][1] <= 0: continue
            P = C[:2] + u * d; ok += not any(bool(((np.abs((P[:, 0] - g['x']) * a + (P[:, 1] - g['y']) * b) < g['sz'][0] / 2 - .15) & (np.abs((P[:, 1] - g['y']) * a - (P[:, 0] - g['x']) * b) < g['sz'][1] / 2 - .15)).any()) for g, a, b in B)
        n += ok >= 3
        if n >= need: return True
    return False


def off_pillar(kept, signs):
    """기둥이 차 안에 들어가 있을 수는 없다: 옆으로 비켜 놓고, 그러면 다른 차와 겹치는 것은 지운다. signs = 기둥 (x, y)"""
    for x in list(kept):
        f = x['fit']; c, s = math.cos(f['yaw']), math.sin(f['yaw']); a, b = f['sz'][0] / 2, f['sz'][1] / 2
        for p in signs:
            u, v = (p[0] - f['x']) * c + (p[1] - f['y']) * s, -(p[0] - f['x']) * s + (p[1] - f['y']) * c
            if abs(u) > a - .3 or abs(v) > b - .1: continue
            m = b + .25 - abs(v); g = -1 if v > 0 else 1; q = (f['x'] - s * m * g, f['y'] + c * m * g)
            if (x.get('slit') or m > 1.2) or any(y is not x and math.hypot(y['fit']['x'] - q[0], y['fit']['y'] - q[1]) < 1.7 for y in kept): kept.remove(x); x['fit'] = None; x['drop'] = True; break
            f['x'], f['y'] = float(q[0]), float(q[1])


def floors(C, zg):
    """길의 높이로 층 나누기: 7m 넘게 평평한 구간들의 높이가 1.9m 넘게 다르면 다른 층, 그 사이는 경사로(가까운 쪽 층에 넣음). → (길 점마다 층 번호(0=맨 위), 층 높이들, [(경사 시작 번호, 앞 층, 뒤 층)])"""
    n = len(C); one = (np.zeros(n, int), [float(np.median(zg))] if n else [0.0], [])
    if n < 8: return one
    s = np.concatenate([[0], np.cumsum(np.hypot(*np.diff(C[:, :2], axis=0).T))])
    if s[-1] < 20 or np.ptp(zg) < 1.9: return one
    u = np.arange(0, s[-1], .5); k = np.concatenate([[True], np.diff(s) > 1e-6]); z = np.interp(u, s[k], zg[k]); g = np.array([abs(z[min(len(u) - 1, i + 6)] - z[max(0, i - 6)]) / max(.5, u[min(len(u) - 1, i + 6)] - u[max(0, i - 6)]) for i in range(len(u))]); runs = []; i = 0
    while i < len(u):
        if g[i] >= .05: i += 1; continue
        j = i
        while j < len(u) and g[j] < .05: j += 1
        if (j - i) * .5 >= 7 or i == 0 and (j - i) * .5 >= 3: runs.append([i, j - 1, float(np.median(z[i:j]))])
        i = j
    lv = []
    for r in sorted(runs, key=lambda r: -r[2]):
        if not lv or np.mean(lv[-1]) - r[2] > 1.9: lv.append([r[2]])
        else: lv[-1].append(r[2])
    if len(lv) < 2: return one
    H = [float(np.mean(l)) for l in lv]; at = lambda q: int(np.argmin([abs(q - h) for h in H])); f = np.zeros(len(u), int); ch = []
    for a, r in enumerate(runs):
        f[r[0]:r[1] + 1] = at(r[2])
        if a == 0: f[:r[0]] = at(r[2])
        if a + 1 < len(runs):
            q = runs[a + 1]; m = (r[1] + q[0]) // 2; f[r[1]:m + 1] = at(r[2]); f[m + 1:q[0]] = at(q[2])
            if at(r[2]) != at(q[2]): ch.append((int(np.searchsorted(s, u[r[1]])), at(r[2]), at(q[2])))
        else: f[r[1]:] = at(r[2])
    return f[np.clip((s / .5).astype(int), 0, len(u) - 1)], H, ch


def floor_names(lms, lv):
    """층 이름: 그 층에서 읽은 B2·지하2층 글자. 하나만 읽어도 나머지는 차례로 안다"""
    import re
    n = [None] * len(lv); v = {}
    for m in lms:
        q = re.fullmatch(r'B(\d)|지하(\d)층', m['name'])
        if q: k = int(q.group(1) or q.group(2)) - m['f']; v[k] = v.get(k, 0) + len(m.get('o', [1]))
    if v: k = max(v, key=v.get); n = [f'지하 {k + i}층' if k + i > 0 else f'지상 {1 - k - i}층' for i in range(len(lv))]
    return n


def aisle(C, yaw):
    """통로를 따라간 부분만: 후진 구간을 빼고, 양 끝은 가던 방향으로 14m 늘인다(지나가지 않은 앞쪽 줄도 방향을 알 수 있게)"""
    d = np.gradient(C[:, :2], axis=0); f = d[:, 0] * np.cos(yaw) + d[:, 1] * np.sin(yaw); L = np.hypot(*d.T); s = np.cumsum(L); back = np.where(f < -.5 * np.maximum(L, 1e-9))[0]; back = back[L[back] > .03]
    n = len(C)
    if len(back):      # 후진을 시작하기 전, 가장 멀리 간 곳까지
        a = int(back[0]); n = a + 1 if s[a] > 6 else n
    P = C[:n]
    if n < 6: return C , None
    def end(i, sg):
        j = i
        while 0 <= j - sg < n and np.hypot(*(P[j, :2] - P[i, :2])) < 5: j -= sg
        v = P[i, :2] - P[j, :2]; l = np.hypot(*v); return v / l if l > 1.5 else None
    A, B = end(0, -1), end(n - 1, 1); pre = [np.array([*(P[0, :2] + A * k), P[0, 2]]) for k in np.arange(14, 0, -1)] if A is not None else []; post = [np.array([*(P[-1, :2] + B * k), P[-1, 2]]) for k in np.arange(1, 15)] if B is not None else []
    return np.vstack([*pre, P, *post]) if pre or post else P, None


def spot_aisle(C, yaw, zg, score):
    """통로를 달린 장면 없이 주차 동작만 있는 영상: 지나온 길은 통로가 아니라 칸을 드나든 길이다. 선 방향에 직각인 통로가 바로 앞(카메라에서 5m)에 있다고 보고, 앞줄 차들과 가장 잘 맞는 각도로 돌린다. 앞으로 9m 넘게 달렸으면 None"""
    d = np.diff(C[:, :2], axis=0); f = d[:, 0] * np.cos(yaw[:-1]) + d[:, 1] * np.sin(yaw[:-1])
    if f[f > 0].sum() > 9: return None
    c, w = C[-1, :2], float(yaw[-1]); u = np.arange(-26, 26.1, 1.0)
    def way(a, k=5.0): q = c + k * np.array([math.cos(w), math.sin(w)]); return np.stack([q[0] + u * math.cos(w + a - math.pi / 2), q[1] + u * math.sin(w + a - math.pi / 2), np.full(len(u), zg[-1] + 1.35)], 1)
    a = min((x for x in np.radians(np.arange(-24, 25, 6))), key=lambda x: score(way(x)) + .12 * abs(x)); a = min((a + x for x in np.radians([-3, 0, 3])), key=lambda x: score(way(x)) + .12 * abs(x)); return way(a)


def split(tr, F, depth=0, going=None):
    """한 줄로 이었는데 한 자리로 설명되지 않으면(옆 차로 옮겨 이은 것) 두 토막으로 나눠 다시 맞춘다"""
    a = F(tr); tr['alt'] = a; n = len(tr['o'])
    if a and depth == 0 and going and min(a['par'][0], a['perp'][0]) >= .3 and going(tr): return [tr]
    if not a or min(a['par'][0], a['perp'][0]) < .36 or n < 6 or depth > 2: return [tr]
    best = None
    for k in sorted({n // 3, n // 2, 2 * n // 3}):
        if k < 3 or n - k < 3: continue
        P = [{**tr, 'o': o, 'n': len(o), 'b': o[-1][1]['b']} for o in (tr['o'][:k], tr['o'][k:])]; c = [min(f['par'][0], f['perp'][0]) if (f := F(p)) else 1 for p in P]; v = min(c)
        if v < .3 and (best is None or v < best[0]): best = (v, P)
    return [q for p in best[1] for q in split(p, F, depth + 1)] if best else [tr]


def seen_at(f, dets, dp, S, near=9.5):
    """그 칸에 차가 있다면 보일 자리에, 가까이서(9.5m 안) 실제로 차가 보인 장면들 → [(장면, 윤곽, 겹침)]"""
    W, H = S.size; k = S.W0 / W; K = S.corners(f['x'], f['y'], f['yaw'], S.SIZE['car']) + [0, 0, f['z']]; out = []
    for n, (_, ds) in enumerate(dets):
        if dp[n] is None or not 2.5 < math.hypot(dp[n][1][0] - f['x'], dp[n][1][1] - f['y']) < near or not -.6 < dp[n][1][2] - f['z'] < 3.3: continue
        p, ok = S.project(dp[n][2], dp[n][0], dp[n][1], K)
        if ok.sum() < 8: continue
        b = np.array([*(p.min(0) / k).clip(0, [W, H]), *(p.max(0) / k).clip(0, [W, H])])
        if b[2] - b[0] < 30 or b[3] - b[1] < 20: continue
        q = max(((iou(b, d['b']), i) for i, d in enumerate(ds) if d['c'] in VEH), default=(0, 0))
        if q[0] >= .55: out.append((n, ds[q[1]], q[0]))
    return out


def prune(kept, trs, dets, dp, S, dbg=False):
    """자리마다 화면에서 확인: 놓인 차들을 모두 화면에 겹쳐 보고, 가까이서 볼 기회가 있었는데 제 몫의 차가 거의 안 보인 것은 지운다"""
    W, H = S.size; k = S.W0 / W; win = [0.0] * len(kept); ch = [0] * len(kept); Ks = [S.corners(f['x'], f['y'], f['yaw'], f['sz']) + [0, 0, f['z']] for f in (x['fit'] for x in kept)]
    for n, (_, ds) in enumerate(dets):
        if dp[n] is None: continue
        R, C, cam = dp[n]; B = []
        for j, x in enumerate(kept):
            f = x['fit']; D = math.hypot(C[0] - f['x'], C[1] - f['y'])
            if not 3 < D < 15 or not -.6 < C[2] - f['z'] < 3.3: continue      # 다른 층은 보이지 않는다
            p, ok = S.project(cam, R, C, Ks[j])
            if ok.sum() < 8: continue
            b = np.array([*(p.min(0) / k).clip(0, [W, H]), *(p.max(0) / k).clip(0, [W, H])])
            if b[2] - b[0] > 30 and b[3] - b[1] > 20: B.append((D, j, b))
        B.sort(key=lambda e: e[0]); V = [d['b'] for d in ds if d['c'] in VEH]; M = sorted(((iou(b, v), j, i) for _, j, b in B for i, v in enumerate(V)), reverse=True); uj, ui = {}, set()
        for q, j, i in M:
            if q < .3: break
            if j in uj or i in ui: continue
            uj[j] = q; ui.add(i)
        for e, (D, j, b) in enumerate(B):
            free = np.ones(24, bool); u = np.linspace(b[0], b[2], 24)      # 앞에 선 차에 가려지지 않은 폭
            for _, _, a in B[:e]:
                if a[3] > b[3]: free &= ~((u >= a[0]) & (u <= a[2]))
            if free.mean() < .4 and j not in uj: continue
            ch[j] += 1; win[j] += j in uj
    for j in range(len(kept) - 1, -1, -1):
        x = kept[j]
        if dbg: print('확인', round(x['fit']['x'], 1), round(x['fit']['y'], 1), ch[j], round(win[j] / max(1, ch[j]), 2), x['fit']['n'])
        if ch[j] >= 4 and win[j] < (.55 if len(x['r']['fr']) <= 3 else .3) * ch[j] and x['fit']['n'] < 10: x['fit'] = None; x['drop'] = True; kept.pop(j)


def reclaim(slots, trs, kept, dets, dp, S):
    """줄 사이 빈칸 후보에 차가 또렷이 보였으면(옆 차에 묻혀 이어진 것) 빈칸이 아니라 차다"""
    add = []
    for f in slots:
        L = seen_at(f, dets, dp, S)
        if not L or max(q for _, _, q in L) < .7: continue
        ids = {id(d) for _, d, _ in L}
        for x in trs:
            o = [e for e in x['o'] if id(e[1]) not in ids]
            if o: x['o'] = o
        q = max(q for _, _, q in L); x = {'c': 'car', 'cs': {'car': 1}, 'b': L[-1][1]['b'], 'v': np.zeros(4), 'i': set(), 't': dets[L[-1][0]][0], 'n': len(L), 'o': [(n, d) for n, d, _ in L]}
        x['fit'] = {'x': f['x'], 'y': f['y'], 'z': f['z'], 'yaw': f['yaw'] % math.pi, 'sz': list(S.SIZE['car']), 'fit': float(q) * .8, 'n': len(L), 'k': 'perp', 'h': f['yaw'] - math.pi / 2}; add.append(x)
    trs += add; kept += add; return len(add)


def judge(x, m, dp, indoor, path):
    """시각별 자리 m이 정말 움직인 것인지: 거리 어림이 흔들려 생긴 움직임은 내가 간 거리에 비례한다"""
    p = np.array([q[:5] for q in m['p']]); go = float(np.hypot(*(p[-1, 1:3] - p[0, 1:3]))); T = p[-1, 0] - p[0, 0]; step = np.hypot(*np.diff(p[:, 1:3], axis=0).T).sum(); my = np.array([dp[n][1][:2] for n, _ in x['o'] if dp[n] is not None]); mine = float(np.hypot(*(my[-1] - my[0]))); r = x.get('r')
    if not m['mv']: return not indoor and mine < 3      # 나도 서 있을 때 앞에 선 차
    if go < .55 * mine or (r and r['c'] < .3 and mine > 3): return False
    if not indoor: return mine <= 3 or go >= .75 * step
    lat = np.median([np.hypot(*(path[:, :2] - q).T).min() for q in p[:, 1:3]])      # 통로 위를 지나야 움직이는 차. 주차 줄에서 나와 나란히 가는 것은 옆 차로 옮겨 이은 것
    return bool(lat <= 3.2 and T >= 1.6 and len(p) >= 6 and go >= 4 and go >= .75 * step and go / T >= 1.2)


def moving(trs, dets, dp, S, zgat, yawat, indoor, path):
    """제자리에 선 차로 풀리지 않은 것만 본다. 분명히 움직인 것만 움직이는 차고, 애매하면 자리를 그리지 않는다(영상의 윤곽만)"""
    L = [x for x in trs if not x.get('fit') and not x.get('same')]; mv = tele.movers(L, dets, dp, S.size, S.W0, S.SIZE, zgat, yawat); return {id(x): mv[id(x)] for x in L if id(x) in mv and judge(x, mv[id(x)], dp, indoor, path)}


def goer(dets, dp, S, zgat, yawat, indoor, path):
    def f(x): m = tele.movers([{**x, 'fit': None}], dets, dp, S.size, S.W0, S.SIZE, zgat, yawat); m = next(iter(m.values()), None); return bool(m and m['mv'] and judge({**x, 'r': None}, m, dp, indoor, path))
    return f
