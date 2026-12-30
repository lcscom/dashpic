'use strict';
// 테슬라 기록 + 대시캠·폰 GPS(속도·위치·고도)를 같은 시각으로 묶어 분석: 주행별 전비, 기온·속도별 전비, 주차 중 방전, 충전, 배터리 최대 거리, 타이어.
//   배터리 %는 정수라 거칠다 → 소모는 '표시 주행가능거리(rated range)'의 줄어든 양으로 센다. kWh 는 충전 기록으로 배터리 용량을 알아냈을 때만 낸다.
const D = 86400;
const med = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
const r1 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);
const day = (ts) => new Date((ts + 9 * 3600) * 1000).toISOString().slice(0, 10);

/** 오르막·내리막 합(m). pts=[[ts, 고도]…]: 앞뒤 15초 중앙값으로 튐을 없애고 5m 넘게 바뀔 때만 센다 */
function climb(pts) {
  let lo = 0, hi = 0;
  const a = pts.map(([t]) => { while (pts[lo][0] < t - 15) lo++; while (hi < pts.length && pts[hi][0] <= t + 15) hi++; return med(pts.slice(lo, hi).map((x) => x[1])); });
  if (a.length < 5) return null;
  let up = 0, down = 0, ref = a[0];
  for (const v of a) { if (v - ref >= 5) { up += v - ref; ref = v; } else if (ref - v >= 5) { down += ref - v; ref = v; } }
  return { up: Math.round(up), down: Math.round(down), min: Math.round(a.reduce((x, y) => Math.min(x, y))), max: Math.round(a.reduce((x, y) => Math.max(x, y))) };
}

/** 충전 구간. 충전 중에 읽은 것 + 읽지 못한 사이 % 가 3 넘게 오른 것 */
function charges(S) {
  const out = []; let c = null;
  const end = (e) => { if (c) { c.end = e.ts; c.soc1 = Math.max(c.soc1, e.soc ?? 0); out.push(c); c = null; } };
  for (let i = 0; i < S.length; i++) {
    const s = S[i], p = S[i - 1];
    if (s.charging === 'Charging') {
      if (!c) { const q = p && p.soc != null && s.soc >= p.soc && s.ts - p.ts < 2 * 3600 ? p : s; c = { start: s.ts, end: s.ts, soc0: Math.min(q.soc, s.soc), soc1: s.soc, kwh: s.addedKwh, peak: s.chargeKw || 0, fast: !!s.fast, lat: s.lat, lon: s.lon, pts: [] }; }
      c.end = s.ts; c.soc1 = Math.max(c.soc1, s.soc); c.kwh = Math.max(c.kwh || 0, s.addedKwh || 0) || null; c.peak = Math.max(c.peak, s.chargeKw || 0); c.fast ||= !!s.fast; c.pts.push([s.soc, s.addedKwh]);
    } else if (c) { if (s.addedKwh != null && s.addedKwh >= (c.kwh || 0) && s.soc >= c.soc1) { c.kwh = s.addedKwh; c.pts.push([s.soc, s.addedKwh]); } end(s.soc >= c.soc1 && s.ts - c.end < 2 * 3600 ? s : { ts: c.end, soc: c.soc1 }); }
    else if (p && p.soc != null && s.soc != null && s.soc - p.soc >= 3) out.push({ start: p.ts, end: s.ts, soc0: p.soc, soc1: s.soc, kwh: s.addedKwh, peak: null, fast: false, lat: s.lat, lon: s.lon, pts: [], guess: true });
  }
  if (c) { c.now = true; out.push(c); }
  return out;
}

/** 초 단위 기록 → 급가속·급제동·급회전 횟수, 페달, 경사로 계산한 오르막 */
function drive(rows) {
  if (rows.length < 60) return null;
  const ev = (f) => { let n = 0, last = -99; for (const r of rows) if (f(r) && r.ts - last > 5) { n++; last = r.ts; } else if (f(r)) last = r.ts; return n; };
  let up = 0, down = 0, v = null, g = null, prev = null;
  for (const r of rows) { if (prev != null && v != null && g != null && r.ts - prev <= 10) { const m = v / 3.6 * (r.ts - prev) * g / 100; if (m > 0) up += m; else down -= m; } if (r.v != null) v = r.v; if (r.g != null) g = r.g; prev = r.ts; }
  const p = rows.map((r) => r.p).filter((x) => x != null);
  return { accel: ev((r) => r.la >= 3), brake: ev((r) => r.la <= -3), turn: ev((r) => Math.abs(r.lo) >= 4), pedal: p.length ? Math.round(p.reduce((a, x) => a + x, 0) / p.length) : null, grade: rows.some((r) => r.g != null) ? { up: Math.round(up), down: Math.round(down) } : null, secs: rows.length };
}

/** 주행 하나의 GPS·초 단위 기록에서만 나오는 값(끝난 주행이면 바뀌지 않으므로 부르는 쪽이 기억해 둔다) */
function detail(t, gps, sec = () => []) {
  const g = gps(t.start_ts, t.end_ts), o = { climb: climb(g.filter((x) => x.alt != null).map((x) => [x.ts, x.alt])), points: g.reduce((n, x) => n + (x.kmh != null), 0), drv: drive(sec(t.start_ts, t.end_ts)) };
  if (!o.climb && o.drv?.grade) o.climb = { ...o.drv.grade, min: null, max: null }; return o;
}

/** more(t) → detail 값. 없으면(가벼운 계산) 오르내림·급조작을 비운다 */
function analyze({ S, trips, gps, sec, more = gps ? (t) => detail(t, gps, sec) : () => null, price = {}, now }) {
  S = S.filter((s) => s.ts && s.soc != null).sort((a, b) => a.ts - b.ts);
  const chg = charges(S), upto = (t) => { let a = 0, b = S.length; while (a < b) { const m = (a + b) >> 1; S[m].ts <= t ? a = m + 1 : b = m; } return a; };      // t 까지의 개수(기록이 수만 줄이라 처음부터 훑지 않는다)
  // 배터리 용량(kWh): 한 번 충전에서 15% 넘게 오른 구간의 (넣은 전력량 ÷ 오른 비율)
  const packs = chg.map((c) => { const p = c.pts.filter((x) => x[1] != null); if (p.length < 2) return null; const a = p[0], b = p[p.length - 1]; return b[0] - a[0] >= 15 && b[1] > a[1] ? (b[1] - a[1]) / (b[0] - a[0]) * 100 : null; }).filter((x) => x && x > 30 && x < 130);
  const nominal = [...S].reverse().find((s) => s.packKwh)?.packKwh;   // 스트리밍이면 차가 알려 준 값
  const pack = nominal || r1(med(packs));
  // 가득 찼을 때 거리(배터리 상태): 40% 넘을 때만(낮으면 반올림 오차가 큼)
  const byDay = new Map();
  for (const s of S) { const k = day(s.ts), o = byDay.get(k) || { full: [], tires: { fl: [], fr: [], rl: [], rr: [] }, out: [] }; if (s.soc >= 40 && s.rangeKm) o.full.push(s.rangeKm / s.soc * 100); if (s.tires) for (const w of Object.keys(o.tires)) if (s.tires[w] != null) o.tires[w].push(s.tires[w]); if (s.outC != null) o.out.push(s.outC); byDay.set(k, o); }
  const health = [...byDay].filter(([, o]) => o.full.length).map(([d, o]) => [d, Math.round(med(o.full))]);
  const full = health.length ? med(health.map((x) => x[1])) : null;

  // ---- 주행별 ----
  const list = [];
  for (const t of trips) {
    const ok = (s, f) => (s && f(s) ? s : undefined), a = ok(S[upto(t.start_ts + 10) - 1], (s) => s.ts > t.start_ts - 12 * 3600) || ok(S[upto(t.start_ts)], (s) => s.ts < t.start_ts + 420);
    const b = ok(S[upto(t.end_ts - 10.001)], (s) => s.ts < t.end_ts + 1800) || ok(S[upto(t.end_ts) - 1], (s) => s.ts > t.end_ts - 420);
    const m = more(t), mid = S.slice(upto(t.start_ts - .001), upto(t.end_ts)), kw = mid.map((s) => s.kw).filter((x) => x != null), out = mid.concat(a || [], b || []).map((s) => s.outC).filter((x) => x != null);
    const o = { id: t.id, start: t.start_ts, end: t.end_ts, km: r1(t.dist_m / 1000), movMin: Math.round(t.moving_s / 60), avg: t.moving_s > 60 ? Math.round(t.dist_m / t.moving_s * 3.6) : null, max: Math.round(t.max_kmh),
      climb: m?.climb || null, outC: r1(med(out)), kwMax: kw.length ? Math.round(kw.reduce((x, y) => Math.max(x, y))) : null, kwMin: kw.length ? Math.round(kw.reduce((x, y) => Math.min(x, y))) : null, n: mid.length, points: m?.points ?? null };
    if (a && b && b.ts > a.ts && !chg.some((c) => c.start < b.ts && c.end > a.ts)) {
      o.soc0 = a.soc; o.soc1 = b.soc;
      if (a.odoKm != null && b.odoKm != null) o.odoKm = r1(b.odoKm - a.odoKm);
      const used = a.rangeKm != null && b.rangeKm != null ? a.rangeKm - b.rangeKm : null, km = o.odoKm > 0 ? o.odoKm : o.km;
      if (a.kwhLeft != null && b.kwhLeft != null && a.kwhLeft > b.kwhLeft) { o.kwh = r1(a.kwhLeft - b.kwhLeft); if (km >= 3) o.whkm = Math.round((a.kwhLeft - b.kwhLeft) * 1000 / km); if (a.regenKwh != null && b.regenKwh != null) o.regen = r1(b.regenKwh - a.regenKwh); }
      o.used = r1(used);
      // 짧은 주행은 반올림 오차가 커서 전비를 내지 않는다. 계기판 거리와 GPS 거리가 크게 다르면(다른 주행이 섞임) 뺀다
      if (used >= 3 && km >= 5 && (o.odoKm == null || Math.abs(o.odoKm - o.km) <= Math.max(3, o.km * 0.2))) { o.eff = Math.round(km / used * 100); if (o.kwh == null && pack && full) { o.kwh = r1(used / full * pack); o.whkm = Math.round(used / full * pack * 1000 / km); } }
    }
    o.drv = m?.drv || null;
    list.push(o);
  }
  const E = list.filter((x) => x.eff), sum = (l, f) => l.reduce((a, x) => a + f(x), 0);
  const effOf = (l) => { const u = sum(l, (x) => x.used); return u > 0 ? Math.round(sum(l, (x) => (x.odoKm > 0 ? x.odoKm : x.km)) / u * 100) : null; };
  const bins = (key, edges, unit) => edges.map(([lo, hi]) => { const l = E.filter((x) => x[key] != null && x[key] >= lo && x[key] < hi); return { name: lo === -99 ? `${hi}${unit} 미만` : hi === 999 ? `${lo}${unit} 이상` : `${lo}~${hi}${unit}`, n: l.length, eff: effOf(l), km: Math.round(sum(l, (x) => x.km)) }; }).filter((x) => x.n);

  // ---- 주차 중 방전 ----
  const drain = { on: { h: 0, km: 0 }, off: { h: 0, km: 0 } };
  for (let i = 1; i < S.length; i++) {
    const a = S[i - 1], b = S[i], h = (b.ts - a.ts) / 3600;
    if (a.shift !== 'P' || b.shift !== 'P' || h <= 0 || h > 72 || a.rangeKm == null || b.rangeKm == null || a.odoKm == null || Math.abs((b.odoKm ?? 0) - a.odoKm) > 0.3 || a.charging === 'Charging' || b.charging === 'Charging' || b.rangeKm > a.rangeKm + 1) continue;
    const k = a.sentry && b.sentry ? 'on' : !a.sentry && !b.sentry ? 'off' : null; if (!k) continue;
    drain[k].h += h; drain[k].km += a.rangeKm - b.rangeKm;
  }
  const dr = (x) => (x.h >= 12 && full ? { hours: Math.round(x.h), pctDay: r1(Math.max(0, x.km) / full * 100 / x.h * 24), kmDay: r1(Math.max(0, x.km) / x.h * 24) } : null);
  const park = { sentryOn: dr(drain.on), sentryOff: dr(drain.off) };

  // ---- 타이어: 다른 세 바퀴와의 차이로 본다(기온 영향이 빠짐) ----
  const td = [...byDay].map(([d, o]) => { const v = Object.fromEntries(Object.entries(o.tires).map(([k, a]) => [k, med(a)])); return Object.values(v).every((x) => x != null) ? { d, ...v, out: r1(med(o.out)) } : null; }).filter(Boolean);
  const W = { fl: '앞 왼쪽', fr: '앞 오른쪽', rl: '뒤 왼쪽', rr: '뒤 오른쪽' };
  const rel = (x, k) => x[k] - Object.keys(W).filter((q) => q !== k).reduce((a, q) => a + x[q], 0) / 3;
  const slow = td.length >= 6 ? Object.keys(W).map((k) => ({ k, name: W[k], psi: r1(med(td.slice(-3).map((x) => rel(x, k))) - med(td.slice(0, 3).map((x) => rel(x, k)))) })).filter((x) => x.psi <= -1.5) : [];

  // ---- 한 줄 결론(근거가 있을 때만) ----
  const tips = [], eff = effOf(E);
  if (eff != null) tips.push(`표시 거리 100km로 실제 ${eff}km를 달렸습니다(주행 ${E.length}번).`);
  const tb = bins('outC', [[-99, 0], [0, 10], [10, 20], [20, 30], [30, 999]], '°C').filter((x) => x.eff && x.km >= 20), sb = bins('avg', [[-99, 30], [30, 60], [60, 90], [90, 999]], 'km/h').filter((x) => x.eff && x.km >= 20);
  const span = (l, what) => { if (l.length < 2) return; const s = [...l].sort((x, y) => x.eff - y.eff), a = s[0], b = s[s.length - 1]; if (b.eff - a.eff >= 8) tips.push(`${what} ${a.name}일 때 전비가 가장 나빴고(${a.eff}%), ${b.name}일 때 가장 좋았습니다(${b.eff}%).`); };
  span(tb, '기온이'); span(sb, '평균 속도가');
  if (park.sentryOn && park.sentryOff && park.sentryOn.pctDay > park.sentryOff.pctDay) tips.push(`감시 모드를 켜고 주차하면 하루 ${park.sentryOn.pctDay}%, 끄면 ${park.sentryOff.pctDay}% 줄었습니다.`);
  if (health.length >= 14) { const a = med(health.slice(0, 5).map((x) => x[1])), b = med(health.slice(-5).map((x) => x[1])); tips.push(`가득 찼을 때 표시 거리: ${a}km → ${b}km.`); }
  const reg = list.filter((x) => x.regen > 0 && x.kwh > 0); if (reg.length >= 3) { const a = sum(reg, (x) => x.regen), b = sum(reg, (x) => x.kwh); tips.push(`회생 제동으로 ${r1(a)}kWh를 되찾았습니다(쓴 전기의 ${Math.round(a / (a + b) * 100)}%).`); }
  const dv = list.filter((x) => x.drv), dkm = sum(dv, (x) => x.km); if (dkm >= 50) tips.push(`100km에 급가속 ${r1(sum(dv, (x) => x.drv.accel) / dkm * 100)}번, 급제동 ${r1(sum(dv, (x) => x.drv.brake) / dkm * 100)}번.`);
  for (const x of slow) tips.push(`${x.name} 타이어가 다른 바퀴보다 ${Math.abs(x.psi)}psi 더 빠졌습니다. 펑크나 밸브를 확인해 보세요.`);
  // 요금: 관리에 넣은 단가(원/kWh). 급속/완속/집을 나눠 충전비와 주행비를 낸다
  const won = (c) => { const p = c.fast ? price.fast : c.home && price.home ? price.home : price.slow || price.home; return p && c.kwh ? Math.round(c.kwh * p) : null; };
  for (const c of chg) { c.home = !!price.isHome?.(c); c.won = won(c); }
  const paid = chg.filter((c) => c.won), wonKwh = paid.length ? sum(paid, (c) => c.won) / sum(paid, (c) => c.kwh) : price.slow || price.home || price.fast || null;
  if (wonKwh) for (const x of list) if (x.kwh) x.won = Math.round(x.kwh * wonKwh);
  const hist = chg.map(({ pts, ...c }) => ({ ...c, min: Math.round((c.end - c.start) / 60) })).reverse();
  return { samples: S.length, from: S[0]?.ts || null, to: S[S.length - 1]?.ts || null, pack, full, eff, tips, trips: list.reverse(), byTemp: tb, bySpeed: sb, park, charges: hist, health, nominal: nominal || null, tires: td, slow,
    totals: { km: Math.round(sum(list, (x) => x.km)), trips: list.length, kwh: r1(sum(hist, (c) => c.kwh || 0)), climb: sum(list, (x) => x.climb?.up || 0), won: paid.length ? sum(paid, (c) => c.won) : null, wonKm: wonKwh && list.some((x) => x.won) ? Math.round(sum(list, (x) => x.won || 0) / sum(list.filter((x) => x.won), (x) => x.km)) : null }, now };
}
module.exports = { analyze, detail, climb, charges };
