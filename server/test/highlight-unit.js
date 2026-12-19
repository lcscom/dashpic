// 하이라이트 단위 테스트: 순간 모으기(충격·접촉·앞차 근접·주차 장면, 15초 안 합치기) · 1초 사진으로 조각 만들어 이어 붙이기(실제 ffmpeg)
const assert = require('assert'), fs = require('fs'), path = require('path');
const dir = process.argv[2] || '/tmp/hu'; fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
const db = require('../src/db').open(dir);
const T = Math.floor(Date.now() / 1000) - 7200;
const C = { frameQuality: 3, frameDays: 7, frameMaxGb: 0 };
const frames = require('../src/frames').create({ env: { DATA_DIR: dir, FRAME_SRC: '/x' }, cfg: () => C, log: () => {} });
const JPG = fs.readFileSync(path.join(__dirname, 'frame.jpg'));
for (let s = T; s < T + 200; s++) { const f = frames.fileOf(s); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JPG); }
const ins = db.prepare('INSERT INTO alerts (ts, type, level, title) VALUES (?, ?, ?, ?)');
ins.run(T + 20, 'impact', 'critical', '충격 이벤트 녹화'); ins.run(T + 28, 'parkscene', 'warn', '주차 중 차 주변 사람'); ins.run(T + 120, 'parkscene', 'critical', '주차 중 차에 접촉'); ins.run(T + 150, 'drive', 'info', '주행 시작');
const inR = (a, b) => (x) => x >= a && x < b;
const vision = { hazards: (a, b) => [[T + 80, 'tailgate', '앞차 근접 60km/h']].filter((h) => inR(a, b)(h[0])), filesFor: () => [] };
const scene = { events: (a, b) => [{ start: T + 170, objects: { person: 0.9 }, caption: '사람이 지나감' }, { start: T + 190, objects: {}, caption: null }].filter((e) => inR(a, b)(e.start)) };
const hl = require('../src/highlight').create({ db, env: { DATA_DIR: dir }, cfg: () => C, log: () => {}, vision, scene, frames });
const day = new Date((T + 20 + 9 * 3600) * 1000).toISOString().slice(0, 10);
(async () => {
  const ms = hl.moments(day);
  assert.deepStrictEqual(ms.map((m) => m.ts - T), [20, 80, 120, 170], '15초 안은 하나(충격이 우선)·대상 없는 장면·주행 알림 제외: ' + JSON.stringify(ms.map((m) => m.ts - T)));
  assert(ms[0].why.includes('충격'));
  const r = await hl.build(day);
  assert(r.file && fs.existsSync(r.file), '하이라이트 파일');
  const dur = +require('child_process').execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', r.file]).toString();
  assert(dur > 30 && dur < 60, '순간 4개 × 약 12초: ' + dur);
  const wh = require('child_process').execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=height', '-of', 'csv=p=0', r.file]).toString().trim();
  assert.strictEqual(wh, '720');
  const r2 = await hl.build(day); assert.strictEqual(r2.file, r.file, '다시 부르면 만든 것 그대로');
  const empty = await hl.build('2020-01-01'); assert.strictEqual(empty.file, null);
  console.log('HIGHLIGHT UNIT PASS'); process.exit(0);
})().catch((e) => { console.error('HIGHLIGHT UNIT FAIL', e); process.exit(1); });
