'use strict';
// 3D 지도 주행 시뮬레이션에 쓸 길: GPS 점 + 속도(테슬라 초 단위 → GPS 속도)를 0.5초 간격의 매끄러운 길로.
//   이웃한 두 시각의 거리 = 속도 × 시간, GPS 점은 몇 m 틀릴 수 있음 → 한 번에 푸는 세 줄 행렬(길이에 비례한 시간). GPS가 끊긴 굴 안은 속도로 잇는다.
const KY = 110574, rad = Math.PI / 180, wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));

/** gps: [[ts, lat, lon, kmh, 0대시캠|1폰]], sec: [{ts, v(km/h), kw, p, g}] → {t0, step, lat, lon, p: [[x, y, yaw, km/h]…]} */
function path(gps, sec = [], step = 0.5) {
  gps = gps.filter((g) => g[1] && g[2]); if (gps.length < 8) return null; const lat = gps[0][1], lon = gps[0][2], kx = 111320 * Math.cos(lat * rad), t0 = gps[0][0], n = Math.min(40000, Math.round((gps[gps.length - 1][0] - t0) / step) + 1); if (n < 8) return null;
  let G = gps.map((g) => ({ t: g[0], x: (g[2] - lon) * kx, y: (g[1] - lat) * KY, v: g[3], w: g[4] === 2 ? 1 / 16 : g[4] ? 1 / 36 : 1 / 9 }));
  G = G.filter((g, i) => { const l = G.slice(Math.max(0, i - 3), i + 4), m = (k) => l.map((q) => q[k]).sort((a, b) => a - b)[l.length >> 1]; return l.length < 5 || Math.hypot(g.x - m('x'), g.y - m('y')) < 60 + 35 * 3; });      // 한 번 튄 점
  // 속도: 테슬라가 있으면 그것, 없으면 GPS 속도, 그것도 없으면 점 사이 거리
  const V = new Float64Array(n).fill(NaN), known = new Uint8Array(n), lay = (S, gap) => { for (let i = 0; i + 1 < S.length; i++) { const [a, u] = S[i], [b, w] = S[i + 1]; if (b - a > gap || b <= a) continue; for (let k = Math.max(0, Math.ceil((a - t0) / step)); k < n && k * step + t0 <= b; k++) if (Number.isNaN(V[k])) { V[k] = (u + (w - u) * (k * step + t0 - a) / (b - a)) / 3.6; known[k] = 1; } } };
  lay(sec.filter((s) => s.v != null).map((s) => [s.ts, s.v]), 12); lay(G.filter((g) => g.v != null).map((g) => [g.t, g.v]), 12);
  for (let i = 0; i + 1 < G.length; i++) { const a = G[i], b = G[i + 1], v = Math.min(50, Math.hypot(b.x - a.x, b.y - a.y) / Math.max(1, b.t - a.t)); for (let k = Math.max(0, Math.ceil((a.t - t0) / step)); k < n && k * step + t0 <= b.t; k++) if (Number.isNaN(V[k])) V[k] = v; } for (let k = 0; k < n; k++) if (Number.isNaN(V[k])) V[k] = k ? V[k - 1] : 0;
  let X = new Float64Array(n), Y = new Float64Array(n); { let j = 0; for (let k = 0; k < n; k++) { const t = t0 + k * step; while (j + 2 < G.length && G[j + 1].t <= t) j++; const a = G[j], b = G[j + 1], u = Math.max(0, Math.min(1, (t - a.t) / Math.max(.01, b.t - a.t))); X[k] = a.x + (b.x - a.x) * u; Y[k] = a.y + (b.y - a.y) * u; } }
  const heading = () => {      // 앞뒤 5m 로 본 방향. 서 있는 동안은 앞뒤에서 움직이던 방향을 잇는다
    const L = new Float64Array(n); for (let k = 1; k < n; k++) L[k] = L[k - 1] + Math.hypot(X[k] - X[k - 1], Y[k] - Y[k - 1]); const H = new Float64Array(n).fill(NaN); let a = 0, b = 0; for (let k = 0; k < n; k++) { while (L[a] < L[k] - 5) a++; while (b < n - 1 && L[b] < L[k] + 5) b++; const i = Math.max(0, a - 1), dx = X[b] - X[i], dy = Y[b] - Y[i]; if (Math.hypot(dx, dy) > 4) H[k] = Math.atan2(dy, dx); }
    let last = -1; for (let k = 0; k < n; k++) if (!Number.isNaN(H[k])) { if (last < 0) H.fill(H[k], 0, k); else for (let q = last + 1; q < k; q++) H[q] = H[last] + wrap(H[k] - H[last]) * (q - last) / (k - last); last = k; } if (last < 0) H.fill(0); else H.fill(H[last], last); return H;
  };
  let H = heading(); const W = G.map((g) => g.w);
  for (let it = 0; it < 6; it++) {
    const A = new Float64Array(n).fill(1e-9), C = new Float64Array(n), bx = new Float64Array(n), by = new Float64Array(n);
    G.forEach((g, i) => { const q = (g.t - t0) / step, k = Math.max(0, Math.min(n - 2, Math.floor(q))), u = Math.max(0, Math.min(1, q - k)), w = W[i], c = 1 - u; A[k] += w * c * c; A[k + 1] += w * u * u; C[k] += w * c * u; bx[k] += w * c * g.x; bx[k + 1] += w * u * g.x; by[k] += w * c * g.y; by[k + 1] += w * u * g.y; });
    for (let k = 0; k + 1 < n; k++) { const m = (V[k] + V[k + 1]) / 2 * step, h = H[k] + wrap(H[k + 1] - H[k]) / 2, w = known[k] ? 1 / (.25 + .04 * m) ** 2 : 1 / (.8 + .15 * m) ** 2, dx = m * Math.cos(h), dy = m * Math.sin(h); A[k] += w; A[k + 1] += w; C[k] -= w; bx[k] -= w * dx; bx[k + 1] += w * dx; by[k] -= w * dy; by[k + 1] += w * dy; }
    for (let k = 1; k < n; k++) { const f = C[k - 1] / A[k - 1]; A[k] -= f * C[k - 1]; bx[k] -= f * bx[k - 1]; by[k] -= f * by[k - 1]; } X[n - 1] = bx[n - 1] / A[n - 1]; Y[n - 1] = by[n - 1] / A[n - 1]; for (let k = n - 2; k >= 0; k--) { X[k] = (bx[k] - C[k] * X[k + 1]) / A[k]; Y[k] = (by[k] - C[k] * Y[k + 1]) / A[k]; }
    G.forEach((g, i) => { const k = Math.max(0, Math.min(n - 1, Math.round((g.t - t0) / step))), e = Math.hypot(X[k] - g.x, Y[k] - g.y); W[i] = g.w / (1 + (e / 8) ** 2); }); H = heading();
  }
  const R = (v, d) => Math.round(v * d) / d, p = []; for (let k = 0; k < n; k++) p.push([R(X[k], 100), R(Y[k], 100), R(H[k], 1000), R(V[k] * 3.6, 10)]); return { t0, step, lat, lon, p };
}

/** 한 주행(또는 구간)의 3D 시뮬레이션 자료 */
function create({ db, track, tesla, scan, frames, now, fill = async (pts) => ({ pts, fills: [] }) }) {
  const near = (a, b, c, d) => a != null && c != null && Math.hypot((a - c) * KY, (b - d) * 111320 * Math.cos(a * rad)) < 400;
  /** 같은 길을 달린 다른 주행들(새 것부터 8개) */
  function same(id) {
    const t = db.prepare('SELECT * FROM trips WHERE id = ?').get(id); if (!t) return []; return db.prepare('SELECT * FROM trips WHERE id != ? AND end_ts IS NOT NULL AND dist_m BETWEEN ? AND ? ORDER BY start_ts DESC LIMIT 1500').all(id, t.dist_m * .85, t.dist_m * 1.15).filter((o) => near(o.start_lat, o.start_lon, t.start_lat, t.start_lon) && near(o.end_lat, o.end_lon, t.end_lat, t.end_lon)).slice(0, 8).map((o) => ({ id: o.id, ts: o.start_ts, min: Math.round((o.end_ts - o.start_ts) / 60), km: Math.round(o.dist_m / 100) / 10 }));
  }
  async function drive({ trip, from, to, admin, live }) {
    if (live) { const c = db.kv.get('car'); to = now() + 1; from = to - 900; if (c?.ts && c.ts < to - 600) { to = c.ts + 5; from = to - 900; } }
    if (trip) { const t = db.prepare('SELECT * FROM trips WHERE id = ?').get(trip); if (!t) return null; from = t.start_ts - 5; to = (t.end_ts || now()) + 5; } if (!(to > from)) return null; to = Math.min(to, from + 5 * 3600);
    const sec = admin ? tesla.secRange(from, to) : [], F0 = await fill(track(from, to, 20000), sec).catch(() => ({ pts: track(from, to, 20000), fills: [] })), P = path(F0.pts, sec); if (!P) return { error: '이 구간에는 위치 기록이 모자랍니다' };
    const thin = (l, n) => { const k = Math.max(1, Math.ceil(l.length / n)); return l.filter((_, i) => i % k === 0); }, col = (f) => thin(sec.map((s) => [s.ts, f(s)]).filter((x) => x[1] != null), 4000), soc = admin ? db.prepare('SELECT ts, soc FROM tesla_hist WHERE soc IS NOT NULL AND ts BETWEEN ? AND ? ORDER BY ts').all(from - 1800, to + 600).map((r) => [r.ts, r.soc]) : [];
    const F = frames.list(Math.floor(from), Math.ceil(to)); return { ...P, from, to, fills: F0.fills, src: sec.some((s) => s.v != null) ? 'tesla' : 'gps', alt: thin(db.prepare('SELECT ts, alt FROM gps WHERE fix = 1 AND alt IS NOT NULL AND ts BETWEEN ? AND ? ORDER BY ts').all(from, to).map((r) => [r.ts, Math.round(r.alt)]), 4000), kw: col((s) => s.kw), pedal: col((s) => s.p), brake: thin(sec.filter((s) => s.b != null).map((s) => [s.ts, s.b > 0 ? 1 : 0]).filter((x, i, l) => !i || x[1] !== l[i - 1][1]), 4000), turn: admin ? db.prepare("SELECT ts, v FROM tesla_sig WHERE k = 'stream.LightsTurnSignal' AND ts BETWEEN ? AND ? ORDER BY ts").all(from - 60, to).map((r) => [r.ts, /both|hazard/i.test(r.v) ? 3 : /left/i.test(r.v) ? 1 : /right/i.test(r.v) ? 2 : 0]) : [], soc: thin(soc, 1500), frames: Array.isArray(F) ? F : F?.frames || [], scans: scan().near(from, to).filter((s) => s.state === 4).map((s) => ({ id: s.id, a: s.a, b: s.b, title: s.title, side: s.side })) };
  }
  return { drive, same };
}
module.exports = { create, path };
