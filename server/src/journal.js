'use strict';
// 3차 기능(서버 쪽)
//  P1 주차 위치 카드(사진·메모)  P2 주차 타이머  P5 주차 사건 요약(주차 세션)
//  D1 주행 목적 분류(지오펜스 '집'·'회사' 자동 + 직접 태그·메모)  D2 월간 통계  D3 운행기록부 CSV  D5 방문 장소
const { now, haversine, kstDay } = require('./util');

const TAGS = ['출근', '퇴근', '업무', '개인'];
const EVENT_TYPES = ['impact', 'parking', 'person', 'vehicle', 'motion', 'battery', 'preserve', 'parkimpact'];
const KST = 9 * 3600;
const hhmm = (ts) => new Date((ts + KST) * 1000).toISOString().slice(11, 16);

function create({ db, alerts, broadcast, log }) {
  const kv = (k, d) => db.kv.get(k) ?? d;
  const hooks = {};   // end(sess): 주차 세션이 끝났을 때(하이라이트 영상 등)

  // ---------------- 주차 위치·메모 ----------------
  function setSpotPhoto(file, ts) { const s = { photo: file, ts, note: '' }; db.kv.set('parkSpot', s); broadcast({ t: 'parkspot', spot: s }); return s; }
  function setSpotNote(note) { const s = { ...kv('parkSpot', {}), note: String(note || '').slice(0, 80) }; db.kv.set('parkSpot', s); broadcast({ t: 'parkspot', spot: s }); return s; }
  const spot = () => kv('parkSpot', null);

  // ---------------- 주차 세션 ----------------
  // 시작: 대시캠 꺼짐(주차 위치 고정) 또는 폰이 '주차'로 판단. 끝: 대시캠 연결 또는 폰이 '주행'으로 판단.
  function parkStart(ts, why) {
    const cur = kv('parkCur', null);
    if (cur) return cur;
    const car = kv('car', {});
    const c = { from: ts, lat: car.lat ?? null, lon: car.lon ?? null, why };
    db.kv.set('parkCur', c);
    return c;
  }
  function parkEnd(ts) {
    const cur = kv('parkCur', null);
    if (!cur) return null;
    db.kv.set('parkCur', null);
    cancelTimer('출발');
    if (ts - cur.from < 120) return null;   // 잠깐 정차는 기록하지 않음
    const rows = db.prepare(`SELECT type, level FROM alerts WHERE ts >= ? AND ts <= ? AND type IN (${EVENT_TYPES.map(() => '?').join(',')})`).all(cur.from, ts, ...EVENT_TYPES);
    const count = (t) => rows.filter((r) => r.type === t).length;
    const sum = { impact: count('impact') + count('parking') + count('parkimpact'), person: count('person'), vehicle: count('vehicle'), motion: count('motion'), battery: count('battery') };
    const sess = { from: cur.from, to: ts, lat: cur.lat, lon: cur.lon, ...sum, total: rows.length };
    db.kv.set('parkSessions', [sess, ...kv('parkSessions', [])].slice(0, 200));
    const parts = [sum.impact && `충격 ${sum.impact}`, sum.person && `사람 ${sum.person}`, sum.vehicle && `차량 ${sum.vehicle}`, sum.motion && `모션 ${sum.motion}`, sum.battery && `배터리 ${sum.battery}`].filter(Boolean);
    const dur = ts - cur.from, durTxt = dur >= 3600 ? `${Math.floor(dur / 3600)}시간 ${Math.round(dur % 3600 / 60)}분` : `${Math.round(dur / 60)}분`;
    if (rows.length) alerts.raise({ type: 'parksum', level: sum.impact || sum.person ? 'warn' : 'info', title: `주차 중 사건 ${rows.length}건 (${durTxt})`, detail: `${hhmm(cur.from)}~${hhmm(ts)} · ${parts.join(' · ')}`, lat: cur.lat, lon: cur.lon, dedupe: 60 });
    broadcast({ t: 'parksession', session: sess });
    try { hooks.end?.(sess); } catch (e) { log('주차 종료 처리 오류', e.message); }
    return sess;
  }
  const sessions = (limit = 30) => kv('parkSessions', []).slice(0, limit);
  const current = () => kv('parkCur', null);

  // ---------------- 주차 타이머 ----------------
  function setTimer(minutes) {
    const m = Math.round(+minutes);
    if (!(m >= 5 && m <= 24 * 60)) throw new Error('5분~24시간');
    const t = { due: now() + m * 60, minutes: m, set: now() };
    db.kv.set('parkTimer', t); broadcast({ t: 'parktimer', timer: t });
    return t;
  }
  function cancelTimer(why) { if (kv('parkTimer', null)) { db.kv.set('parkTimer', null); broadcast({ t: 'parktimer', timer: null }); log('주차 타이머 취소', why); } }
  const timer = () => kv('parkTimer', null);
  function tick() {
    const t = timer();
    if (t && now() >= t.due) {
      db.kv.set('parkTimer', null);
      const car = kv('car', {});
      alerts.raise({ type: 'parktimer', level: 'warn', title: `주차 ${t.minutes >= 60 ? `${+(t.minutes / 60).toFixed(1)}시간` : `${t.minutes}분`} 지났습니다`, detail: '주차 타이머', lat: car.lat, lon: car.lon, dedupe: 30 });
      broadcast({ t: 'parktimer', timer: null });
    }
  }

  // ---------------- 주행 목적 ----------------
  const fences = () => db.prepare('SELECT name, lat, lon, radius_m FROM geofences').all();
  function placeAt(lat, lon, fs = fences()) {
    if (lat == null || lon == null) return null;
    const hit = fs.filter((f) => haversine({ lat, lon }, f) <= f.radius_m).sort((a, b) => a.radius_m - b.radius_m)[0];
    return hit ? hit.name : null;
  }
  /** 자동 분류: 집→회사 = 출근, 회사→집 = 퇴근(이름에 '집'·'회사'가 들어간 지오펜스) */
  function autoTag(t, fs) {
    const a = placeAt(t.start_lat, t.start_lon, fs), b = placeAt(t.end_lat, t.end_lon, fs);
    const home = (n) => n && /집|home/i.test(n), work = (n) => n && /회사|직장|office|work/i.test(n);
    if (home(a) && work(b)) return '출근';
    if (work(a) && home(b)) return '퇴근';
    return null;
  }
  /** 주행 목록에 출발·도착 장소 이름과 태그(직접 > 자동)를 붙인다 */
  function decorate(trips) {
    const fs = fences();
    return trips.map((t) => ({ ...t, from_place: placeAt(t.start_lat, t.start_lon, fs), to_place: placeAt(t.end_lat, t.end_lon, fs),
      tag_auto: t.tag ? null : autoTag(t, fs), tag_eff: t.tag || autoTag(t, fs) }));
  }
  function setTag(id, tag, note) {
    if (tag != null && tag !== '' && !TAGS.includes(tag)) throw new Error('태그: ' + TAGS.join('·'));
    const r = db.prepare('UPDATE trips SET tag = ?, note = ? WHERE id = ?').run(tag || null, note == null ? null : String(note).slice(0, 120), id);
    return r.changes > 0;
  }

  // ---------------- 월간 통계 ----------------
  function monthly(months = 12) {
    const rows = decorate(db.prepare('SELECT * FROM trips WHERE start_ts >= ? ORDER BY start_ts').all(now() - (months + 1) * 31 * 86400));
    const by = new Map();
    for (const t of rows) {
      const m = kstDay(t.start_ts).slice(0, 7);
      if (!by.has(m)) by.set(m, { month: m, n: 0, distM: 0, movingS: 0, maxKmh: 0, events: 0, byTag: {} });
      const x = by.get(m);
      x.n++; x.distM += t.dist_m || 0; x.movingS += t.moving_s || 0; x.maxKmh = Math.max(x.maxKmh, t.max_kmh || 0); x.events += t.events || 0;
      const tag = t.tag_eff || '미분류'; x.byTag[tag] = (x.byTag[tag] || 0) + (t.dist_m || 0);
    }
    return [...by.values()].sort((a, b) => a.month.localeCompare(b.month)).slice(-months).map((x) => ({ ...x, distM: Math.round(x.distM) }));
  }

  // ---------------- 운행기록부 CSV ----------------
  function exportCsv(month) {
    if (!/^\d{4}-\d{2}$/.test(month)) throw new Error('월 형식(YYYY-MM)');
    const [y, mo] = month.split('-').map(Number);
    const a = Date.UTC(y, mo - 1, 1) / 1000 - KST, b = Date.UTC(y, mo, 1) / 1000 - KST;
    const trips = decorate(db.prepare('SELECT * FROM trips WHERE start_ts >= ? AND start_ts < ? ORDER BY start_ts').all(a, b));
    const q = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) || /^[=+\-@]/.test(s) ? `"${(/^[=+\-@]/.test(s) ? "'" : '') + s.replace(/"/g, '""')}"` : s; };   // 엑셀 수식 주입 방지
    const place = (name, lat, lon) => name || (lat != null ? `${(+lat).toFixed(5)} ${(+lon).toFixed(5)}` : '');
    const lines = [['날짜', '출발 시각', '도착 시각', '출발지', '도착지', '주행 거리(km)', '운행 시간(분)', '목적', '메모'].join(',')];
    let total = 0;
    for (const t of trips) {
      total += t.dist_m || 0;
      lines.push([kstDay(t.start_ts), hhmm(t.start_ts), hhmm(t.end_ts), place(t.from_place, t.start_lat, t.start_lon), place(t.to_place, t.end_lat, t.end_lon),
        ((t.dist_m || 0) / 1000).toFixed(1), Math.round((t.end_ts - t.start_ts) / 60), t.tag_eff || '', t.note || ''].map(q).join(','));
    }
    lines.push(['합계', '', '', '', '', (total / 1000).toFixed(1), '', '', ''].join(','));
    return '\ufeff' + lines.join('\r\n') + '\r\n';
  }

  // ---------------- 방문 장소 ----------------
  /** 주행과 주행 사이 5분 넘게 머문 곳(도착 지점) → 하루 목록 + 최근 60일 자주 간 곳(200m 안은 같은 곳) */
  function places(day) {
    const since = now() - 60 * 86400;
    const trips = db.prepare('SELECT * FROM trips WHERE start_ts >= ? ORDER BY start_ts').all(since);
    const fs = fences();
    const stops = [];
    for (let i = 0; i < trips.length; i++) {
      const t = trips[i], next = trips[i + 1];
      if (t.end_lat == null) continue;
      const until = next ? next.start_ts : null;
      const stay = (until ?? now()) - t.end_ts;
      if (stay < 300) continue;
      stops.push({ from: t.end_ts, to: until, stayS: stay, lat: t.end_lat, lon: t.end_lon, name: placeAt(t.end_lat, t.end_lon, fs) });
    }
    const clusters = [];
    for (const s of stops) {
      let c = clusters.find((x) => haversine(x, s) <= 200);
      if (!c) { c = { lat: s.lat, lon: s.lon, name: s.name, visits: 0, stayS: 0, last: 0 }; clusters.push(c); }
      c.visits++; c.stayS += s.stayS; c.last = Math.max(c.last, s.from); if (!c.name && s.name) c.name = s.name;
    }
    return { day: day ? stops.filter((s) => kstDay(s.from) === day) : [], top: clusters.sort((a, b) => b.visits - a.visits || b.stayS - a.stayS).slice(0, 10) };
  }

  // ---------------- 장소로 영상 찾기 ----------------
  /** (lat, lon) 반경 r m 안을 지나간 시간들(GPS 연속 구간) — 최근 days일, 최신 순 최대 50번 */
  function near(lat, lon, r = 150, days = 60) {
    const dLat = r / 111320, dLon = r / (111320 * Math.cos(lat * Math.PI / 180));
    const pts = db.prepare('SELECT ts, lat, lon, kmh FROM gps WHERE lat BETWEEN ? AND ? AND lon BETWEEN ? AND ? AND ts >= ? AND fix = 1 ORDER BY ts')
      .all(lat - dLat, lat + dLat, lon - dLon, lon + dLon, now() - days * 86400)
      .filter((p) => haversine(p, { lat, lon }) <= r);
    const passes = [];
    for (const p of pts) {
      const last = passes.at(-1);
      if (last && p.ts - last.to <= 120) { last.to = p.ts; last.n++; if (p.kmh != null) last.maxKmh = Math.max(last.maxKmh, p.kmh); }
      else passes.push({ from: p.ts, to: p.ts, n: 1, maxKmh: p.kmh ?? 0 });
    }
    return passes.reverse().slice(0, 50).map((x) => ({ ...x, maxKmh: Math.round(x.maxKmh), stayS: x.to - x.from }));
  }

  return { near, hooks, TAGS, setSpotPhoto, setSpotNote, spot, parkStart, parkEnd, sessions, current, setTimer, cancelTimer, timer, tick,
    decorate, setTag, monthly, exportCsv, places, placeAt };
}

module.exports = { create };
