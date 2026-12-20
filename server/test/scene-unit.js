// 장면 분석 단위 테스트(헤이홈 방식): 분 묶음을 넘는 이벤트 · 주차 중만 · 화면 전체 변화(주행) 제외 · 사물 확정·정지 물체 제외
//  · AI 판독(가짜 OpenAI 호환 서버)·접촉 알림 · 하루 요약 · 타임랩스(실제 ffmpeg)
const assert = require('assert'), fs = require('fs'), path = require('path');
const dir = process.argv[2] || '/tmp/su'; fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
const db = require('../src/db').open(dir);
let T = Math.floor(Date.now() / 1000);
const C = { driveCaptionMin: 5, vision: true, sceneEnabled: true, visionObjects: true, rearRotate180: true, motionSens: 1.5, motionMinSec: 2, motionEndSec: 5, motionMaxSec: 300,
  sceneAlert: true, sceneAlertTargets: 'person,moto,bike', aiDescribe: true, aiBaseUrl: 'http://ai.local/v1', aiModel: 'vlm', aiApiKey: 'k', aiTimeoutSec: 10, dailySummary: true, frameDays: 7, plateDays: 90, frameQuality: 3, frameMaxGb: 0 };
const cfg = () => C;
const frames = require('../src/frames').create({ env: { DATA_DIR: dir, FRAME_SRC: '/x' }, cfg, log: () => {}, now: () => T });
const raised = [], sent = [], aiCalls = [];
let aiReply = { caption: '사람이 차 문 손잡이를 잡아당김', people: 1, vehicles: 0, contact: true, risk: '위험', reason: '문 열기 시도' };
const fetchImpl = async (url, o) => { const b = JSON.parse(o.body); aiCalls.push({ url, auth: o.headers.authorization, b });
  const isDrive = Array.isArray(b.messages[0].content) && b.messages[0].content[0].text.startsWith('주행 중인');
  const content = typeof b.messages[0].content === 'string' ? '오늘은 조용했고 밤에 한 번 접촉이 있었습니다.' : isDrive ? '{"caption": "비 오는 고속도로, 앞에 트럭", "weather": "비", "road": "고속도로", "traffic": "서행", "extra": 1}' : JSON.stringify(aiReply);
  return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content } }] }) }; };
const sc = require('../src/scene').create({ db, env: { DATA_DIR: dir }, cfg, log: () => {}, frames, alerts: { raise: (a) => raised.push(a) }, broadcast: (o) => sent.push(o), now: () => T, fetchImpl, imageUrl: (ts) => '/fimg/' + ts });
const JPG = fs.readFileSync(path.join(__dirname, 'frame.jpg'));
const put = (ts) => { const f = frames.fileOf(ts); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JPG); };
const gps = (ts, kmh) => db.prepare("INSERT INTO gps (ts, src, fix, lat, lon, kmh) VALUES (?, 'cam', 1, 37.5, 127, ?)").run(ts, kmh);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const M0 = Math.floor((T - 3600) / 3600) * 60;  // 1시간 전의 정시부터 (분 위치에 따라 시간대 집계가 두 시간으로 갈리지 않게)
  for (let s = M0 * 60; s < M0 * 60 + 180; s++) put(s);
  gps(M0 * 60, 0); gps(M0 * 60 + 60, 0); gps(M0 * 60 + 120, 0);
  // 대기열: 사진이 있는 끝난 10초 구간만
  assert.strictEqual(sc.enqueue(), 18);
  assert.strictEqual(sc.enqueue(), 0, '같은 구간 다시 안 넣음');
  C.sceneMask = JSON.stringify([[0, 0, 1, 0.3]]);
  let j = sc.next('front');
  assert(j.kind === 'frames' && j.id === 'fr:' + (M0 * 6) && j.files.length === 10 && j.files.every((f) => f.parked) && j.prev === null && j.rotate === 0, JSON.stringify(j).slice(0, 200));
  assert.deepStrictEqual(j.mask, [[0, 0, 1, 0.3]], '제외 영역 전달');
  const done0 = (jj) => sc.done({ id: jj.id, motion: jj.files.map((f) => [f.ts, 0]) });
  assert(fs.existsSync(path.join(dir, j.files[0].file)), '작업자가 읽을 경로');
  const m = (from, rs) => rs.map((r, i) => [from + i, r]);
  // 분 1: 50~59초 움직임 시작(분 경계를 넘어 이어짐) · 사람·옆 차(정지) 인식
  const base = M0 * 60;
  let r = sc.done({ id: j.id, motion: m(base, [...Array(50).fill(0.2), ...Array(10).fill(4)]),
    dets: [[base + 55, [['person', 0.7, 0.4, 0.3, 0.5, 0.9], ['car', 0.9, 0.0, 0.5, 0.2, 0.8]]], [base + 58, [['person', 0.75, 0.45, 0.3, 0.55, 0.9], ['car', 0.92, 0.0, 0.5, 0.2, 0.8]]]] });
  assert.strictEqual(r.events, 0, '아직 진행 중');
  // 끝나기 전에 바로 알림(사람이 2장에서 확정) · 사진·누르면 그 장면
  const early = raised.find((a) => a.type === 'parkscene'); assert(early && early.title.includes('(지금)') && early.level === 'warn' && early.image === '/fimg/' + (base + 58) && early.link === 'sim=' + (base + 50), JSON.stringify(early));
  j = sc.next('front'); assert.strictEqual(j.id, 'fr:' + (M0 * 6 + 1)); assert(j.prev, '앞 구간 마지막 사진과 비교');
  // 분 2: 0~9초 계속 움직이다 조용 → 5초 뒤 끝
  r = sc.done({ id: j.id, motion: m(base + 60, [...Array(10).fill(5), ...Array(50).fill(0.1)]), dets: [[base + 62, [['person', 0.8, 0.5, 0.3, 0.6, 0.9]]]] });
  assert.strictEqual(r.events, 1);
  await sleep(300);
  let evs = sc.events(base - 10, base + 200);
  assert.strictEqual(evs.length, 1); const ev = evs[0];
  assert.deepStrictEqual([ev.start - base, ev.end - base], [50, 70], '시작(2초 지속)·끝(조용해진 시각): ' + JSON.stringify([ev.start - base, ev.end - base]));
  assert.deepStrictEqual(Object.keys(ev.objects), ['person'], '사람 확정 · 안 움직인 옆 차 제외: ' + JSON.stringify(ev.objects));
  assert(ev.thumb === base + 62, '대표 사진: 사람이 가장 확실한 장면');
  assert(ev.thumbUrl.startsWith('/frames/'));
  // AI 판독 → 접촉·위험 알림
  assert.strictEqual(ev.caption, '사람이 차 문 손잡이를 잡아당김'); assert.strictEqual(ev.risk, '위험'); assert.strictEqual(ev.scene.contact, true);
  const call = aiCalls[0]; assert(call.url === 'http://ai.local/v1/chat/completions' && call.auth === 'Bearer k' && call.b.model === 'vlm');
  assert(call.b.messages[0].content.filter((x) => x.type === 'image_url').length >= 2, '장면 사진 여러 장');
  const al = raised.filter((a) => a.type === 'parkscene'); assert.strictEqual(al.length, 2, '먼저 알림 + AI가 접촉으로 보면 한 번 더');
  assert(al[1].level === 'critical' && al[1].title.includes('접촉') && al[1].detail.includes('손잡이') && al[1].image === '/fimg/' + (base + 62), JSON.stringify(al[1]));
  assert(sent.some((x) => x.t === 'scene') && sent.some((x) => x.t === 'sceneAi'));
  // 분 3: 주행(속도 30) → 움직임이 있어도 이벤트 없음 · 화면 전체 변화도 없음
  db.prepare('UPDATE gps SET kmh = 30 WHERE ts = ?').run(base + 120);
  for (j = sc.next('rear'); j && +j.id.slice(3) * 10 < base + 120; j = sc.next('rear')) done0(j);
  assert.strictEqual(j.rotate, 180, '후방은 돌려서'); assert(j.files.every((f) => !f.parked), '주행 중');
  r = sc.done({ id: j.id, motion: m(base + 120, Array(60).fill(20)) });
  assert.strictEqual(r.events, 0);
  assert.strictEqual(sc.events(base - 10, base + 400).length, 1, '주행 중 움직임은 이벤트 아님');
  // 약한 움직임·대상 없음 = 잡음(목록에서 숨김), 알림 없음
  const before = raised.length;
  const B2 = base + 1000; for (let s = B2; s < B2 + 60; s++) put(s);
  db.prepare('DELETE FROM fwin WHERE state = 0').run();
  db.prepare('INSERT INTO fwin (w) VALUES (?)').run(Math.floor(B2 / 10));
  j = sc.next('front');
  sc.done({ id: j.id, motion: m(B2, [...Array(5).fill(0), 2, 2, 2, ...Array(52).fill(0)]) });
  await sleep(200);
  assert.strictEqual(sc.events(B2 - 100, B2 + 100).length, 0); assert.strictEqual(sc.events(B2 - 100, B2 + 100, { noise: true }).length, 1, '잡음은 따로');
  assert.strictEqual(raised.length, before, '잡음은 알림 없음');
  // confirm: 한 장뿐인 낮은 점수는 버림
  assert.deepStrictEqual(sc.confirm([[1, [['dog', 0.5, 0, 0, 0.1, 0.1]]]]), {});
  assert.deepStrictEqual(sc.confirm([[1, [['dog', 0.85, 0, 0, 0.1, 0.1]]]]), { dog: 0.85 });
  // 시간대별 움직임·이벤트
  const dayH = new Date((base + 9 * 3600) * 1000).toISOString().slice(0, 10), hh = sc.hourly(dayH), hb = hh[Math.floor((base - Date.parse(dayH + 'T00:00:00+09:00') / 1000) / 3600)];
  assert(hb.n >= 120 && hb.max === 20 && hb.events >= 1 && hb.people >= 1, JSON.stringify(hb));
  // 하루 요약(규칙 + AI)
  const day = new Date((base + 9 * 3600) * 1000).toISOString().slice(0, 10);
  const ds = await sc.daily(day, { force: true });
  assert(ds.rule.includes('주차 중 움직임 1건 (사람 1)') && ds.text.includes('접촉'), JSON.stringify(ds));
  T = Date.parse(day + 'T23:56:00+09:00') / 1000;
  const tk = await sc.tick(); assert(tk && raised.some((a) => a.type === 'daily'), '23:55 이후 하루 요약 알림');
  assert.strictEqual(await sc.tick(), null, '하루 한 번');
  T = Math.floor(Date.now() / 1000);
  // 타임랩스(30배속 MP4)
  const tl = await sc.timelapse(day); assert(tl && fs.statSync(tl).size > 1000, '타임랩스');
  const dur = +require('child_process').execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', tl]).toString();
  assert(dur > 5 && dur < 9, '240장 → 약 8초: ' + dur);
  // AI 주행 일지: 주행 중(10km/h 이상) N분마다 최근 사진 한 장 설명 → 검색
  const dt = Math.floor(Date.now() / 1000); T = dt;
  for (let s = dt - 10; s <= dt; s++) put(s);
  db.prepare("INSERT INTO gps (ts, src, fix, lat, lon, kmh) VALUES (?, 'phone', 1, 37.5, 127, 80)").run(dt - 5);
  const row = await sc.driveTick();
  assert(row && row.caption === '비 오는 고속도로, 앞에 트럭' && row.weather === '비' && row.road === '고속도로' && row.traffic === '서행' && row.kmh === 80, JSON.stringify(row));
  assert.strictEqual(await sc.driveTick(), null, '간격 안엔 다시 안 함');
  T = dt + 400; assert.strictEqual(await sc.driveTick(), null, '최근 사진 없으면 안 함'); T = dt;
  let sr = sc.search('트럭', { from: dt - 100 }); assert(sr.length === 1 && sr[0].kind === '주행' && sr[0].thumb.startsWith('/frames/'), JSON.stringify(sr));
  sr = sc.search('손잡이', { from: 0 }); assert(sr.some((x) => x.kind === '주차'), '주차 장면 설명 검색');
  sr = sc.search('접촉', { from: 0 }); assert(sr.some((x) => x.kind === '주차'));
  assert.deepStrictEqual(sc.search('', {}), []);
  assert.strictEqual(sc.driveLog(dt - 100, dt + 100).length, 1);
  // AI 꺼짐: 판독 없이 사물만으로 알림
  C.aiDescribe = false; assert(!sc.aiOn());
  console.log('SCENE UNIT PASS'); process.exit(0);
})().catch((e) => { console.error('SCENE UNIT FAIL', e); process.exit(1); });
