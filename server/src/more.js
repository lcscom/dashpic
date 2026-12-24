'use strict';
// 추가 기능 묶음(서버만으로 동작)
//  1 사고 리포트(보험 제출용 한 장) — routes에서 report(pk)
//  2 카메라 상태 감시: 렌즈 가림·어두움, 흐림(김 서림·먼지), 화면 멈춤
//  3 프라이버시: 녹화 잠시 멈춤(버튼) · 프라이버시 구역(지오펜스 이름)에서 자동 멈춤
//  4 라이브 LTE 사용량: 하루·월 집계, 월 예산 넘으면 서버 녹화 멈춤(충격 원본은 계속)
//  5 운전 점수(하루·30일): 급가속·급제동·과속 + 영상 앞차 근접·보행자 근접
//  6 장시간 운전 휴식 알림
//  8 주차 위치 사진: 폰 사진이 없으면 주차 직전 1초 사진으로
//  9 밤마다 타임랩스·하이라이트 미리 만들기 + 주간 요약 알림
// 10 번호판 메모 · 자주 본 차
const { harsh } = require('./telehist');

function create({ db, cfg, log, alerts, frames, vision, scene, highlight, mediamtx, journal, now = () => Math.floor(Date.now() / 1000) }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS camhealth (ts INTEGER PRIMARY KEY, sharp REAL, bright REAL, same INTEGER, n INTEGER, moving INTEGER);
    CREATE TABLE IF NOT EXISTS plate_notes (plate TEXT PRIMARY KEY, note TEXT NOT NULL, updated INTEGER);
  `);
  const kst = (ts) => new Date((ts + 9 * 3600) * 1000).toISOString();
  const kstDay = (ts) => kst(ts).slice(0, 10);
  const dayRange = (d) => { const t0 = Date.parse(d + 'T00:00:00+09:00') / 1000; return [t0, t0 + 86400]; };
  const kmhAt = db.prepare('SELECT kmh FROM gps WHERE fix = 1 AND kmh IS NOT NULL AND ts BETWEEN ? AND ? ORDER BY ts DESC LIMIT 1');

  // ---------- 2 카메라 상태 ----------
  const camSent = new Map();
  function onHealth(ts, h) {
    if (!h || !Number.isFinite(+h.sharp)) return;
    const sp = kmhAt.get(ts - 30, ts + 10), moving = sp && sp.kmh >= 10 ? 1 : 0;
    db.prepare('INSERT OR REPLACE INTO camhealth (ts, sharp, bright, same, n, moving) VALUES (?, ?, ?, ?, ?, ?)').run(ts, +h.sharp, +h.bright, +h.same || 0, +h.n || 0, moving);
    checkCamera();
  }
  function checkCamera() {
    const c = cfg(); if (!c.camHealthAlert || !alerts) return null;
    const t = now(), hr = +kst(t).slice(11, 13), day = hr >= 8 && hr < 17;
    const rows = db.prepare('SELECT * FROM camhealth WHERE ts >= ? ORDER BY ts').all(t - 600);
    if (rows.length < 20) return null;   // 10초 묶음 기준 3분 넘게 쌓여야 판단
    const med = (a) => { const s = a.slice().sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
    const issues = [];
    // 화면 멈춤: 주행 중인데 묶음 안 사진이 전부 같음이 1분 넘게
    const mv = rows.filter((r) => r.moving);
    const frozenRun = mv.slice(-6); if (frozenRun.length === 6 && frozenRun.every((r) => r.n > 1 && r.same >= r.n - 1)) issues.push(['frozen', 'warn', '대시캠 화면이 멈춰 있습니다', '주행 중인데 1분 넘게 화면이 바뀌지 않습니다. 대시캠·폰 연결을 확인하세요.']);
    // 렌즈 가림: 낮인데 화면이 아주 어두움이 5분 넘게
    const last5 = rows.filter((r) => r.ts >= t - 300);
    if (day && last5.length >= 20 && last5.every((r) => r.bright < c.camDarkLevel)) issues.push(['dark', 'warn', '대시캠 화면이 너무 어둡습니다', '낮인데 5분 넘게 화면이 거의 검습니다. 렌즈가 가려졌거나 실내 주차장일 수 있습니다.']);
    // 흐림: 낮 주행 중 선명도 중간값이 기준 아래 10분(김 서림·먼지·초점)
    if (day && mv.length >= 30 && med(mv.map((r) => r.sharp)) < c.camBlurLevel) issues.push(['blur', 'info', '대시캠 화면이 흐립니다', `낮 주행 10분 동안 화면 선명도가 낮습니다(${Math.round(med(mv.map((r) => r.sharp)))}). 앞유리 김 서림·렌즈 먼지를 확인해 보세요.`]);
    for (const [k, level, title, detail] of issues) {
      if (t - (camSent.get(k) || 0) < 6 * 3600) continue;
      camSent.set(k, t);
      alerts.raise({ type: 'camhealth', level, title, detail, key: 'camhealth:' + k, dedupe: 3600 });
    }
    return issues.map((x) => x[0]);
  }
  function camStatus() {
    const r = db.prepare('SELECT * FROM camhealth ORDER BY ts DESC LIMIT 1').get();
    return r ? { at: r.ts, sharp: r.sharp, bright: r.bright, frozen: r.n > 1 && r.same >= r.n - 1 } : null;
  }

  // ---------- 3 프라이버시 ----------
  function pause(minutes) {
    const m = Math.round(+minutes);
    if (m === 0) { db.kv.set('privacyUntil', 0); log('녹화 멈춤 해제'); return 0; }
    if (!(m >= 5 && m <= 24 * 60)) throw new Error('5분~24시간');
    const until = now() + m * 60; db.kv.set('privacyUntil', until); log('녹화 잠시 멈춤', `${m}분`); return until;
  }
  const distM = (a, b) => { const R = 6371e3, r = Math.PI / 180; return Math.hypot((b.lon - a.lon) * r * Math.cos(((a.lat + b.lat) / 2) * r), (b.lat - a.lat) * r) * R; };
  /** {on, why, until} — 버튼으로 멈춤이거나 프라이버시 구역 안 */
  function privacy() {
    const until = db.kv.get('privacyUntil') || 0, t = now();
    if (until > t) return { on: true, why: `녹화 잠시 멈춤(${kst(until).slice(11, 16)}까지)`, until };
    const names = String(cfg().privacyZones || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (names.length) {
      const car = db.kv.get('car') || {};
      if (Number.isFinite(car.lat)) for (const g of db.prepare('SELECT name, lat, lon, radius_m FROM geofences').all())
        if (names.includes(g.name) && distM(car, g) <= g.radius_m) return { on: true, why: `프라이버시 구역 '${g.name}' 안`, zone: g.name };
    }
    return { on: false };
  }

  // ---------- 4 라이브 LTE 사용량 ----------
  let lastBytes = null;
  async function meter() {
    if (!mediamtx.recording()) { lastBytes = null; return null; }
    const p = await mediamtx.pathInfo('cam'); if (!p || !p.ok) return null;
    const b = p.bytes || 0, d = b >= (lastBytes ?? b) ? b - (lastBytes ?? b) : b;   // 경로가 다시 열리면 0부터
    lastBytes = b;
    if (d > 0) { const k = 'liveBytes:' + kstDay(now()); db.kv.set(k, (db.kv.get(k) || 0) + d); }
    return d;
  }
  function usage(days = 31) {
    const out = []; const t = now();
    for (let i = days - 1; i >= 0; i--) { const d = kstDay(t - i * 86400); out.push({ day: d, bytes: db.kv.get('liveBytes:' + d) || 0 }); }
    const month = kstDay(t).slice(0, 7);
    let mb = 0; for (let i = 0; i < 31; i++) { const d = kstDay(t - i * 86400); if (d.startsWith(month)) mb += db.kv.get('liveBytes:' + d) || 0; }
    return { days: out, month, monthBytes: mb, budgetGb: cfg().liveMonthGb };
  }
  /** 월 예산 넘었는지(넘으면 서버 녹화 멈춤) */
  let budgetSentFor = null;
  function overBudget() {
    const c = cfg(); if (!c.liveMonthGb) return false;
    const u = usage(1), over = u.monthBytes >= c.liveMonthGb * 1e9;
    if (over && budgetSentFor !== u.month && alerts) { budgetSentFor = u.month; alerts.raise({ type: 'data', level: 'warn', title: '라이브 데이터 월 예산 도달 — 서버 녹화 멈춤', detail: `${u.month} 라이브 ${(u.monthBytes / 1e9).toFixed(1)}GB / ${c.liveMonthGb}GB. 충격 원본은 계속 받습니다. 관리에서 예산을 올리면 다시 녹화합니다.`, key: 'data-budget', dedupe: 86400 }); }
    return over;
  }

  // ---------- 5 운전 점수 ----------
  function score(d) {
    const [a, b] = dayRange(d), c = cfg();
    const pts = db.prepare('SELECT ts, lat, lon, kmh FROM gps WHERE fix = 1 AND ts >= ? AND ts < ? ORDER BY ts').all(a, b).map((g) => [g.ts, g.lat, g.lon, g.kmh, null]);
    const km = db.prepare('SELECT COALESCE(SUM(dist_m), 0) AS m FROM trips WHERE start_ts >= ? AND start_ts < ?').get(a, b).m / 1000;
    const hs = harsh(pts, { speeding: c.replaySpeedKmh || 0 });
    const hz = vision.hazards(a, b, pts);
    const n = { brake: hs.filter((h) => h[1] === 'brake').length, accel: hs.filter((h) => h[1] === 'accel').length, speed: hs.filter((h) => h[1] === 'speed').length,
      tailgate: hz.filter((h) => h[1] === 'tailgate').length, pedestrian: hz.filter((h) => h[1] === 'pedestrian').length };
    if (km < 1) return { day: d, km: Math.round(km * 10) / 10, score: null, n };
    const pen = (n.brake * 4 + n.accel * 2 + n.speed * 1 + n.tailgate * 3 + n.pedestrian * 5) / Math.max(1, km / 10);
    return { day: d, km: Math.round(km * 10) / 10, score: Math.max(0, Math.round(100 - pen * 2)), n };
  }
  const scores = (days = 30) => Array.from({ length: days }, (_, i) => score(kstDay(now() - (days - 1 - i) * 86400)));

  // ---------- 6 휴식 알림 ----------
  let restNext = 0;
  function rest() {
    const c = cfg(); if (!c.restAlertMin || !alerts) return null;
    const t = now();
    const rows = db.prepare('SELECT ts, kmh FROM gps WHERE fix = 1 AND kmh IS NOT NULL AND ts >= ? ORDER BY ts').all(t - 12 * 3600);
    if (!rows.length || t - rows.at(-1).ts > 120 || rows.at(-1).kmh < 5) { restNext = 0; return null; }
    // 마지막 10분 넘는 정차 이후 계속 주행한 시간
    let start = rows[0].ts, stopFrom = null;
    let prevTs = rows[0].ts;
    for (const r of rows) { if (r.ts - prevTs >= 600) { start = r.ts; stopFrom = null; } prevTs = r.ts;   // 10분 넘게 기록이 없으면(시동 꺼짐·주차) 쉰 것
      if (r.kmh < 3) { stopFrom = stopFrom ?? r.ts; if (r.ts - stopFrom >= 600) start = r.ts; } else stopFrom = null; }
    const mins = Math.round((t - start) / 60);
    if (mins < c.restAlertMin) { restNext = 0; return null; }
    if (restNext && t < restNext) return null;
    restNext = t + 3600;
    alerts.raise({ type: 'rest', level: 'warn', title: `${Math.floor(mins / 60)}시간 ${mins % 60}분째 운전 중 — 쉬어 가세요`, detail: '졸음운전 예방: 가까운 휴게소·졸음쉼터에서 15분 이상 쉬는 것을 권합니다.', key: 'rest', dedupe: 1800 });
    return mins;
  }

  // ---------- 8 주차 위치 사진(1초 사진) ----------
  function parkPhoto() {
    const cur = journal.current(); if (!cur) return null;
    const sp = journal.spot();
    if (sp && sp.ts >= cur.from - 120) return null;    // 폰이 이번 주차 사진을 이미 보냄
    const ts = frames.list(cur.from - 120, cur.from + 1).pop(); if (!ts) return null;   // 주차한 순간(또는 바로 전) 화면
    journal.setSpotPhoto('frame:' + ts, ts);
    log('주차 위치 사진(1초 사진)', kst(ts).slice(11, 19));
    return ts;
  }

  // ---------- 9 밤마다 미리 만들기 · 주간 요약 ----------
  async function nightly() {
    const t = now(), k = kst(t), hm = k.slice(11, 16);
    if (hm >= '00:10' && hm < '05:00' && db.kv.get('nightlyFor') !== kstDay(t - 86400)) {
      const d = kstDay(t - 86400); db.kv.set('nightlyFor', d);
      try { await scene.timelapse(d); await highlight.build(d); log('밤 작업: 타임랩스·하이라이트 미리 만듦', d); } catch (e) { log('밤 작업 오류', e.message); }
    }
    const dow = new Date((t + 9 * 3600) * 1000).getUTCDay();
    if (cfg().weeklyAlert && dow === 0 && hm >= '21:00' && db.kv.get('weeklyFor') !== kstDay(t) && alerts) {
      db.kv.set('weeklyFor', kstDay(t));
      const sc = scores(7), km = sc.reduce((s, x) => s + x.km, 0), valid = sc.filter((x) => x.score != null);
      const avg = valid.length ? Math.round(valid.reduce((s, x) => s + x.score, 0) / valid.length) : null;
      const [a] = dayRange(kstDay(t - 6 * 86400));
      const ev = scene.events(a, t + 60).length, imp = db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE ts >= ? AND type IN ('impact','parkimpact')").get(a).n;
      let pl = { n: 0, u: 0 }; try { pl = db.prepare('SELECT COUNT(*) AS n, COUNT(DISTINCT plate) AS u FROM plates WHERE ok = 1 AND ts >= ?').get(a); } catch {}
      const gb = usage(7).days.reduce((s, x) => s + x.bytes, 0) / 1e9;
      alerts.raise({ type: 'weekly', level: 'info', title: `이번 주 요약 · ${Math.round(km)}km${avg != null ? ` · 운전 점수 ${avg}` : ''}`,
        detail: `주행 ${Math.round(km)}km · 충격 ${imp} · 주차 중 움직임 ${ev} · 번호판 ${pl.n}건(${pl.u}대) · 라이브 데이터 ${gb.toFixed(1)}GB`, key: 'weekly:' + kstDay(t), dedupe: 3600 });
    }
  }

  // ---------- 10 번호판 메모 · 자주 본 차 ----------
  const noteOf = (plate) => db.prepare('SELECT note FROM plate_notes WHERE plate = ?').get(plate)?.note || null;
  function setNote(plate, note) {
    plate = String(plate || '').replace(/\s/g, ''); if (!/^[가-힣]{0,2}\d{2,3}[가-힣]\d{4}$/.test(plate)) throw new Error('번호판 형식');
    note = String(note || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 60);
    if (!note) db.prepare('DELETE FROM plate_notes WHERE plate = ?').run(plate);
    else db.prepare('INSERT INTO plate_notes (plate, note, updated) VALUES (?, ?, ?) ON CONFLICT(plate) DO UPDATE SET note = excluded.note, updated = excluded.updated').run(plate, note, now());
    return { plate, note: note || null };
  }
  function notes() { return Object.fromEntries(db.prepare('SELECT plate, note FROM plate_notes').all().map((r) => [r.plate, r.note])); }
  /** 자주 본 차: 기간 안에 서로 다른 날 2일 이상 본 번호판, 본 날 수·횟수 순 */
  function frequent(days = 30, limit = 50) {
    try {
      return db.prepare(`SELECT plate, COUNT(*) AS times, COUNT(DISTINCT date(ts + 32400, 'unixepoch')) AS days, MIN(ts) AS first, MAX(ts) AS last, MAX(id) AS id FROM plates WHERE ok = 1 AND ts >= ? GROUP BY plate HAVING days >= 2 ORDER BY days DESC, times DESC LIMIT ?`).all(now() - days * 86400, limit)
        .map((r) => ({ ...r, note: noteOf(r.plate) }));
    } catch { return []; }
  }

  // ---------- 주기 ----------
  async function tick() { try { rest(); } catch (e) { log('휴식 알림 오류', e.message); } try { parkPhoto(); } catch {} try { await meter(); } catch {} try { await nightly(); } catch (e) { log('밤 작업 오류', e.message); } }

  return { onHealth, checkCamera, camStatus, pause, privacy, meter, usage, overBudget, score, scores, rest, parkPhoto, nightly, setNote, notes, noteOf, frequent, tick };
}

module.exports = { create };
