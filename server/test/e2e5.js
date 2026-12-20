// 기능(대시캠 API 조합) 통합 테스트: 폰 설정의 features 전달·검증, 지오펜스 → 조용한 모드 구역, 원격 기능 명령 왕복,
// 스냅샷·사람 감지 저장·알림, 기능 상태 중계, 주행 리포트
const http = require('http'), fs = require('fs'), path = require('path'), assert = require('assert');
const WebSocket = require(path.resolve(process.argv[2] || '.', 'node_modules/ws'));
const DATA = process.env.DATA_DIR, BASE = 'http://127.0.0.1:' + (process.env.PORT || 8099);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cookie = '';
const req = (method, p, { body, headers = {} } = {}) => new Promise((ok, no) => {
  const r = http.request(BASE + p, { method, headers: { ...(cookie ? { cookie } : {}), ...headers } }, (res) => {
    const c = []; res.on('data', (x) => c.push(x)); res.on('end', () => { const b = Buffer.concat(c); let j = null; try { j = JSON.parse(b.toString()); } catch {} ok({ code: res.statusCode, h: res.headers, raw: b, json: j }); });
  });
  r.on('error', no); if (body) r.write(body); r.end();
});
const form = (o) => ({ body: new URLSearchParams(o).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
const jsonb = (o) => ({ body: JSON.stringify(o), headers: { 'content-type': 'application/json' } });
// 1x1 JPEG
const JPG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64');

(async () => {
  try {
    const code = fs.readFileSync(path.join(DATA, 'control/setup-code.txt'), 'utf8').trim();
    let r = await req('POST', '/setup', form({ code, user: 'admin', pass: 'password123' }));
    cookie = r.h['set-cookie'][0].split(';')[0];
    const token = JSON.parse(require('child_process').execSync(`python3 -c "import sqlite3;print(sqlite3.connect('${DATA}/dashpic.db').execute(\\"select v from kv where k='agentToken'\\").fetchone()[0])"`).toString());

    const msgs = [];
    const ws = new WebSocket(BASE.replace('http', 'ws') + '/agent', { headers: { authorization: 'Bearer ' + token } });
    ws.on('message', (d, bin) => {
      if (bin) return;
      const m = JSON.parse(d); msgs.push(m);
      if (m.t === 'cmd' && m.op) {   // 가짜 폰: 기능 명령에 답한다
        const res = m.op === 'adas' ? { ok: true, result: `profile=${m.profile}` } : m.op === 'live' ? { ok: true, result: `rear=${m.rear}` }
          : m.op === 'quiet' ? { ok: true, result: `on=${m.on}` } : { ok: true, result: m.op };
        ws.send(JSON.stringify({ t: 'cmdres', id: m.id, ...res }));
      }
    });
    await new Promise((ok) => ws.on('open', ok)); await sleep(200);
    let cfg = msgs.filter((m) => m.t === 'config').at(-1);
    assert(cfg.features && cfg.features.autoTime === true && cfg.features.personClips === true && cfg.features.quietZones === '');
    console.log('OK 폰 설정에 기능 설정 포함(기본값)');

    r = await req('PUT', '/api/admin/settings', jsonb({ phone: { features: { adasHighKmh: 10 } } })); assert.strictEqual(r.code, 400);
    r = await req('PUT', '/api/admin/settings', jsonb({ phone: { features: { parkSens: 'abc' } } })); assert.strictEqual(r.code, 400);
    r = await req('PUT', '/api/admin/settings', jsonb({ phone: { features: { adasAuto: true, peopleAdas: 'on', parkSens: '2', personSnapSec: 300 } } }));
    assert.strictEqual(r.code, 200); assert.strictEqual(r.json.settings.phone.features.tpmsLow, 180);
    await sleep(150);
    cfg = msgs.filter((m) => m.t === 'config').at(-1);
    assert(cfg.features.adasAuto === true && cfg.features.peopleAdas === 'on' && cfg.features.parkSens === '2' && cfg.features.personSnapSec === 300 && cfg.uploadPolicy === 'none' && cfg.serverRec === true);
    console.log('OK 기능 설정 검증·변경 즉시 폰에 반영');

    r = await req('POST', '/api/geofences', jsonb({ name: '집', lat: 37.5665, lon: 126.978, radius_m: 150 })); assert(r.json.id);
    await sleep(150);
    cfg = msgs.filter((m) => m.t === 'config').at(-1); assert.strictEqual(cfg.features.quietZones, '37.5665,126.978,150');
    r = await req('PUT', '/api/admin/settings', jsonb({ phone: { features: { quietFences: false } } })); await sleep(150);
    assert.strictEqual(msgs.filter((m) => m.t === 'config').at(-1).features.quietZones, '');
    console.log('OK 지오펜스 → 조용한 모드 구역 전달(끄면 비움)');

    r = await req('POST', '/api/feature', jsonb({ op: 'rm' })); assert.strictEqual(r.code, 400);
    r = await req('POST', '/api/feature', jsonb({ op: 'adas', profile: 'turbo' })); assert.strictEqual(r.code, 400);
    r = await req('POST', '/api/feature', jsonb({ op: 'adas', profile: 'city' })); assert(r.json.ok && r.json.result === 'profile=city');
    r = await req('POST', '/api/feature', jsonb({ op: 'live', rear: true })); assert.strictEqual(r.json.result, 'rear=true');
    r = await req('POST', '/api/feature', jsonb({ op: 'quiet', on: false })); assert.strictEqual(r.json.result, 'on=false');
    r = await req('POST', '/api/feature', jsonb({ op: 'clock' })); assert(r.json.ok);
    console.log('OK 원격 기능 명령 왕복(ADAS·라이브 전환·조용한 모드·시계, 잘못된 값 거부)');

    const ts = Math.floor(Date.now() / 1000);
    ws.send(JSON.stringify({ t: 'snap', ts, source: '주차 감시', note: '전방 사진', persons: 2, score: 81, jpg: JPG.toString('base64') }));
    ws.send(JSON.stringify({ t: 'snap', ts, source: '원격', note: '후방 사진', persons: 0, score: 0, jpg: JPG.toString('base64') }));
    ws.send(JSON.stringify({ t: 'snap', ts, source: 'x', persons: 1, jpg: Buffer.from('not a jpeg at all, definitely not a jpeg file content padding padding padding padding padding').toString('base64') }));
    await sleep(300);
    r = await req('GET', '/api/snaps'); assert.strictEqual(r.json.length, 2);
    r = await req('GET', '/api/snaps?persons=1'); assert.strictEqual(r.json.length, 1); assert.strictEqual(r.json[0].persons, 2);
    const f = r.json[0].file;
    r = await req('GET', '/snaps/' + f); assert.strictEqual(r.code, 200); assert(r.raw.equals(JPG));
    r = await req('GET', '/snaps/..%2Fdashpic.db'); assert.strictEqual(r.code, 404);
    r = await req('GET', '/api/alerts'); assert(r.json.some((a) => a.type === 'person' && a.level === 'critical' && a.title === '사람 2명 감지'));
    console.log('OK 스냅샷 저장(JPEG만)·사람만 보기·사람 감지 알림, 경로 조작 차단');

    // 지금 찍기: 미리보기(1280)와 따로 대시캠 원본(4K) 사진을 업로드(kind=photo) → 목록에 원본 크기 · 내려받기
    const orig = 'ORIG_20261221-072400-123_F.jpg', big = Buffer.concat([JPG, Buffer.alloc(5000, 7)]);
    ws.send(JSON.stringify({ t: 'snap', ts: ts + 1, source: '폰', note: '전방 사진', persons: 0, score: 0, orig, jpg: JPG.toString('base64') }));
    await sleep(200);
    r = await req('GET', '/api/snaps'); let so = r.json.find((x) => x.orig === orig); assert(so && so.origSize === 0, '원본 올리기 전');
    r = await req('GET', '/snaps/orig/' + orig); assert.strictEqual(r.code, 404);
    const AH = { authorization: 'Bearer ' + token };
    r = await req('POST', `/api/upload?name=${orig}&kind=photo&offset=0&total=${big.length}`, { headers: AH, body: big }); assert(r.json.done, JSON.stringify(r.json));
    r = await req('POST', `/api/upload?name=../x.jpg&kind=photo&offset=0&total=3`, { headers: AH, body: Buffer.alloc(3) }); assert.strictEqual(r.code, 400, '원본 이름 검사');
    r = await req('GET', '/api/snaps'); so = r.json.find((x) => x.orig === orig); assert.strictEqual(so.origSize, big.length);
    r = await req('GET', '/snaps/orig/' + orig); assert.strictEqual(r.code, 200); assert(r.raw.equals(big)); assert(/attachment/.test(r.h['content-disposition']));
    r = await req('DELETE', '/api/snaps?file=' + so.file); assert(r.json.ok);
    assert(!fs.existsSync(path.join(DATA, 'snaps', 'orig', orig)), '스냅샷 지우면 원본도');
    console.log('OK 지금 찍기 원본(4K) 사진 업로드·내려받기·함께 삭제');

    ws.send(JSON.stringify({ t: 'feature', kind: 'tpms', title: '타이어 이상', detail: '1 공기압 낮음 150kPa', level: 'warn', silent: false }));
    ws.send(JSON.stringify({ t: 'featstate', parked: true, adas: '시내', quiet: false, clock: '맞음(차이 0초)', tpms: [], sd: '50%', detector: '사용 가능' }));
    await sleep(200);
    r = await req('GET', '/api/alerts'); assert(r.json.some((a) => a.type === 'feat-tpms' && a.level === 'warn'));
    r = await req('GET', '/api/state'); assert(r.json.feat && r.json.feat.parked === true && r.json.feat.adas === '시내');
    console.log('OK 기능 사건 → 알림, 기능 상태 → 실시간 상태');

    r = await req('GET', '/api/trips/report?id=999'); assert.strictEqual(r.code, 404);
    const db = path.join(DATA, 'dashpic.db');
    require('child_process').execSync(`python3 -c "import sqlite3;c=sqlite3.connect('${db}');c.execute('insert into trips(start_ts,end_ts,dist_m,max_kmh,moving_s) values(${ts - 600},${ts + 10},5000,72,500)');c.commit()"`);
    const id = (await req('GET', '/api/trips?day=' + new Date((ts + 9 * 3600) * 1000).toISOString().slice(0, 10))).json[0].id;
    r = await req('GET', '/api/trips/report?id=' + id);
    assert.strictEqual(r.json.summary.persons, 1); assert.strictEqual(r.json.avgKmh, 36); assert(r.json.alerts.some((a) => a.type === 'person'));
    console.log('OK 주행 리포트(거리·평균 속도·사람 감지·알림)');

    r = await req('DELETE', '/api/snaps?file=' + f); assert(r.json.ok);
    assert(!fs.existsSync(path.join(DATA, 'snaps', f)));
    ws.close();
    console.log('\n모든 테스트 통과');
    process.exit(0);
  } catch (e) { console.error('실패:', e); process.exit(1); }
})();
