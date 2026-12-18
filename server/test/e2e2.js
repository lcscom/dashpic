// 서버 v2 통합 테스트: 로그인·주행 분할·지오펜스·알림(ntfy 모의)·업로드·썸네일·클립 GPS·주차·오프라인 버퍼·보존
const http = require('http'), net = require('net'), fs = require('fs'), assert = require('assert');
const WebSocket = require(require('path').resolve(process.argv[2] || '.', 'node_modules/ws'));
const BASE = 'http://127.0.0.1:' + (process.env.PORT || 8099), TOKEN = 'agenttok';
const ntfy = []; http.createServer((q, r) => { let b = ''; q.on('data', d => b += d); q.on('end', () => { ntfy.push({ title: q.headers.title, prio: q.headers.priority, body: b }); r.end('ok'); }); }).listen(+(process.env.NTFY_PORT || 8098));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let cookie = '';
const req = (method, path, { body, headers = {}, raw } = {}) => new Promise((ok, no) => {
  const r = http.request(BASE + path, { method, headers: { ...(cookie ? { cookie } : {}), ...headers } }, res => { const c = []; res.on('data', x => c.push(x)); res.on('end', () => { const t = Buffer.concat(c).toString(); ok({ code: res.statusCode, h: res.headers, body: t, json: (() => { try { return JSON.parse(t); } catch { return null; } })() }); }); });
  r.on('error', no); if (body) r.write(body); r.end();
});
const kstName = (kind, ts, counter, cam) => { const d = new Date((ts + 9 * 3600) * 1000).toISOString(); return `${kind}${d.slice(0,4)}${d.slice(5,7)}${d.slice(8,10)}-${d.slice(11,13)}${d.slice(14,16)}${d.slice(17,19)}-${String(counter).padStart(6,'0')}${cam}.MP4`; };

(async () => {
  try {
    // 로그인
    let r = await req('GET', '/'); assert.strictEqual(r.code, 303); assert.strictEqual(r.h.location, '/login');
    r = await req('POST', '/login', { body: 'user=admin&pass=wrong', headers: { 'content-type': 'application/x-www-form-urlencoded' } }); assert.strictEqual(r.h.location, '/login?e=1');
    r = await req('POST', '/login', { body: 'user=admin&pass=viewpass', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    cookie = r.h['set-cookie'][0].split(';')[0]; assert(cookie.startsWith('dp_s='));
    r = await req('GET', '/'); assert.strictEqual(r.code, 200); assert(r.body.includes('대시픽'));
    console.log('OK 로그인·세션 쿠키');

    // 지오펜스: 출발점 반경 200m
    const t0 = Math.floor(Date.now() / 1000) - 900, lat0 = 37.5, lon0 = 127.0;
    r = await req('POST', '/api/geofences', { body: JSON.stringify({ name: '집', lat: lat0, lon: lon0, radius_m: 200 }), headers: { 'content-type': 'application/json' } });
    assert(r.json.id); console.log('OK 지오펜스 등록');

    const ws = new WebSocket(BASE.replace('http', 'ws') + '/agent', { headers: { authorization: 'Bearer ' + TOKEN } });
    await new Promise(r => ws.on('open', r));
    ws.send(JSON.stringify({ t: 'hello', app: 'test' }));
    ws.send(JSON.stringify({ t: 'cam', online: true }));
    // 약 50 km/h로 북쪽 6분 주행, 60초마다 클립 이름이 바뀜
    const mps = 50 / 3.6, dlat = mps / 111320;
    for (let i = 0; i < 360; i++) {
      const ts = t0 + i, counter = 100 + Math.floor(i / 60);
      ws.send(JSON.stringify({ t: 'gps', src: 'cam', ts, fix: true, lat: lat0 + dlat * i, lon: lon0, kmh: 50, clip: kstName('NO', t0 + (counter - 100) * 60, counter, 'F') }));
    }
    ws.send(JSON.stringify({ t: 'telemetry', data: { getsdstate: { ResultCode: '0', Result: { sdstate: 'SDOK' } } } }));
    ws.send(JSON.stringify({ t: 'telemetry', data: { getsdstate: { ResultCode: '0', Result: { sdstate: 'SDERR' } } } }));
    await sleep(400);
    let trips = (await req('GET', '/api/trips')).json;
    assert(trips.length === 1, '주행 1건'); const dist = trips[0].dist_m;
    assert(Math.abs(dist - 359 * mps) < 30, `거리 ${dist}`); console.log(`OK 주행 분할: ${Math.round(dist)}m, 최고 ${trips[0].max_kmh}km/h`);
    const tr = (await req('GET', `/api/track?trip=${trips[0].id}`)).json; assert(tr.length >= 300); console.log('OK 주행 궤적', tr.length, '점');

    // 충격 이벤트 클립(폰 수신) → critical 알림 + ntfy
    const evTs = t0 + 200, evF = kstName('EV', evTs, 103, 'F'), evR = kstName('EV', evTs, 103, 'R');
    ws.send(JSON.stringify({ t: 'clip', name: evF, kind: 'EV', size: 1000, status: 'phone' }));
    ws.send(JSON.stringify({ t: 'clip', name: evR, kind: 'EV', size: 1000, status: 'phone' }));
    await sleep(400);
    let alerts = (await req('GET', '/api/alerts')).json;
    const titles = alerts.map(a => a.title);
    assert(titles.includes('충격 이벤트 녹화')); assert(titles.includes('집 이탈')); assert(titles.includes('SD 카드 상태 변경'));
    assert.strictEqual(alerts.filter(a => a.title === '충격 이벤트 녹화').length, 1, '전·후방은 알림 1건');
    assert(!titles.includes('집 진입'), '첫 판정은 알림 없음');
    console.log('OK 알림:', titles.join(' / '));
    assert(ntfy.some(n => n.prio === '5' && n.body.includes('충격')), 'ntfy 긴급 푸시'); console.log('OK ntfy 푸시', ntfy.length, '건');
    trips = (await req('GET', '/api/trips')).json; assert.strictEqual(trips[0].events, 1); console.log('OK 주행에 이벤트 수 반영');

    // 업로드 → 썸네일, 클립 목록 그룹, 클립 GPS
    const data = fs.readFileSync(__dirname + '/sample.mp4'), H = { authorization: 'Bearer ' + TOKEN };
    r = await req('POST', `/api/upload?name=${evF}&offset=0&total=${data.length}`, { headers: H, body: data }); assert.strictEqual(r.json.size, data.length);
    await sleep(1500);
    const groups = (await req('GET', '/api/clips?kind=EV')).json;
    assert.strictEqual(groups.length, 1); assert(groups[0].front.server && groups[0].front.poster && groups[0].rear && !groups[0].rear.server);
    console.log('OK 업로드·썸네일·전후방 묶음');
    r = await req('GET', '/posters/' + evF.replace('.MP4', '.jpg')); assert.strictEqual(r.code, 200);
    const noF = kstName('NO', t0 + 60, 101, 'F');
    const cg = (await req('GET', '/api/clipgps/' + noF)).json; assert.strictEqual(cg.points.length, 60); console.log('OK 클립별 GPS 60초');

    // 오프라인 버퍼(과거 데이터): 지오펜스 재진입이지만 알림 없어야 함
    ws.send(JSON.stringify({ t: 'batch', items: [{ t: 'gps', src: 'cam', ts: t0 - 100, fix: true, lat: lat0, lon: lon0, kmh: 0 }] }));
    await sleep(200);
    alerts = (await req('GET', '/api/alerts')).json; assert(!alerts.some(a => a.title === '집 진입')); console.log('OK 오프라인 버퍼 재생은 알림 없이 저장');

    // 주차: 대시캠 꺼짐 → 내 차 위치 고정
    ws.send(JSON.stringify({ t: 'cam', online: false })); await sleep(200);
    const car = (await req('GET', '/api/car')).json; assert(car.parkedAt); assert(Math.abs(car.lat - (lat0 + dlat * 359)) < 1e-6, '마지막 실시간 위치여야 함');
    console.log('OK 내 차 주차 위치', car.lat.toFixed(5), car.lon.toFixed(5));

    // 대시캠 켜진 상태에서 폰 끊김 → 알림
    ws.send(JSON.stringify({ t: 'cam', online: true })); await sleep(100);
    ws.close(); await sleep(2600);
    alerts = (await req('GET', '/api/alerts')).json; assert(alerts.some(a => a.title === '폰 연결 끊김')); console.log('OK 폰 연결 끊김 알림');

    // 보존: 2020년 일반 클립 업로드 → 정리
    const old = 'NO20200101-000000-000001F.MP4';
    r = await req('POST', `/api/upload?name=${old}&offset=0&total=${data.length}`, { headers: H, body: data }); assert.strictEqual(r.code, 200);
    await sleep(9000);
    const all = (await req('GET', '/api/clips')).json; assert(!all.some(g => g.front?.name === old)); console.log('OK 보존 기간 지난 클립 삭제');
    r = await req('GET', '/api/stats'); assert(r.json.today); console.log('OK 통계', JSON.stringify(r.json.today));
    r = await req('GET', '/logout'); assert(r.h['set-cookie'][0].includes('Max-Age=0'));
    console.log('\n모든 테스트 통과'); process.exit(0);
  } catch (e) { console.error('실패', e); process.exit(1); }
})();
