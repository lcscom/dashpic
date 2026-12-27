// 외부 앱 연동(내부망) 단위 테스트: 키·대역·Cloudflare 거절, RTSP 인증 판단, 사진, MJPEG 공유 변환기·상한·정리, JPEG 나누기
const assert = require('assert'), http = require('http'), { PassThrough, pipeline } = require('stream'), { EventEmitter } = require('events');
const ext = require('../src/ext');

const KEY = 'k'.repeat(32);
{ // 저장한 적 없는 새 설치에서도 기본값이 살아 있어야 한다(주석에 묻혀 모두 거절되던 적이 있음)
  const kv = (init) => { const m = new Map(Object.entries(init)); return { kv: { get: (k) => m.get(k) ?? null, set: (k, v) => m.set(k, v) } }; };
  for (const init of [{}, { settings: { extApi: true, extCidrs: '' } }]) { const d = require('../src/settings').create(kv(init), {}).get(); if (!/192\.168/.test(d.extCidrs) || d.extRtsp !== true || d.extMjpegFps !== 5 || d.extMaxClients !== 8) throw new Error('외부 연동 기본값 빠짐'); }
}
let C = { extApi: true, extRtsp: true, extKey: KEY, extCidrs: '127.0.0.0/8, 192.168.0.0/16', extMjpegFps: 5, extMaxWidth: 1280, extMaxClients: 2 };
const spawned = [];
const jpg = (n) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('frame' + n), Buffer.from([0xff, 0xd9])]);
/** 가짜 ffmpeg: 50ms 마다 JPEG 한 장 (조각을 일부러 둘로 나눠 보냄) */
function fakeSpawn(cmd, args) {
  const pr = new EventEmitter(); pr.stdout = new PassThrough(); pr.stderr = new PassThrough(); pr.args = args; let n = 0, dead = false;
  const t = setInterval(() => { const b = jpg(++n); pr.stdout.write(b.subarray(0, 5)); pr.stdout.write(b.subarray(5)); }, 50);
  pr.kill = () => { if (dead) return; dead = true; clearInterval(t); setImmediate(() => pr.emit('close', null)); };
  spawned.push(pr); return pr;
}
const e = ext.create({ cfg: () => C, env: { MEDIAMTX_HLS: 'http://127.0.0.1:1' }, log: () => {}, frames: { latest: () => null }, snapshot: () => ({ online: true, gps: { lat: 37.5 } }), spawnFn: fakeSpawn });
const json = (r, c, o) => { r.writeHead(c, { 'content-type': 'application/json' }); r.end(JSON.stringify(o)); };
const srv = http.createServer(async (q, r) => { const u = new URL(q.url, 'http://x'); if (await e.handle(q, r, u.pathname, u, { json, http, pipeline })) return; json(r, 404, {}); });
/** 끝까지 받거나 ms 가 지나면 끊고 받은 만큼 (MJPEG 는 끝나지 않으므로) */
const get = (path, headers = {}, ms = 4000) => new Promise((res) => {
  let out = { code: 0, h: {}, body: Buffer.alloc(0) }, ch = [], done = false;
  const fin = () => { if (done) return; done = true; clearTimeout(t); out.body = Buffer.concat(ch); res(out); };
  const q = http.get({ host: '127.0.0.1', port: srv.address().port, path, headers }, (r) => { out.code = r.statusCode; out.h = r.headers; r.on('data', (d) => ch.push(d)); r.on('end', fin); r.on('close', fin); });
  const t = setTimeout(() => { q.destroy(); fin(); }, ms); q.on('error', fin);
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  // 1 JPEG 나누기 (조각에 걸쳐 와도)
  const got = []; const sp = ext.jpegSplitter((f) => got.push(f.toString('latin1')));
  const two = Buffer.concat([jpg(1), Buffer.from('junk'), jpg(2)]); sp(two.subarray(0, 7)); sp(two.subarray(7));
  assert.deepStrictEqual(got.map((x) => x.includes('frame1') || x.includes('frame2')), [true, true]); assert.strictEqual(got.length, 2);
  // 2 대역·키·Cloudflare
  assert(ext.inList(ext.blockList('192.168.0.0/16, fc00::/7'), '::ffff:192.168.3.4') && !ext.inList(ext.blockList('192.168.0.0/16'), '8.8.8.8'));
  assert.strictEqual((await get(`/ext/${'x'.repeat(32)}/streams.json`)).code, 401, '틀린 키');
  assert.strictEqual((await get(`/ext/${KEY}/streams.json`, { 'cf-ray': 'abc' })).code, 403, '공개 주소(Cloudflare) 거절');
  assert.strictEqual((await get(`/ext/${KEY}/streams.json`, { 'cf-connecting-ip': '1.2.3.4' })).code, 403);
  C = { ...C, extCidrs: '10.0.0.0/8' }; assert.strictEqual((await get(`/ext/${KEY}/streams.json`)).code, 403, '허용 대역 밖'); C = { ...C, extCidrs: '127.0.0.0/8' };
  C = { ...C, extApi: false }; assert.strictEqual((await get(`/ext/${KEY}/streams.json`)).code, 404, '꺼져 있음'); C = { ...C, extApi: true };
  const st = JSON.parse((await get(`/ext/${KEY}/streams.json`)).body);
  assert(st.ok && st.streams.front.mjpeg.endsWith(`/ext/${KEY}/front.mjpg`) && st.streams.rear.rtsp.endsWith(':8554/cam2') && st.streams.front.rtsp.startsWith(`rtsp://dashpic:${KEY}@127.0.0.1:8554`), JSON.stringify(st.streams));
  assert.strictEqual(JSON.parse((await get(`/ext/${KEY}/state.json`, { authorization: 'Bearer x' })).body).gps.lat, 37.5);
  assert.strictEqual((await get(`/ext/${KEY}/nope`)).code, 404);
  // 3 RTSP 인증 판단 (mediamtx authMethod http)
  assert(e.mtxAuth({ action: 'read', path: 'cam', ip: '127.0.0.1' }), '서버 안(허브)은 그대로');
  const own = Object.values(require('os').networkInterfaces()).flat().find((x) => x && !x.internal && x.family === 'IPv4');
  if (own) assert(e.mtxAuth({ action: 'read', path: 'cam2', ip: own.address.replace(/\.\d+$/, '.254') }), '같은 도커 망의 다른 컨테이너(인식기 등)');
  C = { ...C, extCidrs: '192.168.0.0/16' };
  assert(e.mtxAuth({ action: 'read', path: 'cam', ip: '192.168.0.50', user: 'dashpic', password: KEY }), '키 맞음');
  assert(!e.mtxAuth({ action: 'read', path: 'cam', ip: '192.168.0.50', user: 'dashpic', password: 'nope' }), '키 틀림');
  assert(!e.mtxAuth({ action: 'publish', path: 'cam', ip: '192.168.0.50', password: KEY }), '밖에서 올리기 불가');
  assert(!e.mtxAuth({ action: 'playback', path: 'cam', ip: '192.168.0.50', password: KEY }), '녹화 재생 불가');
  assert(!e.mtxAuth({ action: 'read', path: 'other', ip: '192.168.0.50', password: KEY }), 'cam·cam2 만');
  assert(!e.mtxAuth({ action: 'read', path: 'cam', ip: '8.8.8.8', password: KEY }), '허용 대역 밖');
  C = { ...C, extRtsp: false }; assert(!e.mtxAuth({ action: 'read', path: 'cam', ip: '192.168.0.50', password: KEY }), 'RTSP 끔'); C = { ...C, extRtsp: true, extCidrs: '127.0.0.0/8' };
  // 4 사진: 변환기를 잠깐 켜 첫 장 → 두 번째는 바로(같은 변환기)
  let t0 = Date.now(); const s1 = await get(`/ext/${KEY}/front.jpg`);
  assert.strictEqual(s1.code, 200); assert.strictEqual(s1.h['content-type'], 'image/jpeg'); assert(s1.body[0] === 0xff && s1.body[1] === 0xd8);
  const s2 = await get(`/ext/${KEY}/front.jpg`); assert.strictEqual(s2.code, 200);
  assert.strictEqual(spawned.length, 1, '사진은 변환기 하나로'); assert(spawned[0].args.includes('fps=1,scale=\'min(1280,iw)\':-2'), spawned[0].args.join(' '));
  assert(Date.now() - t0 < 3000);
  // 5 MJPEG: 같은 조건 둘은 변환기 하나 공유 · 상한 넘으면 429 · 모두 나가면 15초 뒤 정리
  const a = get(`/ext/${KEY}/front.mjpg?fps=10&w=640`, {}, 900), b = get(`/ext/${KEY}/front.mjpg?fps=10&w=640`, {}, 900);
  await wait(150);
  assert.strictEqual((await get(`/ext/${KEY}/front.mjpg?fps=10&w=640`, {}, 500)).code, 429, '동시 시청 상한');
  const [ra, rb] = await Promise.all([a, b]);
  for (const r of [ra, rb]) { assert.strictEqual(r.code, 200); assert(/multipart\/x-mixed-replace; boundary=dashpicframe/.test(r.h['content-type'])); const n = r.body.toString('latin1').split('--dashpicframe').length - 1; assert(n >= 8, '장 수 ' + n); }
  assert.strictEqual(spawned.length, 2, 'MJPEG 둘이 변환기 하나 공유');
  assert(spawned[1].args.includes("fps=10,scale='min(640,iw)':-2"));
  await wait(200); assert.strictEqual(e.stats().mjpegClients, 0, '나간 사람은 셈에서 빠짐');
  // 변환기 상한 4: 서로 다른 조건 5개 → 쉬는 것부터 정리
  for (const w of [320, 400, 480, 560]) await get(`/ext/${KEY}/front.jpg?w=${w}`);
  assert(e.stats().transcoders <= 4, '변환기 4개까지');
  // 변환기가 죽으면 다시 붙음
  const before = spawned.length; const cur = [...e._tx.values()].find((t) => t.proc); cur.proc.kill(); await wait(1300);
  assert(spawned.length > before, '끊기면 다시');
  e.close(); assert.strictEqual(e.stats().transcoders, 0);
  srv.close();
  console.log('ext-unit 통과');
})().catch((err) => { console.error(err); process.exit(1); });
