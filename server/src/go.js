'use strict';
// 도착 예상을 써먹는 것들
//   1 가는 중 링크: 로그인 없이 도착 시각(고르면 차 위치까지)만 보이는 주소. 도착하면 15분 뒤, 늦어도 3시간 뒤 저절로 닫힌다
//   2 곧 도착 알림: 도착 N분 전에 한 번(기본 꺼짐)
//   3 몇 시에 나가면 되나: 그 길을 다닌 기록으로, 정한 시각까지 가려면 언제 떠나야 하는지
const crypto = require('crypto');
const KY = 110574, rad = Math.PI / 180, far = (a, b) => Math.hypot((a.lat - b.lat) * KY, (a.lon - b.lon) * 111320 * Math.cos(a.lat * rad)), D = 86400;
const secOf = (ts) => (ts + 32400) % D, wk = (ts) => [0, 6].includes(new Date((ts + 32400) * 1000).getUTCDay());

/** 기록 [{ts, min}] → 가려는 시각 at 에 맞춰 떠날 때. safe: 열에 여덟 번은 제때, half: 반반. 기록이 모자라면 null */
function leaveBy(L, at) {
  if (L.length < 3) return null; const Q = (T, q) => { const W = L.map((x) => { let d = Math.abs(secOf(T) - secOf(x.ts)) / 3600; d = Math.min(d, 24 - d); return [x.min, Math.exp(-((d / .8) ** 2)) * (wk(T) === wk(x.ts) ? 1 : .3) + .01]; }).sort((a, b) => a[0] - b[0]), S = W.reduce((s, x) => s + x[1], 0); let c = 0; for (const x of W) if ((c += x[1]) >= S * q - 1e-9) return x[0]; return W[W.length - 1][0]; };
  const pick = (q) => { for (let T = Math.floor(at / 300) * 300; T > at - 6 * 3600; T -= 300) { const m = Q(T, q); if (T + m * 60 <= at) return { ts: T, min: Math.round(m) }; } return null; };
  const safe = pick(.8), half = pick(.5); if (!safe) return null; const n = L.filter((x) => { let d = Math.abs(secOf(safe.ts) - secOf(x.ts)) / 3600; d = Math.min(d, 24 - d); return d <= 1.25 && wk(safe.ts) === wk(x.ts); }).length; return { safe, half, n, of: L.length };
}

function create({ db, now, alerts, arrive, routes }) {
  const get = () => db.kv.get('goShare'), put = (v) => db.kv.set('goShare', v);
  const lastMove = db.prepare('SELECT ts FROM gps WHERE fix = 1 AND kmh > 5 AND ts > ? ORDER BY ts DESC LIMIT 1');
  function start({ where }) { const s = { token: crypto.randomBytes(24).toString('hex'), at: now(), until: now() + 3 * 3600, where: !!where }; put(s); return s; }
  const stop = () => put(null);
  function live() { const s = get(); if (!s) return null; if (s.until <= now()) { put(null); return null; } return s; }
  function byToken(t) { if (typeof t !== 'string' || !/^[0-9a-f]{48}$/.test(t)) return null; const s = live(); return s && crypto.timingSafeEqual(Buffer.from(s.token), Buffer.from(t)) ? s : null; }
  /** 도착했는지 살피며 링크 상태를 고친다 */
  async function step(s) {
    const r = await arrive.view(), c = db.kv.get('car'), mv = lastMove.get(now() - 4 * 3600)?.ts || 0, cur = live(); if (!cur || cur.token !== s.token) return { r, c, s: null }; let ch = false;
    if (r.on && r.lat != null && !s.done) { s.dest = { lat: r.lat, lon: r.lon, to: r.to }; ch = true; }
    if (!s.done && s.dest && c?.lat != null && now() - mv > 180 && mv > s.at - 600 && far({ lat: +c.lat, lon: +c.lon }, s.dest) < 400) { s.done = mv; s.until = Math.min(s.until, now() + 900); ch = true; } if (ch) put(s); return { r, c, s, mv };
  }
  /** 받는 사람에게 보이는 것: 도착 시각, 고른 때만 위치. 출발지·지나온 길·번호판은 없다 */
  async function open(s0) {
    const { r, c, s, mv } = await step(s0); if (!s) return null; const o = { until: s.until, now: now() }; if (s.done) return { ...o, state: 'done', at: s.done, to: s.dest?.to || null };
    const fresh = c?.ts && now() - c.ts < 300; if (s.where && fresh && c.lat != null) o.car = { lat: +(+c.lat).toFixed(5), lon: +(+c.lon).toFixed(5), ts: c.ts };
    if (!fresh) return { ...o, state: 'lost', at: c?.ts || null }; if (now() - mv > 300) return { ...o, state: 'still', at: mv || null };
    return r.on && r.eta ? { ...o, state: 'go', to: r.to, eta: r.eta, lo: r.lo, hi: r.hi, km: r.km } : { ...o, state: 'go' };
  }
  async function tick() {
    const s = live(), m = db.kv.get('arriveSoon') || 0; if (s) await step(s); if (!m) return; const r = await arrive.view(); if (!r.on || !r.eta || db.kv.get('arriveTold') === r.trip) return; const left = Math.round((r.eta - now()) / 60); if (left > m || left < 1) return;
    db.kv.set('arriveTold', r.trip); alerts.raise({ type: 'arrive', level: 'info', title: `${r.to || '목적지'} 도착 약 ${left}분 전`, detail: `${r.km}km 남음 · 같은 길 ${r.n}번 기준`, dedupe: 600 });
  }
  function soon(m) { m = [0, 5, 10, 20].includes(+m) ? +m : 0; db.kv.set('arriveSoon', m); return m; }
  const state = () => { const s = live(); return { soon: db.kv.get('arriveSoon') || 0, share: s ? { url: '/go/' + s.token, until: s.until, where: s.where } : null }; };
  /** key: 자주 다니는 길의 첫 기록 시각, at: 도착하려는 때 */
  function leave(key, at) { const g = routes(90).find((x) => x.recent[0]?.ts === key); if (!g || !(at > now() - 60) || at > now() + 8 * D) return null; const L = g.recent.map((x) => ({ ts: x.ts, min: arrive.minutes(x.ts) ?? x.min })); return leaveBy(L, at); }
  return { start, stop, byToken, open, tick, soon, state, leave };
}
module.exports = { create, leaveBy };
