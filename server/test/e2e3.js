// 관리 UI 흐름 통합 테스트: 첫 설정(설정 코드)·설정 검증·폰 설정 실시간 전달·토큰 재발급·관리 요청·앱 배포·비밀번호·관리자 초기화
const http = require('http'), fs = require('fs'), path = require('path'), assert = require('assert');
const WebSocket = require(require('path').resolve(process.argv[2] || '.', 'node_modules/ws'));
const DATA = process.env.DATA_DIR, BASE = 'http://127.0.0.1:' + (process.env.PORT || 8099);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cookie = '';
const req = (method, p, { body, headers = {} } = {}) => new Promise((ok, no) => {
  const r = http.request(BASE + p, { method, headers: { ...(cookie ? { cookie } : {}), ...headers } }, (res) => {
    const c = []; res.on('data', (x) => c.push(x)); res.on('end', () => { const t = Buffer.concat(c).toString(); let j = null; try { j = JSON.parse(t); } catch {} ok({ code: res.statusCode, h: res.headers, body: t, json: j }); });
  });
  r.on('error', no); if (body) r.write(body); r.end();
});
const form = (o) => ({ body: new URLSearchParams(o).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
const jsonb = (o) => ({ body: JSON.stringify(o), headers: { 'content-type': 'application/json' } });

(async () => {
  try {
    let r = await req('GET', '/'); assert.strictEqual(r.h.location, '/setup'); console.log('OK 첫 실행 → /setup');
    const code = fs.readFileSync(path.join(DATA, 'control/setup-code.txt'), 'utf8').trim(); assert(/^\d{6}$/.test(code));
    r = await req('POST', '/setup', form({ code: '000000', user: 'admin', pass: 'password123' })); assert(r.h.location.startsWith('/setup?e='));
    r = await req('POST', '/setup', form({ code, user: 'admin', pass: 'short' })); assert(decodeURIComponent(r.h.location).includes('8자'));
    r = await req('POST', '/setup', form({ code, user: 'admin', pass: 'password123' })); assert.strictEqual(r.h.location, '/#admin');
    cookie = r.h['set-cookie'][0].split(';')[0];
    assert(!fs.existsSync(path.join(DATA, 'control/setup-code.txt'))); console.log('OK 설정 코드로 관리자 생성, 코드 파일 삭제');
    r = await req('GET', '/setup'); assert.strictEqual(r.h.location, '/');

    r = await req('GET', '/api/admin/settings'); const s0 = r.json.settings; assert.strictEqual(s0.publicUrl, 'https://dashpic.withpic.app');
    r = await req('PUT', '/api/admin/settings', jsonb({ retainDaysNormal: 0 })); assert.strictEqual(r.code, 400); assert(r.json.error.includes('보존'));
    r = await req('PUT', '/api/admin/settings', jsonb({ livePath: 'no-slash' })); assert.strictEqual(r.code, 400);
    console.log('OK 잘못된 설정 거부:', r.json.error);

    // 폰 연결 → 설정 수신, 설정 변경 시 즉시 재수신
    const token = (await req('GET', '/api/setup-qr')).body && JSON.parse(require('child_process').execSync(`python3 -c "import sqlite3;print(sqlite3.connect('${DATA}/dashpic.db').execute(\\"select v from kv where k='agentToken'\\").fetchone()[0])"`).toString());
    const msgs = [];
    const ws = new WebSocket(BASE.replace('http', 'ws') + '/agent', { headers: { authorization: 'Bearer ' + token } });
    ws.on('message', (d, bin) => { if (!bin) msgs.push(JSON.parse(d)); });
    await new Promise((ok) => ws.on('open', ok)); await sleep(200);
    assert(msgs.some((m) => m.t === 'config' && m.uploadPolicy === 'none' && m.serverRec === true), '서버 상시 녹화(기본)면 폰은 올리지 않음'); console.log('OK 연결 시 폰 설정 전달');
    r = await req('PUT', '/api/admin/settings', jsonb({ liveRec: false, phone: { uploadPolicy: 'all', dailyCapMb: 500 } })); assert.strictEqual(r.code, 200);
    await sleep(200);
    const last = msgs.filter((m) => m.t === 'config').at(-1); assert(last.uploadPolicy === 'all' && last.dailyCapMb === 500 && last.downloadNormal === false);
    console.log('OK 설정 변경 즉시 폰에 반영(나머지 값 유지)');
    r = await req('GET', '/api/admin/settings'); assert.strictEqual(r.json.settings.phone.maxLocalGb, 20);
    const cfgFile = JSON.parse(fs.readFileSync(path.join(DATA, 'control/config.json'), 'utf8')); assert.strictEqual(cfgFile.hostname, 'dashpic.withpic.app');
    r = await req('PUT', '/api/admin/settings', jsonb({ autoUpdate: false })); await sleep(50);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(DATA, 'control/config.json'), 'utf8')).autoUpdate, false); console.log('OK 에이전트 설정 파일 갱신');

    // 관리 요청 → 요청 파일
    r = await req('POST', '/api/admin/control', jsonb({ action: 'tunnel_token', token: 'short' })); assert.strictEqual(r.code, 400);
    r = await req('POST', '/api/admin/control', jsonb({ action: 'tunnel_login' })); assert(r.json.id);
    r = await req('POST', '/api/admin/control', jsonb({ action: 'rm -rf' })); assert.strictEqual(r.code, 400);
    const reqs = fs.readdirSync(path.join(DATA, 'control/requests')).filter((f) => f.endsWith('.json'));
    const rq = JSON.parse(fs.readFileSync(path.join(DATA, 'control/requests', reqs[0]), 'utf8'));
    assert.strictEqual(rq.action, 'tunnel_login'); assert.strictEqual(rq.args.hostname, 'dashpic.withpic.app'); console.log('OK 관리 요청 파일 생성(허용 목록만)');
    fs.writeFileSync(path.join(DATA, 'control/status.json'), JSON.stringify({ lastRun: Math.floor(Date.now() / 1000), commit: 'abc1234', tunnel: { state: 'login_wait', url: 'https://dash.cloudflare.com/argotunnel?x' } }));
    r = await req('GET', '/api/admin/system'); assert.strictEqual(r.json.host.tunnel.state, 'login_wait'); assert.strictEqual(r.json.pending.length, 1);
    console.log('OK 시스템 상태(에이전트·터널·대기 요청) 조회');

    // 앱 배포
    r = await req('GET', '/api/app/latest'); assert.strictEqual(r.code, 404);
    fs.mkdirSync(path.join(DATA, 'app'), { recursive: true });
    fs.writeFileSync(path.join(DATA, 'app/dashpic.apk'), Buffer.alloc(1000, 1));
    fs.writeFileSync(path.join(DATA, 'app/version.json'), JSON.stringify({ versionName: '0.5.0', versionCode: 6, size: 1000, tag: 'v0.5.0-b9' }));
    r = await req('GET', '/api/app/latest'); assert.strictEqual(r.json.versionCode, 6);
    const c0 = cookie; cookie = ''; r = await req('GET', '/app/dashpic.apk'); assert.strictEqual(r.code, 200); assert.strictEqual(r.h['content-type'], 'application/vnd.android.package-archive');
    r = await req('GET', '/app'); assert(r.body.includes('대시픽 안드로이드 앱')); cookie = c0; console.log('OK 앱 배포(/app, APK, 최신 버전 API)');

    // 폰 로그·진단·오류 → 관리 UI, 원격 진단, 라이브 경로 자동 적용
    ws.on('message', (d, bin) => {
      if (bin) return; const m = JSON.parse(d);
      if (m.t === 'cmd' && m.op === 'diag') {
        ws.send(JSON.stringify({ t: 'diag', ts: Math.floor(Date.now() / 1000), source: '원격', paired: true, livePath: '/liveRTSP/av4', livePath2: '/liveRTSP/av5',
          items: [{ ok: true, title: '인증(페어링)', detail: '정상' }, { ok: true, title: '실시간 영상(RTSP)', detail: 'H264' }] }));
        ws.send(JSON.stringify({ t: 'cmdres', id: m.id, ok: true, items: 2 }));
      }
    });
    ws.send(JSON.stringify({ t: 'logs', lines: ['08:01 페어링 요청 형식1 응답: {"ResultCode":"-6677"}', '08:02 페어링 완료(요청 형식2)'] }));
    ws.send(JSON.stringify({ t: 'crash', ts: 1, text: 'java.lang.IllegalStateException: 테스트\n\tat app.withpic.dashpic.X' }));
    await sleep(200);
    r = await req('POST', '/api/admin/phone/diag'); assert.strictEqual(r.json.ok, true);
    await sleep(200);
    r = await req('GET', '/api/admin/phone');
    assert(r.json.logs.some((l) => l.includes('형식2'))); assert.strictEqual(r.json.diag.items.length, 2); assert.strictEqual(r.json.crashes.length, 1);
    r = await req('GET', '/api/admin/settings'); assert.strictEqual(r.json.settings.livePath, '/liveRTSP/av4'); assert.strictEqual(r.json.settings.livePath2, '/liveRTSP/av5');
    r = await req('GET', '/api/alerts'); assert(r.json.some((a) => a.title === '폰 앱 오류 보고'));
    console.log('OK 폰 로그·원격 진단·오류 보고, 진단 경로 라이브 자동 적용');
    await req('PUT', '/api/admin/settings', jsonb({ liveAutoFromPhone: false }));
    ws.send(JSON.stringify({ t: 'diag', ts: 2, livePath: '/other', items: [] })); await sleep(150);
    r = await req('GET', '/api/admin/settings'); assert.strictEqual(r.json.settings.livePath, '/liveRTSP/av4'); console.log('OK 자동 적용 끄면 유지');

    // 폰 보유 클립 동기화 → '폰에만' 표시, 웹에서 가져오기 요청 → 폰에 upload 명령
    const A = 'EV20261218-081500-000123F.MP4', B = 'EV20261218-081500-000123R.MP4', C = 'NO20261218-080000-000100F.MP4';
    ws.send(JSON.stringify({ t: 'inventory', clips: [[A, 1000, 0], [B, 900, 0], [C, 5000, 1]] })); await sleep(200);
    r = await req('GET', '/api/clips?day=2026-12-18');
    let g = r.json.find((x) => x.counter === 123 || x.counter === '000123');
    assert(g && g.front.phone && !g.front.server && g.rear.phone, 'inventory → 폰에만');
    let asked = null;
    ws.on('message', (d, bin) => { if (bin) return; const m = JSON.parse(d); if (m.t === 'cmd' && m.op === 'upload') { asked = m.names; ws.send(JSON.stringify({ t: 'cmdres', id: m.id, ok: true, queued: m.names.length })); } });
    r = await req('POST', '/api/clips/fetch', jsonb({ names: [A, B, '../etc/passwd'] }));
    assert.strictEqual(r.json.ok, true); assert.deepStrictEqual(asked, [A, B]); assert.strictEqual(r.json.queued, 2);
    // 폰에서 정리된 클립은 목록에서 '폰에 없음'
    ws.send(JSON.stringify({ t: 'inventory', clips: [[A, 1000, 0]] })); await sleep(200);
    r = await req('GET', '/api/clips?day=2026-12-18');
    g = r.json.find((x) => x.front && x.front.name === A); assert(g.front.phone && !g.rear.phone, 'inventory 정리 반영');
    ws.send(JSON.stringify({ t: 'clip', name: A, status: 'phone_deleted' })); await sleep(150);
    r = await req('GET', '/api/clips?day=2026-12-18'); g = r.json.find((x) => x.front && x.front.name === A); assert(!g.front.phone);
    console.log('OK 폰 보유 클립 동기화·웹에서 가져오기 요청·폰 정리 반영');

    // 토큰 즉시 폐기 → 폰 연결 끊김(넘겨주기 방식은 e2e9)
    const closed = new Promise((ok) => ws.on('close', (code) => ok(code)));
    r = await req('POST', '/api/admin/token', jsonb({ mode: 'revoke' })); assert.strictEqual(await closed, 4001); console.log('OK 토큰 즉시 폐기 시 기존 폰 연결 종료');

    // 비밀번호 변경 → 이전 세션 만료
    const oldCookie = cookie;
    r = await req('POST', '/api/admin/password', jsonb({ old: 'wrong', new: 'newpassword1' })); assert.strictEqual(r.code, 400);
    r = await req('POST', '/api/admin/password', jsonb({ old: 'password123', new: 'newpassword1' })); assert.strictEqual(r.code, 200);
    const newCookie = r.h['set-cookie'][0].split(';')[0];
    cookie = oldCookie; r = await req('GET', '/api/admin/settings'); assert.strictEqual(r.code, 401);
    cookie = newCookie; r = await req('GET', '/api/admin/settings'); assert.strictEqual(r.code, 200); console.log('OK 비밀번호 변경 시 다른 세션 만료');

    // 호스트의 'dashpic reset-admin'
    fs.writeFileSync(path.join(DATA, 'control/reset-admin'), '');
    await sleep(3500);
    assert(/^\d{6}$/.test(fs.readFileSync(path.join(DATA, 'control/setup-code.txt'), 'utf8').trim()));
    r = await req('GET', '/api/admin/settings'); assert.strictEqual(r.code, 401);
    cookie = ''; r = await req('GET', '/'); assert.strictEqual(r.h.location, '/setup'); console.log('OK 관리자 초기화 → 새 설정 코드');
    console.log('\n모든 테스트 통과'); process.exit(0);
  } catch (e) { console.error('실패', e); process.exit(1); }
})();
