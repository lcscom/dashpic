// 5차 통합 테스트: 1 명령 검증표, 2 데이터 예산, 3 장애 감시 설정 전달, 4 2단계 인증·로그인 기기,
// 5 외부 사본(폴더·가짜 S3)·복원 점검, 6 클립 계층화(폴더·S3), 8 차량 여러 대(관문 ↔ 차 허브), 9 운행기록부 엑셀
// 자기 서버 두 개(관문 + 차 허브 c2)를 직접 띄운다. 사용: node test/e2e10.js .   (env E2E10_DATA, E2E10_PORT)
const http = require('http'), fs = require('fs'), path = require('path'), assert = require('assert'), cp = require('child_process'), crypto = require('crypto');
const ROOT = path.resolve(process.argv[2] || '.');
const WebSocket = require(path.join(ROOT, 'node_modules/ws'));
const totp = require(path.join(ROOT, 'src/totp'));
const DATA = process.env.E2E10_DATA || fs.mkdtempSync('/tmp/dp10-'), PA = +(process.env.E2E10_PORT || 8399), PB = PA + 1;
const A = `http://127.0.0.1:${PA}`, B = `http://127.0.0.1:${PB}`;
const SECRET = crypto.randomBytes(32).toString('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 20000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await f(); if (v) return v; await sleep(250); } return null; };
const SAMPLE = fs.readFileSync(path.join(__dirname, 'sample.mp4'));
const dayOf = (n) => `${n.slice(2, 6)}-${n.slice(6, 8)}-${n.slice(8, 10)}`;
const kstName = (kind, ts, c) => `${kind}${new Date((ts + 9 * 3600) * 1000).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}-${String(c).padStart(6, '0')}F.MP4`;
let cookie = '';
const req = (base, method, p, { body, headers = {}, ck } = {}) => new Promise((ok, no) => {
  const c = ck === undefined ? cookie : ck;
  const r = http.request(base + p, { method, headers: { ...(c ? { cookie: c } : {}), ...headers } }, (res) => {
    const a = []; res.on('data', (x) => a.push(x)); res.on('end', () => { const b = Buffer.concat(a); let j = null; try { j = JSON.parse(b.toString()); } catch {} ok({ code: res.statusCode, h: res.headers, raw: b, json: j }); });
  });
  r.on('error', no); if (body) r.write(body); r.end();
});
const jsonb = (o) => ({ body: JSON.stringify(o), headers: { 'content-type': 'application/json' } });
const form = (o) => ({ body: new URLSearchParams(o).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
const kvOf = (dir, k) => JSON.parse(cp.execSync(`python3 -c "import sqlite3;r=sqlite3.connect('${dir}/dashpic.db').execute(\\"select v from kv where k='${k}'\\").fetchone();print(r[0] if r else 'null')"`).toString());

// ---- 가짜 S3(경로 방식): PUT/GET/DELETE 객체, ListObjectsV2. 서명 형식만 확인
const store = new Map(); const s3log = [];
const s3 = http.createServer((q, s) => {
  const a = []; q.on('data', (x) => a.push(x)); q.on('end', () => {
    const u = new URL(q.url, 'http://x'); s3log.push({ m: q.method, p: u.pathname, auth: q.headers.authorization, sha: q.headers['x-amz-content-sha256'] });
    if (!/^AWS4-HMAC-SHA256 Credential=AK\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=[a-z0-9;-]+, Signature=[0-9a-f]{64}$/.test(q.headers.authorization || '')) { s.statusCode = 403; return s.end('<Error><Code>SignatureDoesNotMatch</Code></Error>'); }
    if (!u.pathname.startsWith('/bkt')) { s.statusCode = 404; return s.end('<Error><Code>NoSuchBucket</Code></Error>'); }
    const key = decodeURIComponent(u.pathname.slice(5));
    if (q.method === 'PUT') { store.set(key, Buffer.concat(a)); return s.end(); }
    if (q.method === 'DELETE') { store.delete(key); s.statusCode = 204; return s.end(); }
    if (q.method === 'GET' && u.searchParams.get('list-type') === '2') {
      const pre = u.searchParams.get('prefix') || '';
      const items = [...store].filter(([k]) => k.startsWith(pre)).map(([k, v]) => `<Contents><Key>${k}</Key><Size>${v.length}</Size></Contents>`).join('');
      return s.end(`<?xml version="1.0"?><ListBucketResult><IsTruncated>false</IsTruncated>${items}</ListBucketResult>`);
    }
    if (q.method === 'GET') { const v = store.get(key); if (!v) { s.statusCode = 404; return s.end('<Error><Code>NoSuchKey</Code></Error>'); } return s.end(v); }
    s.statusCode = 405; s.end();
  });
}).listen(0);
const S3URL = `http://127.0.0.1:${s3.address().port}`;
// ---- 가짜 타일 서버(OSM 대신): 요청 헤더 기록, ETag 조건부 요청엔 304
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a00f0000000049454e44ae426082', 'hex');
const tileLog = [];
const tilesrv = http.createServer((q, s) => { tileLog.push({ url: q.url, ua: q.headers['user-agent'], inm: q.headers['if-none-match'] });
  if (q.url.startsWith('/9/')) { s.statusCode = 429; return s.end('slow down'); }
  if (q.headers['if-none-match'] === '"t1"') { s.statusCode = 304; return s.end(); }
  s.writeHead(200, { 'content-type': 'image/png', etag: '"t1"', 'cache-control': 'max-age=60' }); s.end(PNG); }).listen(0);
const TILEURL = `http://127.0.0.1:${tilesrv.address().port}/{z}/{x}/{y}.png`;

// 가짜 MediaMTX API: 경로 설정(녹화 켜고 끄기)을 기록
const mtxLog = [];
const mtxPaths = {};   // 가짜 MediaMTX의 경로 설정(재시작 흉내: 비우기)
const mtx = http.createServer((q, s) => { let b = ''; q.on('data', (d) => b += d); q.on('end', () => {
  const g = /\/v3\/config\/paths\/get\/(\w+)/.exec(q.url);
  if (g) { s.writeHead(200); return s.end(JSON.stringify(mtxPaths[g[1]] || { name: g[1], record: false, sourceOnDemand: true, source: 'rtsp://hub:18554/livestream/12' })); }
  try { const body = JSON.parse(b || '{}'); mtxLog.push({ url: q.url, body }); const p = /paths\/(?:patch|add)\/(\w+)/.exec(q.url); if (p) mtxPaths[p[1]] = { ...(mtxPaths[p[1]] || {}), ...body }; } catch {}
  s.writeHead(200); s.end('{}'); }); }).listen(0);
const procs = [];
function start(name, extra) {
  const dir = path.join(DATA, name); fs.mkdirSync(dir, { recursive: true });
  const p = cp.spawn(process.execPath, ['--no-warnings', 'server.js', '#e2e10'], { cwd: ROOT, env: { ...process.env, DATA_DIR: dir, MEDIAMTX_API: 'http://127.0.0.1:1', MEDIAMTX_HLS: 'http://127.0.0.1:1', MEDIAMTX_WEBRTC: 'http://127.0.0.1:1', ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
  const logf = fs.createWriteStream(path.join(DATA, name + '.log')); p.stdout.pipe(logf); p.stderr.pipe(logf);
  procs.push(p); return dir;
}
const stopAll = () => { for (const p of procs) try { p.kill('SIGKILL'); } catch {} s3.close(); tilesrv.close(); mtx.close(); };

(async () => {
  try {
    const DA = start('gw', { RECONCILE_MS: '1000', FRAME_SRC: path.join(__dirname, 'sample.mp4'), MEDIAMTX_API: `http://127.0.0.1:${mtx.address().port}`, TILE_UPSTREAM: TILEURL, PORT: String(PA), RTSP_TUNNEL_PORT: '18754', HTTP_TUNNEL_PORT: '18380', GATEWAY_SECRET: SECRET, CAR_HUBS: JSON.stringify({ c2: B }) });
    const DB = start('c2', { PORT: String(PB), RTSP_TUNNEL_PORT: '18755', HTTP_TUNNEL_PORT: '18381', GATEWAY_SECRET: SECRET, CAR_ID: 'c2', BASE_PATH: '/car/c2', PUBLIC_URL: 'https://dashpic.example/car/c2' });
    assert(await until(async () => (await req(A, 'GET', '/healthz', { ck: '' }).catch(() => ({}))).code === 200 && (await req(B, 'GET', '/healthz', { ck: '' }).catch(() => ({}))).code === 200), '서버 시작');
    const code = fs.readFileSync(path.join(DA, 'control/setup-code.txt'), 'utf8').trim();
    let r = await req(A, 'POST', '/setup', form({ code, user: 'admin', pass: 'password123' }));
    cookie = r.h['set-cookie'][0].split(';')[0];
    const tokA = kvOf(DA, 'agentToken');
    const H = { authorization: 'Bearer ' + tokA };

    // ---------------- 지도 타일(API 키 없음, 서버 중계·캐시) ----------------
    r = await req(A, 'GET', '/tiles/5/27/12.png', { ck: '' });
    assert.strictEqual(r.code, 200, '로그인 없이(공유 화면도 지도)'); assert(r.raw.equals(PNG)); assert.strictEqual(r.h['x-tile-cache'], 'miss');
    assert(/^DashPic\/\S+ \(self-hosted dashcam viewer; \+https:\/\/github\.com\/lcscom\/dashpic\)$/.test(tileLog[0].ua), '앱을 밝히는 User-Agent(OSM 정책): ' + tileLog[0].ua);
    r = await req(A, 'GET', '/tiles/5/27/12.png', { ck: '' }); assert.strictEqual(r.h['x-tile-cache'], 'hit'); assert.strictEqual(tileLog.length, 1, '7일 안에는 다시 받지 않음');
    const meta = path.join(DA, 'tilecache/5/27/12.png.json'), mj = JSON.parse(fs.readFileSync(meta, 'utf8'));
    assert(mj.expires - Date.now() > 6.9 * 86400e3, '최소 7일 보관(서버가 60초라고 해도)');
    fs.writeFileSync(meta, JSON.stringify({ ...mj, expires: 1 }));   // 만료시키면 조건부 요청
    r = await req(A, 'GET', '/tiles/5/27/12.png', { ck: '' }); assert.strictEqual(r.code, 200); assert.strictEqual(tileLog.at(-1).inm, '"t1"', 'ETag로 조건부 요청'); assert(r.raw.equals(PNG));
    const twice = await Promise.all([req(A, 'GET', '/tiles/6/1/1.png', { ck: '' }), req(A, 'GET', '/tiles/6/1/1.png', { ck: '' })]);
    assert(twice.every((x) => x.code === 200)); assert.strictEqual(tileLog.filter((t) => t.url === '/6/1/1.png').length, 1, '동시에 봐도 한 번만 받음');
    r = await req(A, 'GET', '/tiles/9/1/1.png', { ck: '' }); assert.strictEqual(r.code, 502, '타일 서버 거절 → 502');
    for (const bad of ['/tiles/20/1/1.png', '/tiles/3/8/1.png', '/tiles/a/1/1.png', '/tiles/5/1/1.png.json']) { r = await req(A, 'GET', bad, { ck: '' }); assert.strictEqual(r.code, 404, bad); }
    console.log('OK 지도 타일(키 없음·로그인 없이·User-Agent·7일 캐시·조건부 요청·동시 요청 합치기·입력 검사)');

    // ---------------- 1 명령 검증표 ----------------
    const msgs = []; let oldApp = false;
    const ws = new WebSocket(A.replace('http', 'ws') + '/agent', { headers: H });
    ws.on('message', (d, bin) => { if (bin) return; const m = JSON.parse(d); msgs.push(m);
      if (m.t === 'cmd' && m.op === 'cutAt') { if (oldApp) { ws.send(JSON.stringify({ t: 'cmdres', id: m.id, ok: false, error: '허용되지 않은 명령: ' })); return; } const nm = kstName('NO', m.ts - 10, 777); ws.send(JSON.stringify({ t: 'cmdres', id: m.id, ok: true, name: m.rear ? nm.replace('F.MP4', 'R.MP4') : nm })); return; }
      if (m.t === 'cmd' && m.op === 'uploadAt') { const nm = kstName('NO', m.ts - 10, 777); ws.send(JSON.stringify({ t: 'cmdres', id: m.id, ok: true, name: m.rear ? nm.replace('F.MP4', 'R.MP4') : nm })); return; }
      if (m.t === 'cmd' && m.op) ws.send(JSON.stringify({ t: 'cmdres', id: m.id, ok: true, result: m.op + ':' + (m.id ? 'ok' : '') + (m.op === 'unblock' ? ':' + m.extra?.id : '') })); });
    await new Promise((ok) => ws.on('open', ok)); await sleep(200);
    const send = (o) => ws.send(JSON.stringify(o));
    send({ t: 'camVerify', items: [
      { cgi: 'setspeakermute.cgi', key: 'volum_mute_enable', value: '1', verdict: 'VERIFIED', ok: 3, fail: 0, unk: 0, streak: 0, ts: 1, blocked: false },
      { cgi: 'setadasattr.cgi', key: 'adas_fcw', value: '1', verdict: 'MISMATCH', ok: 0, fail: 2, unk: 0, streak: 2, ts: 2, blocked: true },
      { cgi: 'rm -rf.cgi', key: 'x', verdict: 'VERIFIED' }, { cgi: 'a.cgi', key: 'k', verdict: 'BOGUS' }] });
    r = await until(async () => { const x = await req(A, 'GET', '/api/camverify'); return x.json.items?.length ? x : null; });
    assert.strictEqual(r.json.items.length, 2, '형식 틀린 항목은 버림');
    assert(r.json.items.find((x) => x.key === 'adas_fcw').blocked);
    r = await req(A, 'POST', '/api/feature', jsonb({ op: 'unblock', id: 'x;rm' })); assert.strictEqual(r.code, 400);
    r = await req(A, 'POST', '/api/feature', jsonb({ op: 'unblock', id: 'setadasattr.cgi|adas_fcw' })); assert(r.json.ok, JSON.stringify(r.json) + JSON.stringify(msgs.map((m) => m.t + ':' + (m.op || ''))));
    assert.strictEqual(msgs.find((m) => m.op === 'unblock').item, 'setadasattr.cgi|adas_fcw', '항목이 폰에 전달(명령 id와 겹치지 않게 item)');
    r = await req(A, 'POST', '/api/feature', jsonb({ op: 'verify' })); assert(r.json.ok);
    console.log('OK 1 명령 검증표(저장·형식 검증·풀기·검증 요청 전달)');

    // ---------------- 2 데이터 예산 · 3 장애 감시 설정 ----------------
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ phone: { monthBudgetMb: 5000 }, ntfyUrl: 'https://ntfy.sh/dp-test', watchAfterMin: 7 })); assert.strictEqual(r.code, 200, JSON.stringify(r.json));
    let cfgMsg = await until(() => msgs.filter((m) => m.t === 'config').at(-1)?.monthBudgetMb === 5000 && msgs.filter((m) => m.t === 'config').at(-1));
    assert(cfgMsg, '예산이 폰에 전달'); assert.strictEqual(cfgMsg.watchNtfy, 'https://ntfy.sh/dp-test', '감시 ntfy: 따로 없으면 알림 ntfy'); assert.strictEqual(cfgMsg.watchAfterMin, 7);
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ watchNtfyUrl: 'https://ntfy.sh/other', watchNtfyToken: 'tk' }));
    cfgMsg = await until(() => msgs.filter((m) => m.t === 'config').at(-1)?.watchNtfy === 'https://ntfy.sh/other' && msgs.filter((m) => m.t === 'config').at(-1));
    assert(cfgMsg && cfgMsg.watchNtfyToken === 'tk');
    assert.strictEqual(cfgMsg.serverRec, true, '서버 상시 녹화 기본 켬'); assert.strictEqual(cfgMsg.syncLatest, true, '서버 녹화 중엔 반대쪽(후방)만 경량본 연속 업로드'); assert.strictEqual(cfgMsg.syncRear, true); assert.strictEqual(cfgMsg.syncFront, false, '전방은 서버가 라이브로 녹화'); assert.strictEqual(cfgMsg.syncOriginal, false); assert.strictEqual(cfgMsg.uploadPolicy, 'none');
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ liveRec: false }));
    cfgMsg = await until(() => msgs.filter((m) => m.t === 'config').at(-1)?.serverRec === false && msgs.filter((m) => m.t === 'config').at(-1));
    assert.strictEqual(cfgMsg.syncLatest, true, '서버 녹화를 끄면 최신 주행 연속 동기화(기본 켬)'); assert.strictEqual(cfgMsg.syncOriginal, false); assert.strictEqual(cfgMsg.syncBacklogHours, 3); assert.strictEqual(cfgMsg.uploadPolicy, 'events');
    // 일반 주행 경량본(720p)이 올라오면 서버 목록에 재생 가능(lite)으로, 원본은 폰에 남음
    const nLite = kstName('NO', Math.floor(Date.now() / 1000) - 600, 555);
    send({ t: 'clip', name: nLite, kind: 'NO', size: 260e6, status: 'phone' }); await sleep(200);
    r = await req(A, 'POST', `/api/upload?name=${nLite}&offset=0&total=${SAMPLE.length}&kind=lite`, { body: SAMPLE, headers: { ...H, 'content-type': 'application/octet-stream' }, ck: '' });
    assert.strictEqual(r.code, 200, JSON.stringify(r.json));
    r = await req(A, 'GET', '/api/clips'); const g = r.json.find((c) => c.front?.name === nLite);
    assert(g && g.front.server && g.front.lite && g.front.phone, '경량본만 서버에: ' + JSON.stringify(g));
    r = await req(A, 'GET', '/clips/' + nLite); assert.strictEqual(r.code, 200); assert(r.raw.equals(SAMPLE), '경량본 재생');
    console.log('OK 최신 주행 연속 동기화(기본 켬·경량본 등록·재생)');
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ watchAfterMin: 1 })); assert.strictEqual(r.code, 400);
    send({ t: 'status', ts: Math.floor(Date.now() / 1000), battery: 80, charging: true, monthBytes: 4.2e9, monthUp: 3e9, monthTun: 1.2e9, monthOs: 4.1e9, monthBudgetMb: 5000, dataStage: 'events' });
    r = await until(async () => { const x = await req(A, 'GET', '/api/admin/status'); return x.json.dataMonth ? x : null; });
    assert.strictEqual(r.json.dataMonth.stage, 'events'); assert.strictEqual(r.json.dataMonth.bytes, 4.2e9);
    assert(Object.values(r.json.dataDays).includes(4.2e9));
    console.log('OK 2 월 데이터 예산(폰 전달·사용량 기록) · 3 서버 불통 알림 설정 전달');

    // ---------------- 9 운행기록부 ----------------
    const t0 = Math.floor(Date.now() / 1000) - 7200;
    for (let i = 0; i < 40; i++) send({ t: 'gps', src: 'cam', ts: t0 + i * 5, fix: true, lat: 37.50 + i * 0.0005, lon: 127.0, kmh: 40 });
    await sleep(600);
    r = await req(A, 'GET', '/api/trips?day=' + new Date((t0 + 9 * 3600) * 1000).toISOString().slice(0, 10));
    const trip = (Array.isArray(r.json) ? r.json : r.json.trips || [])[0]; assert(trip, '주행 생성: ' + JSON.stringify(r.json).slice(0, 200));
    r = await req(A, 'PUT', '/api/trips/' + trip.id, jsonb({ tag: '업무', note: '고객사 방문' })); assert(r.json.ok);
    const month = new Date((t0 + 9 * 3600) * 1000).toISOString().slice(0, 7);
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ logbookCarType: '모델 Y', logbookPlate: '12가3456', logbookCorp: '테스트', logbookUser: '홍길동', odoBaseKm: 10000, odoBaseDay: `${month}-01` }));
    assert.strictEqual(r.code, 200, JSON.stringify(r.json));
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ odoBaseDay: '2026/01/01' })); assert.strictEqual(r.code, 400);
    r = await req(A, 'GET', `/api/logbook.xlsx?from=${month}&to=${month}`);
    assert.strictEqual(r.code, 200); assert.strictEqual(r.raw.subarray(0, 2).toString(), 'PK');
    const x = r.raw.toString('utf8');   // 무압축 zip이라 XML이 그대로 보임
    for (const want of ['업무용승용차 운행기록부', '12가3456', '모델 Y', '홍길동', '⑪ 사업연도 총주행 거리', '⑬ 업무사용비율', '고객사 방문', 'SUM(F8:F8)']) assert(x.includes(want), 'xlsx에 ' + want);
    const km = Math.round(trip.dist_m / 100) / 10;
    assert(x.includes(`<v>${km}</v>`), '주행거리 ' + km);
    assert(x.includes('<v>10000</v>'), '⑤ 기준 계기판(그달 1일 기준이고 그 앞 주행 없음)');
    r = await req(A, 'GET', `/api/logbook/summary?year=${month.slice(0, 4)}`);
    const mo = r.json.months.find((m) => m.month === month);
    assert.strictEqual(mo.businessKm, km); assert.strictEqual(mo.ratio, 100);
    r = await req(A, 'GET', '/api/logbook.xlsx?from=2026-13&to=2026-14'); assert.strictEqual(r.code, 400);
    console.log('OK 9 운행기록부(국세청 서식 ①~⑬·업무 거리·기준 계기판·요약)');

    // ---------------- 주행 시뮬레이터: 상태 이력 + 위치·방향 + 이벤트 ----------------
    send({ t: 'telemetry', ts: t0 + 10, data: { getadasattr: { Result: 0, adas_fcw: '1', adas_ldw: '0' }, getdvrstate: { Result: 0, recordstate: 'recording' }, getsystime: { time: 'x' } } });
    send({ t: 'telemetry', ts: t0 + 20, data: { getadasattr: { Result: 0, adas_fcw: '1', adas_ldw: '0' }, getdvrstate: { Result: 0, recordstate: 'recording' } } });
    send({ t: 'telemetry', ts: t0 + 60, data: { getadasattr: { Result: 0, adas_fcw: '1', adas_ldw: '1' }, getdvrstate: { Result: 0, recordstate: 'stopped' } } });
    send({ t: 'gps', src: 'cam', ts: t0 + 300, fix: true, lat: 37.52, lon: 127.0, kmh: 90, raw: '$GNRMC,010203.00,A,3731.200,N,12700.000,E,48.6,87.5,191226,,,A*00' });
    send({ t: 'gps', src: 'cam', ts: t0 + 302, fix: true, lat: 37.5201, lon: 127.0, kmh: 50 });
    await sleep(600);
    r = await req(A, 'GET', `/api/replay?from=${t0}&to=${t0 + 400}`);
    assert.strictEqual(r.code, 200, JSON.stringify(r.json));
    const T = r.json.tele;
    assert.deepStrictEqual(T['getadasattr.adas_ldw'], [[t0 + 10, '0'], [t0 + 60, '1']], '바뀐 값만 기록: ' + JSON.stringify(T['getadasattr.adas_ldw']));
    assert.deepStrictEqual(T['getdvrstate.recordstate'].map((x) => x[1]), ['recording', 'stopped']);
    assert(!Object.keys(T).some((k) => k.startsWith('getsystime')), '시계 값은 기록 안 함');
    const g300 = r.json.gps.find((p) => p[0] === t0 + 300); assert(g300 && g300[4] === 88, 'RMC 진행 방향: ' + JSON.stringify(g300));
    assert(r.json.harsh.some((h) => h[1] === 'brake' && h[0] >= t0 + 300 && h[0] <= t0 + 302), '급제동 도출: ' + JSON.stringify(r.json.harsh));
    r = await req(A, 'GET', `/api/replay?from=${t0 + 30}&to=${t0 + 40}`);
    assert.deepStrictEqual(r.json.tele['getadasattr.adas_ldw'], [[t0 + 10, '0']], '구간 앞 마지막 값 포함');
    r = await req(A, 'GET', '/api/replay?trip=' + trip.id); assert.strictEqual(r.code, 200); assert(r.json.gps.length >= 30);
    r = await req(A, 'GET', '/api/replay?trip=999999'); assert.strictEqual(r.code, 404);
    r = await req(A, 'GET', '/api/replay?from=10&to=5'); assert.strictEqual(r.code, 400);
    console.log('OK 주행 시뮬레이터(상태 이력 변화분·구간 앞 값·RMC 방향·급제동·주행 단위)');

    // ---------------- 서버 상시 녹화 + 인식 ----------------
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ liveRec: true })); assert.strictEqual(r.code, 200);
    cfgMsg = await until(() => msgs.filter((m) => m.t === 'config').at(-1)?.serverRec === true && msgs.filter((m) => m.t === 'config').at(-1));
    assert(cfgMsg && cfgMsg.uploadPolicy === 'none', '서버 녹화 켜면 폰 업로드 멈춤');
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ liveRecSide: 'rear' }));
    cfgMsg = await until(() => msgs.filter((m) => m.t === 'config').at(-1)?.syncFront === true && msgs.filter((m) => m.t === 'config').at(-1));
    assert(cfgMsg && cfgMsg.syncRear === false, '후방을 라이브로 녹화하면 전방을 경량본으로');
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ liveRecSide: 'front', liveRecOtherLite: false }));
    cfgMsg = await until(() => { const c = msgs.filter((m) => m.t === 'config').at(-1); return c?.syncLatest === false && c.syncRear === false && c; });
    assert(cfgMsg, '반대쪽 경량본 끄면 폰 업로드 없음');
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ liveRecOtherLite: true }));
    const camRec = (on) => mtxLog.filter((x) => /paths\/(patch|add)\/cam$/.test(x.url)).some((x) => x.body.record === on && x.body.sourceOnDemand === !on);
    send({ t: 'cam', online: true });
    assert(await until(async () => camRec(true), 15000), '대시캠 붙으면 녹화 켬(늘 당김): ' + JSON.stringify(mtxLog.slice(-2)));
    const recBody = mtxLog.filter((x) => /cam$/.test(x.url) && x.body.record).pop().body;
    assert.strictEqual(recBody.recordFormat, 'fmp4'); assert.strictEqual(recBody.recordSegmentDuration, '60s'); assert(recBody.recordPath.startsWith('/recordings/%path/'));
    assert(mtxLog.filter((x) => /cam2$/.test(x.url)).every((x) => !x.body.record), '후방 경로는 녹화 안 함(A810은 한 화면)');
    r = await req(A, 'GET', '/api/vision/status'); assert.strictEqual(r.json.recording, true);
    // MediaMTX가 다시 시작돼 녹화 설정을 잃으면(기본 설정으로 돌아감) 몇 초 안에 다시 넣는다
    const nPatch = mtxLog.length; delete mtxPaths.cam;
    assert(await until(async () => mtxPaths.cam?.record === true && mtxLog.length > nPatch, 8000), '라이브 설정 자동 복구');
    r = await req(A, 'GET', '/api/pipeline'); assert(r.json.stages.find((s) => s.key === 'mtxfix').detail.match(/[1-9]\d*번/), JSON.stringify(r.json.stages.find((s) => s.key === 'mtxfix')));
    assert(r.json.stages.find((s) => s.key === 'phone').ok && r.json.stages.find((s) => s.key === 'cam').ok, '점검: 폰·대시캠');
    // 1초 사진: 라이브가 오는 동안 원래 크기로 1초마다 쌓임
    const fNow = Math.floor(Date.now() / 1000);
    const frs = await until(async () => { const x = await req(A, 'GET', `/api/frames?from=${fNow - 10}&to=${fNow + 60}`); return x.json.length >= 3 ? x.json : null; }, 15000);
    assert(frs, '1초 사진 쌓임');
    const fk = new Date((frs[0] + 9 * 3600) * 1000).toISOString();
    r = await req(A, 'GET', `/frames/${fk.slice(0, 10)}/${fk.slice(11, 13)}/${frs[0]}.jpg`); assert.strictEqual(r.code, 200); assert.strictEqual(r.raw[0], 0xff, 'JPEG');
    r = await req(A, 'GET', `/frames/${fk.slice(0, 10)}/${fk.slice(11, 13)}/${frs[0]}.jpg`, { ck: '' }); assert.strictEqual(r.code, 401, '사진은 로그인 필요');
    r = await req(A, 'GET', `/api/frames/day?day=${fk.slice(0, 10)}`); assert(Object.values(r.json).some((n) => n >= 3));
    r = await req(A, 'GET', `/api/replay?from=${fNow - 10}&to=${fNow + 60}`); assert(r.json.frames.length >= 3, '시뮬레이터에 1초 사진');
    r = await req(A, 'GET', '/api/vision/status'); assert(r.json.frames.running, JSON.stringify(r.json.frames));
    // 장면 분석 경로: 이벤트 목록·하루 요약·타임랩스(1초 사진으로)·AI 미설정
    r = await req(A, 'GET', '/api/scene/events'); assert(Array.isArray(r.json));
    r = await req(A, 'GET', `/api/scene/daily?day=${fk.slice(0, 10)}`); assert(r.json.rule && r.json.rule.includes('1초 사진'), JSON.stringify(r.json));
    r = await req(A, 'POST', '/api/ai/test'); assert.strictEqual(r.code, 400, 'AI 주소 없으면 시험 안 함');
    r = await req(A, 'POST', '/api/scene/events/1/describe'); assert.strictEqual(r.code, 400);
    r = await req(A, 'GET', `/api/scene/timelapse?day=${fk.slice(0, 10)}`); assert.strictEqual(r.code, 200, '타임랩스'); assert(r.raw.length > 1000 && r.raw.subarray(4, 8).toString() === 'ftyp');
    r = await req(A, 'GET', '/api/scene/timelapse?day=bad'); assert.strictEqual(r.code, 400);
    r = await req(A, 'GET', `/api/scene/hourly?day=${fk.slice(0, 10)}`); assert.strictEqual(r.json.length, 24);
    r = await req(A, 'GET', `/api/frames/export?from=${frs[0]}&to=${frs.at(-1) + 1}`); assert.strictEqual(r.code, 200); assert(r.raw.subarray(4, 8).toString() === 'ftyp' && r.raw.length > 1000, '1초 사진 구간 영상');
    r = await req(A, 'GET', '/fimg/1797000000-1797000000-' + '0'.repeat(32) + '.jpg', { ck: '' }); assert.strictEqual(r.code, 404, '서명 안 맞는 사진 주소');
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ sceneMask: '[[0,0,0.5,0.3],[0.9,0.9,0.95,0.95]]' })); assert.strictEqual(r.code, 200); assert.strictEqual(r.json.settings.sceneMask, '[[0,0,0.5,0.3],[0.9,0.9,0.95,0.95]]');
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ sceneMask: '[[0,0,2,1]]' })); assert.strictEqual(r.code, 400, '제외 영역 값 검사');
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ sceneMask: 'x' })); assert.strictEqual(r.code, 400);
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ aiBaseUrl: 'not a url' })); assert.strictEqual(r.code, 400, 'AI 주소 검사');
    // 구간 증거 패키지: 1초 사진 복사 보존 · 공유 링크(로그인 없이)로 사진·녹화 · 가림 공유는 사진·녹화·번호판 제외
    r = await req(A, 'POST', '/api/packages', jsonb({ from: frs[0], to: frs.at(-1) + 1 })); assert(r.json.ok, JSON.stringify(r.json));
    const pkid = r.json.pkg.id;
    assert(fs.readdirSync(path.join(DA, 'evidence', 'frames', pkid)).length >= 3, '패키지 구간 1초 사진 복사');
    r = await req(A, 'POST', '/api/packages', jsonb({ from: 10, to: 5000 })); assert.strictEqual(r.code, 400);
    r = await req(A, 'POST', `/api/packages/${pkid}/share`, jsonb({ days: 1 })); const stok = r.json.share.token;
    r = await req(A, 'GET', '/api/share/' + stok, { ck: '' }); assert(r.json.frames.length >= 3 && Array.isArray(r.json.recs) && Array.isArray(r.json.plates) && Array.isArray(r.json.scenes) && Array.isArray(r.json.drive) && Array.isArray(r.json.hazards), JSON.stringify(Object.keys(r.json)));
    const sf = r.json.frames[0];
    r = await req(A, 'GET', `/share/${stok}/f/${sf}`, { ck: '' }); assert.strictEqual(r.code, 200); assert.strictEqual(r.raw[0], 0xff);
    r = await req(A, 'GET', `/share/${stok}/f/1797000000`, { ck: '' }); assert.strictEqual(r.code, 404, '패키지 밖 사진은 안 됨');
    r = await req(A, 'GET', '/p/' + stok, { ck: '' }); assert.strictEqual(r.code, 200);
    r = await req(A, 'POST', `/api/packages/${pkid}/share`, jsonb({ days: 1, blur: true })); const btok = r.json.share.token;
    r = await req(A, 'GET', '/api/share/' + btok, { ck: '' }); assert(r.json.frames.length === 0 && r.json.recs.length === 0 && r.json.plates.length === 0, '가림 공유');
    r = await req(A, 'GET', `/share/${btok}/f/${sf}`, { ck: '' }); assert.strictEqual(r.code, 404);
    r = await req(A, 'GET', '/api/search?q=' + encodeURIComponent('1초')); assert(Array.isArray(r.json));
    r = await req(A, 'GET', `/api/reel?day=${fk.slice(0, 10)}&list=1`); assert(Array.isArray(r.json));
    r = await req(A, 'DELETE', '/api/packages/' + pkid); assert(r.json.ok);
    assert(!fs.existsSync(path.join(DA, 'evidence', 'frames', pkid)), '패키지 지우면 복사본도 지움');
    console.log('OK 1초 사진(라이브 오는 동안 원래 크기로 쌓기·목록·하루·로그인) · 장면 분석 경로(요약·타임랩스) · 구간 증거 패키지·공유');
    // 녹화 조각 두 개(앞 것은 끝난 것) → 목록에 올라감
    const recDir = path.join(DA, 'rec', 'cam'); fs.mkdirSync(recDir, { recursive: true });
    const seg1 = path.join(recDir, '2026-12-19_03-00-00-000000.mp4'), seg2 = path.join(recDir, '2026-12-19_03-01-00-000000.mp4');
    fs.writeFileSync(seg1, SAMPLE); fs.writeFileSync(seg2, SAMPLE);
    const segEnd = t0 + 200; fs.utimesSync(seg1, segEnd, segEnd); fs.utimesSync(seg2, segEnd + 60, segEnd + 60);
    const vtok = fs.readFileSync(path.join(DA, 'control/vision.token'), 'utf8').trim();
    const V = { 'x-vision-token': vtok };
    r = await req(A, 'GET', '/internal/vision/next', { ck: '', headers: { 'x-vision-token': 'x'.repeat(64) } }); assert.strictEqual(r.code, 401, '작업자 비밀 값 확인');
    r = await req(A, 'GET', '/internal/vision/next', { ck: '' }); assert.strictEqual(r.code, 401);
    const job = await until(async () => { const x = await req(A, 'GET', '/internal/vision/next', { ck: '', headers: V }); if (x.code === 200 && String(x.json.id).startsWith('clip:')) { await req(A, 'POST', '/internal/vision/done', { ck: '', ...jsonb({ id: x.json.id, plates: [] }), headers: { ...V, 'content-type': 'application/json' } }); return null; }   // 원본 조각 작업은 비우고 넘김
      if (x.code === 200 && x.json.kind === 'frames') { await req(A, 'POST', '/internal/vision/done', { ck: '', ...jsonb({ id: x.json.id, motion: x.json.files.map((f) => [f.ts, 0]) }), headers: { ...V, 'content-type': 'application/json' } }); return null; } return x.code === 200 ? x.json : null; }, 40000);
    assert(job && job.file === 'rec/cam/2026-12-19_03-00-00-000000.mp4', '가장 오래된 끝난 조각부터: ' + JSON.stringify(job));
    assert(Math.abs(job.ts - (segEnd - 4)) <= 1, '시작 시각 = 마지막 기록 − 길이: ' + job.ts);
    assert.strictEqual(job.fps, 2); assert.strictEqual(job.minConf, 0.3);
    const JPG = SAMPLE.subarray(0, 100).toString('base64');
    r = await req(A, 'POST', '/internal/vision/done', { ck: '', ...jsonb({ id: job.id, plates: [{ t: job.ts + 1, plate: '34나5678', conf: 0.91, n: 4, raw: '134나5678', img: JPG, frame: JPG }, { t: job.ts + 2, plate: '<script>', conf: 1, n: 9 }], objs: [[job.ts + 1, { car: 3, person: 1 }], [job.ts + 2, {}]] }), headers: { ...V, 'content-type': 'application/json' } });
    assert(r.json.ok && r.json.plates === 1, '형식 안 맞는 번호판은 버림: ' + JSON.stringify(r.json));
    r = await req(A, 'GET', '/internal/vision/next', { ck: '', headers: V }); assert(r.code === 204 || r.json.file !== job.file || r.json.kind === 'frames', '끝난 조각은 다시 안 줌');
    r = await req(A, 'GET', '/api/plates?q=5678'); assert.strictEqual(r.json.length, 1); const pl = r.json[0];
    assert.strictEqual(pl.plate, '34나5678'); assert.strictEqual(pl.n, 4); assert.strictEqual(pl.side, 'front'); assert(pl.lat > 37, '그 시각 위치');
    r = await req(A, 'GET', '/api/plates?q=9999'); assert.strictEqual(r.json.length, 0);
    r = await req(A, 'GET', '/api/plates?group=1'); assert.strictEqual(r.json[0].times, 1);
    r = await req(A, 'GET', `/plates-img/${pl.id}.jpg`); assert.strictEqual(r.code, 200); assert.strictEqual(r.raw.length, 100);
    r = await req(A, 'GET', `/plates-img/${pl.id}f.jpg`); assert.strictEqual(r.code, 200);
    r = await req(A, 'GET', `/plates-img/${pl.id}.jpg`, { ck: '' }); assert.strictEqual(r.code, 401, '번호판 사진은 로그인 필요');
    r = await req(A, 'GET', `/api/replay?from=${job.ts - 10}&to=${job.ts + 100}`);
    assert(r.json.recs.length >= 1 && r.json.recs[0].url === '/rec/cam/2026-12-19_03-00-00-000000.mp4' && r.json.recs[0].side === 'front', JSON.stringify(r.json.recs));
    assert.strictEqual(r.json.plates[0].plate, '34나5678'); assert.deepStrictEqual(r.json.objs[0].slice(1), ['front', 1, 3, 0, 0, 0, 0, 0, 0]); assert(Array.isArray(r.json.boxes) && Array.isArray(r.json.hazards));
    r = await req(A, 'GET', r.json.recs[0].url, { headers: { range: 'bytes=0-99' } }); assert.strictEqual(r.code, 206, '녹화 재생(Range)');
    r = await req(A, 'GET', '/rec/cam/../control/vision.token'); assert.notStrictEqual(r.code, 200, '녹화 경로 밖 접근 막음');
    r = await req(A, 'GET', '/rec/cam/x.mp4', { ck: '' }); assert.strictEqual(r.code, 401);
    // 원본으로 다시 읽기: 폰에 그 시각 원본을 요청 → 대기열(원본이 올라오면 작업자가 처리)
    r = await req(A, 'POST', `/api/plates/${pl.id}/reread`); assert(r.json.ok && r.json.cut && /^NO\d{8}-\d{6}-000777F\.MP4$/.test(r.json.name), JSON.stringify(r.json));
    assert(msgs.some((m) => m.op === 'cutAt' && m.ts === pl.ts && m.rear === false), '새 앱: 그 시각 원본 ±1.5초 조각 요청');
    // 폰이 잘라 올린 조각(kind=cut) → 다시 읽기 대기열
    const cutName = r.json.name.replace('.MP4', '~8500.mp4'), cutBody = Buffer.alloc(3000, 1);
    let u = await req(A, 'POST', `/api/upload?name=${cutName}&kind=cut&offset=0&total=${cutBody.length}`, { headers: H, body: cutBody }); assert(u.json.done, JSON.stringify(u.json));
    u = await req(A, 'POST', `/api/upload?name=../x~1.mp4&kind=cut&offset=0&total=3`, { headers: H, body: Buffer.alloc(3) }); assert.strictEqual(u.code, 400, '조각 이름 검사');
    r = await req(A, 'GET', '/api/vision/status'); assert.strictEqual(r.json.clips.waiting, 1, '원본 조각 대기');
    oldApp = true;
    r = await req(A, 'POST', `/api/plates/${pl.id}/reread`); assert(r.json.ok && !r.json.cut, '옛 앱이면 1분 원본으로: ' + JSON.stringify(r.json));
    assert(msgs.some((m) => m.op === 'uploadAt' && m.ts === pl.ts), '옛 앱: 1분 원본 요청');
    oldApp = false;
    r = await req(A, 'POST', '/api/plates/999999/reread'); assert.strictEqual(r.code, 404);
    r = await req(A, 'DELETE', '/api/plates/' + pl.id); assert(r.json.ok);
    r = await req(A, 'GET', '/api/plates'); assert.strictEqual(r.json.length, 0, '잘못 읽은 것 지우기');
    // 충격(서버 녹화 중): 원본 4K 전방+후방 자동 요청 · 앞뒤 서버 녹화 보관
    const evName = kstName('EV', job.ts + 30, 901);
    send({ t: 'clip', name: evName, kind: 'EV', size: 1000, status: 'phone' });
    assert(await until(async () => msgs.some((m) => m.t === 'cmd' && m.op === 'upload' && m.names?.includes(evName) && m.names.includes(evName.replace('F.MP4', 'R.MP4'))), 8000), '충격 원본 자동 요청');
    // 라이브 화면 고르기: 대시캠은 한 화면만 → 후방을 고르면 대시캠에 전환 명령, 같은 화면이면 다시 보내지 않음
    {
      const { hlsQuery } = require('../src/routes/live');
      assert.strictEqual(hlsQuery('index.m3u8', ''), '?cookieCheck=1'); assert.strictEqual(hlsQuery('index.m3u8', '?a=1'), '?a=1&cookieCheck=1'); assert.strictEqual(hlsQuery('x_part1.mp4', '?session=ab'), '?session=ab');
      const view = async (b) => (await req(A, 'POST', '/api/live/view', jsonb(b))).json;
      const lives = () => msgs.filter((m) => m.t === 'cmd' && m.op === 'live').map((m) => !!(m.rear ?? m.extra?.rear));
      await view({ rear: false }); let v1 = await view({ rear: true }); assert(v1.ok && v1.changed, JSON.stringify(v1)); assert.strictEqual(lives().at(-1), true);
      const n1 = lives().length; await view({ rear: true, keep: true }); assert.strictEqual(lives().length, n1, '보는 중 신호로는 명령을 보내지 않음');
      const back = await view({ rear: false }); assert(back.ok && back.changed); assert.strictEqual(lives().at(-1), false);
      const ls = (await req(A, 'GET', '/api/live/status')).json; assert(ls.phone === true && ls.rear === false && typeof ls.why === 'string', JSON.stringify(ls));
      console.log('OK 라이브 전·후방 전환과 상태 이유');
    }
    const dayStr = new Date((job.ts + 9 * 3600) * 1000).toISOString().slice(0, 10);
    r = await req(A, 'GET', '/api/recs/day?day=' + dayStr); const dseg = r.json.find((x) => x.ts === job.ts);
    assert(dseg && dseg.keep === true && dseg.dur === 4, '충격 앞뒤 보관·하루 목록: ' + JSON.stringify(r.json));
    r = await req(A, 'GET', '/api/recs/day?day=bad'); assert.strictEqual(r.code, 400);
    r = await req(A, 'POST', '/api/recs/keep', jsonb({ from: job.ts - 5, to: job.ts + 5, on: false })); assert(r.json.ok && r.json.changed >= 1);
    r = await req(A, 'GET', '/api/recs/day?day=' + dayStr); assert.strictEqual(r.json.find((x) => x.ts === job.ts).keep, false, '보관 풀기');
    r = await req(A, 'POST', '/api/recs/keep', jsonb({ from: 10, to: 5 })); assert.strictEqual(r.code, 400);
    // 구간 내보내기(다시 인코딩 없이 이어 붙인 MP4)
    r = await req(A, 'GET', `/api/recs/export?from=${job.ts}&to=${job.ts + 3}&side=front`);
    assert.strictEqual(r.code, 200); assert(/attachment; filename="dashpic_\d{8}_\d{6}_F\.mp4"/.test(r.h['content-disposition']), r.h['content-disposition']);
    assert(r.raw.length > 1000 && r.raw.subarray(4, 8).toString() === 'ftyp', '재생 가능한 MP4: ' + r.raw.length);
    const expF = path.join(DATA, 'exp.mp4'); fs.writeFileSync(expF, r.raw);
    const expDur = +cp.execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', expF]).toString();
    assert(expDur > 2 && expDur < 4.5, '구간 길이: ' + expDur);
    r = await req(A, 'GET', `/api/recs/export?from=${job.ts}&to=${job.ts + 3}&side=rear`); assert.strictEqual(r.code, 404, '후방 녹화 없음');
    console.log('OK 충격 원본 자동 요청·앞뒤 보관·하루 타임라인·구간 내보내기');
    // 실패 보고 → 다시 시도 대기열
    const job2 = await until(async () => { const x = await req(A, 'GET', '/internal/vision/next', { ck: '', headers: V }); if (x.code === 200 && String(x.json.id).startsWith('clip:')) { await req(A, 'POST', '/internal/vision/done', { ck: '', ...jsonb({ id: x.json.id, plates: [] }), headers: { ...V, 'content-type': 'application/json' } }); return null; } if (x.code === 200 && x.json.kind === 'frames') { await req(A, 'POST', '/internal/vision/done', { ck: '', ...jsonb({ id: x.json.id, motion: x.json.files.map((f) => [f.ts, 0]) }), headers: { ...V, 'content-type': 'application/json' } }); return null; } return x.code === 200 ? x.json : null; }, 30000);
    if (job2) { r = await req(A, 'POST', '/internal/vision/done', { ck: '', ...jsonb({ id: job2.id, error: '테스트 실패' }), headers: { ...V, 'content-type': 'application/json' } }); assert(r.json.ok); r = await req(A, 'GET', '/api/vision/status'); assert.strictEqual(r.json.lastError.error, '테스트 실패'); }
    // 녹화 잠시 멈춤(프라이버시) → 녹화 꺼짐, 해제 → 다시 켜짐
    r = await req(A, 'POST', '/api/privacy/pause', jsonb({ minutes: 30 })); assert(r.json.ok);
    assert(await until(async () => mtxLog.filter((x) => /cam$/.test(x.url)).pop().body.record === false, 8000), '녹화 잠시 멈춤');
    r = await req(A, 'GET', '/api/privacy'); assert(r.json.on && r.json.why.includes('잠시 멈춤'));
    r = await req(A, 'GET', '/api/vision/status'); assert(r.json.why.some((w) => w.includes('잠시 멈춤')), JSON.stringify(r.json.why));
    r = await req(A, 'POST', '/api/privacy/pause', jsonb({ minutes: 0 })); assert(r.json.ok);
    assert(await until(async () => mtxLog.filter((x) => /cam$/.test(x.url)).pop().body.record === true, 8000), '멈춤 해제');
    r = await req(A, 'POST', '/api/privacy/pause', jsonb({ minutes: 3 })); assert.strictEqual(r.code, 400);
    // 데이터 사용량·운전 점수·카메라 상태·번호판 메모·자주 본 차
    r = await req(A, 'GET', '/api/datausage?days=7'); assert.strictEqual(r.json.days.length, 7);
    r = await req(A, 'GET', '/api/score?days=7'); assert.strictEqual(r.json.length, 7);
    r = await req(A, 'GET', '/api/camhealth'); assert.strictEqual(r.code, 200);
    r = await req(A, 'PUT', '/api/plates/note', jsonb({ plate: '34나5678', note: '테스트 메모' })); assert(r.json.ok);
    r = await req(A, 'GET', '/api/plates?q=5678'); assert(!r.json.length || r.json[0].note === '테스트 메모');
    r = await req(A, 'PUT', '/api/plates/note', jsonb({ plate: 'x', note: 'y' })); assert.strictEqual(r.code, 400);
    r = await req(A, 'GET', '/api/plates/frequent'); assert(Array.isArray(r.json));
    console.log('OK 녹화 멈춤(프라이버시)·데이터 사용량·운전 점수·카메라 상태·번호판 메모');
    // 블루투스로 대시캠 Wi-Fi 켜기: 폰 상태 보고 · 켜는 명령 설정이 폰 설정으로 내려감 · 학습 입력 검사
    send({ t: 'ble', status: '블루투스 연결됨 → 서비스 확인', addr: 'AA:BB:CC:DD:EE:01', learned: false, perm: true, gatt: ['x/y#42(wn)'], notes: ['알림 y 01'] });
    assert(await until(async () => (await req(A, 'GET', '/api/admin/ble')).json.phone?.addr === 'AA:BB:CC:DD:EE:01', 5000), '폰 블루투스 상태');
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ phone: { bleWakeSteps: 'n:fff2;w:fff1:a5 01' } })); assert.strictEqual(r.code, 200);
    cfgMsg = await until(() => msgs.filter((m) => m.t === 'config').at(-1)?.bleWakeSteps === 'n:fff2; w:fff1:a5 01' && msgs.filter((m) => m.t === 'config').at(-1));
    assert(cfgMsg && cfgMsg.bleWake === true, '켜는 명령이 폰 설정으로');
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ phone: { bleWakeSteps: 'w:fff1' } })); assert.strictEqual(r.code, 400);
    r = await req(A, 'POST', '/api/admin/ble/learn', { body: Buffer.from('not a btsnoop'), headers: { 'content-type': 'application/octet-stream' } }); assert.strictEqual(r.code, 400);
    r = await req(A, 'GET', '/api/admin/ble'); assert.strictEqual(r.json.steps, 'n:fff2; w:fff1:a5 01');
    console.log('OK 블루투스로 Wi-Fi 켜기(상태 보고·켜는 명령 내려보냄·입력 검사)');
    // 추가 기능 2: 화면용 API
    for (const q of ['/api/gaps', '/api/selfcheck', '/api/routes', '/api/danger?days=7', '/api/maint', '/api/monthly', '/api/places/suggest']) { r = await req(A, 'GET', q); assert.strictEqual(r.code, 200, q + ' ' + r.code); }
    r = await req(A, 'GET', '/api/monthly?m=bad'); assert.strictEqual(r.code, 400);
    r = await req(A, 'GET', '/api/report-video?from=100&to=200'); assert.strictEqual(r.code, 400, '영상 없는 구간');
    r = await req(A, 'GET', '/api/maint'); r = await req(A, 'POST', `/api/maint/${r.json[0].id}/done`); assert.strictEqual(r.code, 200);
    send({ t: 'telemetry', data: { getdvrstate: { ResultCode: '0', Result: { rec: '1', backcam: '1' } }, getdeviceattr: { Result: { softversion: '1.0' } } } });
    assert(await until(async () => (await req(A, 'GET', '/api/selfcheck')).json.fw === '1.0', 5000), '텔레메트리 → 자체 점검 상태');
    console.log('OK 추가 기능 2 화면용 API');
    // 센서 그래프: 폰 상태 이력 + 폰 GPS(고도·오차) / 대시캠 속도 따로
    const t9 = Math.floor(Date.now() / 1000);
    send({ t: 'status', ts: t9, battery: 77, charging: true, upBytesToday: 12_300_000, tunnelBytesToday: 1_000_000, upQueue: 3, buffered: 0 });
    send({ t: 'gps', src: 'phone', ts: t9, fix: true, lat: 37.5, lon: 127.0, kmh: 41, alt: 52.3, acc: 4.5 });
    await sleep(400);
    r = await req(A, 'GET', `/api/replay?from=${t9 - 5}&to=${t9 + 5}`);
    assert(r.json.tele['phone.battery']?.some((x) => +x[1] === 77), '폰 배터리 이력: ' + Object.keys(r.json.tele).filter((k) => k.startsWith('phone')).join());
    assert(Array.isArray(r.json.camSpd) && r.json.phone.some((p) => p[1] === 52.3 && p[2] === 4.5 && p[3] === 41), '폰 고도·오차·속도: ' + JSON.stringify(r.json.phone));
    console.log('OK 센서 그래프 데이터(폰 배터리·LTE 이력, 폰 고도·GPS 오차, 두 센서 속도)');
    // ---- 엔터프라이즈: API 토큰·/metrics·감사 로그·IP 허용(자기 잠금 방지)·법적 보존·공지 ----
    r = await req(A, 'POST', '/api/admin/tokens', jsonb({ name: 'e2e-read', scope: 'read', days: 1 })); const rt = r.json.token; assert(/^dp_pat_/.test(rt));
    r = await req(A, 'POST', '/api/admin/tokens', jsonb({ name: 'e2e-met', scope: 'metrics', days: 1 })); const mt = r.json.token;
    const TK = (t) => ({ ck: '', headers: { authorization: 'Bearer ' + t } });
    r = await req(A, 'GET', '/api/state', TK(rt)); assert.strictEqual(r.code, 200, '읽기 토큰 GET');
    r = await req(A, 'POST', '/api/packages', { ...TK(rt), ...jsonb({ from: 1, to: 2 }), headers: { authorization: 'Bearer ' + rt, 'content-type': 'application/json' } }); assert.strictEqual(r.code, 403, '읽기 토큰 쓰기 막음');
    r = await req(A, 'GET', '/api/admin/settings', TK(rt)); assert.strictEqual(r.code, 403, '토큰 관리 막음');
    r = await req(A, 'GET', '/metrics', TK(mt)); assert(r.code === 200 && r.raw.toString().includes('dashpic_phone_connected'), '지표');
    r = await req(A, 'GET', '/api/state', TK(mt)); assert.strictEqual(r.code, 403);
    r = await req(A, 'GET', '/metrics', TK(rt.slice(0, -3) + 'abc')); assert.strictEqual(r.code, 401, '틀린 토큰');
    r = await req(A, 'GET', '/metrics', { ck: '' }); assert.strictEqual(r.code, 401);
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ adminIpAllow: '203.0.113.0/24' })); assert(r.code === 400 && /지금 접속한 IP/.test(r.json.error), '자기 잠금 방지');
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ sessIdleMin: 0, auditDays: 400 })); assert.strictEqual(r.code, 200);
    await sleep(200);
    r = await req(A, 'GET', '/api/admin/audit?q=settings'); assert(r.json.rows.some((x) => x.method === 'PUT' && /auditDays/.test(x.detail) && x.status === 200) && r.json.rows.some((x) => x.status === 400), '설정 변경 감사: ' + JSON.stringify(r.json.rows.slice(0, 3)));
    r = await req(A, 'GET', '/api/admin/audit?q=tokens'); assert(r.json.rows.some((x) => /토큰 만듦: e2e-read/.test(x.detail)));
    r = await req(A, 'GET', '/api/admin/audit?csv=1'); assert(r.code === 200 && r.raw.toString().includes('/api/admin/settings'));
    r = await req(A, 'GET', '/api/admin/settings/export'); assert.strictEqual(r.json.kind, 'dashpic-settings');
    r = await req(A, 'POST', '/api/admin/settings/import', jsonb(r.json)); assert.strictEqual(r.code, 200, '설정 복원');
    const pk9 = (await req(A, 'POST', '/api/packages', jsonb({ from: t9 - 60, to: t9 }))).json.pkg;
    r = await req(A, 'POST', `/api/packages/${pk9.id}/hold`, jsonb({ hold: true, reason: '보험 분쟁 #123' })); assert(r.json.hold?.reason.includes('#123'));
    r = await req(A, 'DELETE', `/api/packages/${pk9.id}`); assert.strictEqual(r.code, 409, '법적 보존은 못 지움');
    r = await req(A, 'POST', `/api/packages/${pk9.id}/hold`, jsonb({ hold: false })); r = await req(A, 'DELETE', `/api/packages/${pk9.id}`); assert(r.json.ok);
    r = await req(A, 'PUT', '/api/admin/banner', jsonb({ text: '점검 안내', level: 'warn', hours: 1 })); r = await req(A, 'GET', '/api/me'); assert.strictEqual(r.json.banner.text, '점검 안내');
    await req(A, 'PUT', '/api/admin/banner', jsonb({ text: '' }));
    r = await req(A, 'GET', '/api/admin/avail'); assert.strictEqual(r.code, 200);
    r = await req(A, 'GET', '/api/admin/tokens'); for (const t of r.json.tokens) await req(A, 'DELETE', '/api/admin/tokens?id=' + t.id);
    r = await req(A, 'GET', '/api/state', TK(rt)); assert.strictEqual(r.code, 401, '폐기 뒤 막힘');
    console.log('OK 엔터프라이즈(API 토큰 범위·/metrics·감사 로그·CSV·IP 자기 잠금 방지·설정 백업/복원·법적 보존·공지·가용성)');
    // 체감 기능: 주행 카드 경로·이전/다음 주행·알림 끄기
    r = await req(A, 'GET', '/api/trips/near?ts=' + t9); assert.strictEqual(r.code, 200); assert('prev' in r.json && 'next' in r.json);
    r = await req(A, 'GET', '/api/trips?day=' + new Date((t9 + 9 * 3600) * 1000).toISOString().slice(0, 10)); assert(Array.isArray(r.json));
    r = await req(A, 'POST', '/api/alerts/mute', jsonb({ type: 'parkscene', hours: 3 })); assert(r.json.mutes.parkscene > t9);
    r = await req(A, 'GET', '/api/alerts/mute'); assert(r.json.mutes.parkscene); await req(A, 'POST', '/api/alerts/mute', jsonb({ type: 'parkscene', hours: 0 }));
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ quietFrom: '23:00', quietTo: '07:00' })); assert.strictEqual(r.code, 200);
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ quietFrom: '', quietTo: '' }));
    console.log('OK 체감 기능 API(이전·다음 주행·알림 끄기·방해 금지)');
    // 설정으로 끄면 녹화 멈춤, 대시캠 끊겨도 멈춤
    send({ t: 'cam', online: false });
    assert(await until(async () => mtxLog.filter((x) => /cam$/.test(x.url)).pop().body.record === false, 15000), '대시캠 끊기면 녹화 멈춤');
    r = await req(A, 'GET', '/api/vision/status'); assert(!r.json.frames.active, '1초 사진도 멈춤');
    await sleep(1100);
    // 서버 재시작 등으로 '대시캠 연결' 알림을 놓쳐도: 대시캠 상태(텔레메트리)가 오면 녹화 시작
    send({ t: 'telemetry', ts: Math.floor(Date.now() / 1000), data: { getdvrstate: { Result: 0, recordstate: 'recording' } } });
    assert(await until(async () => mtxLog.filter((x) => /cam$/.test(x.url)).pop().body.record === true, 15000), '텔레메트리로 녹화 시작');
    r = await req(A, 'GET', '/api/vision/status'); assert(Array.isArray(r.json.why) && r.json.recording, JSON.stringify(r.json.why));
    send({ t: 'cam', online: true });
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ liveRec: false })); assert.strictEqual(r.code, 200);
    assert(await until(async () => mtxLog.filter((x) => /cam$/.test(x.url)).pop().body.record === false, 15000), '설정으로 끄기');
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ liveRec: true, liveRecDays: 0 })); assert.strictEqual(r.code, 400, '보존 날수 검사');
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ liveRec: true })); assert.strictEqual(r.code, 200);
    console.log('OK 서버 상시 녹화(대시캠 붙으면 켬·끊기면 멈춤·설정)·조각 목록·인식 작업자 API(비밀 값·결과 저장·실패 재시도)·번호판 검색·사진·시뮬레이터 연결');

    // ---------------- 5 외부 사본(폴더) · 복원 점검 ----------------
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ offsiteType: 'dir', offsiteDir: path.join(DA, 'offsite') })); assert.strictEqual(r.code, 400, '암호 없이 켜면 거부');
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ offsiteType: 'dir', offsiteDir: path.join(DA, 'offsite'), offsitePass: 'short' })); assert.strictEqual(r.code, 400, '짧은 암호 거부');
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ offsiteType: 'dir', offsiteDir: path.join(DA, 'offsite'), offsitePass: 'correct horse battery', offsiteKeep: 2 })); assert.strictEqual(r.code, 200);
    for (let i = 0; i < 3; i++) { r = await req(A, 'POST', '/api/admin/backups'); assert(!r.json.error); await sleep(1100); }
    r = await until(async () => { const s = await req(A, 'GET', '/api/admin/status'); return s.json.backup.offsite?.file && fs.readdirSync(path.join(DA, 'offsite')).length === 2 ? s : null; }, 30000);
    assert(r, '외부 사본 2개(보관 개수)');
    const enc = fs.readFileSync(path.join(DA, 'offsite', r.json.backup.offsite.file));
    assert.strictEqual(enc.subarray(0, 5).toString(), 'DPBK1'); assert(!enc.includes(Buffer.from('SQLite format 3')), '암호화됨');
    r = await req(A, 'POST', '/api/admin/restore-check');
    assert(r.json.ok && r.json.local.ok && r.json.remote.ok, JSON.stringify(r.json));
    assert(r.json.remote.counts.trips >= 1 && r.json.remote.admin);
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ offsitePass: 'a different passphrase' }));
    r = await req(A, 'POST', '/api/admin/restore-check');
    assert(!r.json.ok && r.json.local.ok && /암호/.test(r.json.remote.err), '틀린 암호면 외부 복원 실패로 보고');
    console.log('OK 5 외부 사본(폴더·암호화·보관 개수)·복원 점검(로컬·외부, 틀린 암호 감지)');

    // ---------------- 5 외부 사본(가짜 S3) ----------------
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ offsiteType: 's3', offsitePass: 'correct horse battery', s3Endpoint: S3URL, s3Region: 'auto', s3Bucket: 'bkt', s3Prefix: 'dp', s3Key: 'AK', s3Secret: 'SK' }));
    assert.strictEqual(r.code, 200, JSON.stringify(r.json));
    r = await req(A, 'POST', '/api/admin/backups');
    assert(await until(() => [...store.keys()].some((k) => /^dp\/dashpic-.*\.db\.enc$/.test(k)), 30000), 'S3에 올라감');
    assert(s3log.some((l) => l.m === 'PUT' && l.sha === 'UNSIGNED-PAYLOAD'));
    r = await req(A, 'POST', '/api/admin/restore-check'); assert(r.json.ok && r.json.remote.ok, JSON.stringify(r.json));
    console.log('OK 5 외부 사본(S3 서명 V4·스트리밍 업로드·복원 점검)');

    // ---------------- 6 클립 계층화 ----------------
    const old = Math.floor(Date.now() / 1000) - 40 * 86400;
    const n1 = kstName('EV', old, 901), n2 = kstName('EV', old + 120, 902);
    for (const n of [n1, n2]) { r = await req(A, 'POST', `/api/upload?name=${n}&offset=0&total=${SAMPLE.length}`, { body: SAMPLE, headers: { ...H, 'content-type': 'application/octet-stream' }, ck: '' }); assert.strictEqual(r.code, 200, JSON.stringify(r.json)); }
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ tierType: 'dir', tierDir: path.join(DA, 'nas'), tierAfterDays: 30, retainDaysEvent: 180 })); assert.strictEqual(r.code, 200, JSON.stringify(r.json));
    r = await req(A, 'POST', '/api/admin/tier/run'); assert.strictEqual(r.json.moved, 2, JSON.stringify(r.json));
    assert(!fs.existsSync(path.join(DA, 'clips', dayOf(n1), n1)), '로컬 원본 지움'); assert(fs.existsSync(path.join(DA, 'nas', n1)));
    r = await req(A, 'GET', '/clips/' + n1); assert.strictEqual(r.code, 200); assert(r.raw.equals(SAMPLE), '폴더에서 재생');
    r = await req(A, 'GET', '/clips/' + n1, { headers: { range: 'bytes=0-99' } }); assert.strictEqual(r.code, 206);
    r = await req(A, 'GET', `/api/upload/status?name=${n1}`, { headers: H, ck: '' });
    r = await req(A, 'POST', `/api/upload?name=${n1}&offset=0&total=${SAMPLE.length}`, { body: SAMPLE, headers: { ...H, 'content-type': 'application/octet-stream' }, ck: '' });
    assert(r.json.tiered, '옮긴 원본은 다시 받지 않음');
    // S3 계층화
    const n3 = kstName('EV', old + 240, 903);
    r = await req(A, 'POST', `/api/upload?name=${n3}&offset=0&total=${SAMPLE.length}`, { body: SAMPLE, headers: { ...H, 'content-type': 'application/octet-stream' }, ck: '' });
    r = await req(A, 'PUT', '/api/admin/settings', jsonb({ tierType: 's3', tierS3Prefix: 'clips' })); assert.strictEqual(r.code, 200);
    r = await req(A, 'POST', '/api/admin/tier/run'); assert.strictEqual(r.json.moved, 1, JSON.stringify(r.json));
    assert(store.has(`clips/${n3}.enc`) && !store.get(`clips/${n3}.enc`).includes(SAMPLE.subarray(0, 64)), 'S3에는 암호화본');
    r = await req(A, 'GET', '/clips/' + n3); assert.strictEqual(r.code, 200); assert(r.raw.equals(SAMPLE), 'S3에서 받아 풀어 재생');
    assert(fs.existsSync(path.join(DA, 'tiercache', n3)), '재생 캐시');
    r = await req(A, 'GET', '/api/admin/status'); assert(r.json.tier.byTier.find((t) => t.tier === 'dir').n === 2 && r.json.tier.byTier.find((t) => t.tier === 's3').n === 1);
    console.log('OK 6 클립 계층화(폴더 이동·S3 암호화·재생·Range·재업로드 방지)');

    // ---------------- 8 차량 여러 대 ----------------
    r = await req(A, 'POST', '/api/admin/cars', jsonb({ id: 'Bad Id', name: 'x' })); assert.strictEqual(r.code, 400);
    r = await req(A, 'POST', '/api/admin/cars', jsonb({ id: 'c2', name: '아내 차' })); assert.strictEqual(r.code, 200, JSON.stringify(r.json));
    const ctl = JSON.parse(fs.readFileSync(path.join(DA, 'control/cars.json'), 'utf8'));
    assert.strictEqual(ctl.secret, SECRET); assert.deepStrictEqual(ctl.cars.map((c) => [c.id, c.n]), [['c2', 1]]);
    assert(fs.readdirSync(path.join(DA, 'control/requests')).some((f) => fs.readFileSync(path.join(DA, 'control/requests', f), 'utf8').includes('cars_apply')), '에이전트에 적용 요청');
    r = await req(A, 'GET', '/garage/cars'); assert.deepStrictEqual(r.json.cars.map((c) => c.id), ['main', 'c2']);
    r = await req(A, 'GET', '/car/c2/api/me'); assert.strictEqual(r.code, 200); assert.deepStrictEqual([r.json.car, r.json.role, r.json.user], ['c2', 'admin', 'admin'], '차 허브가 관문 로그인을 믿음');
    r = await req(A, 'GET', '/car/c2/api/me', { ck: '' }); assert.strictEqual(r.code, 401, '관문 로그인 없으면 거절');
    r = await req(B, 'GET', '/api/me', { ck: '', headers: { 'x-dashpic-gw': 'f'.repeat(64), 'x-dashpic-role': 'admin', 'x-dashpic-user': 'evil' } }); assert.strictEqual(r.code, 401, '비밀이 틀리면 차 허브도 거절');
    r = await req(B, 'GET', '/api/admin/settings', { ck: '', headers: { 'x-dashpic-gw': SECRET, 'x-dashpic-role': 'video', 'x-dashpic-user': 'kid' } }); assert.strictEqual(r.code, 403, '가족 역할 제한은 차 허브에서도');
    r = await req(A, 'GET', '/car/c2/'); assert.strictEqual(r.code, 200);
    const html = r.raw.toString(); assert(html.includes("'/car/c2/api/stream'") && html.includes("'/car/c2/api/feature'") && !/["'`(]\/(api|clips|posters|hls)\//.test(html), '경로를 차 아래로(남은 절대 경로 없음)');
    assert(html.includes("'/garage/cars'") && html.includes("'/login'"), '관문 경로는 그대로');
    const csp = r.h['content-security-policy']; const h0 = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][0][1];
    assert(csp.includes(crypto.createHash('sha256').update(h0).digest('base64')), 'CSP 해시도 바뀐 내용으로');
    r = await req(A, 'GET', '/car/nope/api/me'); assert.strictEqual(r.code, 404);
    // 차 허브 폰: 관문 /car/c2/agent 로 연결·업로드
    const tokB = kvOf(DB, 'agentToken'); assert(tokB && tokB !== tokA);
    const wsB = new WebSocket(A.replace('http', 'ws') + '/car/c2/agent', { headers: { authorization: 'Bearer ' + tokB } });
    const msgsB = []; wsB.on('message', (d, bin) => { if (!bin) try { msgsB.push(JSON.parse(d)); } catch {} });
    await new Promise((ok, no) => { wsB.on('open', ok); wsB.on('unexpected-response', (_q, rr) => no(new Error('HTTP ' + rr.statusCode))); wsB.on('error', no); });
    await assert.rejects(new Promise((ok, no) => { const w = new WebSocket(A.replace('http', 'ws') + '/car/c2/agent', { headers: H }); w.on('open', ok); w.on('unexpected-response', (_q, rr) => no(new Error('HTTP ' + rr.statusCode))); w.on('error', no); }), /401/, '다른 차의 토큰은 거절');
    const cfgB = await until(() => msgsB.find((m) => m.t === 'config'));
    assert(cfgB && cfgB.publicUrl === 'https://dashpic.example/car/c2', '차 허브가 폰에 설정 보냄(주소는 /car/c2)');
    const now2 = Math.floor(Date.now() / 1000), nB = kstName('EV', now2 - 300, 777);
    r = await req(A, 'POST', `/car/c2/api/upload?name=${nB}&offset=0&total=${SAMPLE.length}`, { body: SAMPLE, headers: { authorization: 'Bearer ' + tokB, 'content-type': 'application/octet-stream' }, ck: '' });
    assert.strictEqual(r.code, 200, JSON.stringify(r.json));
    assert(fs.existsSync(path.join(DB, 'clips', dayOf(nB), nB)), '차 허브 데이터 폴더에 저장');
    assert(!fs.existsSync(path.join(DA, 'clips', dayOf(nB), nB)), '첫 차 폴더에는 없음');
    r = await req(A, 'GET', '/car/c2/api/clips'); assert(JSON.stringify(r.json).includes(nB), '차 허브 목록');
    r = await req(A, 'GET', '/api/clips'); assert(!JSON.stringify(r.json).includes(nB), '첫 차 목록에는 없음');
    r = await req(A, 'GET', '/car/c2/clips/' + nB, { headers: { range: 'bytes=0-9' } }); assert.strictEqual(r.code, 206, '영상 Range 중계');
    r = await req(A, 'GET', '/car/c2/api/admin/status'); assert.strictEqual(r.json.agent, true, '차 허브에 폰 연결됨');
    r = await req(A, 'GET', '/car/c2/api/admin/cars'); assert.strictEqual(r.code, 400, '차 추가는 관문에서만');
    r = await req(A, 'POST', '/car/c2/api/admin/backups', { headers: { origin: 'https://evil.example' } }); assert.strictEqual(r.code, 403, 'CSRF 막기(관문)');
    wsB.close();
    r = await req(A, 'DELETE', '/api/admin/cars?id=c2'); assert(r.json.ok);
    r = await req(A, 'GET', '/car/c2/api/me'); assert.strictEqual(r.code, 404, '뺀 차는 중계 안 함');
    console.log('OK 8 차량 여러 대(관문 로그인 공유·경로 재작성·CSP·폰 웹소켓·업로드·데이터 분리·역할·CSRF)');

    // ---------------- 4 2단계 인증 · 로그인 기기 ----------------
    const Hb = { authorization: 'Basic ' + Buffer.from('admin:password123').toString('base64') };
    r = await req(A, 'GET', '/api/state', { ck: '', headers: Hb }); assert.strictEqual(r.code, 200, 'Basic 인증(2단계 끄면 됨)');
    r = await req(A, 'POST', '/api/admin/2fa/setup'); assert(r.json.secret && r.json.svg.startsWith('<svg') && r.json.uri.startsWith('otpauth://totp/'));
    const sec = r.json.secret;
    r = await req(A, 'POST', '/api/admin/2fa/enable', jsonb({ code: '000000' })); assert.strictEqual(r.code, 400);
    r = await req(A, 'POST', '/api/admin/2fa/enable', jsonb({ code: totp.hotp(sec, totp.counterAt()) })); assert.strictEqual(r.json.recovery.length, 10);
    const rec = r.json.recovery;
    r = await req(A, 'GET', '/api/state', { ck: '', headers: Hb }); assert.strictEqual(r.code, 401, '2단계 켜면 Basic 인증 끔');
    r = await req(A, 'POST', '/login', { ...form({ user: 'admin', pass: 'password123' }), ck: '' });
    assert.strictEqual(r.h.location, '/login?step=otp'); assert(!r.h['set-cookie'].some((c) => c.startsWith('dp_s=')), '비밀번호만으로는 세션 없음');
    const pend = r.h['set-cookie'].find((c) => c.startsWith('dp_p=')).split(';')[0];
    r = await req(A, 'POST', '/login', { ...form({ otp: '123456' }), ck: pend }); assert.strictEqual(r.h.location, '/login?step=otp&e=otp');
    r = await req(A, 'POST', '/login', { ...form({ otp: totp.hotp(sec, totp.counterAt()) }), ck: '' }); assert.strictEqual(r.h.location, '/login?e=expired', '대기 쿠키 없으면 처음부터');
    r = await req(A, 'POST', '/login', { ...form({ otp: totp.hotp(sec, totp.counterAt()) }), ck: pend });
    assert.strictEqual(r.h.location, '/login?step=otp&e=otp', '켤 때 쓴 코드는 다시 못 씀(재사용 방지)');
    r = await req(A, 'POST', '/login', { ...form({ otp: rec[0] }), ck: pend });
    assert.strictEqual(r.h.location, '/'); const c2 = r.h['set-cookie'].find((c) => c.startsWith('dp_s=')).split(';')[0];
    r = await req(A, 'POST', '/login', { ...form({ user: 'admin', pass: 'password123' }), ck: '' });
    const pend2 = r.h['set-cookie'].find((c) => c.startsWith('dp_p=')).split(';')[0];
    r = await req(A, 'POST', '/login', { ...form({ otp: rec[0] }), ck: pend2 }); assert.strictEqual(r.h.location, '/login?step=otp&e=otp', '복구 코드는 한 번만');
    r = await req(A, 'GET', '/api/admin/2fa'); assert.strictEqual(r.json.recoveryLeft, 9);
    r = await req(A, 'GET', '/api/admin/sessions'); assert(r.json.sessions.length >= 2 && r.json.sessions.filter((s) => s.current).length === 1);
    const other = r.json.sessions.find((s) => !s.current);
    r = await req(A, 'GET', '/api/state', { ck: c2 }); assert.strictEqual(r.code, 200);
    r = await req(A, 'DELETE', '/api/admin/sessions?id=others'); assert(r.json.removed >= 1);
    r = await req(A, 'GET', '/api/state', { ck: c2 }); assert.strictEqual(r.code, 401, '원격 로그아웃');
    r = await req(A, 'GET', '/api/state'); assert.strictEqual(r.code, 200, '이 기기는 그대로');
    assert(other);
    r = await req(A, 'GET', '/logout'); r = await req(A, 'GET', '/api/state'); assert.strictEqual(r.code, 401, '로그아웃하면 세션 삭제');
    // 다시 로그인(복구 코드) → 끄기
    r = await req(A, 'POST', '/login', { ...form({ user: 'admin', pass: 'password123' }), ck: '' });
    const pend3 = r.h['set-cookie'].find((c) => c.startsWith('dp_p=')).split(';')[0];
    r = await req(A, 'POST', '/login', { ...form({ otp: rec[1] }), ck: pend3 }); cookie = r.h['set-cookie'].find((c) => c.startsWith('dp_s=')).split(';')[0];
    r = await req(A, 'POST', '/api/admin/2fa/disable', jsonb({ pass: 'password123', code: '000000' })); assert.strictEqual(r.code, 400);
    r = await req(A, 'POST', '/api/admin/2fa/disable', jsonb({ pass: 'password123', code: rec[2] })); assert(r.json.ok);
    r = await req(A, 'GET', '/api/state', { ck: '', headers: Hb }); assert.strictEqual(r.code, 200, '끄면 Basic 다시');
    console.log('OK 4 2단계 인증(설정·로그인 2단계·재사용 방지·복구 코드·Basic 차단·끄기)·로그인 기기(목록·원격 로그아웃)');

    ws.close();
    console.log('E2E10 PASS');
    stopAll(); process.exit(0);
  } catch (e) {
    console.error('E2E10 FAIL', e);
    for (const n of ['gw', 'c2']) { try { console.error(`---- ${n}.log`); console.error(fs.readFileSync(path.join(DATA, n + '.log'), 'utf8').split('\n').slice(-25).join('\n')); } catch {} }
    stopAll(); process.exit(1);
  }
})();
