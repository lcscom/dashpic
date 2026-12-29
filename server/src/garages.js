'use strict';
// 주차장 지도: 같은 주차장을 복원할 때마다 기둥 번호·표시를 맞대어 한 지도로 쌓는다.
//   맞추기: 이름이 같은 표시 두 쌍의 거리가 같으면 그 자세로 옮겨 보고, 겹치는 표시가 가장 많은 자세를 고른다(번호가 되풀이되거나 잘못 읽은 것이 있어도 견딤)
const { haversine, now } = require('./util');
const NUM = /^(?!B\d$)(?!지하\d층$).+$/;

/** B(새 복원)의 표시를 A(지도)에 맞춤 → {th, x, y, n} 또는 null */
function align(A, B) {
  const P = []; A = A.filter((s) => NUM.test(s.name)); B = B.filter((s) => NUM.test(s.name)); for (const b of B) for (const a of A) if (a.name === b.name) P.push([a, b]); if (P.length < 2) return null;
  const at = (T, s) => { const c = Math.cos(T.th), k = Math.sin(T.th); return [T.x + s.x * c - s.y * k, T.y + s.x * k + s.y * c]; }, inl = (T, r) => { const o = [], ua = new Set(), ub = new Set(); for (const [a, b] of P) { const q = at(T, b), d = Math.hypot(q[0] - a.x, q[1] - a.y); if (d < r) o.push([d, a, b]); } return o.sort((x, y) => x[0] - y[0]).filter(([, a, b]) => !ua.has(a) && !ub.has(b) && ua.add(a) && ub.add(b)); };
  const solve = (l) => { let ax = 0, ay = 0, bx = 0, by = 0; for (const [, a, b] of l) { ax += a.x; ay += a.y; bx += b.x; by += b.y; } const n = l.length; ax /= n; ay /= n; bx /= n; by /= n; let s = 0, c = 0; for (const [, a, b] of l) { const u = b.x - bx, v = b.y - by, p = a.x - ax, q = a.y - ay; c += u * p + v * q; s += u * q - v * p; } const th = Math.atan2(s, c); return { th, x: ax - bx * Math.cos(th) + by * Math.sin(th), y: ay - bx * Math.sin(th) - by * Math.cos(th) }; };
  let best = null; for (let i = 0; i < P.length; i++) for (let j = i + 1; j < P.length; j++) {
    const [a, b] = P[i], [c, d] = P[j]; if (a === c || b === d) continue; const da = Math.hypot(a.x - c.x, a.y - c.y), db = Math.hypot(b.x - d.x, b.y - d.y); if (Math.min(da, db) < 4 || Math.abs(da - db) > 1 + 0.09 * da) continue;
    const l = inl(solve([[0, a, b], [0, c, d]]), 3), e = l.reduce((s, x) => s + x[0], 0); if (!best || l.length > best.l.length || (l.length === best.l.length && e < best.e)) best = { l, e };
  }
  if (!best || best.l.length < 2) return null; let T = solve(best.l); const l = inl(T, 2.6); if (l.length < 2) return null; T = solve(l); return { ...T, n: l.length, err: l.reduce((s, x) => s + x[0], 0) / l.length };
}

function create({ db, track, log }) {
  db.exec(`CREATE TABLE IF NOT EXISTS garages (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, lat REAL, lon REAL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS gscans (scan INTEGER PRIMARY KEY, gid INTEGER NOT NULL, ts INTEGER NOT NULL, th REAL, x REAL, y REAL, n INTEGER NOT NULL DEFAULT 0, label TEXT, data TEXT NOT NULL); CREATE INDEX IF NOT EXISTS gscans_g ON gscans(gid, ts);`);
  const rows = (gid) => db.prepare('SELECT * FROM gscans WHERE gid = ? ORDER BY ts DESC').all(gid).map((r) => ({ ...r, ...JSON.parse(r.data), data: undefined }));
  const tf = (r, x, y) => { const c = Math.cos(r.th), s = Math.sin(r.th); return [+(r.x + x * c - y * s).toFixed(2), +(r.y + x * s + y * c).toFixed(2)]; };
  /** 쌓인 표시: 같은 이름이 4m 안이면 평균. 한 번만 본 것도 넣되 횟수를 함께 준다 */
  function signs(l) { const o = []; for (const r of l) if (r.th != null) for (const s of r.signs) { const [x, y] = tf(r, s.x, s.y), h = o.find((q) => q.name === s.name && Math.hypot(q.x - x, q.y - y) < 4); if (h) { h.x = (h.x * h.n + x) / (h.n + 1); h.y = (h.y * h.n + y) / (h.n + 1); h.n++; } else o.push({ name: s.name, x, y, n: 1 }); } return o; }
  /** 마지막으로 잡힌 GPS(지하로 들어가기 직전) */
  function place(ts) { const g = db.prepare('SELECT lat, lon FROM gps WHERE fix = 1 AND ts BETWEEN ? AND ? ORDER BY ts DESC LIMIT 1').get(Math.round(ts) - 900, Math.round(ts) + 60); return g?.lat != null ? g : null; }
  function add(scan, d, label) {
    db.prepare('DELETE FROM gscans WHERE scan = ?').run(scan.id); if (!d.parked || !d.path.length) return null;
    const fe = (d.floors || []).length > 1 ? d.path[d.path.length - 1][8] : null, onF = (x) => fe == null || x === fe; d = { ...d, signs: d.signs.filter((s) => onF(s.f)), cars: d.cars.filter((c) => onF(c.f)), free: (d.free || []).filter((c) => onF(c.f)), path: d.path.filter((p) => onF(p[8])) };      // 여러 층을 지났으면 차를 댄 층만 쌓는다
    const S = d.signs.map((s) => ({ name: s.name, x: s.p[0], y: s.p[1] })), end = d.path[d.path.length - 1], pos = d.kind === 'upload' ? null : place(scan.b); if (S.filter((s) => NUM.test(s.name)).length < 2 && !pos) return null;
    const data = { signs: S, path: d.path.filter((_, i) => i % 3 === 0 || i === d.path.length - 1).map((p) => [p[1], p[2], p[4] < 0 ? 1 : 0]), spot: [end[1] - 1.1 * Math.cos(end[3]), end[2] - 1.1 * Math.sin(end[3]), end[3]], cars: d.cars.map((c) => [c.x, c.y, c.yaw, c.sz[0], c.sz[1]]), free: (d.free || []).map((f) => [f.x, f.y, f.yaw]) };
    let hit = null; for (const g of db.prepare('SELECT * FROM garages').all()) {
      const far = pos && g.lat != null ? haversine(pos, g) : null; if (far != null && far > 450) continue; const l = rows(g.id), T = align(signs(l), S), need = far != null && far < 250 ? 2 : 3;
      const ok = T && T.n >= need && T.err < 1.8, sc = ok ? 100 + T.n : far != null && far < 120 ? 1 : 0; if (sc && (!hit || sc > hit.sc)) hit = { sc, g, T: ok ? T : null, l };
    }
    let gid, T = hit?.T; if (hit) { gid = hit.g.id; if (!T && !hit.l.some((r) => r.th != null && r.signs.length)) T = { th: 0, x: 0, y: 0, n: 0 }; if (hit.g.lat == null && pos) db.prepare('UPDATE garages SET lat = ?, lon = ? WHERE id = ?').run(pos.lat, pos.lon, gid); }
    else { gid = Number(db.prepare('INSERT INTO garages(name, lat, lon, at) VALUES (NULL, ?, ?, ?)').run(pos?.lat ?? null, pos?.lon ?? null, now()).lastInsertRowid); T = { th: 0, x: 0, y: 0, n: 0 }; }
    // 위치만 같고 겹치는 표시가 없으면 방문 기록만 남긴다(지도에는 그리지 않음)
    db.prepare('INSERT INTO gscans(scan, gid, ts, th, x, y, n, label, data) VALUES (?,?,?,?,?,?,?,?,?)').run(scan.id, gid, Math.round(scan.b), T?.th ?? null, T?.x ?? null, T?.y ?? null, T?.n || 0, label || null, JSON.stringify(data)); log('주차장 지도', gid, T ? `표시 ${T.n}개 맞음` : '위치만 맞음'); return gid;
  }
  function view(gid) {
    const g = db.prepare('SELECT * FROM garages WHERE id = ?').get(+gid); if (!g) return null; const l = rows(g.id), on = l.filter((r) => r.th != null), spots = l.map((r) => { const s = r.th != null ? tf(r, r.spot[0], r.spot[1]) : null; return { scan: r.scan, ts: r.ts, label: r.label, ...(s ? { x: s[0], y: s[1], yaw: r.spot[2] + r.th } : {}) }; }), last = on[0];
    const P = spots.filter((s) => s.x != null), fav = P.map((s) => ({ s, n: P.filter((q) => Math.hypot(q.x - s.x, q.y - s.y) < 4).length })).sort((a, b) => b.n - a.n)[0];
    return { id: g.id, name: g.name, lat: g.lat, lon: g.lon, visits: l.length, signs: signs(l).map((s) => ({ ...s, x: +s.x.toFixed(2), y: +s.y.toFixed(2) })), paths: on.map((r) => ({ scan: r.scan, p: r.path.map(([x, y, b]) => [...tf(r, x, y), b]) })), cars: last ? last.cars.map((c) => [...tf(last, c[0], c[1]), +(c[2] + last.th).toFixed(3), c[3], c[4]]) : [], free: last ? last.free.map((c) => [...tf(last, c[0], c[1]), +(c[2] + last.th).toFixed(3)]) : [], spots, ...(fav && fav.n > 1 ? { fav: { x: fav.s.x, y: fav.s.y, n: fav.n, label: fav.s.label } } : {}) };
  }
  /** 이 주차가 지난번과 얼마나 떨어졌는지 */
  function compare(scan) { const r = db.prepare('SELECT * FROM gscans WHERE scan = ?').get(+scan); if (!r) return null; const v = view(r.gid), me = v.spots.find((s) => s.scan === r.scan), pv = v.spots.find((s) => s.ts < r.ts && s.x != null); return { id: r.gid, name: v.name, visits: v.visits, ...(me?.x != null && pv ? { prev: { ts: pv.ts, m: Math.round(Math.hypot(me.x - pv.x, me.y - pv.y)) } } : {}) }; }
  function remove(scan) { const r = db.prepare('SELECT gid FROM gscans WHERE scan = ?').get(+scan); if (!r) return; db.prepare('DELETE FROM gscans WHERE scan = ?').run(+scan); if (!db.prepare('SELECT 1 FROM gscans WHERE gid = ?').get(r.gid)) db.prepare('DELETE FROM garages WHERE id = ?').run(r.gid); }
  return { add, view, compare, remove, align,
    list: () => db.prepare('SELECT id FROM garages').all().map((g) => view(g.id)).map((v) => ({ id: v.id, name: v.name, visits: v.visits, signs: v.signs.length, last: v.spots[0], lat: v.lat, lon: v.lon })).sort((a, b) => (b.last?.ts || 0) - (a.last?.ts || 0)),
    rename(id, n) { db.prepare('UPDATE garages SET name = ? WHERE id = ?').run(String(n || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 40) || null, +id); } };
}
module.exports = { create, align };
