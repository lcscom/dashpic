// 1초 사진 단위 테스트: 라이브 대신 파일을 반복 재생해 1초마다 원래 크기 JPEG가 쌓이는지 · 목록·하루·경로 검사·보존
const assert = require('assert'), fs = require('fs'), path = require('path'), cp = require('child_process');
const dir = process.argv[2] || '/tmp/fu'; fs.mkdirSync(dir, { recursive: true });
const C = { frameQuality: 3, frameDays: 7, frameMaxGb: 0 };
let fake = null;
const logs = [];
const fr = require('../src/frames').create({ env: { DATA_DIR: dir, FRAME_SRC: path.join(__dirname, 'sample.mp4') }, cfg: () => C, log: (...a) => logs.push(a.join(' ')), now: () => fake ?? Math.floor(Date.now() / 1000) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const t0 = Math.floor(Date.now() / 1000);
  fr.setActive(true); fr.setActive(true);
  await sleep(5500);
  let st = fr.status(); assert(st.running && st.active && st.lastAgo != null && st.lastAgo <= 3, JSON.stringify(st));
  fr.setActive(false); await sleep(2500);
  const ts = fr.list(t0 - 5, t0 + 30);
  assert(ts.length >= 3 && ts.length <= 7, '1초에 한 장: ' + ts.length);
  assert(ts.every((t, i) => i === 0 || t - ts[i - 1] >= 1), '초마다 다른 파일');
  const f = fr.fileOf(ts[0]); assert(fs.existsSync(f), '날짜·시 폴더로 옮김: ' + f);
  const wh = cp.execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', f]).toString().trim();
  assert.strictEqual(wh, '640,360', '원래 크기 그대로');
  // 푸시 알림용 서명 주소: 맞는 것만, 위조·만료는 거절
  const sp = fr.signedPath(ts[0], 60); assert(/^\/fimg\/\d{10}-\d{10}-[0-9a-f]{32}\.jpg$/.test(sp), sp);
  assert.strictEqual(fr.verifySigned(sp), fr.fileOf(ts[0]));
  assert.strictEqual(fr.verifySigned(sp.replace(/-([0-9a-f])/, (m, c) => '-' + (c === 'a' ? 'b' : 'a'))), null, '위조');
  assert.strictEqual(fr.verifySigned(sp.replace(String(ts[0]), String(ts[0] + 1))), null, '다른 사진');
  fake = Math.floor(Date.now() / 1000) + 120; assert.strictEqual(fr.verifySigned(sp), null, '만료'); fake = null;
  assert.strictEqual(fr.signedPath(123), null, '없는 사진');
  const url = fr.urlOf(ts[0]); assert.strictEqual(fr.resolve(url.slice(8)), f); assert.strictEqual(fr.resolve('../x.jpg'), null); assert.strictEqual(fr.resolve('2026-01-01/00/123.jpg'), null);
  const kd = new Date((ts[0] + 9 * 3600) * 1000).toISOString(); const day = fr.day(kd.slice(0, 10));
  assert.strictEqual(Object.values(day).reduce((a, b) => a + b, 0), fr.list(Date.parse(kd.slice(0, 10) + 'T00:00:00+09:00') / 1000, Date.parse(kd.slice(0, 10) + 'T00:00:00+09:00') / 1000 + 86400).length);
  st = fr.status(); assert(!st.running && st.bytes > 1000 && st.hours >= 1);
  assert(!fs.readdirSync(path.join(dir, 'frames', 'cur')).length, '멈추면 쓰는 중 폴더 비움');
  // 보존: 날수
  fake = t0 + 8 * 86400; fr.retention(); fake = null;
  assert.strictEqual(fr.list(t0 - 5, t0 + 30).length, 0, '보존 날수 지나면 지움');
  // 끊겨도 다시 붙음: 없는 소스 → 실패 후 다시 시도 기록
  const bad = require('../src/frames').create({ env: { DATA_DIR: dir + '/b', FRAME_SRC: '/nope.mp4' }, cfg: () => C, log: (...a) => logs.push(a.join(' ')) });
  bad.setActive(true); await sleep(1500); assert(logs.some((l) => l.includes('다시 연결')), '끊기면 다시 연결'); assert(bad.status().error, '오류 내용'); bad.stop();
  // 멈춤 감시: ffmpeg가 살아 있는데 사진이 안 나오면 죽이고 다시 붙는다
  const { EventEmitter } = require('events'); let spawned = 0, killed = 0;
  const fakeSpawn = () => { spawned++; const p = new EventEmitter(); p.stderr = new EventEmitter(); p.kill = () => { killed++; setTimeout(() => p.emit('close', 137), 10); }; return p; };
  const hung = require('../src/frames').create({ env: { DATA_DIR: dir + '/h', FRAME_SRC: 'rtsp://x/cam', FRAME_STALL_SEC: '1' }, cfg: () => C, log: (...a) => logs.push(a.join(' ')), spawn: fakeSpawn });
  hung.setActive(true); await sleep(5000);
  assert(killed >= 1 && spawned >= 2, `멈춤 감지 후 다시 연결: kill ${killed} spawn ${spawned}`);
  assert(hung.status().stalls >= 1 && logs.some((l) => l.includes('멈춤 감지')));
  hung.stop();
  fr.stop();
  console.log('FRAMES UNIT PASS'); process.exit(0);
})().catch((e) => { console.error('FRAMES UNIT FAIL', e); process.exit(1); });
