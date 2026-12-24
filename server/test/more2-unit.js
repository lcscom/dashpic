// 추가 기능 2 단위 테스트: 끊긴 구간 메우기 · 보험 제출용 영상(실제 ffmpeg) · 애매한 번호판 자동 재인식 · 블랙박스 자체 점검
//  · 자주 다니는 길 · 위험 구간 · 정기 점검 · 월간 리포트 · 새 기기 로그인 · 자주 가는 곳 제안
const assert = require('assert'), fs = require('fs'), path = require('path'), cp = require('child_process');
const dir = process.argv[2] || '/tmp/m2u'; fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
const db = require('../src/db').open(dir);
let T = Date.parse('2026-12-19T12:00:00+09:00') / 1000;
const C = { liveRec: true, gapFill: true, gapFillDaily: 30, plateAutoReread: true, plateRereadBelow: 55, plateRereadDaily: 5, selfCheck: true, maintAlert: true, monthlyAlert: true, loginAlert: true,
  vision: true, rearRotate180: true, replaySpeedKmh: 0, tailgateKmh: 40, tailgateRatio: 30, pedestrianRatio: 40, liveRecDays: 14, liveRecMaxGb: 0, plateDays: 90 };
const cfg = () => C, now = () => T, raised = [];
const alerts = { raise: (a) => raised.push(a) };
const vision = require('../src/vision').create({ db, env: { DATA_DIR: dir }, cfg, log: () => {}, now });
const cmds = []; let phoneUp = true;
const sendCmd = async (cgi, p, op, to, extra) => { cmds.push({ op, ...extra }); if (!phoneUp) return { ok: false, error: '대시캠 Wi-Fi 미연결' }; return { ok: true, name: `NO20261219-${new Date((extra.ts + 9 * 3600) * 1000).toISOString().slice(11, 19).replace(/:/g, '')}-000001${extra.rear ? 'R' : 'F'}.MP4` }; };
const more = { score: (d) => ({ day: d, km: 10, score: 90, n: { brake: 1, accel: 0, speed: 0, tailgate: 0, pedestrian: 0 } }) };
const m2 = require('../src/more2').create({ db, env: { DATA_DIR: dir }, cfg, log: () => {}, alerts, vision, sendCmd, more, now });
const gps = db.prepare("INSERT OR REPLACE INTO gps (ts, src, fix, lat, lon, kmh) VALUES (?, 'cam', 1, ?, ?, ?)");
const rec = db.prepare("INSERT INTO recs (file, side, ts, dur, size, state) VALUES (?, ?, ?, 60, 1000, 2)");
(async () => {
  // ---- 1 끊긴 구간 메우기 ----
  const t0 = T - 3600;                               // 1시간 전부터 20분 주행
  for (let s = t0; s < t0 + 1200; s += 5) gps.run(s, 37.5 + (s - t0) * 1e-5, 127, 50);
  for (let m = t0; m < t0 + 1200; m += 60) if (m < t0 + 600 || m >= t0 + 780) rec.run(`cam/x${m}.mp4`, 'front', m, );   // 10~13분 빔(3분)
  db.prepare("INSERT INTO clips (name, counter, kind, cam, ts, day, size, on_server) VALUES ('NOx', 1, 'NO', 'F', ?, '2026-12-19', 1, 1)").run(t0 + 720);   // 12분은 경량본이 이미 옴
  const g = m2.gaps(); assert.deepStrictEqual(g, [t0 + 660, t0 + 600], '빈 분 ' + JSON.stringify(g.map((x) => (x - t0) / 60)));
  phoneUp = false; let r = await m2.gapFill(); assert.strictEqual(r.asked, 0); assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM gapreq').get().n, 0, '폰 없으면 기록 안 함(다음에 다시)');
  phoneUp = true; r = await m2.gapFill(); assert.strictEqual(r.asked, 2);
  assert(cmds.filter((c) => c.op === 'uploadAt' && c.lite === true && c.rear === false).length >= 2, '경량본으로 요청');
  r = await m2.gapFill(); assert.strictEqual(r.asked, 0, '같은 분은 다시 안 함');
  C.gapFillDaily = 2; assert.strictEqual((await m2.gapFill()).capped, true); C.gapFillDaily = 30;
  // ---- 3 애매한 번호판 자동 재인식 ----
  const pid = (pl, conf, ts, src = 'live') => Number(db.prepare('INSERT INTO plates (ts, plate, conf, n, side, src) VALUES (?, ?, ?, 2, ?, ?)').run(ts, pl, conf, 'front', src).lastInsertRowid);
  const low = pid('12가3456', 0.4, T - 1200), hi = pid('34나5678', 0.9, T - 1200), orig = pid('56다7890', 0.3, T - 1100, 'orig'), same = pid('78라1234', 0.35, T - 1194);
  cmds.length = 0; r = await m2.autoReread(); assert.strictEqual(r.asked, 1, '같은 장면(8초 안) 두 개는 한 번만');
  assert.strictEqual(cmds[0].op, 'cutAt', '번호판은 4K 원본 ±1.5초 조각'); assert(!cmds[0].lite);
  const done = db.prepare('SELECT plate_id FROM rereq').all().map((x) => x.plate_id);
  assert(done.includes(low) && done.includes(same) && !done.includes(hi) && !done.includes(orig), JSON.stringify(done));
  // ---- 4 블랙박스 자체 점검 ----
  const tele = (o) => m2.selfCheck(o, 60);
  tele({ getdvrstate: { Result: { rec: '1', backcam: '1' } }, getusbsupplystate: { Result: { getusbsupplystate: '1' } }, getdeviceattr: { Result: { softversion: '1.9.118' } }, getsdstate: { Result: { sdused: '224254', sdtotal: '244416' } } });
  assert(!raised.length, '정상: ' + JSON.stringify(raised));
  tele({ getdvrstate: { Result: { rec: '0' } } }); assert(!raised.length, '한 번은 넘김');
  tele({ getdvrstate: { Result: { rec: '0' } } }); assert(raised.some((a) => a.level === 'critical' && a.title.includes('녹화하지')), '주행 중 녹화 멈춤');
  m2.selfCheck({ getdvrstate: { Result: { rec: '0' } } }, 0); m2.selfCheck({ getdvrstate: { Result: { rec: '0' } } }, 0);
  assert.strictEqual(raised.filter((a) => a.title.includes('녹화하지')).length, 1, '정차 중엔 아님');
  tele({ getdvrstate: { Result: { backcam: '0' } } }); assert(raised.some((a) => a.title.includes('후방 카메라')));
  tele({ getusbsupplystate: { Result: { getusbsupplystate: '0' } } }); assert(raised.some((a) => a.title.includes('전원')));
  tele({ getdeviceattr: { Result: { softversion: '1.9.120' } } }); assert(raised.some((a) => a.title.includes('펌웨어') && a.detail.includes('1.9.118 → 1.9.120')));
  assert.strictEqual(m2.selfStatus().sdPct, 92); C.selfCheck = false; const n0 = raised.length; tele({ getdvrstate: { Result: { backcam: '1' } } }); tele({ getdvrstate: { Result: { backcam: '0' } } }); assert.strictEqual(raised.length, n0, '끄면 조용'); C.selfCheck = true;
  // ---- 5 자주 다니는 길 · 10 자주 가는 곳 ----
  db.prepare("INSERT INTO geofences (name, lat, lon, radius_m) VALUES ('집', 37.60, 127.00, 200)").run();
  const trip = db.prepare('INSERT INTO trips (start_ts, end_ts, dist_m, max_kmh, moving_s, start_lat, start_lon, end_lat, end_lon) VALUES (?, ?, 12000, 80, ?, ?, ?, ?, ?)');
  for (let d = 1; d <= 6; d++) {
    const am = Date.parse(`2026-12-${String(10 + d).padStart(2, '0')}T08:10:00+09:00`) / 1000;
    trip.run(am, am + (30 + d) * 60, 1800, 37.6005, 127.0003, 37.5012, 127.0399);                  // 집 → 회사(가칭)
    trip.run(am + 36000, am + 36000 + 40 * 60, 2400, 37.5011, 127.0401, 37.5999, 127.0001);          // 회사 → 집
  }
  const rt = m2.routes(90); assert(rt.length >= 2 && rt[0].n === 6, JSON.stringify(rt.map((x) => [x.from.name, x.to.name, x.n])));
  assert(rt.some((x) => x.from.name === '집' && x.med >= 31 && x.med <= 36));
  const sg = m2.suggestPlaces(90); assert(sg.length === 1 && sg[0].guess === '회사' && sg[0].days === 6, JSON.stringify(sg));   // 집은 이미 등록 → 제안 안 함
  // ---- 6 위험 구간 ----
  const d0 = Date.parse('2026-12-18T09:00:00+09:00') / 1000;
  for (const rep of [0, 1]) [30, 30, 50, 50, 50, 20, 20, 20, 20].forEach((v, i) => gps.run(d0 + rep * 600 + i, 37.55, 127.01 + i * 1e-5, v));
  const dg = m2.danger(30); assert(dg.cells.length >= 1 && dg.cells[0].types.brake >= 2, JSON.stringify(dg).slice(0, 300));
  assert(db.kv.get('dangerDays').includes('2026-12-18'), '지난날은 저장');
  // ---- 7 정기 점검 ----
  let mt = m2.maint(); assert(mt.length === 4 && !mt.some((x) => x.due));
  mt = m2.setMaint([{ name: '타이어 위치 교환', km: 100, days: 0, lastKm: 0 }, { name: '와이퍼', km: 0, days: 30, lastTs: T - 40 * 86400 }]);
  assert(mt.every((x) => x.due), JSON.stringify(mt));
  m2.maintCheck(); assert.strictEqual(raised.filter((a) => a.type === 'maint').length, 2); m2.maintCheck(); assert.strictEqual(raised.filter((a) => a.type === 'maint').length, 2, '한 번만');
  mt = m2.maintDone(mt[0].id); assert(!mt[0].due && mt[0].kmLeft === 100);
  assert.throws(() => m2.setMaint([{ name: 'x', km: 0, days: 0 }]), /하나는/);
  // ---- 8 월간 리포트 ----
  const mo = m2.monthly('2026-12'); assert(mo.trips === 12 && mo.km === 144 && mo.score === 90, JSON.stringify(mo));
  assert.throws(() => m2.monthly('2026-13x'));
  T = Date.parse('2027-01-01T09:30:00+09:00') / 1000; m2.monthlyTick(); m2.monthlyTick();
  assert.strictEqual(raised.filter((a) => a.type === 'monthly').length, 1); assert(raised.find((a) => a.type === 'monthly').title.includes('12월'));
  // ---- 9 새 기기 로그인 ----
  const UA_A = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36', UA_B = 'Mozilla/5.0 (Linux; Android 15; SM-S938N Build/AP3A) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36';
  assert.strictEqual(m2.onLogin({ user: 'admin', ua: UA_A, ip: '1.2.3.4' }), false, '첫 기기');
  assert.strictEqual(m2.onLogin({ user: 'admin', ua: UA_A, ip: '5.6.7.8' }), false, '아는 기기');
  assert.strictEqual(m2.onLogin({ user: 'admin', ua: UA_B, ip: '9.9.9.9' }), true, '새 기기');
  assert(raised.find((a) => a.type === 'login').detail.includes('Android SM-S938N'));
  // ---- 2 보험 제출용 영상(실제 ffmpeg) ----
  const a = T, recDir = path.join(dir, 'rec', 'cam'); fs.mkdirSync(recDir, { recursive: true });
  const seg = '2027-01-01_09-30-00.mp4';
  cp.execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=15:duration=8', '-c:v', 'libx264', '-preset', 'ultrafast', path.join(recDir, seg)]);
  db.prepare("INSERT INTO recs (file, side, ts, dur, size, state) VALUES (?, 'front', ?, 8, 1000, 2)").run('cam/' + seg, a);
  for (let s = a; s < a + 8; s++) gps.run(s, 37.62115, 127.08741, 40 + (s - a));
  db.prepare('INSERT INTO pbox (ts, side, plate, x1, y1, x2, y2) VALUES (?, ?, ?, ?, ?, ?, ?)').run(a + 2, 'front', '12가3456', 0.4, 0.5, 0.5, 0.55);
  const gtxt = m2.graph({ a, b: a + 6, rear: false, rot: true, blur: true, fontFile: '/f.ttf', gps: () => ({ lat: 1, lon: 2, kmh: 3 }), boxes: vision.boxRange(a, a + 6) });
  assert(gtxt.includes('drawbox=x=499') && gtxt.includes("between(t,1.65,2.60)") && gtxt.includes('3 km/h'), gtxt.slice(0, 400));
  const v = await m2.insuranceVideo(a + 1, a + 6);
  const probe = cp.execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', v.file]).toString();
  const pj = JSON.parse(probe); assert.strictEqual(pj.streams[0].width, 1280); assert(Math.abs(+pj.format.duration - 5) < 0.6, probe);
  assert.strictEqual((await m2.insuranceVideo(a + 1, a + 6)).file, v.file, '같은 구간은 그대로');
  await assert.rejects(() => m2.insuranceVideo(a, a + 700), /10분/);
  await assert.rejects(() => m2.insuranceVideo(a + 100, a + 160), /전방 영상/);
  // ---- 고도화: 영상 상태(기다리지 않기) ----
  let vs = m2.videoState(a + 2, a + 7); assert(vs.building || vs.ready, JSON.stringify(vs));
  for (let i = 0; i < 60 && !vs.ready; i++) { await new Promise((ok) => setTimeout(ok, 500)); vs = m2.videoState(a + 2, a + 7); }
  assert(vs.ready && vs.size > 1000, '다 만들면 ready');
  vs = m2.videoState(a + 300, a + 360); for (let i = 0; i < 20 && vs.building; i++) { await new Promise((ok) => setTimeout(ok, 200)); vs = m2.videoState(a + 300, a + 360); }
  assert(/전방 영상/.test(vs.error || ''), '실패 사유: ' + JSON.stringify(vs));
  // ---- 고도화: 기기 목록·잊기 ----
  assert(m2.devices().length === 2); assert.strictEqual(m2.forgetDevice('admin', m2.devices()[1].fp), 1); assert.strictEqual(m2.onLogin({ user: 'admin', ua: UA_B, ip: '9.9.9.9' }), true, '잊으면 다시 알림');
  // ---- 고도화: 블랙박스 시계 어긋남 ----
  for (let i = 0; i < 4; i++) db.prepare("INSERT INTO recs (file, side, ts, dur, size, state, shift) VALUES (?, 'front', ?, 60, 1, 2, 95)").run('cam/s' + i + '.mp4', T - 600 + i * 60);
  assert.strictEqual(m2.clockCheck(), 95); assert(raised.some((a) => a.title.includes('시계가 95초')), '시계 알림'); assert.strictEqual(m2.selfStatus().clock, 95);
  // ---- 고도화: 다시 읽기 = 새 앱은 4K 원본 조각(cutAt), 옛 앱은 1분 원본(uploadAt) ----
  cmds.length = 0; let rr = await m2.reread(T - 50, false); assert(rr.ok && rr.cut === true && cmds[0].op === 'cutAt', JSON.stringify(cmds));
  const sc2 = sendCmd; let old = true;
  const m2o = require('../src/more2').create({ db, env: { DATA_DIR: dir }, cfg, log: () => {}, alerts, vision, now, sendCmd: async (c, p, op, to, ex) => { if (op === 'cutAt' && old) { cmds.push({ op, ...ex }); return { ok: false, error: '허용되지 않은 명령: ' }; } return sc2(c, p, op, to, ex); } });
  cmds.length = 0; rr = await m2o.reread(T - 50, true); assert(rr.ok && !rr.cut && cmds.map((c) => c.op).join() === 'cutAt,uploadAt' && cmds[1].rear === true, JSON.stringify(cmds));
  // 원본 조각 이름 → 작업(시각 = 원본 시작 + 조각 시작 ms), 결과는 그 자리의 '못 읽음' 기록에 번호를 채움
  assert.strictEqual(vision.queueCut('NO20270101-092959-000001F~8500.mp4'), true); assert.strictEqual(vision.queueCut('../x~1.mp4'), false);
  const cj = db.prepare("SELECT ts, side FROM cjobs WHERE name = 'NO20270101-092959-000001F~8500.mp4'").get();
  assert.strictEqual(cj.ts, Math.round(Date.parse('2027-01-01T09:29:59+09:00') / 1000 + 8.5)); assert.strictEqual(cj.side, 'front');
  const live = Number(db.prepare("INSERT INTO plates (ts, plate, conf, n, side, src, ok) VALUES (?, '', 0, 1, 'front', 'live', 0)").run(cj.ts + 1).lastInsertRowid);
  const res = vision.done({ id: 'clip:NO20270101-092959-000001F~8500.mp4', plates: [{ plate: '34노1060', conf: 0.93, t: cj.ts + 1, n: 4 }] });
  assert(res.ok && res.fixed === 1, JSON.stringify(res));
  const fixedRow = db.prepare('SELECT plate, src, raw FROM plates WHERE id = ?').get(live);
  assert(fixedRow.plate === '34노1060' && fixedRow.src === 'orig' && db.prepare('SELECT ok FROM plates WHERE id = ?').get(live).ok === 1, JSON.stringify(fixedRow));
  console.log('MORE2 UNIT PASS'); process.exit(0);
})().catch((e) => { console.error('MORE2 UNIT FAIL', e); process.exit(1); });
