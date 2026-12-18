// 4차 통합 테스트: 가족 계정(초대·역할·정지·열람 기록), 경량본·타임랩스 업로드, 장소별 프로필·집 구역 전달,
// 가림본 공유(폰 상자 → ffmpeg), 사고 후 비상 연락, 주차 하이라이트(ffmpeg), 주간 리포트, 4차 설정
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
const until = async (f, ms = 20000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await f(); if (v) return v; await sleep(300); } return null; };
const SAMPLE = fs.readFileSync(path.join(__dirname, 'sample.mp4'));
const JPG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64').toString('base64');

(async () => {
  const caught = [];
  const sink = http.createServer((q, s) => { const a = []; q.on('data', (x) => a.push(x)); q.on('end', () => { caught.push({ url: q.url, title: decodeURIComponent(q.headers.title || ''), body: Buffer.concat(a).toString() }); s.end('ok'); }); }).listen(0);
  const sinkUrl = `http://127.0.0.1:${sink.address().port}/sos-topic`;
  try {
    const code = fs.readFileSync(path.join(DATA, 'control/setup-code.txt'), 'utf8').trim();
    let r = await req('POST', '/setup', form({ code, user: 'admin', pass: 'password123' }));
    cookie = r.h['set-cookie'][0].split(';')[0];
    const token = JSON.parse(cp.execSync(`python3 -c "import sqlite3;print(sqlite3.connect('${DATA}/dashpic.db').execute(\\"select v from kv where k='agentToken'\\").fetchone()[0])"`).toString());
    const bearer = { authorization: 'Bearer ' + token };
    const msgs = [];
    const ws = new WebSocket(BASE.replace('http', 'ws') + '/agent', { headers: bearer });
    ws.on('message', (d, bin) => {
      if (bin) return; const m = JSON.parse(d); msgs.push(m);
      if (m.t === 'cmd' && m.op) ws.send(JSON.stringify({ t: 'cmdres', id: m.id, ok: true, result: m.op + (m.names ? ':' + m.names.length : '') + (m.day ? ':' + m.day : '') }));
    });
    await new Promise((ok) => ws.on('open', ok)); await sleep(200);
    const send = (o) => ws.send(JSON.stringify(o));
    const lastCfg = () => msgs.filter((m) => m.t === 'config').at(-1).features;
    let f = lastCfg();
    assert(f.mediaKeys && f.liteUpload && !f.homeBackup && !f.sos && f.tlEverySec === 5 && f.profiles === '[]');
    r = await req('PUT', '/api/admin/settings', jsonb({ phone: { features: { sosStopSec: 5 } } })); assert.strictEqual(r.code, 400);
    r = await req('PUT', '/api/admin/settings', jsonb({ sosNtfyUrl: 'ftp://x' })); assert.strictEqual(r.code, 400);
    r = await req('PUT', '/api/admin/settings', jsonb({ sosNtfyUrl: sinkUrl, phone: { features: { sos: true, homeBackup: true } } })); assert.strictEqual(r.code, 200);
    console.log('OK 4차 설정 기본값·검증');

    // 6 장소별 프로필 + 3 집 구역
    r = await req('POST', '/api/geofences', jsonb({ name: '우리 집', lat: 37.5, lon: 127.0, radius_m: 200 })); const gid = r.json.id;
    r = await req('PUT', '/api/geofences/profile', jsonb({ id: gid, profile: { parkSens: 'high' } })); assert.strictEqual(r.code, 400);
    r = await req('PUT', '/api/geofences/profile', jsonb({ id: gid, profile: { parkSens: '2', mute: '1', motion: '0', volume: '' } })); assert(r.json.ok);
    await sleep(150); f = lastCfg();
    const pr = JSON.parse(f.profiles); assert.strictEqual(pr.length, 1); assert.deepStrictEqual(pr[0].profile, { parkSens: '2', mute: '1', motion: '0' });
    assert.strictEqual(f.homeZones, '37.5,127,200');
    console.log('OK 장소별 프로필(형식 검증)·집 구역 폰 전달');

    // 2 경량본 업로드 → /clips가 경량본 재생, 원본이 오면 경량본 삭제
    const now = Math.floor(Date.now() / 1000), ev = now - 400;
    const evName = `EV${kstName(ev)}-000777F.MP4`;
    const up = (q, buf) => req('POST', `/api/upload?${q}&offset=0&total=${buf.length}`, { body: buf, headers: { ...bearer, 'content-type': 'application/octet-stream' }, ck: '' });
    r = await up(`name=${evName}&kind=lite`, SAMPLE); assert(r.json.done);
    r = await req('GET', '/api/clips'); const g = r.json.find((c) => c.front?.name === evName); assert(g.front.lite && g.front.server);
    r = await req('GET', '/clips/' + evName); assert.strictEqual(r.code, 200); assert.strictEqual(r.raw.length, SAMPLE.length);
    r = await up(`name=${evName}&kind=bad`, SAMPLE); assert.strictEqual(r.code, 400);
    console.log('OK 경량본 업로드·재생(원본 없을 때)');

    // 5 가림본 공유: 충격 패키지 → 가림 공유 → 폰에 blurscan → 상자 → ffmpeg
    send({ t: 'clip', name: evName, kind: 'EV', size: SAMPLE.length, status: 'phone' }); await sleep(200);
    const pk = (await req('GET', '/api/packages')).json[0];
    r = await req('POST', `/api/packages/${pk.id}/share`, jsonb({ days: 7, blur: true }));
    const tok = r.json.share.token; assert(r.json.share.blur && /분석 중/.test(r.json.blurScan));
    const scan = msgs.find((m) => m.op === 'blurscan'); assert(scan && scan.names.includes(evName));
    r = await req('GET', `/share/${tok}/c/${evName}`, { ck: '' }); assert.strictEqual(r.code, 404, '가림본 전에는 원본을 내주지 않음');
    r = await req('GET', '/api/share/' + tok, { ck: '' }); assert(r.json.pkg.blur && r.json.clips[0].front.blurReady === false);
    send({ t: 'boxes', name: evName, boxes: [[0.5, 0.2, 0.2, 0.3, 0.5], [1.5, 0.25, 0.2, 0.3, 0.5]] });
    const ready = await until(async () => (await req('GET', `/share/${tok}/c/${evName}`, { ck: '' })).code === 200, 60000);
    assert(ready, '가림본 생성');
    const blurFile = path.join(DATA, 'clips', new Date((ev + 9 * 3600) * 1000).toISOString().slice(0, 10), evName.replace('.MP4', '.blur.mp4'));
    const probe = cp.execSync(`ffprobe -v error -show_entries stream=codec_type,width,height -of csv=p=0 ${blurFile}`).toString().trim();
    assert.strictEqual(probe, 'video,1280,720', '720p·소리 없음: ' + probe);
    console.log('OK 가림본 공유: 처리 전 원본 차단 → 사람 상자 흐리게 720p·무음');

    // 원본 업로드 → 경량본 삭제
    r = await up(`name=${evName}`, SAMPLE); assert(r.json.done);
    assert(!fs.existsSync(blurFile.replace('.blur.mp4', '.lite.mp4')));
    r = await up(`name=${evName}&kind=lite`, SAMPLE); assert(r.json.original, '원본이 있으면 경량본 건너뜀');
    console.log('OK 원본 도착 시 경량본 정리');

    // 타임랩스 업로드
    r = await up('name=TL20261218-090000.mp4&kind=tl', SAMPLE); assert(r.json.done);
    r = await up('name=../x.mp4&kind=tl', SAMPLE); assert.strictEqual(r.code, 400);
    r = await req('GET', '/api/timelapses'); assert.strictEqual(r.json[0].day, '2026-12-18');
    r = await req('GET', '/timelapse/TL20261218-090000.mp4'); assert.strictEqual(r.code, 200);
    r = await req('POST', '/api/timelapse/make', jsonb({ day: '2026-12-18' })); assert.strictEqual(r.json.result, 'timelapse:2026-12-18');
    console.log('OK 타임랩스 업로드·목록·재생·만들기 요청');

    // 4 사고 후 비상 연락
    send({ t: 'sos', stage: 'check', ts: ev, lat: 37.51, lon: 127.01, kmh: 55 });
    send({ t: 'sos', stage: 'alert', ts: ev, lat: 37.51, lon: 127.01, kmh: 55, stopS: 120 });
    const hit = await until(() => caught.find((c) => c.title.includes('긴급')), 8000);
    assert(hit && /55km\/h/.test(hit.body) && /\/p\/[0-9a-f]{64}/.test(hit.body) && /37\.51,127\.01/.test(hit.body), JSON.stringify(caught));
    send({ t: 'sos', stage: 'false' }); await until(() => caught.find((c) => c.title.includes('잘못')), 5000);
    r = await req('GET', '/api/alerts'); assert(r.json.some((a) => a.type === 'sos' && a.level === 'critical'));
    console.log('OK 사고 후 응답 없음 → 비상 ntfy(위치·속도·24시간 영상 링크)·정정 알림');

    // 8 주차 하이라이트
    send({ t: 'featstate', parked: true }); await sleep(150);
    cp.execSync(`python3 -c "import sqlite3,json;c=sqlite3.connect('${DATA}/dashpic.db');v=json.loads(c.execute(\\"select v from kv where k='parkCur'\\").fetchone()[0]);v['from']=${now - 900};c.execute(\\"update kv set v=? where k='parkCur'\\",(json.dumps(v),));c.commit()"`);
    for (const src of ['주차 충격', '모션']) send({ t: 'snap', ts: Math.floor(Date.now() / 1000), source: src, note: '전방 사진', persons: 1, motion: 10, jpg: JPG });
    await sleep(300);
    send({ t: 'featstate', parked: false });
    const hl = await until(async () => { const l = (await req('GET', '/api/highlights')).json; return l.length && l[0]; }, 60000);
    assert(hl && hl.scenes >= 1, '하이라이트');
    r = await req('GET', '/highlights/' + hl.file); assert.strictEqual(r.code, 200); assert(r.raw.length > 1000);
    console.log('OK 주차 하이라이트 영상', hl.scenes + '장면');

    // 7 주간 리포트
    r = await req('POST', '/api/reports/weekly'); assert(r.json.week && r.json.cur && 'recRate' in r.json.cur);
    r = await req('GET', '/api/reports/weekly'); assert.strictEqual(r.json.length, 1);
    console.log('OK 주간 리포트');

    // 9 가족 계정
    r = await req('POST', '/api/admin/users', jsonb({ role: 'boss' })); assert.strictEqual(r.code, 400);
    r = await req('POST', '/api/admin/users', jsonb({ role: 'location' })); const inv1 = r.json.token; assert(r.json.url.endsWith('/invite/' + inv1));
    r = await req('GET', `/invite/${inv1}?info=1`, { ck: '' }); assert.strictEqual(r.json.role, 'location');
    r = await req('POST', '/invite/' + inv1, { ...form({ user: 'admin', pass: 'password123' }), ck: '' }); assert(decodeURIComponent(r.h.location).includes('이미 있는'));
    r = await req('POST', '/invite/' + inv1, { ...form({ user: 'mom', pass: 'momspass123' }), ck: '' }); const momCk = r.h['set-cookie'][0].split(';')[0];
    r = await req('POST', '/invite/' + inv1, { ...form({ user: 'mom2', pass: 'momspass123' }), ck: '' }); assert(decodeURIComponent(r.h.location).includes('만료'));
    r = await req('GET', '/', { ck: momCk }); assert(r.raw.toString().includes('대시픽 · 내 차'));
    assert.strictEqual((await req('GET', '/api/car', { ck: momCk })).code, 200);
    assert.strictEqual((await req('GET', '/api/state', { ck: momCk })).code, 403);
    assert.strictEqual((await req('GET', '/api/clips', { ck: momCk })).code, 403);
    r = await req('POST', '/login', { ...form({ user: 'mom', pass: 'momspass123' }), ck: '' }); assert(r.h['set-cookie']);
    console.log('OK 위치 전용 계정: 초대 1회·내 차 화면만·나머지 403·로그인');

    r = await req('POST', '/api/admin/users', jsonb({ role: 'video' }));
    r = await req('POST', '/invite/' + r.json.token, { ...form({ user: 'bro', pass: 'brospass123' }), ck: '' }); const broCk = r.h['set-cookie'][0].split(';')[0];
    assert.strictEqual((await req('GET', '/api/clips', { ck: broCk })).code, 200);
    assert.strictEqual((await req('GET', '/clips/' + evName, { ck: broCk })).code, 200);
    assert.strictEqual((await req('POST', '/api/feature', { ...jsonb({ op: 'preserve' }), ck: broCk })).code, 403);
    assert.strictEqual((await req('GET', '/api/admin/settings', { ck: broCk })).code, 403);
    assert.strictEqual((await req('POST', '/api/park/note', { ...jsonb({ note: 'x' }), ck: broCk })).code, 403);
    assert.strictEqual((await req('GET', '/api/me', { ck: broCk })).json.role, 'video');
    r = await req('GET', '/api/admin/users'); assert(r.json.access.some((a) => a.user === 'bro' && a.path === '/clips/' + evName));
    await req('PUT', '/api/admin/users', jsonb({ user: 'bro', disabled: true }));
    assert.strictEqual((await req('GET', '/api/clips', { ck: broCk })).code, 401, '정지하면 기존 로그인 끊김');
    r = await req('POST', '/login', { ...form({ user: 'bro', pass: 'brospass123' }), ck: '' }); assert(!r.h['set-cookie']);
    await req('DELETE', '/api/admin/users?user=mom');
    assert.strictEqual((await req('GET', '/api/car', { ck: momCk })).code, 401);
    assert.strictEqual((await req('GET', '/api/clips')).code, 200, '관리자는 그대로');
    console.log('OK 영상 계정: 보기만·명령/설정 403·열람 기록, 정지·삭제 즉시 로그인 무효');

    r = await req('GET', '/car'); assert(r.raw.toString().includes('지금 보존'));
    console.log('OK 차량 화면 /car');

    ws.close(); sink.close();
    console.log('\n모든 테스트 통과');
    process.exit(0);
  } catch (e) { console.error('실패:', e); sink.close(); process.exit(1); }
})();
