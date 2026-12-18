// 2차 기능 통합 테스트: 증거 패키지(충격·지금 보존)·공유 링크(기한·취소·범위 밖 차단), 녹화 공백 알림,
// 대시캠 설정 이력·변경 감지(비밀 값 제외), 복원 요청 검증, 운전 점수, 2차 설정 검증
const http = require('http'), fs = require('fs'), path = require('path'), assert = require('assert'), cp = require('child_process');
const WebSocket = require(path.resolve(process.argv[2] || '.', 'node_modules/ws'));
const DATA = process.env.DATA_DIR, BASE = 'http://127.0.0.1:' + (process.env.PORT || 8099);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cookie = '';
const req = (method, p, { body, headers = {}, anon = false } = {}) => new Promise((ok, no) => {
  const r = http.request(BASE + p, { method, headers: { ...(cookie && !anon ? { cookie } : {}), ...headers } }, (res) => {
    const c = []; res.on('data', (x) => c.push(x)); res.on('end', () => { const b = Buffer.concat(c); let j = null; try { j = JSON.parse(b.toString()); } catch {} ok({ code: res.statusCode, h: res.headers, raw: b, json: j }); });
  });
  r.on('error', no); if (body) r.write(body); r.end();
});
const form = (o) => ({ body: new URLSearchParams(o).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
const jsonb = (o) => ({ body: JSON.stringify(o), headers: { 'content-type': 'application/json' } });
const sql = (q) => cp.execSync(`python3 -c "import sqlite3,sys;c=sqlite3.connect('${DATA}/dashpic.db');c.executescript(sys.argv[1]);c.commit()" "${q}"`);
const kstName = (ts) => new Date((ts + 9 * 3600) * 1000).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);

(async () => {
  try {
    const code = fs.readFileSync(path.join(DATA, 'control/setup-code.txt'), 'utf8').trim();
    let r = await req('POST', '/setup', form({ code, user: 'admin', pass: 'password123' }));
    cookie = r.h['set-cookie'][0].split(';')[0];
    const token = JSON.parse(cp.execSync(`python3 -c "import sqlite3;print(sqlite3.connect('${DATA}/dashpic.db').execute(\\"select v from kv where k='agentToken'\\").fetchone()[0])"`).toString());
    const msgs = [];
    const ws = new WebSocket(BASE.replace('http', 'ws') + '/agent', { headers: { authorization: 'Bearer ' + token } });
    ws.on('message', (d, bin) => {
      if (bin) return; const m = JSON.parse(d); msgs.push(m);
      if (m.t === 'cmd' && m.op) ws.send(JSON.stringify({ t: 'cmdres', id: m.id, ok: true, result: m.op + (m.items ? ':' + m.items.length : '') + (m.key ? ':' + m.key + '=' + m.on : '') }));
    });
    await new Promise((ok) => ws.on('open', ok)); await sleep(200);
    const send = (o) => ws.send(JSON.stringify(o));
    const cfg = msgs.filter((m) => m.t === 'config').at(-1);
    assert(cfg.features.recHealth === true && cfg.features.parkMaxHours === 24 && cfg.features.lowVolt === '' && cfg.features.camGps === true);
    r = await req('PUT', '/api/admin/settings', jsonb({ phone: { features: { lowVolt: '9' } } })); assert.strictEqual(r.code, 400);
    r = await req('PUT', '/api/admin/settings', jsonb({ phone: { features: { lowVolt: '11.8', parkMaxHours: 12 } }, scoreSpeedKmh: 100 })); assert.strictEqual(r.code, 200);
    console.log('OK 2차 설정 기본값·검증(저전압 10~15V)');

    // 1·2 충격 클립 → 증거 패키지
    const now = Math.floor(Date.now() / 1000), ev = now - 300;
    send({ t: 'clip', name: `EV${kstName(ev)}-000123F.MP4`, kind: 'EV', size: 1000, status: 'phone' });
    send({ t: 'clip', name: `NO${kstName(ev - 50)}-000120F.MP4`, kind: 'NO', size: 1000, status: 'phone' });
    send({ t: 'clip', name: `NO${kstName(ev - 600)}-000100F.MP4`, kind: 'NO', size: 1000, status: 'phone' });
    await sleep(300);
    r = await req('GET', '/api/packages'); assert.strictEqual(r.json.length, 1); const pk = r.json[0];
    assert.strictEqual(pk.kind, 'impact'); assert.strictEqual(pk.center, ev);
    send({ t: 'clip', name: `EV${kstName(ev + 20)}-000124F.MP4`, kind: 'EV', size: 1000, status: 'phone' }); await sleep(200);
    assert.strictEqual((await req('GET', '/api/packages')).json.length, 1);
    r = await req('GET', '/api/packages/' + pk.id);
    const names = r.json.clips.map((c) => c.front.name);
    assert(names.some((n) => n.startsWith('NO') && n.includes('000120')) && !names.some((n) => n.includes('000100')));
    console.log('OK 충격 → 증거 패키지(앞뒤 주행 클립 포함, 60초 안 중복은 하나로)');

    send({ t: 'preserve', ts: now - 30, source: '알림' }); await sleep(200);
    r = await req('GET', '/api/packages'); assert.strictEqual(r.json.length, 2); assert.strictEqual(r.json[0].kind, 'manual');
    r = await req('GET', '/api/alerts'); assert(r.json.some((a) => a.type === 'preserve'));
    console.log('OK 지금 보존 → 패키지·알림');

    // 공유 링크
    r = await req('GET', '/api/share/' + 'a'.repeat(64), { anon: true }); assert.strictEqual(r.code, 404);
    r = await req('POST', `/api/packages/${pk.id}/share`, jsonb({ days: 7 })); const tok = r.json.share.token; assert(/^[0-9a-f]{64}$/.test(tok));
    r = await req('GET', '/p/' + tok, { anon: true }); assert.strictEqual(r.code, 200); assert(r.h['content-security-policy'].includes('sha256-'));
    r = await req('GET', '/api/share/' + tok, { anon: true }); assert.strictEqual(r.code, 200);
    assert.strictEqual(r.json.alerts.length, 0); assert(!('share' in r.json.pkg) && r.json.pkg.expires > now);
    r = await req('GET', `/share/${tok}/c/NO${kstName(ev - 600)}-000100F.MP4`, { anon: true }); assert.strictEqual(r.code, 404);
    r = await req('GET', '/api/packages/' + pk.id, { anon: true }); assert.strictEqual(r.code, 401);
    assert.strictEqual((await req('GET', '/api/packages')).json.find((x) => x.id === pk.id).views, 1);
    await req('DELETE', `/api/packages/${pk.id}/share`);
    r = await req('GET', '/api/share/' + tok, { anon: true }); assert.strictEqual(r.code, 404);
    r = await req('GET', '/p/' + tok, { anon: true }); assert.strictEqual(r.code, 404);
    console.log('OK 공유 링크: 로그인 없이 그 패키지만·알림 숨김·범위 밖 클립 404·열람 수·취소 즉시 무효');

    // 1 녹화 공백: 주행 중 5분 빈 구간
    const t0 = now - 3600;
    sql(`insert into trips(start_ts,end_ts,dist_m,max_kmh,moving_s) values(${t0},${t0 + 1200},10000,80,1100)`);
    const starts = []; for (let t = t0 - 120; t < t0 + 1300; t += 60) if (t < t0 + 300 || t > t0 + 600) starts.push(t);
    send({ t: 'recindex', F: starts, R: starts.filter((_, i) => i % 1 === 0) }); await sleep(300);
    r = await req('GET', '/api/alerts'); const gapAlerts = r.json.filter((a) => a.type === 'recgap');
    assert.strictEqual(gapAlerts.length, 2); assert(gapAlerts.some((a) => a.title.startsWith('전방 녹화 공백')));
    send({ t: 'recindex', F: starts, R: starts }); await sleep(200);
    assert.strictEqual((await req('GET', '/api/alerts')).json.filter((a) => a.type === 'recgap').length, 2);
    const tid = (await req('GET', '/api/trips?day=' + new Date((t0 + 9 * 3600) * 1000).toISOString().slice(0, 10))).json.find((x) => x.start_ts === t0).id;
    r = await req('GET', '/api/trips/report?id=' + tid);
    assert.strictEqual(r.json.gaps.length, 2); assert(r.json.gaps[0].to - r.json.gaps[0].from >= 120);
    console.log('OK 녹화 공백: 주행과 겹치는 2분 넘는 공백 알림(한 번만)·리포트에 표시');

    // 6 운전 점수: 폰 GPS 1초 간격, 급가속 1·급감속 1·과속 1
    const g0 = t0 + 100; const rows = [];
    const sp = [30, 30, 50, 60, 60, ...Array(40).fill(105), 60, 40, 40, 40];
    sp.forEach((k, i) => rows.push(`(${g0 + i},'phone',1,${37.5 + i * 0.0002},127.0,${k},90)`));
    sql(`insert into gps(ts,src,fix,lat,lon,kmh,bearing) values ${rows.join(',')}`);
    r = await req('GET', '/api/trips/report?id=' + tid);
    const S = r.json.score;
    assert(S.accel >= 1 && S.brake >= 1 && S.speeding === 1 && S.limitKmh === 100 && S.score < 100, JSON.stringify({ ...S, events: undefined }));
    console.log('OK 운전 점수(급가속·급감속·과속 기준 100km/h)', S.score + '점');

    // 4 설정 이력
    const cfg1 = { 'getadasattr.cgi': '{"adas_lane_departure":"1","adas_people_crash":"0"}', 'getwifi.cgi': '{"wifikey":"12345678","wifissid":"70mai"}', 'getAllMenu.cgi': '{"volume_level":"3"}' };
    send({ t: 'camcfg', reason: 'connect', data: cfg1 }); await sleep(150);
    send({ t: 'camcfg', reason: 'after-change', data: { ...cfg1, 'getadasattr.cgi': '{"adas_lane_departure":"0","adas_people_crash":"0"}' } }); await sleep(150);
    assert(!(await req('GET', '/api/alerts')).json.some((a) => a.type === 'camcfg'));
    send({ t: 'camcfg', reason: 'daily', data: { ...cfg1, 'getadasattr.cgi': '{"adas_lane_departure":"0","adas_people_crash":"1"}', 'getAllMenu.cgi': '{"volume_level":"5"}' } }); await sleep(200);
    r = await req('GET', '/api/alerts'); const ca = r.json.find((a) => a.type === 'camcfg'); assert(ca && ca.title.includes('2개'));
    r = await req('GET', '/api/camcfg'); assert.strictEqual(r.json.length, 3);
    r = await req('GET', '/api/camcfg?i=2'); assert(!Object.keys(r.json.flat).some((k) => /wifi/.test(k)) && r.json.flat['getadasattr.adas_lane_departure'] === '1');
    console.log('OK 설정 이력: 대시픽이 바꾼 것은 조용히, 그 밖의 변경은 알림·Wi-Fi 비밀번호 저장 안 함');

    r = await req('POST', '/api/feature', jsonb({ op: 'restore', items: [{ key: 'adas_x; rm', value: '1' }] })); assert.strictEqual(r.code, 400);
    r = await req('POST', '/api/feature', jsonb({ op: 'restore', items: [{ key: 'adas_lane_departure', value: '1' }, { key: 'volume_level', value: '3' }] })); assert.strictEqual(r.json.result, 'restore:2');
    r = await req('POST', '/api/feature', jsonb({ op: 'edog', key: 'reset', on: true })); assert.strictEqual(r.code, 400);
    r = await req('POST', '/api/feature', jsonb({ op: 'edog', key: 'edog_on', on: false })); assert.strictEqual(r.json.result, 'edog:edog_on=false');
    for (const op of ['preserve', 'record', 'cfgbackup']) { r = await req('POST', '/api/feature', jsonb({ op })); assert(r.json.ok, op); }
    console.log('OK 복원·단속 안내·지금 보존·녹화 재시작·백업 명령 전달(형식 검증)');

    ws.close();
    console.log('\n모든 테스트 통과');
    process.exit(0);
  } catch (e) { console.error('실패:', e); process.exit(1); }
})();
