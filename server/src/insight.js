'use strict';
// 테슬라 기록 + 대시캠·폰 기록을 화면 곳곳에서 바로 쓰는 값으로: 오늘 요약, 주행별 전기·요금, 길마다 필요한 배터리, 주차 중 소모, 월별 비용, 경로에 입힐 값, 수집 상태.
//   테슬라가 없거나 기록이 모자라면 그 값만 비운다(지어내지 않는다). 계산은 tesla-an 하나로 하고 여기서는 모으기만 한다.
const D = 86400;
const med = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
const r1 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);

/** 배터리 몇 %를 썼나: 표시 거리로 센 것(소수점까지)이 있으면 그것, 없으면 % 차이 */
const pctOf = (x, full) => (x.used != null && x.used >= 0 && full ? x.used / full * 100 : x.soc0 != null && x.soc1 != null && x.soc0 >= x.soc1 ? x.soc0 - x.soc1 : null);

/** 그 길을 다녀온 기록 → 필요한 배터리. 기록이 2번 이상이면 실제 값, 아니면 평소 전비로 어림 */
function need(list, km, A) {
  const p = list.map((x) => pctOf(x, A.full)).filter((x) => x != null && x > 0);
  if (p.length >= 2) return { pct: r1(med(p)), max: r1(Math.max(...p)), n: p.length };
  return A.eff && A.full && km ? { pct: r1(km / (A.eff / 100) / A.full * 100), n: 0, est: true } : null;
}

/** 주차 중 소모: 주차를 시작한 뒤 처음 값과 마지막 값. 충전했거나 달렸으면 재지 않는다 */
function parked(S, from) {
  const l = S.filter((s) => s.ts >= from - 120 && s.soc != null); if (l.length < 2) return null;
  const a = l[0], b = l[l.length - 1], h = (b.ts - a.ts) / 3600;
  if (h < 0.5 || l.some((s) => s.charging === 'Charging' || (s.shift && s.shift !== 'P')) || (a.odoKm != null && b.odoKm != null && b.odoKm - a.odoKm > 0.3) || b.soc > a.soc) return null;
  return { from: a.ts, to: b.ts, hours: r1(h), soc0: a.soc, soc1: b.soc, km: a.rangeKm != null && b.rangeKm != null ? r1(Math.max(0, a.rangeKm - b.rangeKm)) : null, sentry: l.every((s) => s.sentry) ? true : l.every((s) => s.sentry === false) ? false : null };
}

/** 지금 살펴볼 것(근거가 있는 것만, 급한 순) */
function watch({ s, maint = [], need: nx, slow = [], age }) {
  const out = [], add = (level, text, go) => out.push({ level, text, go });
  if (s) {
    const still = !s.shift || s.shift === 'P';
    if (still && age < 6 * 3600 && s.open?.length) add('bad', `${s.open.join('·')} 열림`, 'tesla');
    if (still && age < 6 * 3600 && s.locked === false && s.user === false) add('bad', '차 문이 잠기지 않음', 'tesla');
    if (s.tireWarn?.length) add('bad', `타이어 공기압 경고: ${s.tireWarn.join('·')}`, 'ev');
    if (s.soc != null && s.charging !== 'Charging') { if (nx?.after != null && nx.after < 10) add('bad', `${nx.to}까지 다녀오기엔 배터리가 빠듯함(도착 때 ${nx.after}%)`, 'ev'); else if (s.soc <= 15) add('warn', `배터리 ${s.soc}%`, 'ev'); }
    if (s.swNext) add('info', '차 소프트웨어 업데이트가 있음', 'tesla');
  }
  for (const x of slow) add('warn', `${x.name} 타이어가 다른 바퀴보다 ${Math.abs(x.psi)}psi 더 빠짐`, 'ev');
  for (const x of maint) if (x.due) add('warn', `${x.name} 점검할 때가 지남`, 'book'); else if (x.soon) add('info', `${x.name} 점검이 곧 다가옴`, 'book');
  const o = { bad: 0, warn: 1, info: 2 }; return out.sort((a, b) => o[a.level] - o[b.level]).slice(0, 6);
}

/** 10분 칸(하루 144칸)에 기록이 있었는지 + 달린 시간 중 몇 %나 덮었는지 */
function coverage(a, trips, src, step = 600) {
  const n = Math.round(D / step), drv = new Set();
  for (const t of trips) for (let x = Math.max(a, t.start_ts); x < Math.min(a + D, t.end_ts); x += 60) drv.add(Math.floor((x - a) / 60));
  return src.map(({ id, name, spans }) => {
    const min = new Set(), cells = new Array(n).fill(0);
    for (const [x, y] of spans) for (let t = Math.floor((Math.max(a, x) - a) / 60); t <= Math.floor((Math.min(a + D - 1, y) - a) / 60); t++) min.add(t);
    for (const m of min) cells[Math.floor(m * 60 / step)] = 1;
    let hit = 0; for (const m of drv) if (min.has(m)) hit++;
    return { id, name, cells: cells.join(''), pct: drv.size ? Math.round(hit / drv.size * 100) : null };
  });
}

function create({ db, tesla, more2, journal, cfg, now, haversine, kstDay, dayRange }) {
  const cache = new Map();
  /** 같은 기록이면 다시 계산하지 않는다(가격을 바꾸면 새로). 달리는 동안 기록이 계속 늘어도 3분(긴 기간은 15분)에 한 번만 */
  function an(days) {
    const h = db.prepare('SELECT COUNT(*) n, MAX(ts) m FROM tesla_hist').get(), t = db.prepare('SELECT COUNT(*) n, MAX(end_ts) m FROM trips').get(), c = cfg();
    if (!h.n) return null;
    const k = [h.n, h.m, t.n, t.m, Math.floor(now() / 3600)].join('/'), pr = [c.priceFast, c.priceSlow, c.priceHome].join('/'), o = cache.get(days);
    if (o && o.pr === pr && (o.k === k || now() - o.at < (days > 90 ? 900 : 180))) return o.v;
    const v = tesla.analysis(days, now(), true); cache.set(days, { k, pr, at: now(), v }); return v.samples ? v : null;
  }
  const S = (from, to = now()) => db.prepare('SELECT j FROM tesla_hist WHERE ts BETWEEN ? AND ? AND j IS NOT NULL ORDER BY ts LIMIT 20000').all(from, to).map((r) => JSON.parse(r.j));
  const pick = (x, A) => ({ id: x.id, km: x.km, soc0: x.soc0 ?? null, soc1: x.soc1 ?? null, pct: r1(pctOf(x, A.full)), kwh: x.kwh ?? null, whkm: x.whkm ?? null, eff: x.eff ?? null, won: x.won ?? null, regen: x.regen ?? null, outC: x.outC ?? null, climb: x.climb || null, drv: x.drv ? { accel: x.drv.accel, brake: x.drv.brake, turn: x.drv.turn } : null, kwMax: x.kwMax ?? null });
  const depth = (ts) => { const d = Math.ceil((now() - ts) / D) + 1; return d <= 30 ? 30 : d <= 90 ? 90 : 730; };
  /** 하루 주행들에 붙일 값 */
  function trips(day) { const [a, b] = dayRange(day), A = an(depth(a)); return A ? A.trips.filter((x) => x.start >= a && x.start < b).map((x) => pick(x, A)) : []; }
  /** 한 주행: 그 값 + 같은 길 평소와 비교 */
  function trip(id) {
    const t = db.prepare('SELECT * FROM trips WHERE id = ?').get(id); if (!t) return null;
    const A = an(Math.max(90, depth(t.start_ts))), x = A?.trips.find((y) => y.id === t.id); if (!x) return { id: t.id, none: true };
    const near = (la, lo, la2, lo2) => la != null && la2 != null && haversine({ lat: la, lon: lo }, { lat: la2, lon: lo2 }) < 400;
    const same = db.prepare('SELECT id, start_lat, start_lon, end_lat, end_lon FROM trips WHERE id != ? AND start_ts >= ? AND dist_m BETWEEN ? AND ?').all(t.id, t.start_ts - 90 * D, t.dist_m * 0.7, t.dist_m * 1.3)
      .filter((o) => near(o.start_lat, o.start_lon, t.start_lat, t.start_lon) && near(o.end_lat, o.end_lon, t.end_lat, t.end_lon)).map((o) => A.trips.find((y) => y.id === o.id)).filter((y) => y?.eff);
    const m = tesla.tripMore(t); return { ...pick({ ...x, climb: m.climb, drv: m.drv }, A), usual: same.length >= 3 ? { n: same.length, eff: med(same.map((y) => y.eff)), outC: r1(med(same.map((y) => y.outC).filter((v) => v != null))) } : null };
  }
  /** 자주 다니는 길 + 필요한 배터리 */
  function routes(days = 90) {
    const A = an(days), s = tesla.view().sum, byTs = new Map((A?.trips || []).map((x) => [x.start, x])), name = (p) => p.name || null;
    return more2.routes(days).map((g) => { const n = A ? need(g.recent.map((x) => byTs.get(x.ts)).filter(Boolean), g.km, A) : null; return { from: g.from, to: g.to, toName: name(g.to), km: g.km, med: g.med, byHour: g.byHour, n: g.n, need: n, after: n && s?.soc != null ? Math.round(s.soc - n.pct) : null }; });
  }
  /** 다음에 갈 만한 길: 지금 차가 있는 곳에서 출발하는 길 중 앞으로 4시간 안에 가장 자주 떠난 것 */
  function next(R, pos) {
    if (!pos) return null; const h = new Date((now() + 9 * 3600) * 1000).getUTCHours();
    const l = R.filter((r) => r.from.lat != null && haversine(r.from, pos) < 500).map((r) => ({ r, k: [0, 1, 2, 3, 4].reduce((a, i) => a + (r.byHour[(h + i) % 24]?.n || 0), 0) })).filter((x) => x.k >= 2).sort((a, b) => b.k - a.k);
    const r = l[0]?.r; if (!r) return null; return { to: r.toName || '자주 가는 곳', km: r.km, min: (r.byHour[h] || r).avg || r.med, need: r.need, after: r.after };
  }
  function parkNow() {
    const c = journal.current(); if (!c?.from) return null;
    const p = parked(S(c.from - 120), c.from), A = an(30), typ = p?.sentry === true ? A?.park.sentryOn : p?.sentry === false ? A?.park.sentryOff : null;
    return p ? { ...p, usual: typ?.pctDay ?? null } : null;
  }
  function today() {
    const v = tesla.view(), s = v.sum, A = an(30), day = kstDay(now()), [a, b] = dayRange(day);
    const t = db.prepare('SELECT COUNT(*) n, COALESCE(SUM(dist_m), 0) m, COALESCE(SUM(moving_s), 0) mv FROM trips WHERE start_ts >= ? AND start_ts < ?').get(a, b);
    const w = db.prepare('SELECT COALESCE(SUM(dist_m), 0) m FROM trips WHERE start_ts >= ? AND start_ts < ?').get(a - 7 * D, a).m / 7;
    const E = (A?.trips || []).filter((x) => x.start >= a && x.start < b), sum = (f) => { const l = E.map(f).filter((x) => x != null); return l.length ? l.reduce((x, y) => x + y, 0) : null; };
    const u = E.filter((x) => x.eff), R = routes(90), c = db.kv.get('car'), pos = s?.lat != null ? { lat: s.lat, lon: s.lon } : c?.lat != null ? { lat: +c.lat, lon: +c.lon } : null, nx = c?.moving && now() - c.ts < 300 ? null : next(R, pos);
    return { ts: now(), linked: v.linked, needLogin: v.needLogin, car: s ? { ts: s.ts, soc: s.soc ?? null, range: s.rangeKm ?? null, limit: s.limit ?? null, charging: s.charging === 'Charging', fullMin: s.fullMin ?? null, kw: s.chargeKw ?? null, inC: s.inC ?? null, outC: s.outC ?? null } : null,
      day: { trips: t.n, km: r1(t.m / 1000), min: Math.round(t.mv / 60), avgKm: r1(w / 1000), kwh: r1(sum((x) => x.kwh)), won: sum((x) => x.won), eff: u.length ? Math.round(u.reduce((x, y) => x + (y.odoKm > 0 ? y.odoKm : y.km), 0) / u.reduce((x, y) => x + y.used, 0) * 100) : null }, usualEff: A?.eff ?? null,
      next: nx, park: parkNow(), watch: watch({ s, maint: more2.maint(), need: nx, slow: A?.slow || [], age: s ? now() - s.ts : null }) };
  }
  /** 월별 충전·주행비(최근 n달) */
  function months(n = 12) {
    const A = an(730); if (!A) return [];
    const M = new Map(), at = (ts) => { const k = kstDay(ts).slice(0, 7); if (!M.has(k)) M.set(k, { month: k, n: 0, kwh: 0, won: 0, unpriced: 0, fast: 0, home: 0, km: 0, used: 0, effKm: 0, driveKwh: 0, driveWon: 0, wonKm: 0 }); return M.get(k); };
    for (const c of A.charges) { const o = at(c.start); o.n++; if (c.kwh) { o.kwh += c.kwh; if (c.fast) o.fast += c.kwh; else if (c.home) o.home += c.kwh; } if (c.won) o.won += c.won; else o.unpriced++; }
    for (const x of A.trips) { const o = at(x.start); o.km += x.km; if (x.eff) { o.used += x.used; o.effKm += x.odoKm > 0 ? x.odoKm : x.km; } if (x.kwh) o.driveKwh += x.kwh; if (x.won) { o.driveWon += x.won; o.wonKm += x.km; } }
    return [...M.values()].sort((a, b) => a.month.localeCompare(b.month)).slice(-n).map((o) => ({ month: o.month, charges: o.n, kwh: r1(o.kwh), won: o.won || null, unpriced: o.unpriced, fast: r1(o.fast), home: r1(o.home), km: Math.round(o.km), eff: o.used > 0 ? Math.round(o.effKm / o.used * 100) : null, wonKm: o.wonKm >= 10 ? Math.round(o.driveWon / o.wonKm) : null }));
  }
  /** 경로에 입힐 값: 고도(대시캠·폰 GPS), 전력(테슬라 kW, +는 씀 −는 되찾음) */
  function overlay(from, to) {
    const thin = (l, n = 3000) => { const k = Math.max(1, Math.ceil(l.length / n)); return l.filter((_, i) => i % k === 0); };
    const alt = db.prepare("SELECT ts, alt FROM gps WHERE fix = 1 AND alt IS NOT NULL AND ts BETWEEN ? AND ? ORDER BY ts").all(from, to).map((r) => [r.ts, Math.round(r.alt)]);
    const sec = tesla.secRange(from, to).filter((r) => r.kw != null).map((r) => [r.ts, r.kw]);
    const kw = sec.length ? sec : S(from, to).filter((s) => s.kw != null).map((s) => [s.ts, s.kw]);
    return { alt: thin(alt), kw: thin(kw), fine: sec.length > 0 };
  }
  /** 하루 수집 상태 + 대시캠 속도와 차 속도 비교 */
  function quality(day) {
    const [a, b] = dayRange(day), tr = db.prepare('SELECT start_ts, end_ts FROM trips WHERE end_ts > ? AND start_ts < ? ORDER BY start_ts').all(a, b);
    const mins = (sql, ...p) => { try { return db.prepare(sql).all(...p).map((r) => [r.t * 60, r.t * 60]); } catch { return []; } }, spans = (sql, ...p) => { try { return db.prepare(sql).all(...p).map((r) => [r.a, r.b]); } catch { return []; } };
    const src = [
      { id: 'cam', name: '대시캠 위치', spans: mins("SELECT DISTINCT ts / 60 t FROM gps WHERE fix = 1 AND src = 'cam' AND ts >= ? AND ts < ?", a, b) },
      { id: 'phone', name: '폰 위치', spans: mins("SELECT DISTINCT ts / 60 t FROM gps WHERE fix = 1 AND src != 'cam' AND ts >= ? AND ts < ?", a, b) },
      { id: 'rec', name: '서버 녹화', spans: spans('SELECT ts a, ts + CAST(dur AS INTEGER) b FROM recs WHERE ts >= ? AND ts < ?', a - 120, b) },
      { id: 'clip', name: '대시캠 원본', spans: spans("SELECT ts a, ts + 59 b FROM clips WHERE on_server = 1 AND ts >= ? AND ts < ?", a - 60, b) },
      ...(db.prepare('SELECT 1 FROM tesla_hist LIMIT 1').get() ? [{ id: 'tesla', name: '테슬라', spans: [...mins('SELECT DISTINCT ts / 60 t FROM tesla_sec WHERE ts >= ? AND ts < ?', a, b), ...spans('SELECT ts - 150 a, ts + 150 b FROM tesla_hist WHERE ts >= ? AND ts < ?', a, b)] }] : []),
    ];
    let speed = null; const v = new Map(tesla.secRange(a, b).filter((r) => r.v != null).map((r) => [r.ts, r.v]));
    if (v.size > 60) { const d = db.prepare("SELECT ts, kmh FROM gps WHERE fix = 1 AND src = 'cam' AND kmh > 20 AND ts >= ? AND ts < ?").all(a, b).filter((g) => v.has(g.ts)).map((g) => v.get(g.ts) - g.kmh); if (d.length >= 60) speed = { n: d.length, diff: r1(med(d)) }; }
    return { day, trips: tr.map((t) => [Math.max(a, t.start_ts), Math.min(b, t.end_ts)]), from: a, src: coverage(a, tr, src), speed };
  }
  return { an, trips, trip, routes, today, months, overlay, quality, parkNow };
}
module.exports = { create, need, parked, watch, coverage, pctOf };
