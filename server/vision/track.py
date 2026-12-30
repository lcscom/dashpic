"""복원한 길을 속도계·GPS에 묶는다. 화면만으로 이은 길은 어둡거나 가려지면 한 조각이 수십 배로 커지거나 엉뚱한 쪽으로 이어지므로,
 1) 속도계와 맞지 않는 걸음에서 조각을 끊고  2) 조각 안의 크기 흐름을 속도계로 펴고  3) 조각마다 GPS 위에 올리고  4) 복원하지 못한 때는 GPS·속도로 채운다"""
import math
import numpy as np

KY = 110574


def wrap(a): return (np.asarray(a) + math.pi) % (2 * math.pi) - math.pi


def smooth_t(t, v, w, x=None):
    """시각 간격이 고르지 않은 값을 앞뒤 w초 가우스로 부드럽게"""
    t, v = np.asarray(t, float), np.asarray(v, float); x = t if x is None else np.asarray(x, float); k = np.exp(-.5 * ((x[:, None] - t[None]) / w) ** 2) + 1e-12; return k @ v / (k.sum(1)[:, None] if v.ndim > 1 else k.sum(1))


# ============================== 기준 길: GPS + 속도계 ==============================
def despike(v, lim=18):
    """속도 한두 칸이 앞뒤와 동떨어지게 튄 것(글자를 잘못 읽음)을 앞뒤 값으로"""
    v = np.asarray(v, float).copy(); n = len(v); m = np.array([np.nanmedian(w) if np.isfinite(w := v[max(0, i - 4):i + 5]).sum() >= 4 else np.nan for i in range(n)]); bad = np.abs(v - m) > lim
    if bad.any() and (ok := np.isfinite(v) & ~bad).sum() >= 2: v[bad] = np.interp(np.where(bad)[0], np.where(ok)[0], v[ok])
    return v


def route(fix, T, kmh, lag=None, seen=()):
    """좌표와 속도로 T 시각마다의 길을 만든다(동쪽·북쪽 m). GPS가 몇 초 늦는지도 같이 찾는다. seen = 화면에서 본 방향 [(시각들, 방향들)]: GPS가 끊긴 굽은 길에서 쓴다 → {la, lo, T, P, h, lag, rms, span} 또는 None"""
    f = np.array(sorted({(round(a, 1), b, c) for a, b, c in fix}), float)
    if len(f) < 8: return None
    la, lo = np.median(f[:, 1]), np.median(f[:, 2]); kx = 111320 * math.cos(math.radians(la)); Z = np.stack([(f[:, 2] - lo) * kx, (f[:, 1] - la) * KY], 1); tz = f[:, 0]
    med = np.array([np.median(Z[np.abs(tz - x) < 3.5], 0) for x in tz]); ok = (np.hypot(*(Z - med).T) < 45) & (np.hypot(*Z.T) < 20000); tz, Z = tz[ok], Z[ok]      # 한 번 튄 좌표
    while len(tz) >= 8:      # 드문드문한 GPS에서 튄 점: 앞뒤 점까지 시속 200km 넘게 가야 하는 것부터 하나씩
        v_ = np.hypot(*np.diff(Z, axis=0).T) / np.maximum(1, np.diff(tz)); c = np.minimum(np.r_[v_[1], v_] if len(v_) > 1 else np.r_[v_, v_], np.r_[v_, v_[-2]]); i = int(np.argmax(c))
        if c[i] < 56:
            for i in (0, len(tz) - 1):      # 맨 끝 점은 이웃이 하나뿐
                if v_[0 if i == 0 else -1] > 56: tz, Z = np.delete(tz, i), np.delete(Z, i, 0); break
            else: break
            continue
        tz, Z = np.delete(tz, i), np.delete(Z, i, 0)
    if len(tz) < 8: return None
    n = len(T); dt = float(T[1] - T[0]); v = np.where(np.isnan(kmh), np.nan, np.asarray(kmh, float) / 3.6); vm = (v[1:] + v[:-1]) / 2
    def solve(s):
        x = tz - s; k = (x >= T[0] - .5) & (x <= T[-1] + .5)
        if k.sum() < 8: return None
        x, z = np.clip(x[k], T[0], T[-1]), Z[k]; P = np.stack([np.interp(T, x, q_) for q_ in smooth_t(x, z, 1.2).T], 1); w = np.ones(len(x)); nr = np.abs(x[None] - T[:, None]).min(1)
        i = np.clip(((x - T[0]) / dt).astype(int), 0, n - 2); u = (x - T[i]) / dt
        for sg_ in (2, 1.5, 1, .8, .8):      # 처음엔 느슨하게 GPS 모양을 따라가고 점점 속도계에 맞춘다
            h = eyes(T, P, heading(T, P), nr, seen); A = np.zeros((n, n)); b = np.zeros((n, 2)); g = w / 9
            np.add.at(A, (i, i), g * (1 - u) ** 2); np.add.at(A, (i + 1, i + 1), g * u ** 2); np.add.at(A, (i, i + 1), g * u * (1 - u)); np.add.at(A, (i + 1, i), g * u * (1 - u)); np.add.at(b, i, (g * (1 - u))[:, None] * z); np.add.at(b, i + 1, (g * u)[:, None] * z)
            j = np.arange(n - 1); hm = h[:-1] + wrap(h[1:] - h[:-1]) / 2; d = np.stack([np.cos(hm), np.sin(hm)], 1); step = np.hypot(*np.diff(P, axis=0).T) if np.isnan(vm).any() else 0; m = np.where(np.isnan(vm), step, np.nan_to_num(vm) * dt); q = np.where(np.isnan(vm), 1 / 1.5 ** 2, 1 / sg_ ** 2)
            A[j, j] += q; A[j + 1, j + 1] += q; A[j, j + 1] -= q; A[j + 1, j] -= q; r = (q * m)[:, None] * d; b[j] -= r; b[j + 1] += r
            P = np.linalg.solve(A + np.eye(n) * 1e-9, b); e = np.hypot(*(P[i] * (1 - u)[:, None] + P[i + 1] * u[:, None] - z).T); w = 1 / (1 + (e / max(3, 1.5 * np.median(e))) ** 2)
        return float(np.sqrt(np.average(e ** 2, weights=w))), P, h, s
    best = None
    for s in ([lag] if lag is not None else [0, .5, 1, 1.5, 2, 2.5, 3]):
        q = solve(s)
        if q and (best is None or q[0] < best[0] * .97): best = q
    if not best: return None
    rms, P, h, s = best; nr = np.abs((tz - s)[None] - np.asarray(T)[:, None]).min(1); return {'la': float(la), 'lo': float(lo), 'kx': kx, 'T': np.asarray(T, float), 'P': P, 'h': np.unwrap(eyes(T, P, heading(T, P), nr, seen)), 'lag': s, 'rms': rms, 'span': float(np.hypot(*np.ptp(P, 0))), 'near': nr}


def eyes(T, P, h, near, seen):
    """화면에서 본 방향의 '흐름'을 GPS 방향에 맞춰 얹는다. GPS와 겹치는 때 서로 맞지 않는 조각은 쓰지 않는다"""
    v = np.hypot(*np.gradient(P, axis=0).T); out = h.copy()
    for t, y in seen:
        k = (T >= t[0]) & (T <= t[-1])
        if k.sum() < 4: continue
        q = np.interp(T[k], t, np.unwrap(y)); g = k & (near < 2) & (v > .8); d = wrap(h[g] - np.interp(T[g], t, np.unwrap(y)))
        if len(d) < 4: continue
        o = math.atan2(np.sin(d).mean(), np.cos(d).mean())
        if np.median(np.abs(wrap(d - o))) > .16: continue
        d = d[np.abs(wrap(d - o)) < .5]; o = o + float(wrap(d - o).mean()) if len(d) else o; out[k] = q + o
    return out


def heading(T, P):
    """길의 방향. 서 있는 동안은 앞뒤에서 움직이던 방향을 잇는다"""
    n = len(T); L = np.concatenate([[0], np.cumsum(np.hypot(*np.diff(P, axis=0).T))]); k = np.arange(n); a = np.searchsorted(L, L - 4, 'left'); b = np.minimum(n - 1, np.searchsorted(L, L + 4, 'right')); d = P[b] - P[np.maximum(0, a)]; ok = np.hypot(*d.T) > 3
    if not ok.any(): return np.zeros(n)
    h = np.unwrap(np.arctan2(d[ok, 1], d[ok, 0])); return np.interp(k, k[ok], h)


# ============================== 조각 다듬기 ==============================
def part(m, idx):
    """조각에서 고른 장면만 남긴다. 3D 점은 그 장면들에서 처음 보인 것만"""
    o = dict(m); idx = np.asarray(idx)
    for k in ('k', 't', 'C', 'R'): o[k] = m[k][idx].copy()
    obs = [m['obs'][i] for i in idx]; ids = np.unique(np.concatenate([x[:, 2] for x in obs])).astype(int) if obs else np.zeros(0, int); nw = np.full(len(m['X']), -1); nw[ids] = np.arange(len(ids)); o['X'], o['rgb'], o['first'] = m['X'][ids].copy(), m['rgb'][ids], m['first'][ids].copy(); o['obs'] = []
    for x in obs: y = x.copy(); y[:, 2] = nw[x[:, 2].astype(int)] if len(x) else y[:, 2]; o['obs'].append(y)
    if len(ids): f = np.full(len(ids), 1e9); [np.minimum.at(f, y[:, 2].astype(int), t) for y, t in zip(o['obs'], o['t']) if len(y)]; o['first'] = f
    return o


def cut(m, went):
    """걸음이 속도계와 크게 어긋나는 곳(또는 차가 낼 수 없는 속도)에서 끊는다 → 조각들(짧은 토막은 버림), 끊은 곳 수"""
    t, C = m['t'], m['C']; bad = []
    for i in range(len(t) - 1):
        dt = t[i + 1] - t[i]; d = float(np.hypot(*(C[i + 1] - C[i])[:2])); up = abs(float(C[i + 1][2] - C[i][2])); w = went(t[i], t[i + 1]); w = abs(w) if w is not None else None
        bad.append(bool(d > 50 * dt + 2 or up > .35 * d + 1.2 or (w is not None and d > 2.2 * w + 1.5 + 1.2 * dt)))
    if not any(bad): return [m], 0
    b = [0, *(i + 1 for i, x in enumerate(bad) if x), len(t)]; return [part(m, range(a, e)) for a, e in zip(b[:-1], b[1:]) if e - a >= 6], int(sum(bad))


def rescale(m, went, w=4.0):
    """조각 안에서 크기가 흘러간 것(앞은 맞고 뒤는 두 배 같은)을 속도계로 편다. 가까운 것들도 같은 비율로 → 가장 많이 고친 비율"""
    t, C = m['t'], m['C']
    if len(t) < 6: return 1.0
    d = np.hypot(*np.diff(C[:, :2], axis=0).T); q = [went(a, b) for a, b in zip(t[:-1], t[1:])]; ok = np.array([x is not None for x in q]); q = np.array([abs(x or 0) for x in q]); mid = (t[1:] + t[:-1]) / 2; r = []
    for x in t:
        k = ok & (np.abs(mid - x) <= w); a, b = d[k].sum(), q[k].sum(); r.append(np.clip(b / a, .3, 3) if a > .6 and b > 6 else np.nan)
    r = np.array(r); k = ~np.isnan(r)
    if k.sum() < 4: return 1.0
    lr = smooth_t(t[k], np.log(r[k]), 2.5, t); r = np.exp(lr)
    if np.abs(lr).max() < .07: return 1.0
    h = float(np.median(C[:, 2])) if not m.get('camH0') else m['camH0']; N = np.zeros_like(C); N[0] = C[0]; N[0, 2] = C[0, 2] * r[0]
    s = (r[1:] + r[:-1]) / 2; N[1:, :2] = C[0, :2] + np.cumsum((C[1:] - C[:-1])[:, :2] * s[:, None], 0); N[1:, 2] = C[0, 2] * r[0] + np.cumsum((C[1:] - C[:-1])[:, 2] * s)
    j = np.clip(np.searchsorted(t, m['first'] - .01), 0, len(t) - 1); m['X'] = N[j] + (m['X'] - C[j]) * r[j, None]; m['C'] = N; return float(np.exp(np.abs(lr).max()))


def turn(m, a, o, at=None):
    """조각을 z축으로 a만큼 돌리고 o만큼 옮긴다"""
    c, s = math.cos(a), math.sin(a); Q = np.array([[c, -s, 0], [s, c, 0], [0, 0, 1.]]); o = np.array([o[0], o[1], 0.0]); m['C'] = m['C'] @ Q.T + o; m['X'] = m['X'] @ Q.T + o; m['R'] = m['R'] @ Q.T


def lay(m, G):
    """조각 하나를 기준 길 위에: 방향 하나·자리 하나. → 남은 오차(m). 기준 길이 짧거나 GPS가 없던 때면 None"""
    t = m['t']; k = np.interp(t, G['T'], G['near']) < 4
    if k.sum() < 5: return None
    B = np.stack([np.interp(t, G['T'], G['P'][:, i]) for i in (0, 1)], 1); A = m['C'][:, :2]; a, b = A[k], B[k]; sp = float(np.hypot(*np.ptp(b, 0)))
    if sp > 12:
        ma, mb = a.mean(0), b.mean(0); x, y = a - ma, b - mb; g = math.atan2((x[:, 0] * y[:, 1] - x[:, 1] * y[:, 0]).sum(), (x * y).sum())
    else: g = None
    f = m['R'][:, 2]; hv = np.arctan2(f[:, 1], f[:, 0]); hg = np.interp(t, G['T'], G['h']); dh = wrap(hg - hv)[k]; g2 = math.atan2(np.sin(dh).mean(), np.cos(dh).mean())
    if g is None or sp < 25: g = g2 if g is None or abs(wrap(g - g2)) > .5 else g      # 거의 서 있던 조각은 차가 보던 방향으로
    c, s = math.cos(g), math.sin(g); Q = np.array([[c, -s], [s, c]]); o = np.median(b - a @ Q.T, 0) if sp > 12 else b.mean(0) - a.mean(0) @ Q.T; turn(m, g, o); return float(np.sqrt((np.hypot(*(m['C'][:, :2][k] - b).T) ** 2).mean()))


def fits(m, G):
    """GPS 위에 올리고 휘어도 여전히 길에서 벗어나 있거나 걸음이 속도와 다르면 그 조각은 틀린 복원이다"""
    t = m['t']; k = np.interp(t, G['T'], G['near']) < 4; B = np.stack([np.interp(t, G['T'], G['P'][:, i]) for i in (0, 1)], 1); e = np.hypot(*(m['C'][:, :2] - B).T)[k]; a, b = (float(np.hypot(*np.diff(q, axis=0).T).sum()) for q in (m['C'][:, :2], B))
    return bool(np.median(e) < max(6, 2.5 * G['rms']) and np.percentile(e, 90) < max(11, 4 * G['rms']) and abs(a - b) < .45 * b + 8)


def bend(m, G, w=9.0, free=2.5):
    """긴 조각이 서서히 휘어 GPS에서 벗어난 만큼만 천천히 끌어온다(GPS가 튀는 정도 = free m 안쪽은 그대로)"""
    t = m['t']; B = np.stack([np.interp(t, G['T'], G['P'][:, i]) for i in (0, 1)], 1); k = np.interp(t, G['T'], G['near']) < 4
    if k.sum() < 8: return 0.0
    e = smooth_t(t[k], (B - m['C'][:, :2])[k], w, t); n = np.hypot(*e.T)
    if n.max() < free: return 0.0
    e = smooth_t(t, e * np.clip((n - free * .6) / np.maximum(n, 1e-6), 0, 1)[:, None], 1.5); j = np.clip(np.searchsorted(t, m['first'] - .01), 0, len(t) - 1); m['C'][:, :2] += e; m['X'][:, :2] += e[j]; return float(n.max())


def ghost(M, G, frames, nk, cam, cam_h, end):
    """복원하지 못한 장면: 기준 길 위에 '평평한 길을 보고 있다'고 두고 자세를 채운다 → 조각들(추정 표시)"""
    have = {int(k): (m, i) for m in M for i, k in enumerate(m['k'])}; miss = [k for k in range(nk) if k not in have and G['T'][0] <= frames[k][0] <= end]
    if len(miss) < 1: return []
    Rs = [m['R'][i] for m, i in have.values()]; ys = [math.atan2(r[2][1], r[2][0]) for r in Rs]; flat = [r @ np.array([[math.cos(y), -math.sin(y), 0], [math.sin(y), math.cos(y), 0], [0, 0, 1.]]) for r, y in zip(Rs, ys)]      # 방향을 뺀 기울기
    if flat: U, _, V = np.linalg.svd(np.mean(flat, 0)); tilt = U @ V
    else: tilt = np.array([[0, -1., 0], [0, 0, -1.], [1., 0, 0]])
    H = sorted((float(m['t'][i]), float(m['C'][i][2])) for m, i in have.values()); hz = lambda x: float(np.interp(x, [a for a, _ in H], [b for _, b in H])) if H else cam_h; out = []; run = []
    # 바로 앞뒤에 복원된 자리가 있으면 그 어긋남을 이어받아 매끄럽게
    ht = np.array([a for a, _ in H]); off = {float(m['t'][i]): m['C'][i][:2] - [np.interp(m['t'][i], G['T'], G['P'][:, a]) for a in (0, 1)] for m, i in have.values()}
    def shift(x):
        if not len(ht): return np.zeros(2)
        j = int(np.searchsorted(ht, x)); w = [(off[float(ht[q])], math.exp(-abs(ht[q] - x) / 4)) for q in (j - 1, j) if 0 <= q < len(ht)]; z = [abs(ht[q] - x) + .05 for q in (j - 1, j) if 0 <= q < len(ht)]; u = [1 / a for a in z]; return sum(a * b * c for (a, b), c in zip(w, u)) / sum(u)
    for k in miss:
        if run and (k - run[-1] > 1): out.append(run); run = []
        run.append(k)
    out.append(run); res = []
    for r in out:
        t = np.array([frames[k][0] for k in r]); C = np.array([[*(np.array([np.interp(x, G['T'], G['P'][:, a]) for a in (0, 1)]) + shift(x)), hz(x)] for x in t]); h = np.interp(t, G['T'], G['h'])
        R = np.array([tilt @ np.array([[math.cos(y), math.sin(y), 0], [-math.sin(y), math.cos(y), 0], [0, 0, 1.]]) for y in h]); res.append({'k': np.array(r), 't': t, 'C': C, 'R': R, 'X': np.zeros((0, 3)), 'rgb': np.zeros((0, 3), np.uint8), 'first': np.zeros(0), 'obs': [np.zeros((0, 3))] * len(r), 'src': 'speed', 'cam': cam, 'est': True, 'camH': None, 's': (None, None), 'gq': 0.0, 'ghost': True})
    return res


# ============================== 한 번에 ==============================
def tidy(M, went):
    """끊고 편다(이어 붙이기 전)"""
    out, n = [], 0
    for m in M:
        if m is None: continue
        p, c = cut(m, went); n += c; out += p
    return out, n, max([rescale(m, went) for m in out], default=1.0)


def anchor(M, L, frames, nk, cam, cam_h, dur):
    """조각들을 GPS 기준 길에 올리고 빈 곳을 채운다 → (조각들, {lat, lon, rot, rms, n} 또는 None, 정보)"""
    seen = [(m['t'], np.arctan2(m['R'][:, 2, 1], m['R'][:, 2, 0])) for m in M]; G = route(L['fix'], L['t'], L['kmh'], None, seen) if len(L['fix']) >= 8 else None
    if not G or G['span'] < 25 or G['rms'] > 14: return M, None, None
    e = [lay(m, G) for m in M]; had = [m for m, x in zip(M, e) if x is not None]
    if M and not had: return M, None, None
    drift = max([bend(m, G) for m in had], default=0.0); base = [m for m in had if fits(m, G)]; last = max((float(G['T'][i]) for i in np.where(G['near'] < 4)[0]), default=0.0)
    g = ghost(base, G, frames, nk, cam, cam_h, last + 1.0); n = sum(len(x['k']) for x in g); rest = [m for m, x in zip(M, e) if x is None]
    A = sorted(base + g, key=lambda m: m['t'][0]); o = A[0]['C'][0][:2].copy()
    for m in A: m['C'][:, :2] -= o; m['X'][:, :2] -= o
    return (A, rest), {'lat': round(G['la'] + o[1] / KY, 7), 'lon': round(G['lo'] + o[0] / G['kx'], 7), 'rot': 0.0, 'rms': round(max([x for x in e if x is not None] or [G['rms']]), 1), 'n': len(L['fix'])}, {'lag': G['lag'], 'drift': round(drift, 1), 'fill': n, 'drop': len(had) - len(base), 'gps': round(G['rms'], 1)}
