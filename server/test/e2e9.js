// 서버 고도화 통합 테스트: 서버 상태·백업·작업 대기열, 장소로 영상 찾기, 폰 토큰 넘겨주기,
// 웹 푸시 구독, 라이브 방식(WebRTC 중계·설정), 서비스 워커, 분리된 라우트
const http = require('http'), fs = require('fs'), path = require('path'), assert = require('assert'), cp = require('child_process');
const WebSocket = require(path.resolve(process.argv[2] || '.', 'node_modules/ws'));
const DATA = process.env.DATA_DIR, BASE = 'http://127.0.0.1:' + (process.env.PORT || 8099);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cookie = '';
const req = (method, p, { body, headers = {}, ck } = {}) => new Promise((ok, no) => {
  const c = ck === undefined ? cookie : ck;
  const r = http.request(BASE + p, { method, headers: { ...(c ? { cookie: c } : {}), ...headers } }, (res) => {
    const a = []; res.on('data', (x) => a.push(x)); res.on('end', () => { const b = Buffer.concat(a); let j = null; try { j = JSON.parse(b.toString()); } catch {} ok({ code: res.statusCode, h: res.headers, raw: b, json: j }); });
  });
  r.on('error', no); if (body) r.write(body); r.end();
});
const form = (o) => ({ body: new URLSearchParams(o).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
const jsonb = (o) => ({ body: JSON.stringify(o), headers: { 'content-type': 'application/json' } });
const kstName = (ts) => new Date((ts + 9 * 3600) * 1000).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const until = async (f, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await f(); if (v) return v; await sleep(200); } return null; };
const kvGet = (k) => { const o = cp.execSync(`python3 -c "import sqlite3;r=sqlite3.connect('${DATA}/dashpic.db').execute(\\"select v from kv where k='${k}'\\").fetchone();print(r[0] if r else 'null')"`).toString(); return JSON.parse(o); };
const SAMPLE = fs.readFileSync(path.join(__dirname, 'sample.mp4'));

function agent(token) {
  const msgs = [];
  const ws = new WebSocket(BASE.replace('http', 'ws') + '/agent', { headers: { authorization: 'Bearer ' + token } });
  ws.msgs = msgs; ws.closed = null;
  ws.on('message', (d, bin) => { if (!bin) msgs.push(JSON.parse(d)); });
  ws.on('close', (code) => { ws.closed = code; });
  ws.on('error', () => {});
  ws.ready = new Promise((ok, no) => { ws.on('open', ok); ws.on('unexpected-response', (_q, r) => no(new Error('HTTP ' + r.statusCode))); });
  return ws;
}

(async () => {
  try {
    const code = fs.readFileSync(path.join(DATA, 'control/setup-code.txt'), 'utf8').trim();
    let r = await req('POST', '/setup', form({ code, user: 'admin', pass: 'password123' }));
    cookie = r.h['set-cookie'][0].split(';')[0];
    const tok0 = kvGet('agentToken');

    // ---- 서비스 워커는 로그인 없이(브라우저가 쿠키 없이 받을 수 있게)
    r = await req('GET', '/sw.js', { ck: '' });
    assert.strictEqual(r.code, 200); assert(/javascript/.test(r.h['content-type'])); assert(r.raw.toString().includes("addEventListener('push'"));
    console.log('OK 서비스 워커 공개 제공');

    // ---- 5 서버 상태
    r = await req('GET', '/api/admin/status');
    assert.strictEqual(r.code, 200);
    assert(r.json.disk && r.json.disk.total > 0 && r.json.disk.pct >= 0, '디스크');
    assert(r.json.dirs && 'clips' in r.json.dirs && 'backups' in r.json.dirs);
    assert(r.json.jobs && Array.isArray(r.json.jobs.recent));
    assert(Array.isArray(r.json.logs) && r.json.logs.length > 0, '서버 로그 링');
    assert.strictEqual(r.json.agent, false);
    console.log('OK 서버 상태(디스크·폴더·작업·로그)');

    // ---- 2 백업: 만들기 → 목록 → 받기(SQLite 파일, 무결성) → 보관 개수
    r = await req('PUT', '/api/admin/settings', jsonb({ backupDir: path.join(DATA, 'bk'), backupKeep: 2 })); assert.strictEqual(r.code, 200);
    r = await req('PUT', '/api/admin/settings', jsonb({ backupDir: 'relative/x' })); assert.strictEqual(r.code, 400);
    for (let i = 0; i < 3; i++) { r = await req('POST', '/api/admin/backups'); assert(!r.json.error, r.json.error); assert(r.json.size > 0); await sleep(1100); }
    r = await req('GET', '/api/admin/backups');
    assert.strictEqual(r.json.dir, path.join(DATA, 'bk'));
    assert.strictEqual(r.json.files.length, 2, '보관 개수 2개로 정리');
    const bk = r.json.files[0].file;
    r = await req('GET', '/api/admin/backups/' + bk);
    assert.strictEqual(r.code, 200); assert.strictEqual(r.raw.subarray(0, 15).toString(), 'SQLite format 3');
    const tmpDb = path.join(DATA, 'restore-check.db'); fs.writeFileSync(tmpDb, r.raw);
    const chk = cp.execSync(`python3 -c "import sqlite3;c=sqlite3.connect('${tmpDb}');print(c.execute('pragma integrity_check').fetchone()[0], c.execute(\\"select count(*) from kv where k='admin'\\").fetchone()[0])"`).toString().trim();
    assert.strictEqual(chk, 'ok 1', '백업에 관리자 계정이 들어 있음');
    r = await req('GET', '/api/admin/backups/..%2Fdashpic.db'); assert.strictEqual(r.code, 404, '경로 이탈 차단');
    r = await req('GET', '/api/admin/status'); assert(r.json.backup.last && r.json.backup.last.file === bk);
    console.log('OK DB 백업(무결성·보관 개수·다운로드·경로 차단)');

    // ---- 3 작업 대기열: 실패한 작업은 DB(kv)에 남고 다시 시도 가능
    r = await req('POST', '/api/admin/jobs/retry', jsonb({ id: 'nope' })); assert.strictEqual(r.json.ok, false);
    console.log('OK 작업 대기열 재시도 API');

    // ---- 8 폰 토큰 넘겨주기
    const a1 = agent(tok0); await a1.ready; await sleep(200);
    r = await req('POST', '/api/admin/token', jsonb({ mode: 'handoff' }));
    assert(r.json.ok && r.json.sent === true && r.json.mode === 'handoff');
    const tm = await until(() => a1.msgs.find((m) => m.t === 'token'));
    assert(tm && /^[0-9a-f]{48}$/.test(tm.token)); const tok1 = tm.token;
    assert.strictEqual(kvGet('agentToken'), tok1);
    // 유예 중: 이전 토큰도 업로드 확인 가능
    r = await req('GET', '/api/upload/status?name=NO20260101-000000-000001F.MP4', { headers: { authorization: 'Bearer ' + tok0 }, ck: '' });
    assert.strictEqual(r.code, 200, '유예 중 이전 토큰 허용');
    // 엉뚱한 ack는 무시
    a1.send(JSON.stringify({ t: 'tokenAck', token: 'x'.repeat(48) })); await sleep(300);
    assert(kvGet('agentTokenPrev'), '잘못된 ack로 이전 토큰이 폐기되면 안 됨');
    a1.send(JSON.stringify({ t: 'tokenAck', token: tok1 }));
    assert.strictEqual(await until(() => a1.closed), 4002, '이전 토큰 연결은 끊김');
    assert.strictEqual(kvGet('agentTokenPrev'), null);
    r = await req('GET', '/api/upload/status?name=NO20260101-000000-000001F.MP4', { headers: { authorization: 'Bearer ' + tok0 }, ck: '' });
    assert.strictEqual(r.code, 401, 'ack 뒤 이전 토큰 거절');
    const a2 = agent(tok1); await a2.ready; await sleep(200);
    assert(!a2.msgs.some((m) => m.t === 'token'), '새 토큰 연결에는 다시 보내지 않음');
    // 폰이 꺼져 있을 때: 재발급 → 나중에 이전 토큰으로 붙으면 바로 전달
    a2.close(); await sleep(300);
    r = await req('POST', '/api/admin/token', jsonb({}));
    assert(r.json.ok && r.json.sent === false && r.json.graceS === 86400);
    const tok2 = kvGet('agentToken');
    const a3 = agent(tok1); await a3.ready;
    const tm3 = await until(() => a3.msgs.find((m) => m.t === 'token'));
    assert.strictEqual(tm3.token, tok2, '늦게 붙은 폰에 새 토큰 전달');
    // 즉시 폐기: 이전 토큰 바로 거절, 연결 끊김
    r = await req('POST', '/api/admin/token', jsonb({ mode: 'revoke' })); assert.strictEqual(r.json.mode, 'revoke');
    assert.strictEqual(await until(() => a3.closed), 4001);
    await assert.rejects(agent(tok2).ready, /401/);
    await assert.rejects(agent(tok1).ready, /401/);
    console.log('OK 폰 토큰 넘겨주기(전달·유예·ack 폐기·늦은 연결·즉시 폐기)');

    // ---- 6 장소로 영상 찾기
    const tok3 = kvGet('agentToken');
    const ws = agent(tok3); await ws.ready; await sleep(200);
    const now = Math.floor(Date.now() / 1000);
    const t1 = now - 3 * 86400, t2 = now - 3600;   // 같은 장소를 두 번 지나감 + 다른 곳 한 번
    const pass = (t0, lat) => { for (let i = 0; i < 6; i++) ws.send(JSON.stringify({ t: 'gps', src: 'cam', ts: t0 + i * 10, fix: true, lat: lat + i * 0.0001, lon: 127.0, kmh: 30 + i })); };
    pass(t1, 37.5); pass(t2, 37.5); pass(now - 7200, 37.6);
    const evName = `EV${kstName(t2 + 20)}-000901F.MP4`;
    r = await req('POST', `/api/upload?name=${evName}&offset=0&total=${SAMPLE.length}`, { body: SAMPLE, headers: { authorization: 'Bearer ' + tok3, 'content-type': 'application/octet-stream' }, ck: '' });
    assert.strictEqual(r.code, 200, JSON.stringify(r.json));
    await sleep(500);
    r = await req('GET', '/api/near?lat=37.5002&lon=127.0&r=150&days=30');
    assert.strictEqual(r.code, 200);
    assert.strictEqual(r.json.passes.length, 2, '두 번 지나감: ' + JSON.stringify(r.json.passes.map((x) => x.from)));
    assert.strictEqual(r.json.passes[0].from, t2, '최신 순');
    assert.strictEqual(r.json.passes[0].maxKmh, 35);
    assert(r.json.passes[0].clips.some((c) => c.front?.name === evName), '그때의 충격 클립');
    assert.strictEqual(r.json.passes[1].clips.length, 0);
    r = await req('GET', '/api/near?lat=37.5002&lon=127.0&r=150&days=2'); assert.strictEqual(r.json.passes.length, 1, '기간 필터');
    r = await req('GET', '/api/near?lat=10&lon=10'); assert.strictEqual(r.json.passes.length, 0);
    r = await req('GET', '/api/near?lat=abc&lon=1'); assert.strictEqual(r.code, 400);
    console.log('OK 장소로 영상 찾기(통과 묶기·최신 순·클립 연결·기간)');

    // ---- 9 웹 푸시
    r = await req('GET', '/api/push/key'); assert(/^[A-Za-z0-9_-]{80,}$/.test(r.json.key), 'VAPID 공개키');
    const key1 = r.json.key;
    r = await req('POST', '/api/push/subscribe', jsonb({ sub: { endpoint: 'http://evil/x', keys: { p256dh: 'a', auth: 'b' } } })); assert.strictEqual(r.code, 400, 'https만');
    const p256dh = 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM', auth = 'tBHItJI5svbpez7KI4CCXg';
    r = await req('POST', '/api/push/subscribe', jsonb({ sub: { endpoint: 'https://127.0.0.1:9/push/abc', keys: { p256dh, auth } }, level: 'critical' }));
    assert(r.json.ok && r.json.n === 1);
    r = await req('POST', '/api/push/subscribe', jsonb({ sub: { endpoint: 'https://127.0.0.1:9/push/abc', keys: { p256dh, auth } }, level: 'warn' }));
    assert.strictEqual(r.json.n, 1, '같은 브라우저는 하나로');
    r = await req('GET', '/api/admin/push'); assert.strictEqual(r.json.subs.length, 1); assert.strictEqual(r.json.subs[0].level, 'warn'); assert.strictEqual(r.json.subs[0].user, 'admin');
    r = await req('POST', '/api/push/test', jsonb({}));
    assert.strictEqual(r.json.results.length, 1); assert.strictEqual(r.json.results[0].ok, false, '닿을 수 없는 주소 → 실패로 보고(서버는 계속)');
    r = await req('GET', '/api/admin/push'); assert.strictEqual(r.json.subs.length, 1, '일시 오류로는 구독을 지우지 않음');
    r = await req('POST', '/api/push/unsubscribe', jsonb({ endpoint: 'https://127.0.0.1:9/push/abc' })); assert(r.json.ok);
    r = await req('GET', '/api/push/key'); assert.strictEqual(r.json.key, key1, 'VAPID 키 유지');
    console.log('OK 웹 푸시(VAPID 키·구독 검증·중복·전송 실패 보고·해지)');

    // ---- 4 라이브 방식
    r = await req('GET', '/api/state'); assert.strictEqual(r.json.liveMode, 'auto');
    r = await req('PUT', '/api/admin/settings', jsonb({ liveMode: 'weird' })); assert.strictEqual(r.code, 200);
    r = await req('GET', '/api/admin/settings'); assert.strictEqual(r.json.settings.liveMode, 'auto', '모르는 값은 auto');
    r = await req('PUT', '/api/admin/settings', jsonb({ webrtcHosts: 'a b;rm' })); assert.strictEqual(r.code, 400);
    r = await req('PUT', '/api/admin/settings', jsonb({ liveMode: 'hls', webrtcHosts: '192.168.0.20, car.example.com' })); assert.strictEqual(r.code, 200);
    r = await req('GET', '/api/state'); assert.strictEqual(r.json.liveMode, 'hls');
    r = await req('POST', '/webrtc/cam/whep', { body: 'v=0', headers: { 'content-type': 'application/sdp' } });
    assert.strictEqual(r.code, 502, 'mediamtx 없음 → 502');
    r = await req('POST', '/webrtc/cam3/whep', { body: 'v=0' }); assert.strictEqual(r.code, 404);
    r = await req('GET', '/webrtc/cam/whep'); assert.strictEqual(r.code, 404);
    r = await req('POST', '/webrtc/cam/whep', { body: 'v=0', ck: '', headers: { 'cf-ray': 'x', 'cf-connecting-ip': '203.0.113.5' } }); assert.strictEqual(r.code, 401, '바깥(터널)에서는 로그인 필요');
    console.log('OK 라이브 방식 설정·WebRTC 신호 중계 경로');

    // ---- 분리된 라우트가 모두 살아 있는지(관리자 → 기능 → 라이브 → 404)
    for (const [p, want] of [['/api/admin/system', 200], ['/api/parks', 200], ['/api/highlights', 200], ['/api/packages', 200], ['/api/stats/monthly', 200], ['/api/nothing', 404]]) {
      r = await req('GET', p); assert.strictEqual(r.code, want, p);
    }
    console.log('OK 분리된 라우트');
    ws.close();
    console.log('E2E9 PASS');
    process.exit(0);
  } catch (e) { console.error('E2E9 FAIL', e); process.exit(1); }
})();
