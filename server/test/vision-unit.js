// 인식 결과 저장 단위 테스트: 조각 경계 중복 합치기 · 내 차 제외 · 따라오는 차 알림 · 충격 알림에 번호판 · 보존 · 밀릴 때 최신 먼저
const assert = require('assert'), fs = require('fs'), path = require('path');
const dir = process.argv[2] || '/tmp/vu'; fs.mkdirSync(dir, { recursive: true });
const db = require('../src/db').open(dir);
let T = 2000000000;
const C = { rearRotate180: true, tailgateKmh: 40, tailgateRatio: 30, pedestrianRatio: 40, vision: true, visionFps: 2, visionObjects: true, visionPlates: true, plateMinConf: 30, plateDays: 90, followAlert: true, liveRecDays: 14, liveRecMaxGb: 0, logbookPlate: '12가 3456' };
const raised = [], sent = [];
const clipFiles = {};
const v = require('../src/vision').create({ db, env: { DATA_DIR: dir }, cfg: () => C, log: () => {}, now: () => T, probe: () => 60, clipFile: (n) => clipFiles[n] || null,
  alerts: { raise: (a) => raised.push(a) }, broadcast: (o) => sent.push(o) });
const seg = (i, ts) => { db.prepare('INSERT INTO recs (file, side, ts, dur, size) VALUES (?, ?, ?, 60, 1000)').run(`cam/2026-12-19_00-${String(i).padStart(2, '0')}-00-000000.mp4`, 'front', ts); return `cam/2026-12-19_00-${String(i).padStart(2, '0')}-00-000000.mp4`; };
const gps = (ts, lat, lon) => db.prepare('INSERT INTO gps (ts, src, fix, lat, lon) VALUES (?, ?, 1, ?, ?)').run(ts, 'cam', lat, lon);
const IMG = Buffer.from('jpgdata').toString('base64');

// 1 조각 경계: 59초·61초에 같은 번호판 → 한 건(n 합침, 더 확실한 사진으로)
const t0 = T - 3600;
gps(t0 + 59, 37.50, 127.00); gps(t0 + 61, 37.50, 127.00);
let r = v.done({ id: seg(0, t0), plates: [{ t: t0 + 59, plate: '34나5678', conf: 0.5, n: 2, img: IMG }] }); assert.strictEqual(r.plates, 1);
r = v.done({ id: seg(1, t0 + 60), plates: [{ t: t0 + 61, plate: '34나5678', conf: 0.9, n: 3, img: Buffer.from('better').toString('base64') }] });
let rows = v.plateList({ q: '5678' });
assert.strictEqual(rows.length, 1, '경계 중복 합침'); assert.strictEqual(rows[0].n, 5); assert.strictEqual(rows[0].conf, 0.9);
assert.strictEqual(fs.readFileSync(v.imgPath(rows[0].id)).toString(), 'better', '더 확실한 사진으로 교체');
assert(sent.some((o) => o.t === 'plates' && o.list[0].plate === '34나5678'), '실시간 화면에 새 번호판 알림');
// 2 내 차(운행기록부 번호, 띄어쓰기 무시)와 앞자리 빠진 읽기는 저장 안 함
r = v.done({ id: seg(2, t0 + 120), plates: [{ t: t0 + 130, plate: '12가3456', conf: 0.9, n: 3 }, { t: t0 + 131, plate: '2가3456', conf: 0.9, n: 3 }] });
assert.strictEqual(r.plates, 0, '내 차 제외');
// 3 충격 알림 앞뒤 1분 번호판을 알림에 붙임
db.prepare("INSERT INTO alerts (ts, type, level, title, detail) VALUES (?, 'impact', 'critical', '충격', '세기 3')").run(t0 + 600);
v.done({ id: seg(3, t0 + 580), plates: [{ t: t0 + 590, plate: '56다7890', conf: 0.8, n: 2 }, { t: t0 + 630, plate: '78라1234', conf: 0.8, n: 2 }] });
const imp = db.prepare("SELECT detail FROM alerts WHERE type = 'impact'").get().detail;
assert.strictEqual(imp, '세기 3 · 주변 번호판 56다7890 · 78라1234', imp);
// 4 따라오는 차: 30분 안에 따로 3번, 10분 넘게, 3km 넘게 떨어진 곳 → 알림 한 번
T = t0 + 3000; const f0 = T - 1500;
gps(f0, 37.50, 127.00); gps(f0 + 700, 37.53, 127.00); gps(f0 + 1400, 37.56, 127.00);
v.done({ id: seg(10, f0 - 5), plates: [{ t: f0, plate: '99하9999', conf: 0.8, n: 2 }] });
v.done({ id: seg(11, f0 + 695), plates: [{ t: f0 + 700, plate: '99하9999', conf: 0.8, n: 2 }] });
assert(!raised.some((a) => a.type === 'follow'), '두 번은 아직');
v.done({ id: seg(12, f0 + 1395), plates: [{ t: f0 + 1400, plate: '99하9999', conf: 0.8, n: 2 }] });
const fol = raised.filter((a) => a.type === 'follow'); assert.strictEqual(fol.length, 1, '따라오는 차 알림'); assert(fol[0].title.includes('99하9999') && fol[0].detail.includes('6.7km'), fol[0].detail);
v.done({ id: seg(13, f0 + 1450), plates: [{ t: f0 + 1460, plate: '99하9999', conf: 0.8, n: 2 }] });
assert.strictEqual(raised.filter((a) => a.type === 'follow').length, 1, '같은 차는 2시간에 한 번');
// 가까운 곳에서만 여러 번(정체·주차장) → 알림 없음
gps(f0 + 100, 37.50, 127.001); gps(f0 + 800, 37.5001, 127.001); gps(f0 + 1450, 37.5002, 127.001);
for (const [i, dt] of [[20, 100], [21, 800], [22, 1450]]) v.done({ id: seg(i, f0 + dt - 5), plates: [{ t: f0 + dt, plate: '11거1111', conf: 0.8, n: 2 }] });
assert(!raised.some((a) => a.title.includes('11거1111')), '같은 동네에서만 → 알림 없음');
C.followAlert = false;
// 5 밀리면 최신 먼저
for (let i = 30; i < 70; i++) seg(i, t0 + 10000 + i * 60);
let j = v.next(); assert.strictEqual(j.id, `cam/2026-12-19_00-69-00-000000.mp4`, '대기 30개 넘으면 최신부터');
// 비슷한 번호(한 글자 오인식)도 찾기
const { nearMatch } = require('../src/vision');
assert(nearMatch('34나5678', '5678') && nearMatch('34나5678', '5679') && nearMatch('34나5678', '34다5678') && !nearMatch('34나5678', '1111') && !nearMatch('34나5678', '9989'));
assert.deepStrictEqual(v.plateList({ q: '34다5678', fuzzy: true }).map((x) => x.plate), ['34나5678'], '한 글자 다른 번호도');
assert.strictEqual(v.plateList({ q: '34다5678' }).length, 0);
// 보관한 조각은 보존 기간이 지나도 남음
const kept = seg(90, T - 20 * 86400); seg(91, T - 20 * 86400 + 60); v.setKeep(T - 20 * 86400 - 1, T - 20 * 86400 + 1, true);
v.retention(); const left = db.prepare('SELECT file FROM recs WHERE ts < ?').all(T - 15 * 86400).map((r) => r.file);
assert.deepStrictEqual(left, [kept], '보관한 것만 남음');
// 영상 위험: 앞차 근접(40km/h 이상·폭 30% 이상·2초 이상) · 보행자 근접 · 번호판 상자(내 차 제외) · 후방은 180° 돌려 인식
const h0 = T - 7200;
db.prepare("INSERT INTO recs (file, side, ts, dur, size) VALUES ('cam/2026-12-19_05-00-00-000000.mp4', 'rear', ?, 60, 1000)").run(h0 - 100);
const jr = db.prepare("SELECT * FROM recs WHERE side = 'rear'").get();
db.prepare('UPDATE recs SET state = 2'); db.prepare("UPDATE recs SET state = 0 WHERE side = 'rear'").run(); db.prepare("UPDATE recs SET state = 2 WHERE side != 'rear'").run();
const jobR = v.next(); assert.strictEqual(jobR.rotate, 180, '후방 조각은 돌려서'); C.rearRotate180 = false; db.prepare("UPDATE recs SET state = 0 WHERE side = 'rear'").run(); assert.strictEqual(v.next().rotate, 0); C.rearRotate180 = true;
const fseg = seg(80, h0);
const gpsH = [];
for (let i = 0; i < 20; i++) gpsH.push([h0 + i, 37.5, 127, i < 10 ? 60 : 20]);
v.done({ id: fseg, objs: [[h0 + 2, { car: 1, fv: 0.35 }], [h0 + 3, { car: 1, fv: 0.4 }], [h0 + 4, { car: 1, fv: 0.38 }], [h0 + 6, { car: 1, fv: 0.5 }], [h0 + 12, { car: 1, fv: 0.6 }], [h0 + 13, { car: 1, fv: 0.6 }], [h0 + 15, { person: 1, ph: 0.5 }], [h0 + 16, { person: 1, ph: 0.2 }]],
  boxes: [[h0 + 2.5, '34나5678', 0.4, 0.6, 0.5, 0.65], [h0 + 2.5, '12가3456', 0, 0, 0.1, 0.1], [h0 + 3, '<x>', 0, 0, 1, 1]] });
const hz = v.hazards(h0, h0 + 20, gpsH);
assert.deepStrictEqual(hz.map((x) => [x[0] - h0, x[1]]), [[2, 'tailgate'], [15, 'pedestrian']], '앞차 근접(2~4초, 6초는 1초뿐·12초는 저속)·보행자: ' + JSON.stringify(hz));
assert.strictEqual(hz[0][2], '앞차 근접 60km/h');
const bx = v.boxRange(h0, h0 + 20); assert.deepStrictEqual(bx, [[h0 + 2.5, 'front', '34나5678', 0.4, 0.6, 0.5, 0.65]], '상자: 형식·내 차 걸러냄');
assert.deepStrictEqual(v.objsRange(h0 + 3, h0 + 4)[0].slice(-2), [0.4, 0]);
// 화면 글자(OSD)로 시각 맞추기: 파일 시각보다 화면 시각이 7초 늦음 → 조각·결과 7초 옮김 · 위치 없는 곳은 OSD 좌표로 채움
const o0 = T - 5000; const osSeg = seg(95, o0);
db.prepare('UPDATE recs SET state = 2 WHERE file != ?').run(osSeg);
r = v.done({ id: osSeg, plates: [{ t: o0 + 20, plate: '77머7777', conf: 0.9, n: 3 }], osd: [{ off: 0, epoch: o0 + 7, lat: 37.62, lon: 127.0876, kmh: 35 }, { off: 10, epoch: o0 + 17 }, { off: 20, epoch: o0 + 27, lat: 37.621, lon: 127.088 }, { off: 30, epoch: o0 + 999 }] });
assert.strictEqual(db.prepare('SELECT ts, shift FROM recs WHERE file = ?').get(osSeg).ts, o0 + 7, '화면 시각으로 맞춤');
assert.strictEqual(v.plateList({ q: '7777' })[0].ts, o0 + 27, '결과 시각도 옮김');
const og = db.prepare("SELECT ts, lat, lon, kmh FROM gps WHERE src = 'osd' ORDER BY ts").all();
assert.deepStrictEqual(og.map((x) => [x.ts - o0, x.lat, x.kmh]), [[7, 37.62, 35], [27, 37.621, null]], 'OSD 좌표로 위치 채움: ' + JSON.stringify(og));
const osSeg2 = seg(96, o0 + 100);
v.done({ id: osSeg2, osd: [{ off: 0, epoch: o0 + 100 + 400 }, { off: 10, epoch: o0 + 120 }] });
assert.strictEqual(db.prepare('SELECT ts FROM recs WHERE file = ?').get(osSeg2).ts, o0 + 100, '서로 안 맞는 화면 시각은 무시');
// 원본으로 다시 읽기: 원본이 서버에 올라오면 맨 먼저 처리 → 가까운 시각 비슷한 라이브 판독(두 글자 다름)을 고침
const oc = T - 4000; seg(97, oc - 30);
v.done({ id: `cam/2026-12-19_00-97-00-000000.mp4`, plates: [{ t: oc, plate: '155소3125', conf: 0.7, n: 3 }] });
const nmc = (s) => `NO${new Date((s + 9 * 3600) * 1000).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}-000001R.MP4`;
assert(v.queueClip(nmc(oc - 20), '다시 읽기')); assert(!v.queueClip('bad.mp4'));
db.prepare('UPDATE recs SET state = 2').run();
assert.strictEqual(v.next(), null, '원본이 아직 안 올라옴');
clipFiles[nmc(oc - 20)] = path.join(dir, 'clips', 'x.MP4');
const cj = v.next(); assert(cj && cj.id === 'clip:' + nmc(oc - 20) && cj.rotate === 180 && cj.objects === false && cj.osd === false && cj.fps >= 3, JSON.stringify(cj));
r = v.done({ id: cj.id, plates: [{ t: oc + 1, plate: '155소3426', conf: 0.95, n: 6 }, { t: oc + 5, plate: '22버2222', conf: 0.9, n: 2 }] });
assert.deepStrictEqual([r.fixed, r.added], [1, 1]);
const fx = v.plateList({ q: '155소' })[0]; assert.strictEqual(fx.plate, '155소3426'); assert.strictEqual(fx.src, 'orig'); assert(fx.raw.includes('155소3125'), fx.raw);
assert(sent.some((x) => x.t === 'platesFixed' && x.fixed === 1));
assert.strictEqual(v.stats().clips.done, 1);
// 5-1 같은 차를 다르게 읽은 것 합치기: 새로 들어올 때(더 확실한 쪽 번호로) · 예전 기록 정리
{
  const { sameCar } = require('../src/vision');
  assert(sameCar('175도4725', '215도4725') && sameCar('21도4725', '175도4725') && sameCar('서울12가3456', '12가3456'));
  assert(!sameCar('12가3456', '34나7890') && !sameCar('175도4125', '321나4125'));
  const m0 = T - 3000; const ms1 = seg(98, m0), ms2 = seg(99, m0 + 60);
  v.done({ id: ms1, plates: [{ t: m0 + 50, plate: '215도4725', conf: 0.6, n: 2 }] });
  v.done({ id: ms2, plates: [{ t: m0 + 70, plate: '175도4725', conf: 0.9, n: 3 }, { t: m0 + 75, plate: '88허1234', conf: 0.9, n: 2 }] });
  const got = v.plateList({ q: '4725' });
  assert.strictEqual(got.length, 1, JSON.stringify(got)); assert.strictEqual(got[0].plate, '175도4725'); assert.strictEqual(got[0].n, 5);
  db.prepare("INSERT INTO plates (ts, plate, conf, n, raw, side, file, img) VALUES (?, '315도4725', 0.5, 1, '', 'front', 'x', 0), (?, '116도4125', 0.7, 1, '', 'front', 'x', 0), (?, '211도4125', 0.8, 1, '', 'front', 'x', 0)").run(m0 + 80, m0 + 400, m0 + 420);
  assert.strictEqual(v.mergeSimilar(m0 - 10), 2);
  assert.deepStrictEqual(v.plateList({ q: '4725' }).map((x) => x.plate), ['175도4725']);
  assert.deepStrictEqual(v.plateList({ q: '4125' }).map((x) => x.plate), ['211도4125']);
  for (const x of v.plateList({ q: '4' })) if (x.ts >= m0) v.removePlate(x.id);
  v.removePlate(v.plateList({ q: '88허' })[0]?.id || 0);
}
// 5-4 못 읽은 번호판: 번호로 보이지 않고, 원본으로 확인되면 번호가 붙는다
{
  const u0 = T - 5700, uf = seg(77, u0);
  v.done({ id: uf, plates: [{ t: u0 + 20, plate: '', conf: 0, n: 3, ok: false, img: Buffer.from('a').toString('base64') }, { t: u0 + 23, plate: '', ok: false }] });
  const all = v.plateList({ unread: true, from: u0, to: u0 + 60 }); assert.strictEqual(all.length, 1, JSON.stringify(all)); assert.strictEqual(all[0].ok, 0);
  assert.strictEqual(v.plateList({ from: u0, to: u0 + 60 }).length, 0, '목록엔 안 나옴'); assert(v.stats().plates.unread >= 1);
  const d = new Date((u0 + 19 + 32400) * 1000).toISOString().replace(/[-:]/g, ''), cut = `NO${d.slice(0, 8)}-${d.slice(9, 15)}-000001F~0.mp4`;
  assert(v.queueCut(cut)); v.done({ id: 'clip:' + cut, plates: [{ t: u0 + 20, plate: '64저9569', conf: 0.95, ok: true }] });
  const got = v.plateList({ unread: true, from: u0, to: u0 + 60 }); assert.deepStrictEqual(got.map((x) => [x.plate, x.ok, x.src]), [['64저9569', 1, 'orig']]);
  v.removePlate(got[0].id);
}
// 5-5 예전 인식기의 '원본 확인' 기록도 다시 확인: 확인되면 고치고, 안 되면 번호에서 뺀다
{
  const add = (ts, pl) => Number(db.prepare("INSERT INTO plates (ts, plate, conf, n, raw, side, file, img, src) VALUES (?, ?, 0.9, 1, '052 6985', 'front', 'clip:x', 1, 'orig')").run(ts, pl).lastInsertRowid);
  const p1 = add(T - 9000, '052우6985'), p2 = add(T - 9500, '597고3673');
  v.done({ id: 'crops:9:1', items: [{ id: p1, plate: '323우6985', conf: 0.95 }, { id: p2, plate: null, conf: 0 }] });
  const get = (id) => ({ ...db.prepare('SELECT plate, ok FROM plates WHERE id = ?').get(id) });
  assert.deepStrictEqual(get(p1), { plate: '323우6985', ok: 1 }); assert.strictEqual(get(p2).ok, 0);
  v.removePlate(p1); v.removePlate(p2);
}
// 5-3 지금 찍기 원본 사진 → 사진 작업 → 번호판 저장, 사진은 남김
{
  const n = 'ORIG_20261224-080900-123_F.jpg', od = path.join(dir, 'snaps', 'orig');
  assert.strictEqual(v.queuePhoto('../x.jpg'), false);
  fs.mkdirSync(od, { recursive: true }); fs.writeFileSync(path.join(od, n), 'jpg');
  assert(v.queuePhoto(n));
  const j = v.next(); assert.strictEqual(j.kind, 'photo'); assert.strictEqual(j.file, path.join('snaps', 'orig', n)); assert.strictEqual(j.ts, Date.parse('2026-12-24T08:09:00+09:00') / 1000);
  const r = v.done({ id: j.id, plates: [{ t: j.ts, plate: '78나1122', conf: 0.95, n: 2 }] }); assert.strictEqual(r.added, 1);
  const x = v.plateList({ q: '1122' })[0]; assert.strictEqual(x.plate, '78나1122'); assert(fs.existsSync(path.join(od, n)));
  v.removePlate(x.id);
  v.queuePhoto(n); fs.unlinkSync(path.join(od, n)); const k = v.next(); assert(!k || k.kind !== 'photo', '지워진 사진은 건너뜀');
}
// 5-2 전체 다시 읽기: 녹화 남은 조각은 통째로(예전 판독 지우고 새로), 녹화 없는 번호판은 사진으로
{
  db.prepare('UPDATE recs SET state = 2, redo = 0').run();
  const r0 = T - 2500, rf = seg(91, r0);
  fs.mkdirSync(path.join(dir, 'rec', 'cam'), { recursive: true }); fs.writeFileSync(path.join(dir, 'rec', rf), 'x');
  v.done({ id: rf, plates: [{ t: r0 + 10, plate: '328로6985', conf: 0.7, n: 2, img: Buffer.from('a').toString('base64') }] });
  // 녹화가 없는 번호판(사진만)
  const lone = Number(db.prepare("INSERT INTO plates (ts, plate, conf, n, raw, side, file, img) VALUES (?, '23아8985', 0.6, 1, '', 'front', 'cam/gone.mp4', 1)").run(r0 + 500).lastInsertRowid);
  const lp = v.imgPath(lone); fs.mkdirSync(path.dirname(lp), { recursive: true }); fs.writeFileSync(lp, 'jpg');
  db.prepare('UPDATE recs SET state = 2').run(); db.prepare('DELETE FROM cjobs').run();
  const st = v.startReread(0);
  assert.strictEqual(st.recs >= 1, true); assert.strictEqual(st.crops, 1, JSON.stringify(st));
  assert.strictEqual(v.rereadStatus().running, true);
  // 새 조각이 먼저: 다시 읽을 것만 있으면 사진 묶음 → 조각
  const j1 = v.next(); assert.strictEqual(j1.kind, 'crops'); assert.deepStrictEqual(j1.items.map((x) => x.id), [lone]);
  v.done({ id: j1.id, items: [{ id: lone, plate: '323우6985', conf: 0.88 }] });
  assert.strictEqual(v.plateList({ q: '6985' }).find((x) => x.id === lone).plate, '323우6985');
  let j2; while ((j2 = v.next()) && j2.id !== rf) v.done({ id: j2.id, plates: [] });
  assert(j2, '다시 읽을 조각');
  v.done({ id: rf, plates: [{ t: r0 + 10, plate: '323우6985', conf: 0.85, n: 4 }] });
  const got = v.plateList({ q: '6985' });
  assert(!got.some((x) => x.plate === '328로6985'), '예전 판독은 지움: ' + JSON.stringify(got));
  assert.strictEqual(v.rereadStatus().running, false);
  for (const x of got) v.removePlate(x.id);
}
// 6 보존: 번호판 날수 지나면 사진과 함께 지움
const old = rows[0].id; T += 91 * 86400;
v.retention(); assert(!fs.existsSync(v.imgPath(old) || '/nope'), '사진도 지움'); assert.strictEqual(v.plateList({}).length, 0);
console.log('VISION UNIT PASS');
