// 3차 통합 테스트: 주차 위치 사진·메모, 주차 타이머, 주차 세션 요약, 주차 충격 사진·배회·모션 알림, 모션 패키지,
// 주행 목적(자동·직접), 월간 통계, 운행기록부 CSV(수식 주입 방지), 방문 장소, 3차 설정
const http = require('http'), fs = require('fs'), path = require('path'), assert = require('assert'), cp = require('child_process');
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
const sql = (q) => cp.execSync(`python3 -c "import sqlite3,sys;c=sqlite3.connect('${DATA}/dashpic.db');c.executescript(sys.argv[1]);c.commit()" "${q}"`);
const JPG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64').toString('base64');

(async () => {
  try {
    const code = fs.readFileSync(path.join(DATA, 'control/setup-code.txt'), 'utf8').trim();
    let r = await req('POST', '/setup', form({ code, user: 'admin', pass: 'password123' }));
    cookie = r.h['set-cookie'][0].split(';')[0];
    const token = JSON.parse(cp.execSync(`python3 -c "import sqlite3;print(sqlite3.connect('${DATA}/dashpic.db').execute(\\"select v from kv where k='agentToken'\\").fetchone()[0])"`).toString());
    const msgs = [];
    const ws = new WebSocket(BASE.replace('http', 'ws') + '/agent', { headers: { authorization: 'Bearer ' + token } });
    ws.on('message', (d, bin) => { if (!bin) msgs.push(JSON.parse(d)); });
    await new Promise((ok) => ws.on('open', ok)); await sleep(200);
    const send = (o) => ws.send(JSON.stringify(o));
    const cfg = msgs.filter((m) => m.t === 'config').at(-1).features;
    assert(cfg.parkSpot && cfg.motion === false && cfg.motionRoi === 'bottom' && cfg.loiterSec === 60);
    r = await req('PUT', '/api/admin/settings', jsonb({ phone: { features: { motionRoi: 'sky', motionSec: 5 } } })); assert.strictEqual(r.code, 400);
    r = await req('PUT', '/api/admin/settings', jsonb({ phone: { features: { motion: true, motionRoi: 'left' } } })); assert.strictEqual(r.code, 200);
    console.log('OK 3차 설정 기본값·검증');

    // P1 주차 위치 사진·메모
    send({ t: 'gps', src: 'phone', ts: Math.floor(Date.now() / 1000), fix: true, lat: 37.5665, lon: 126.978, kmh: 0 });
    send({ t: 'featstate', parked: true }); await sleep(150);
    send({ t: 'snap', ts: Math.floor(Date.now() / 1000), source: '주차 위치', note: '전방 사진', persons: 0, jpg: JPG }); await sleep(200);
    r = await req('GET', '/api/state'); assert(r.json.parkSpot && r.json.parkSpot.photo && r.json.parkCur);
    assert(!(await req('GET', '/api/alerts')).json.length, '주차 위치 사진은 알림 없음');
    r = await req('POST', '/api/park/note', jsonb({ note: 'B2 · 기둥 C-14' })); assert.strictEqual(r.json.note, 'B2 · 기둥 C-14');
    console.log('OK 주차 위치 사진·메모(알림 없음), 주차 세션 시작');

    // P2 타이머
    r = await req('POST', '/api/park/timer', jsonb({ minutes: 1 })); assert.strictEqual(r.code, 400);
    r = await req('POST', '/api/park/timer', jsonb({ minutes: 30 })); assert(r.json.due > Date.now() / 1000);
    sql(`update kv set v=json_set(v,'$.due',${Math.floor(Date.now() / 1000) - 1}) where k='parkTimer'`);
    console.log('OK 주차 타이머 설정(5분 미만 거부)');

    // P4·M 알림
    send({ t: 'snap', ts: Math.floor(Date.now() / 1000), source: '주차 충격', note: '전방 사진', persons: 1, vehicles: 0, jpg: JPG });
    send({ t: 'snap', ts: Math.floor(Date.now() / 1000), source: '모션', note: '아래 절반 12% 변화', persons: 0, vehicles: 0, motion: 12, jpg: JPG });
    send({ t: 'snap', ts: Math.floor(Date.now() / 1000), source: '모션', note: '사람', persons: 1, motion: 9, loiter: 75, jpg: JPG });
    send({ t: 'motion', ts: Math.floor(Date.now() / 1000), ratio: 12 }); await sleep(300);
    r = await req('GET', '/api/alerts'); const al = r.json;
    assert(al.some((a) => a.type === 'parkimpact' && a.level === 'critical'));
    assert(al.some((a) => a.type === 'motion' && a.level === 'info'));
    assert(al.some((a) => a.title.startsWith('배회 감지 · 75초')));
    r = await req('GET', '/api/packages'); assert(r.json.some((p) => p.kind === 'motion'));
    console.log('OK 주차 충격 사진(중요)·모션만(기록)·배회(중요)·모션 영상 패키지');

    // 타이머 만료(30초 주기) 대신 세션 종료로 취소 확인 → 다시 걸어 두고 출발
    send({ t: 'featstate', parked: false }); await sleep(200);
    r = await req('GET', '/api/parks'); assert.strictEqual(r.json.current, null); assert.strictEqual(r.json.timer, null, '출발하면 타이머 취소');
    // 세션은 2분 미만이라 기록 안 됨 → 시작 시각을 앞당겨 다시
    send({ t: 'featstate', parked: true }); await sleep(100);
    sql(`update kv set v=json_set(v,'$.from',${Math.floor(Date.now() / 1000) - 3600}) where k='parkCur'`);
    send({ t: 'featstate', parked: false }); await sleep(200);
    r = await req('GET', '/api/parks'); assert.strictEqual(r.json.sessions.length, 1); const ss = r.json.sessions[0];
    assert(ss.impact >= 1 && ss.motion >= 1 && ss.person >= 1, JSON.stringify(ss));
    assert((await req('GET', '/api/alerts')).json.some((a) => a.type === 'parksum' && a.title.startsWith('주차 중 사건')));
    console.log('OK 주차 세션 요약(출발 시 푸시, 2분 미만 정차는 제외)');

    // D1 주행 목적
    await req('POST', '/api/geofences', jsonb({ name: '집', lat: 37.50, lon: 127.00, radius_m: 300 }));
    await req('POST', '/api/geofences', jsonb({ name: '회사', lat: 37.40, lon: 127.10, radius_m: 300 }));
    const t0 = Math.floor(Date.now() / 1000) - 7200;
    sql(`insert into trips(start_ts,end_ts,dist_m,max_kmh,moving_s,start_lat,start_lon,end_lat,end_lon,events) values(${t0},${t0 + 1800},15000,90,1600,37.5001,127.0001,37.4001,127.1001,1),(${t0 + 3600},${t0 + 4200},3000,50,500,37.41,127.2,37.42,127.21,0)`);
    const day = new Date((t0 + 9 * 3600) * 1000).toISOString().slice(0, 10);
    r = await req('GET', '/api/trips?day=' + day);
    const commute = r.json.find((x) => x.start_ts === t0), other = r.json.find((x) => x.start_ts === t0 + 3600);
    assert.strictEqual(commute.tag_eff, '출근'); assert.strictEqual(commute.from_place, '집'); assert.strictEqual(other.tag_eff, null);
    r = await req('PUT', '/api/trips/' + other.id, jsonb({ tag: '야간', note: '' })); assert.strictEqual(r.code, 400);
    r = await req('PUT', '/api/trips/' + other.id, jsonb({ tag: '업무', note: '=HYPERLINK("x")' })); assert(r.json.ok);
    console.log('OK 주행 목적: 집→회사 자동 출근, 직접 태그(허용 목록만)');

    // D2·D3·D5
    r = await req('GET', '/api/stats/monthly'); const m = r.json.at(-1);
    assert(m.n >= 2 && m.byTag['출근'] === 15000 && m.byTag['업무'] === 3000);
    const month = day.slice(0, 7);
    r = await req('GET', '/api/trips/export?month=' + month);
    const csv = r.raw.toString('utf8');
    assert(r.h['content-type'].startsWith('text/csv') && csv.charCodeAt(0) === 0xfeff);
    assert(csv.includes(',집,회사,15.0,') && csv.includes('"\'=HYPERLINK(""x"")"') && csv.includes('합계'));
    r = await req('GET', '/api/trips/export?month=2026-13x'); assert.strictEqual(r.code, 400);
    r = await req('GET', '/api/places?day=' + day); assert(r.json.day.length >= 1 && r.json.top.length >= 1);
    console.log('OK 월간 통계(목적별 거리)·운행기록부 CSV(BOM·수식 주입 방지·합계)·방문 장소');

    ws.close();
    console.log('\n모든 테스트 통과');
    process.exit(0);
  } catch (e) { console.error('실패:', e); process.exit(1); }
})();
