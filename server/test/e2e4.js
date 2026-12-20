// 안정성·보안 통합 테스트(서버를 직접 띄움): 잘못된 JSON, 라우트 인증, 경로 조작, 로그인 잠금, CSRF, 업로드 경계(409·413·507·동시),
// 폰 중복 연결 교체, 대기 명령 즉시 실패, 보안 헤더·CSP, healthz, SSE, 정상 종료(SIGTERM)
//   실행: node test/e2e4.js .     (PORT 기본 8299)
const http = require('http'), fs = require('fs'), path = require('path'), assert = require('assert'), { spawn } = require('child_process');
const ROOT = path.resolve(process.argv[2] || '.');
const WebSocket = require(path.join(ROOT, 'node_modules/ws'));
const PORT = +(process.env.E2E4_PORT || 8299), BASE = `http://127.0.0.1:${PORT}`, TOKEN = 'agenttok';
const DATA = process.env.E2E4_DATA || '/tmp/dp_e2e4';
const AUTH = 'Basic ' + Buffer.from('admin:viewpass').toString('base64');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startServer(extra = {}, port = PORT, data = DATA) {
  fs.rmSync(data, { recursive: true, force: true });
  const env = {
    ...process.env, PORT: String(port), DATA_DIR: data, AGENT_TOKEN: TOKEN, VIEW_PASS: 'viewpass', MEDIAMTX_API: 'http://127.0.0.1:1',
    RTSP_TUNNEL_PORT: String(port + 10000), HTTP_TUNNEL_PORT: String(port + 10001), LOGIN_IP_MAX: '5', MAX_CHUNK_BYTES: String(1 << 20), MIN_FREE_BYTES: '1', ...extra,
  };
  const p = spawn(process.execPath, ['--no-warnings', 'server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  p.out = '';
  p.stdout.on('data', (d) => { p.out += d; }); p.stderr.on('data', (d) => { p.out += d; });
  return new Promise((ok, no) => {
    const t = setTimeout(() => no(new Error('서버 시작 실패\n' + p.out)), 8000);
    p.stdout.on('data', () => { if (p.out.includes('대시픽 서버')) { clearTimeout(t); ok(p); } });
  });
}
const req = (method, p, { body, headers = {}, base = BASE } = {}) => new Promise((ok, no) => {
  const r = http.request(base + p, { method, headers }, (res) => {
    const c = []; res.on('data', (x) => c.push(x));
    res.on('end', () => { const t = Buffer.concat(c).toString(); let j = null; try { j = JSON.parse(t); } catch {} ok({ code: res.statusCode, h: res.headers, body: t, json: j }); });
  });
  r.on('error', no); if (body != null) r.write(body); r.end();
});
// 경로를 정규화하지 않고 그대로 보내기(경로 조작 시험용)
const rawGet = (rawPath, headers = {}) => new Promise((ok, no) => {
  const s = require('net').connect(PORT, '127.0.0.1', () => s.write(`GET ${rawPath} HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}Connection: close\r\n\r\n`));
  let b = ''; s.on('data', (d) => { b += d; }); s.on('end', () => ok({ code: +b.split(' ')[1], body: b })); s.on('error', no);
});
const A = { authorization: AUTH };
const J = { ...A, 'content-type': 'application/json' };
const agent = () => new Promise((ok, no) => {
  const ws = new WebSocket(BASE.replace('http', 'ws') + '/agent', { headers: { authorization: 'Bearer ' + TOKEN } });
  ws.msgs = []; ws.on('message', (d, bin) => { if (!bin) ws.msgs.push(JSON.parse(d)); });
  ws.on('open', () => ok(ws)); ws.on('error', no);
});

(async () => {
  let srv;
  try {
    srv = await startServer();

    // 1) healthz: DB·폰·디스크 상태
    let r = await req('GET', '/healthz');
    assert.strictEqual(r.code, 200); assert.strictEqual(r.json.db, true); assert.strictEqual(r.json.agent, false); assert(r.json.diskFreeBytes > 0);
    console.log('OK healthz', JSON.stringify(r.json));

    // 2) 인증 없는 접근 → 401(페이지는 로그인으로)
    for (const p of ['/api/state', '/api/stream', '/api/days', '/api/trips', '/api/track', '/api/clips', '/api/clipgps/NO20241218-072400-000100F.MP4', '/clips/NO20241218-072400-000100F.MP4',
      '/posters/NO20241218-072400-000100F.jpg', '/api/alerts', '/api/car', '/api/setup-qr', '/api/geofences', '/api/stats', '/api/admin/settings', '/api/admin/system',
      '/api/admin/phone', '/hls/cam/index.m3u8']) {
      r = await req('GET', p, { headers: { 'cf-ray': 'x', 'cf-connecting-ip': '203.0.113.5' } }); assert.strictEqual(r.code, 401, p);   // 바깥(터널)에서
    }
    for (const [m, p] of [['POST', '/api/admin/token'], ['POST', '/api/admin/password'], ['POST', '/api/admin/control'], ['PUT', '/api/admin/settings'], ['POST', '/api/cmd'], ['POST', '/api/clips/fetch'], ['DELETE', '/api/geofences?id=1'], ['DELETE', '/api/admin/phone/crashes']]) {
      r = await req(m, p, m === "DELETE" ? {} : { body: "{}" }); assert.strictEqual(r.code, 401, `${m} ${p}`);
    }
    r = await req('GET', '/'); assert.strictEqual(r.code, 303);
    r = await req('GET', '/api/state', { headers: { authorization: 'Basic ' + Buffer.from('admin:wrong').toString('base64') } }); assert.strictEqual(r.code, 401);
    console.log('OK 모든 보호 라우트 401');

    // 3) 보안 헤더·CSP(인라인 스크립트는 해시로만)
    r = await req('GET', '/', { headers: A });
    assert.strictEqual(r.code, 200); assert.strictEqual(r.h['x-content-type-options'], 'nosniff'); assert.strictEqual(r.h['x-frame-options'], 'DENY');
    const csp = r.h['content-security-policy']; assert(csp && csp.includes("frame-ancestors 'none'") && /script-src 'self' 'sha256-[A-Za-z0-9+/=]+'/.test(csp) && !csp.includes("'unsafe-eval'"));
    const inline = /<script>([\s\S]*?)<\/script>/.exec(r.body)[1];
    assert(csp.includes(require('crypto').createHash('sha256').update(inline).digest('base64')), 'CSP 해시 일치');
    r = await req('GET', '/login'); assert(r.h['content-security-policy']);
    r = await req('GET', '/healthz', { headers: { 'x-forwarded-proto': 'https' } }); assert(r.h['strict-transport-security']);
    console.log('OK 보안 헤더·CSP 해시');

    // 4) 경로 조작
    for (const p of ['/clips/..%2F..%2Fdashpic.db', '/clips/%2e%2e%2fdashpic.db', '/clips/../../etc/passwd', '/posters/..%2F..%2Fdashpic.db', '/vendor/..%2Fpackage.json',
      '/vendor/images/..%2F..%2Fpackage.json', '/clips/NO20241218-072400-000100F.MP4%00', '/hls/..%2F..%2Fv3/config/global/get', '/hls/cam/..%2F..%2Fx']) {
      const x = await rawGet(p, A); assert([400, 404].includes(x.code), `${p} → ${x.code}`); assert(!x.body.includes('SQLite format') && !x.body.includes('"name"'), p);
    }
    let x = await rawGet('/clips/%E0%A4%A', A); assert.strictEqual(x.code, 400, '잘못된 % 인코딩은 400');
    x = await rawGet('//[bad', A); assert([400, 404].includes(x.code), '이상한 URL');
    r = await req('GET', '/api/upload/status?name=../../dashpic.db', { headers: { authorization: 'Bearer ' + TOKEN } }); assert.strictEqual(r.code, 400);
    console.log('OK 경로 조작 차단(인코딩 포함)');

    // 5) 잘못된 JSON·입력 → 400(500 아님)
    r = await req('PUT', '/api/admin/settings', { headers: J, body: '{bad' }); assert.strictEqual(r.code, 400);
    r = await req('PUT', '/api/admin/settings', { headers: J, body: '[1,2]' }); assert.strictEqual(r.code, 400);
    r = await req('POST', '/api/geofences', { headers: J, body: 'null' }); assert.strictEqual(r.code, 400);
    r = await req('POST', '/api/cmd', { headers: J, body: JSON.stringify({ cgi: 'x.cgi', params: { a: { b: 1 } } }) }); assert.strictEqual(r.code, 400);
    r = await req('POST', '/api/cmd', { headers: J, body: JSON.stringify({ cgi: ['a.cgi'] }) }); assert.strictEqual(r.code, 400);
    r = await req('POST', '/api/admin/password', { headers: J, body: 'x'.repeat(10000) }); assert.strictEqual(r.code, 413);
    r = await req('GET', '/api/trips?day=abc', { headers: A }); assert.strictEqual(r.code, 400);
    r = await req('GET', '/api/alerts?limit=abc', { headers: A }); assert.strictEqual(r.code, 200);
    r = await req('GET', '/api/clips?kind=XX', { headers: A }); assert.strictEqual(r.code, 400);
    r = await req('GET', '/api/track?from=1&to=9999999999', { headers: A }); assert.strictEqual(r.code, 200);
    console.log('OK 잘못된 JSON·입력은 400/413');

    // 6) CSRF: 다른 사이트 Origin·Sec-Fetch-Site → 403, 같은 사이트는 통과
    r = await req('PUT', '/api/admin/settings', { headers: { ...J, origin: 'https://evil.example' }, body: '{"batteryAlertPct":20}' }); assert.strictEqual(r.code, 403);
    r = await req('POST', '/api/admin/token', { headers: { ...A, 'sec-fetch-site': 'cross-site' } }); assert.strictEqual(r.code, 403);
    r = await req('POST', '/api/admin/token', { headers: { ...A, 'sec-fetch-site': 'same-site', origin: 'https://other.withpic.app' } }); assert.strictEqual(r.code, 403);
    r = await req('POST', '/login', { headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'null' }, body: 'user=admin&pass=viewpass' }); assert.strictEqual(r.code, 403);
    r = await req('PUT', '/api/admin/settings', { headers: { ...J, origin: BASE, 'sec-fetch-site': 'same-origin' }, body: '{"batteryAlertPct":20}' }); assert.strictEqual(r.code, 200);
    r = await req('PUT', '/api/admin/settings', { headers: { ...J, origin: 'https://dashpic.withpic.app', host: 'hub:8080' }, body: '{"batteryAlertPct":21}' }); assert.strictEqual(r.code, 200, '공개 주소 Origin 허용');
    r = await req('GET', '/api/admin/settings', { headers: A }); assert.strictEqual(r.json.settings.batteryAlertPct, 21);
    console.log('OK CSRF: 다른 출처 거절, 같은 출처·공개 주소 허용');

    // 7) 세션 쿠키 플래그
    r = await req('POST', '/login', { headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-proto': 'https' }, body: 'user=admin&pass=viewpass' });
    const ck = r.h['set-cookie'][0]; assert(/HttpOnly/.test(ck) && /SameSite=Lax/.test(ck) && /Secure/.test(ck), ck);
    r = await req('POST', '/login', { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'user=admin&pass=viewpass' }); assert(!/Secure/.test(r.h['set-cookie'][0]));
    const cookie = r.h['set-cookie'][0].split(';')[0];
    r = await req('GET', '/api/state', { headers: { cookie: cookie + 'x' } }); assert.strictEqual(r.code, 401, '변조된 쿠키');
    r = await req('GET', '/api/state', { headers: { cookie: 'dp_s=%E0%A4%A' } }); assert.strictEqual(r.code, 401, '깨진 쿠키 인코딩');
    console.log('OK 쿠키 HttpOnly·SameSite=Lax·(https면)Secure, 변조 거절');

    // 8) 로그인 잠금(IP별 5회) — 잠기면 맞는 비밀번호도 거절, 다른 IP는 영향 없음, Basic 인증도 같은 잠금
    const F = { 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': '203.0.113.9' };
    for (let i = 0; i < 5; i++) { r = await req('POST', '/login', { headers: F, body: 'user=admin&pass=nope' + i }); assert.strictEqual(r.h.location, '/login?e=1'); }
    r = await req('POST', '/login', { headers: F, body: 'user=admin&pass=viewpass' }); assert.strictEqual(r.h.location, '/login?e=locked');
    r = await req('GET', '/api/state', { headers: { authorization: 'Basic ' + Buffer.from('admin:viewpass2').toString('base64'), 'cf-connecting-ip': '203.0.113.9' } }); assert.strictEqual(r.code, 401);
    r = await req('POST', '/login', { headers: { ...F, 'cf-connecting-ip': '203.0.113.10' }, body: 'user=admin&pass=viewpass' }); assert.strictEqual(r.h.location, '/');
    for (let i = 0; i < 5; i++) await req('GET', '/api/state', { headers: { authorization: 'Basic ' + Buffer.from('admin:bad' + i).toString('base64'), 'cf-connecting-ip': '203.0.113.11' } });
    r = await req('POST', '/login', { headers: { ...F, 'cf-connecting-ip': '203.0.113.11' }, body: 'user=admin&pass=viewpass' }); assert.strictEqual(r.h.location, '/login?e=locked', 'Basic 실패도 잠금에 포함');
    console.log('OK 로그인 잠금(폼·Basic 공통, IP별)');

    // 9) 업로드 경계
    const H = { authorization: 'Bearer ' + TOKEN }, name = 'EV20241218-080000-000200F.MP4';
    const data = Buffer.alloc(1_500_000, 3);
    r = await req('POST', `/api/upload?name=${name}&offset=0&total=${data.length}`, { headers: H, body: data.subarray(0, 600_000) }); assert.strictEqual(r.json.size, 600_000);
    r = await req('POST', `/api/upload?name=${name}&offset=100&total=${data.length}`, { headers: H, body: data.subarray(100, 200) }); assert.strictEqual(r.code, 409); assert.strictEqual(r.json.size, 600_000);
    r = await req('POST', `/api/upload?name=${name}&offset=-5&total=${data.length}`, { headers: H, body: 'x' }); assert.strictEqual(r.code, 400);
    r = await req('POST', `/api/upload?name=${name}&offset=600000&total=abc`, { headers: H, body: 'x' }); assert.strictEqual(r.code, 400);
    r = await req('POST', `/api/upload?name=${name}&offset=600000&total=${data.length}`, { headers: H, body: Buffer.alloc((1 << 20) + 1) }); assert.strictEqual(r.code, 413, '조각 상한');
    r = await req('POST', `/api/upload?name=${name}&offset=600000&total=${data.length}`, { headers: H, body: Buffer.alloc(1_000_000) }); assert.strictEqual(r.code, 400, 'total을 넘는 조각');
    r = await req('POST', `/api/upload?name=${name}&offset=600000&total=1e12`, { headers: H, body: 'x' }); assert.strictEqual(r.code, 413, '클립 상한');
    r = await req('GET', '/api/upload/status?name=' + name, { headers: H }); assert.strictEqual(r.json.size, 600_000, '실패한 조각은 반영 안 됨');
    // 동시 업로드: 느린 첫 요청이 진행 중이면 두 번째는 409 busy
    const slow = http.request(`${BASE}/api/upload?name=${name}&offset=600000&total=${data.length}`, { method: 'POST', headers: { ...H, 'content-length': 900_000 } });
    const slowRes = new Promise((ok) => slow.on('response', (res) => { let b = ''; res.on('data', (d) => b += d); res.on('end', () => ok({ code: res.statusCode, json: JSON.parse(b) })); }));
    slow.write(data.subarray(600_000, 700_000)); await sleep(200);
    r = await req('POST', `/api/upload?name=${name}&offset=600000&total=${data.length}`, { headers: H, body: data.subarray(600_000, 700_000) }); assert.strictEqual(r.code, 409); assert.strictEqual(r.json.busy, true);
    slow.end(data.subarray(700_000, 1_500_000)); const sr = await slowRes; assert.strictEqual(sr.code, 200); assert.strictEqual(sr.json.size, 1_500_000); assert.strictEqual(sr.json.done, true);
    assert(fs.readFileSync(path.join(DATA, 'clips/2024-12-18', name)).equals(data), '파일 내용 일치');
    r = await req('POST', `/api/upload?name=${name}&offset=0&total=${data.length}`, { headers: H, body: 'x' }); assert.strictEqual(r.json.done, true, '이미 받은 클립');
    // 중간에 끊긴 조각 → 되돌림(받은 크기 정확)
    const n2 = 'EV20241218-080100-000201F.MP4';
    await new Promise((ok) => { const q = http.request(`${BASE}/api/upload?name=${n2}&offset=0&total=500000`, { method: 'POST', headers: { ...H, 'content-length': 500000 } }); q.on('error', ok); q.write(Buffer.alloc(200000)); setTimeout(() => { q.destroy(); ok(); }, 200); });
    await sleep(200);
    r = await req('GET', '/api/upload/status?name=' + n2, { headers: H }); assert.strictEqual(r.json.size, 0, '끊긴 조각 되돌림');
    // 이전과 다른 total(조각이 더 큼) → 버리고 처음부터
    await req('POST', `/api/upload?name=${n2}&offset=0&total=500000`, { headers: H, body: Buffer.alloc(300000) });
    r = await req('POST', `/api/upload?name=${n2}&offset=300000&total=1000`, { headers: H, body: 'x' }); assert.strictEqual(r.code, 409); assert.strictEqual(r.json.size, 0);
    console.log('OK 업로드: 409(offset·동시)·400·413·중단 복구·크기 불일치·완료 후 재전송');

    // 10) 폰: 잘못된 메시지에도 연결·서버 유지, 이상한 값은 걸러서 저장
    const ws1 = await agent();
    for (const m of ['{bad json', 'null', '123', '"str"', '[]', '{"t":5}', '{"t":"batch","items":"x"}', '{"t":"batch","items":[null,1,{"t":"batch","items":[{"t":"gps"}]}]}',
      '{"t":"inventory","clips":"x"}', '{"t":"inventory","clips":[1,null,["../x",1],[123]]}', '{"t":"logs","lines":"x"}', '{"t":"diag","items":[null,"x",{"title":{"a":1}}]}',
      '{"t":"clip","name":{"a":1}}', '{"t":"cmdres","id":{"x":1}}', '{"t":"status","battery":"<img src=x onerror=alert(1)>"}',
      JSON.stringify({ t: 'gps', src: 'cam', ts: Math.floor(Date.now() / 1000), fix: true, lat: '9999', lon: 'abc', clip: { a: 1 } }),
      JSON.stringify({ t: 'gps', src: 'cam', ts: 99999999999, fix: true, lat: 37, lon: 127 })]) ws1.send(m);
    ws1.send(Buffer.from([2, 0, 0, 0, 9, 1, 2]));   // 없는 터널 id
    ws1.send(Buffer.from([1]));                       // 짧은 프레임
    await sleep(300);
    assert.strictEqual(ws1.readyState, WebSocket.OPEN, '연결 유지');
    r = await req('GET', '/api/state', { headers: A }); assert.strictEqual(r.code, 200); assert.strictEqual(r.json.online, true);
    assert.strictEqual(r.json.gps.cam?.lat ?? null, null, '잘못된 좌표는 버림');
    r = await req('GET', '/api/track?from=1&to=99999999999', { headers: A }); assert.strictEqual(r.code, 200);
    r = await req('GET', '/api/admin/phone', { headers: A }); assert.strictEqual(r.code, 200);
    console.log('OK 잘못된 폰 메시지 무시·검증, 서버·연결 유지');

    // 11) 대기 중 명령은 폰이 바뀌면 즉시 실패, 이전 연결은 4000으로 정리되고 늦은 메시지는 무시
    const cmdP = req('POST', '/api/cmd', { headers: J, body: JSON.stringify({ cgi: 'getgpsstatus.cgi' }) });
    await sleep(200);
    const closed1 = new Promise((ok) => ws1.on('close', (c) => ok(c)));
    const t0 = Date.now();
    const ws2 = await agent();
    r = await cmdP; assert.strictEqual(r.json.ok, false); assert(Date.now() - t0 < 3000, '시간 초과까지 기다리지 않음'); console.log('  대기 명령 →', r.json.error);
    assert.strictEqual(await closed1, 4000);
    await sleep(100);
    r = await req('GET', '/api/state', { headers: A }); assert.strictEqual(r.json.online, true, '새 연결 유지');
    assert(ws2.msgs.some((m) => m.t === 'config'), '새 연결에 설정 전달');
    ws2.on('message', (d, bin) => { if (bin) return; const m = JSON.parse(d); if (m.t === 'cmd') ws2.send(JSON.stringify({ t: 'cmdres', id: m.id, ok: true, body: { echo: m.cgi } })); });
    r = await req('POST', '/api/cmd', { headers: J, body: JSON.stringify({ cgi: 'getsdstate.cgi' }) }); assert.strictEqual(r.json.body.echo, 'getsdstate.cgi');
    console.log('OK 폰 중복 연결: 이전 연결 교체(4000)·대기 명령 즉시 실패·새 연결로 명령');

    // 12) 폰 WS 인증·경로
    const bad = await new Promise((ok) => { const w = new WebSocket(BASE.replace('http', 'ws') + '/agent', { headers: { authorization: 'Bearer wrong' } }); w.on('unexpected-response', (_, res) => ok(res.statusCode)); w.on('error', () => ok('err')); });
    assert.strictEqual(bad, 401);
    const bad2 = await new Promise((ok) => { const w = new WebSocket(BASE.replace('http', 'ws') + '/other', { headers: { authorization: 'Bearer ' + TOKEN } }); w.on('unexpected-response', (_, res) => ok(res.statusCode)); w.on('error', () => ok('err')); });
    assert.strictEqual(bad2, 404);
    console.log('OK 폰 WS: 잘못된 토큰 401, 다른 경로 404');

    // 13) SSE: 받는 쪽이 읽지 않아도 서버 메모리가 계속 늘지 않음(밀리면 끊김)
    const sseReq = http.get(BASE + '/api/stream', { headers: A }, (res) => { res.pause(); });
    await sleep(200);
    const big = 'x'.repeat(200 << 10);
    for (let i = 0; i < 80; i++) ws2.send(JSON.stringify({ t: 'hello', app: 'test', pad: big }));
    await sleep(1500);
    r = await req('GET', '/healthz'); assert.strictEqual(r.json.sse, 0, '밀린 SSE 클라이언트 정리'); sseReq.destroy();
    console.log('OK 느린 SSE 클라이언트 정리');

    // 14) 정상 종료(SIGTERM): 폰 연결에 1012, 로그에 종료
    const closed2 = new Promise((ok) => ws2.on('close', (c) => ok(c)));
    const exited = new Promise((ok) => srv.on('exit', (c) => ok(c)));
    srv.kill('SIGTERM');
    assert.strictEqual(await closed2, 1012); assert.strictEqual(await exited, 0); assert(srv.out.includes('종료'));
    srv = null;
    console.log('OK SIGTERM 정상 종료(폰 1012, 종료 코드 0)');

    // 15) 디스크 공간 부족 → 507
    srv = await startServer({ MIN_FREE_BYTES: String(1e18) });
    r = await req('POST', `/api/upload?name=${name}&offset=0&total=10`, { headers: H, body: '0123456789' }); assert.strictEqual(r.code, 507);
    r = await req('GET', '/healthz'); assert.strictEqual(r.json.diskLow, true);
    console.log('OK 공간 부족 시 507·healthz diskLow');

    console.log('\n모든 테스트 통과');
    srv.kill('SIGTERM'); process.exit(0);
  } catch (e) {
    console.error('실패', e);
    if (srv) { console.error('--- 서버 로그 ---\n' + srv.out.slice(-3000)); srv.kill('SIGKILL'); }
    process.exit(1);
  }
})();
