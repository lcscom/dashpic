// 추가 기능 단위 테스트: 카메라 상태(멈춤·가림·흐림) · 녹화 멈춤·프라이버시 구역 · 라이브 데이터·월 예산 · 운전 점수 · 휴식 알림
//  · 주차 위치 사진(1초 사진) · 밤 작업·주간 요약 · 번호판 메모·자주 본 차
const assert = require('assert'), fs = require('fs'), path = require('path');
const dir = process.argv[2] || '/tmp/mu'; fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
const db = require('../src/db').open(dir);
let T = Date.parse('2026-12-19T10:00:00+09:00') / 1000;   // 낮
const C = { camHealthAlert: true, camDarkLevel: 12, camBlurLevel: 40, privacyZones: '', liveMonthGb: 0, restAlertMin: 120, weeklyAlert: true, replaySpeedKmh: 0, frameQuality: 3, frameDays: 7, frameMaxGb: 0, tailgateKmh: 40, tailgateRatio: 30, pedestrianRatio: 40,
  vision: true, liveRecDays: 14, liveRecMaxGb: 0, plateDays: 90, logbookPlate: '' };
const cfg = () => C, now = () => T, raised = [], logs = [];
const alerts = { raise: (a) => raised.push(a) };
const frames = require('../src/frames').create({ env: { DATA_DIR: dir, FRAME_SRC: '/x' }, cfg, log: () => {}, now });
const vision = require('../src/vision').create({ db, env: { DATA_DIR: dir }, cfg, log: () => {}, now });
let rec = true, mtxBytes = 0;
const mediamtx = { recording: () => rec, pathInfo: async () => ({ ok: true, ready: true, bytes: mtxBytes }) };
const journalState = { cur: null, spot: null };
const journal = { current: () => journalState.cur, spot: () => journalState.spot, setSpotPhoto: (photo, ts) => { journalState.spot = { photo, ts }; } };
const built = [];
const scene = { timelapse: async (d) => built.push('tl:' + d), events: () => [] };
const highlight = { build: async (d) => built.push('hl:' + d) };
const m = require('../src/more').create({ db, cfg, log: (...a) => logs.push(a.join(' ')), alerts, frames, vision, scene, highlight, mediamtx, journal, now });
const gps = db.prepare("INSERT OR REPLACE INTO gps (ts, src, fix, lat, lon, kmh) VALUES (?, 'cam', 1, ?, ?, ?)");
(async () => {
  // ---- 2 카메라 상태 ----
  for (let i = 0; i < 60; i++) { gps.run(T - 600 + i * 10, 37.5, 127, 60); m.onHealth(T - 600 + i * 10, { sharp: 900, bright: 120, same: 0, n: 10 }); }
  assert(!raised.some((a) => a.type === 'camhealth'), '정상');
  for (let i = 0; i < 7; i++) m.onHealth(T - 60 + i * 10, { sharp: 900, bright: 120, same: 9, n: 10 });
  assert(raised.some((a) => a.type === 'camhealth' && a.title.includes('멈춰')), '주행 중 화면 멈춤');
  T += 700; for (let i = 0; i < 60; i++) { gps.run(T - 600 + i * 10, 37.5, 127, 60); m.onHealth(T - 600 + i * 10, { sharp: 12, bright: 5, same: 0, n: 10 }); }
  assert(raised.some((a) => a.title.includes('어둡')) && raised.some((a) => a.title.includes('흐립')), '가림·흐림: ' + raised.map((a) => a.title).join('/'));
  const nCam = raised.filter((a) => a.type === 'camhealth').length; m.checkCamera(); assert.strictEqual(raised.filter((a) => a.type === 'camhealth').length, nCam, '같은 문제는 6시간에 한 번');
  assert(m.camStatus().bright === 5);
  // ---- 3 프라이버시 ----
  assert.strictEqual(m.privacy().on, false);
  m.pause(30); assert(m.privacy().on && m.privacy().why.includes('잠시 멈춤'));
  assert.throws(() => m.pause(2)); m.pause(0); assert.strictEqual(m.privacy().on, false, '해제');
  db.prepare("INSERT INTO geofences (name, lat, lon, radius_m) VALUES ('집', 37.5, 127.0, 150)").run();
  db.kv.set('car', { lat: 37.5005, lon: 127.0 }); C.privacyZones = '집, 회사';
  assert(m.privacy().on && m.privacy().zone === '집', '프라이버시 구역 안');
  db.kv.set('car', { lat: 37.51, lon: 127.0 }); assert.strictEqual(m.privacy().on, false, '구역 밖');
  // ---- 4 라이브 데이터 ----
  mtxBytes = 1e9; await m.meter(); mtxBytes = 3e9; await m.meter(); mtxBytes = 0.5e9; await m.meter();   // 다시 열리면 0부터
  let u = m.usage(3); assert.strictEqual(u.days.at(-1).bytes, 2.5e9, '하루 합계: ' + u.days.at(-1).bytes);
  assert.strictEqual(m.overBudget(), false); C.liveMonthGb = 2; assert.strictEqual(m.overBudget(), true);
  assert(raised.some((a) => a.type === 'data')); m.overBudget(); assert.strictEqual(raised.filter((a) => a.type === 'data').length, 1, '한 달에 한 번');
  rec = false; assert.strictEqual(await m.meter(), null); C.liveMonthGb = 0;
  // ---- 5 운전 점수 ----
  const d0 = Date.parse('2026-12-18T09:00:00+09:00') / 1000;
  db.prepare('INSERT INTO trips (start_ts, end_ts, dist_m, max_kmh) VALUES (?, ?, 20000, 90)').run(d0, d0 + 1800);
  const sp = [30, 30, 50, 50, 50, 20, 20, 20, 20];   // 50→20: 급제동
  sp.forEach((v, i) => gps.run(d0 + i, 37.5, 127 + i * 0.0001, v));
  const sc = m.score('2026-12-18'); assert(sc.score != null && sc.score < 100 && sc.n.brake >= 1 && sc.km === 20, JSON.stringify(sc));
  assert.strictEqual(m.score('2026-12-10').score, null, '주행 없는 날');
  assert.strictEqual(m.scores(5).length, 5);
  // ---- 6 휴식 알림 ----
  T = Date.parse('2026-12-19T15:00:00+09:00') / 1000;
  for (let s = T - 130 * 60; s <= T; s += 60) gps.run(s, 37.5, 127, 80);
  assert.strictEqual(m.rest(), 130); assert(raised.some((a) => a.type === 'rest' && a.title.includes('2시간 10분')));
  assert.strictEqual(m.rest(), null, '1시간 안엔 다시 안 함');
  for (let s = T + 60; s <= T + 700; s += 60) gps.run(s, 37.5, 127, 0); T += 700; assert.strictEqual(m.rest(), null, '쉬면 끝');
  // ---- 8 주차 위치 사진 ----
  const JPG = fs.readFileSync(path.join(__dirname, 'frame.jpg'));
  for (let s = T - 30; s <= T; s++) { const f = frames.fileOf(s); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JPG); }
  journalState.cur = { from: T - 5 };
  assert.strictEqual(m.parkPhoto(), T - 5); assert.strictEqual(journalState.spot.photo, 'frame:' + (T - 5));
  assert.strictEqual(m.parkPhoto(), null, '이미 있음');
  journalState.spot = { photo: 'x.jpg', ts: T }; assert.strictEqual(m.parkPhoto(), null, '폰 사진이 있으면 그대로');
  // ---- 9 밤 작업·주간 요약 ----
  T = Date.parse('2026-12-20T01:00:00+09:00') / 1000; await m.nightly();
  assert.deepStrictEqual(built, ['tl:2026-12-19', 'hl:2026-12-19']); await m.nightly(); assert.strictEqual(built.length, 2, '하루 한 번');
  T = Date.parse('2026-12-20T21:05:00+09:00') / 1000; await m.nightly();   // 일요일
  assert(raised.some((a) => a.type === 'weekly' && a.title.includes('이번 주 요약')), '주간 요약');
  // ---- 10 번호판 메모·자주 본 차 ----
  const ins = db.prepare('INSERT INTO plates (ts, plate, conf, n) VALUES (?, ?, 0.9, 2)');
  ins.run(T - 86400 * 3, '12가3456'); ins.run(T - 86400, '12가3456'); ins.run(T - 100, '12가3456'); ins.run(T - 50, '99하9999');
  assert.deepStrictEqual(m.frequent(30).map((r) => [r.plate, r.days, r.times]), [['12가3456', 3, 3]], '서로 다른 날 2일 이상');
  m.setNote('12가 3456', '옆집 <b>'); assert.strictEqual(m.notes()['12가3456'], '옆집 b');
  assert.strictEqual(m.frequent(30)[0].note, '옆집 b');
  assert.throws(() => m.setNote('abc', 'x')); m.setNote('12가3456', ''); assert.strictEqual(m.noteOf('12가3456'), null, '비우면 지움');
  // ---- 화면 아래 글자 띠(OSD)에서 읽힌 가짜 번호판 정리 ----
  const pid = (pl, ts) => Number(db.prepare('INSERT INTO plates (ts, plate, conf, n, side) VALUES (?, ?, 0.4, 2, ?)').run(ts, pl, 'front').lastInsertRowid);
  const box = db.prepare('INSERT INTO pbox (ts, side, plate, x1, y1, x2, y2) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const fake = pid('191우5619', T - 10), real = pid('34나5678', T - 10);
  box.run(T - 10, 'front', '191우5619', 0.05, 0.9, 0.4, 0.97); box.run(T - 10, 'front', '34나5678', 0.4, 0.55, 0.5, 0.6);
  assert.strictEqual(vision.purgeOsd(0.15), 1);
  assert(!db.prepare('SELECT 1 FROM plates WHERE id = ?').get(fake) && db.prepare('SELECT 1 FROM plates WHERE id = ?').get(real), '띠 안만 지움');
  assert.strictEqual(vision.purgeOsd(0), 0, '0이면 끔');
  console.log('MORE UNIT PASS'); process.exit(0);
})().catch((e) => { console.error('MORE UNIT FAIL', e); process.exit(1); });
