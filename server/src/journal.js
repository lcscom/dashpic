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

  // ---------------- 5차 9 업무용승용차 운행기록부(국세청 고시 별지 서식 ①~⑬) ----------------
  const WD = ['일', '월', '화', '수', '목', '금', '토'];
  const monthRange = (m) => { if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) throw new Error('월 형식(YYYY-MM)'); const [y, mo] = m.split('-').map(Number); return [Date.UTC(y, mo - 1, 1) / 1000 - KST, Date.UTC(y, mo, 1) / 1000 - KST]; };
  /** 기간의 주행을 서식 행으로: 출근·퇴근 → ⑧, 업무 → ⑨, 개인·미분류 → 둘 다 0 */
  function logbookRows(from, to, c) {
    const [a] = monthRange(from), [, b] = monthRange(to);
    if (b <= a) throw new Error('기간이 거꾸로입니다');
    if (b - a > 400 * 86400) throw new Error('기간은 13개월까지');
    const trips = decorate(db.prepare('SELECT * FROM trips WHERE start_ts >= ? AND start_ts < ? ORDER BY start_ts').all(a, b));
    // 계기판 누적거리 추정: 기준일의 계기판 값 + 그 뒤 GPS 주행거리(기준일 앞이면 뺌)
    let odo = null;
    if (c.odoBaseKm > 0 && /^\d{4}-\d{2}-\d{2}$/.test(c.odoBaseDay || '')) {
      const [y, mo, d] = c.odoBaseDay.split('-').map(Number), base = Date.UTC(y, mo - 1, d) / 1000 - KST;
      const between = (x, y2) => db.prepare('SELECT COALESCE(SUM(dist_m),0) m FROM trips WHERE start_ts >= ? AND start_ts < ?').get(Math.min(x, y2), Math.max(x, y2)).m / 1000;
      odo = a >= base ? c.odoBaseKm + between(base, a) : c.odoBaseKm - between(a, base);
    }
    const r1 = (x) => Math.round(x * 10) / 10;
    return trips.map((t) => {
      const km = r1((t.dist_m || 0) / 1000), tag = t.tag_eff || '';
      const before = odo != null ? r1(odo) : null; if (odo != null) odo += (t.dist_m || 0) / 1000;
      const notes = [hhmm(t.start_ts) + '~' + hhmm(t.end_ts), [t.from_place, t.to_place].filter(Boolean).join(' → '), tag ? (t.tag ? tag : tag + '(자동 분류)') : '분류 안 함', t.note || ''].filter(Boolean);
      const d = new Date((t.start_ts + KST) * 1000);
      return { day: `${kstDay(t.start_ts)}(${WD[d.getUTCDay()]})`, km, before, after: before != null ? r1(before + km) : null,
        commute: tag === '출근' || tag === '퇴근' ? km : 0, business: tag === '업무' ? km : 0, note: notes.join(' · '), auto: !t.tag && !!tag };
    });
  }
  function logbookXlsx(from, to, c) {
    const rows = logbookRows(from, to, c);
    const H = (v) => ({ v, s: 2 }), T = (v) => ({ v, s: 3 }), N = (v) => ({ v, s: 4 });
    const sheet = [
      [{ v: '업무용승용차 운행기록부', s: 1 }],
      [H('사업연도'), T(`${from} ~ ${to}`), null, H('법인명'), T(c.logbookCorp || ''), null, H('사업자등록번호'), T(c.logbookBizNo || ''), null],
      [{ v: '1. 기본정보', s: 1 }],
      [H('① 차종'), T(c.logbookCarType || ''), null, H('② 자동차등록번호'), T(c.logbookPlate || ''), null],
      [{ v: '2. 업무용 사용비율 계산', s: 1 }],
      [H('③ 사용일자(요일)'), H('④ 사용자'), null, H('운행 내역'), null, null, null, null, H('⑩ 비고')],
      [null, H('부서'), H('성명'), H('⑤ 주행 전 계기판의 거리(㎞)'), H('⑥ 주행 후 계기판의 거리(㎞)'), H('⑦ 주행거리(㎞)'), H('업무용 사용거리(㎞)\n⑧ 출·퇴근용'), H('업무용 사용거리(㎞)\n⑨ 일반 업무용'), null],
    ];
    const first = sheet.length;
    for (const r of rows) sheet.push([T(r.day), T(c.logbookDept || ''), T(c.logbookUser || ''), r.before != null ? N(r.before) : T(''), r.after != null ? N(r.after) : T(''), N(r.km), N(r.commute), N(r.business), T(r.note)]);
    const last = sheet.length;   // 1부터 세면 first+1 ~ last
    const sum = (col, k) => ({ f: rows.length ? `SUM(${col}${first + 1}:${col}${last})` : '0', v: Math.round(rows.reduce((a, r) => a + r[k], 0) * 10) / 10, s: 5 });
    const total = rows.reduce((a, r) => a + r.km, 0), biz = rows.reduce((a, r) => a + r.commute + r.business, 0);
    const sr = sheet.length + 1;
    sheet.push([H('합계'), null, null, null, null, sum('F', 'km'), sum('G', 'commute'), sum('H', 'business'), T('')]);
    sheet.push([H('⑪ 사업연도 총주행 거리(㎞)'), null, null, { f: `F${sr}`, v: Math.round(total * 10) / 10, s: 5 }, H('⑫ 사업연도 업무용 사용거리(㎞)'), null, { f: `G${sr}+H${sr}`, v: Math.round(biz * 10) / 10, s: 5 }, H('⑬ 업무사용비율(⑫/⑪)'), { f: `IF(D${sr + 1}=0,0,G${sr + 1}/D${sr + 1})`, v: total ? biz / total : 0, s: 6 }]);
    sheet.push([]);
    sheet.push([{ v: '대시픽 GPS 주행 기록으로 만든 초안입니다. ⑤⑥은 관리에서 넣은 기준일 계기판 값에 GPS 거리를 더한 추정치라 실제 계기판과 다를 수 있습니다. 출근·퇴근 → ⑧, 업무 → ⑨, 개인·분류 안 함 → 업무용 아님. 제출 전 실제 계기판·목적을 확인해 고치세요.' }]);
    const merges = ['A1:I1', 'B2:C2', 'E2:F2', 'H2:I2', 'A3:I3', 'B4:C4', 'E4:F4', 'A5:I5', 'A6:A7', 'B6:C6', 'D6:H6', 'I6:I7', `A${sr}:E${sr}`, `A${sr + 1}:C${sr + 1}`, `E${sr + 1}:F${sr + 1}`, `A${sr + 3}:I${sr + 3}`];
    return { buf: require('./xlsx').build({ name: '운행기록부', rows: sheet, merges, cols: [16, 10, 10, 14, 14, 11, 13, 13, 60], freeze: first }), rows: rows.length, totalKm: total, bizKm: biz };
  }
  /** 월별 업무 주행 요약(한 해) */
  function logbookSummary(year, c) {
    if (!/^\d{4}$/.test(String(year))) throw new Error('연도 형식');
    const out = [];
    for (let m = 1; m <= 12; m++) {
      const mm = `${year}-${String(m).padStart(2, '0')}`;
      const r = logbookRows(mm, mm, c);
      const tot = r.reduce((a, x) => a + x.km, 0), com = r.reduce((a, x) => a + x.commute, 0), bus = r.reduce((a, x) => a + x.business, 0);
      out.push({ month: mm, trips: r.length, totalKm: Math.round(tot * 10) / 10, commuteKm: Math.round(com * 10) / 10, businessKm: Math.round(bus * 10) / 10,
        ratio: tot ? Math.round((com + bus) / tot * 1000) / 10 : 0, untagged: r.filter((x) => x.note.includes('분류 안 함')).length, auto: r.filter((x) => x.auto).length });
    }
    return out;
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

  return { logbookRows, logbookXlsx, logbookSummary, near, hooks, TAGS, setSpotPhoto, setSpotNote, spot, parkStart, parkEnd, sessions, current, setTimer, cancelTimer, timer, tick,
    decorate, setTag, monthly, exportCsv, places, placeAt };
}

module.exports = { create };
