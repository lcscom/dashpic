'use strict';
// 달리는 중 도착 예상: 지금까지 달린 길을 지난 주행들과 맞춰, 같은 길로 가던 때의 도착지와 남은 시간을 본다.
//   같은 곳에서 떠나 같은 길을 따라온 주행만 쓰고, 갈 곳이 갈리면 말하지 않는다. 얼마나 맞는지는 지난 기록으로 스스로 시험한다(그 주행보다 앞선 기록만 써서).
const KY = 110574, rad = Math.PI / 180, STEP = 60, rest = () => new Promise((k) => setImmediate(k));
const dist = (a, b) => Math.hypot((a[1] - b[1]) * KY, (a[2] - b[2]) * 111320 * Math.cos(a[1] * rad));

/** GPS 점 [[ts, lat, lon]] → 60m 마다 [출발 뒤 초, lat, lon, 누적 m]. 서 있던 앞뒤 시간은 빠진다 */
function thin(P) {
  const G = P.filter((g) => g[1] && g[2]), out = []; let l = null, d = 0, t0 = 0;
  for (let i = 0; i < G.length; i++) { const g = G[i]; if (!l) { l = g; out.push([0, g[1], g[2], 0]); t0 = g[0]; continue; } const m = dist(l, g); if (m < STEP) { if (out.length === 1) t0 = g[0]; continue; } if (m > 70 * Math.max(1, g[0] - l[0]) + 60) continue; d += m; l = g; out.push([g[0] - t0, g[1], g[2], d]); }
  out.t0 = t0; return out;
}
/** 지금 길 C가 지난 길 K를 따라가고 있나 → K에서 지금 자리의 번호, 아니면 -1 */
function follow(C, K) {
  let j = 0, miss = 0; const hit = []; for (const c of C) { let b = 1e9, k = j; for (let q = j; q < Math.min(K.length, j + 45); q++) { const m = dist(c, K[q]); if (m < b) { b = m; k = q; } else if (m > b + 900) break; } const ok = b < 95; hit.push(ok); if (ok) j = k; else if (++miss > 6 + C.length * .15) return -1; }
  return hit[hit.length - 1] && hit.slice(-4).filter(Boolean).length >= Math.min(3, C.length) ? j : -1;      // 방금 갈라져 나갔으면 다른 길
}
const wq = (l, q) => { const s = [...l].sort((a, b) => a[0] - b[0]), T = s.reduce((a, x) => a + x[1], 0); let c = 0; for (const x of s) if ((c += x[1]) >= T * q - 1e-9) return x[0]; return null; };
const hourOf = (ts) => ((ts + 32400) % 86400) / 3600, wkend = (ts) => [0, 6].includes(new Date((ts + 32400) * 1000).getUTCDay());
/** 후보들 [{K, ts}] 로 어림. at: 지금 시각 */
function guess(C, L, at) {
  const A = []; for (const o of L) { const j = follow(C, o.K); if (j < 0) continue; const e = o.K[o.K.length - 1]; if (e[3] - o.K[j][3] < 250) continue; const dh = Math.abs(hourOf(at) - hourOf(o.ts)); A.push({ o, e, left: e[0] - o.K[j][0], m: e[3] - o.K[j][3], el: o.K[j][0], w: Math.exp(-Math.min(dh, 24 - dh) / 2.5) * (wkend(at) === wkend(o.ts) ? 1 : .45) * Math.exp(-(at - o.ts) / 86400 / 90) + .02 }); }
  if (A.length < 2) return null; const G = []; for (const a of A) { const g = G.find((q) => dist(q.e, a.e) < 350); if (g) { g.l.push(a); g.w += a.w; } else G.push({ e: a.e, l: [a], w: a.w }); }
  G.sort((a, b) => b.w - a.w); const T = A.reduce((s, a) => s + a.w, 0), g = G[0]; if (g.l.length < 2 || g.w / T < .6) return { split: G.slice(0, 2).map((q) => ({ lat: q.e[1], lon: q.e[2] })) };
  const f = (k) => g.l.map((a) => [a[k], a.w]), el = C[C.length - 1][0]; return { lat: g.e[1], lon: g.e[2], left: wq(f('left'), .5), lo: wq(f('left'), .2), hi: wq(f('left'), .8), m: wq(f('m'), .5), gap: el - wq(f('el'), .5), n: g.l.length, of: A.length };
}

function create({ db, track, now, name = () => null, log = () => {} }) {
  const mem = new Map(); let last = null, busy = null, testing = false;
  const load = (t) => { let K = mem.get(t.id); if (K && K.end === t.end_ts) return K; K = thin(track(t.start_ts - 5, t.end_ts + 5, 20000)); K.end = t.end_ts; mem.delete(t.id); mem.set(t.id, K); if (mem.size > 400) mem.delete(mem.keys().next().value); return K; };
  async function pool(t, n = 60) {      // 같은 곳에서 떠난 앞선 주행
    const dy = 400 / KY, dx = 400 / (111320 * Math.cos(t.start_lat * rad)), R = db.prepare('SELECT * FROM trips WHERE id != ? AND end_ts < ? AND dist_m > 800 AND start_lat BETWEEN ? AND ? AND start_lon BETWEEN ? AND ? ORDER BY start_ts DESC LIMIT ?').all(t.id, t.start_ts, t.start_lat - dy, t.start_lat + dy, t.start_lon - dx, t.start_lon + dx, n), out = [];
    for (const r of R) { const had = mem.has(r.id), K = load(r); if (K.length > 5) out.push({ K, ts: r.start_ts }); if (!had) await rest(); } return out;
  }
  /** 지난 주행으로 시험: 40% 쯤 갔을 때 무엇이라 말했을지 */
  async function test() {
    if (testing) return; testing = true; try {
      const R = db.prepare('SELECT * FROM trips WHERE dist_m > 2000 AND start_lat IS NOT NULL AND end_ts < ? ORDER BY start_ts DESC LIMIT 40').all(now() - 900); let n = 0, said = 0, hit = 0; const err = [];
      for (const t of R) { const K = load(t); await rest(); if (K.length < 12) continue; const D = K[K.length - 1][3], C = K.filter((k) => k[3] <= D * .4), g = guess(C, await pool(t, 40), K.t0 + C[C.length - 1][0]); n++; if (!g || g.split) continue; said++; const e = K[K.length - 1]; if (dist([0, g.lat, g.lon], e) < 400) { hit++; err.push(Math.abs(g.left - (e[0] - C[C.length - 1][0])) / 60); } }
      err.sort((a, b) => a - b); db.kv.set('arriveTest', { at: now(), n, said, hit, err: err.length ? Math.round(err[err.length >> 1] * 10) / 10 : null });
    } catch (e) { log('도착 예상 시험 실패', e.message); } finally { testing = false; }
  }
  async function make() {
    const s = db.kv.get('arriveTest'); if (!s || now() - s.at > 86400) test();
    const t = db.prepare('SELECT * FROM trips ORDER BY end_ts DESC LIMIT 1').get(); if (!t || now() - t.end_ts > 120 || t.start_lat == null) return { on: false };
    const C = thin(track(t.start_ts - 5, now() + 1, 20000)); if (C.length < 6) return { on: false }; const g = guess(C, await pool(t), now()), score = s?.said >= 5 && s.err != null ? { n: s.said, hit: s.hit, err: s.err } : null; if (!g) return { on: false };
    if (g.split) return { on: true, split: g.split.map((q) => name(q.lat, q.lon)).filter(Boolean) };
    const at = t.end_ts, r = (v) => Math.round(v / 60); return { on: true, trip: t.id, to: name(g.lat, g.lon), lat: g.lat, lon: g.lon, eta: at + g.left, lo: at + Math.min(g.lo, g.left - 30), hi: at + Math.max(g.hi, g.left + 30), min: Math.max(1, r(g.left)), km: Math.round(g.m / 100) / 10, gap: Math.abs(g.gap) < 90 ? 0 : r(g.gap), n: g.n, of: g.of, score };
  }
  /** 화면 여러 개가 물어도 10초에 한 번만 센다 */
  function view() { if (last && Date.now() - last.at < 10e3) return Promise.resolve(last.v); return busy ||= make().then((v) => { last = { at: Date.now(), v }; return v; }).finally(() => { busy = null; }); }
  /** 그 주행이 실제로 걸린 분(서 있던 앞뒤를 뺀 것) */
  function minutes(ts) { const t = db.prepare('SELECT * FROM trips WHERE start_ts = ?').get(ts); if (!t) return null; const K = load(t); return K.length > 5 ? K[K.length - 1][0] / 60 : null; }
  return { view, test, minutes };
}
module.exports = { create, thin, follow, guess };
