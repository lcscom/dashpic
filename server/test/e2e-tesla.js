// 테슬라 연동 통합 테스트: 가짜 테슬라(토큰 1회용·도메인 등록 전 412·자는 차 408·권한 없음 403·요청 제한 429) + 실제 허브, 크롬이 있으면 화면까지
// 사용: node test/e2e-tesla.js .   (env TS_PORT, TS_DATA, SHOT=폴더)
const http = require('http'), fs = require('fs'), path = require('path'), assert = require('assert'), cp = require('child_process'), crypto = require('crypto');
const ROOT = path.resolve(process.argv[2] || '.'), PORT = +(process.env.TS_PORT || 8599), BASE = `http://127.0.0.1:${PORT}`;
const DATA = process.env.TS_DATA || fs.mkdtempSync('/tmp/dpts-');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const VIN = 'LRWYGCEK0RC000001', S = { online: true, reg: false, calls: [], refresh: null, access: null, n: 0, used: [], loc: true, limit: false, soc: 72, chg: 'Disconnected', tire: false, regBody: null, key: null };
const nowS = () => Math.floor(Date.now() / 1000);
const vdata = () => ({ vin: VIN, state: 'online', tokens: ['TOKENLEAK'], charge_state: { battery_level: S.soc, usable_battery_level: S.soc - 1, battery_range: 240.5, est_battery_range: 210, charge_limit_soc: 80, charging_state: S.chg, charger_power: 0, charge_energy_added: 21.3, minutes_to_full_charge: 0, charge_port_door_open: false, timestamp: Date.now() },
  climate_state: { inside_temp: 21.4, outside_temp: -3.5, driver_temp_setting: 22, is_climate_on: false, climate_keeper_mode: 'off', timestamp: Date.now() },
  drive_state: { shift_state: null, speed: null, power: 0, heading: 90, timestamp: Date.now() }, ...(S.loc ? { location_data: { latitude: 37.51, longitude: 127.02, gps_as_of: nowS() } } : {}),
  vehicle_state: { odometer: 12345.6, locked: true, df: 0, pf: 0, dr: 0, pr: 0, ft: 0, rt: 1, fd_window: 0, fp_window: 0, rd_window: 0, rp_window: 0, is_user_present: false, sentry_mode: true, vehicle_name: '<b>주니퍼</b>', car_version: '2026.44.3 abcdef', tpms_pressure_fl: 2.9, tpms_pressure_fr: 2.9, tpms_pressure_rl: 2.1, tpms_pressure_rr: 2.875, tpms_rcp_front_value: 2.9, tpms_rcp_rear_value: 2.9, tpms_soft_warning_rl: S.tire, software_update: { status: '', version: ' ' }, timestamp: Date.now() },
  vehicle_config: { car_type: 'modely', trim_badging: '74d' }, gui_settings: { gui_distance_units: 'km/hr' } });
const SP = PORT + 1, TLSD = fs.mkdtempSync(require('os').tmpdir() + '/dptls-'), FT = { paired: false, cfg: null, posts: 0, dels: 0, pubreg: false };
const tesla = http.createServer((q, s) => { let b = ''; q.on('data', (x) => b += x); q.on('end', () => {
  const u = new URL(q.url, 'http://x'), out = (c, o, h = {}) => { s.writeHead(c, { 'content-type': 'application/json', ...h }); s.end(JSON.stringify(o)); };
  if (u.pathname === '/token') {
    const f = new URLSearchParams(b), g = f.get('grant_type');
    if (g === 'client_credentials') return f.get('client_secret') === 'ta-secret.good' ? out(200, { access_token: 'PARTNER' }) : out(401, { error: 'invalid_client' });
    if (g === 'authorization_code') { if (f.get('client_secret') !== 'ta-secret.good') return out(401, { error: 'invalid_client' }); if (f.get('code') !== 'CODE1') return out(400, { error: 'invalid_auth_code' }); assert.strictEqual(f.get('redirect_uri'), BASE + '/api/tesla/callback'); assert(f.get('audience')); }
    if (g === 'refresh_token') { if (f.get('refresh_token') !== S.refresh) { S.used.push('BAD'); return out(401, { error: 'login_required' }); } }
    S.n++; S.refresh = 'R' + S.n; S.access = 'A' + S.n; return out(200, { access_token: S.access, refresh_token: S.refresh, expires_in: 28800 });
  }
  if (u.pathname === '/api/1/partner_accounts') { assert.strictEqual(q.headers.authorization, 'Bearer PARTNER'); S.regBody = JSON.parse(b); S.reg = true; return out(200, { response: {} }); }
  if (u.pathname === '/api/1/partner_accounts/public_key') { assert.strictEqual(q.headers.authorization, 'Bearer PARTNER'); return FT.pubreg ? out(200, { response: { public_key: FT.pubreg } }) : out(404, {}); }
  S.calls.push(q.method + ' ' + u.pathname);
  if (q.headers.authorization !== 'Bearer ' + S.access) return out(401, {});
  if (!S.reg) return out(412, { error: 'Account ab must be registered in the current region' });
  if (S.limit) return out(429, { error: 'too many' }, { 'retry-after': '600' });
  const v = '/api/1/vehicles/' + VIN;
  if (u.pathname === '/api/1/vehicles') return out(200, { response: [{ vin: VIN, display_name: '주니퍼', state: 'online' }], count: 1 });
  if (u.pathname === v) return out(200, { response: { vin: VIN, state: S.online ? 'online' : 'asleep', access_type: 'OWNER', backseat_token: 'TOKENLEAK' } });
  if (u.pathname === v + '/vehicle_data') { if (!S.online) return out(408, { error: 'vehicle unavailable' }); if (!S.loc && /location_data/.test(u.search)) return out(403, { error: 'missing scopes' }); return out(200, { response: vdata() }); }
  if (u.pathname === v + '/vehicle_data_cached') { const d = vdata(); return out(200, { response: { charge_state: { ...d.charge_state, battery_level: 70, timestamp: Date.now() + 1000 }, vehicle_state: d.vehicle_state } }); }
  if (u.pathname === v + '/drivers') return out(403, { error: 'missing scopes' });
  if (u.pathname === v + '/recent_alerts') return out(200, { response: { recent_alerts: [{ name: 'APP_w009', time: '2026-12-20', user_text: '오토파일럿 사용 불가' }] } });
  if (u.pathname === v + '/service_data') return out(200, { response: { service_status: 'in_service' } });
  if (u.pathname === '/api/1/vehicles/fleet_status') { assert.deepStrictEqual(JSON.parse(b), { vins: [VIN] }); return out(200, { response: FT.paired ? { key_paired_vins: [VIN], unpaired_vins: [] } : { key_paired_vins: [], unpaired_vins: [VIN] } }); }
  if (u.pathname === '/api/1/vehicles/fleet_telemetry_config_jws') {
    FT.posts++; const o = JSON.parse(b), [h, p, sg] = o.token.split('.'); assert.strictEqual(JSON.parse(Buffer.from(h, 'base64url')).alg, 'Tesla.SS256'); assert.strictEqual(Buffer.from(sg, 'base64url').length, 96);
    const c = JSON.parse(Buffer.from(p, 'base64url')); if (c.fields.MilesSinceReset) return out(400, { error: 'invalid field: MilesSinceReset' });
    FT.cfg = c; return out(200, { response: { updated_vehicles: 1, skipped_vehicles: {} } });
  }
  if (u.pathname === v + '/fleet_telemetry_config') { if (q.method === 'DELETE') { FT.dels++; FT.cfg = null; return out(200, { response: { updated_vehicles: 1 } }); } return out(200, { response: FT.cfg ? { synced: true, config: FT.cfg } : { synced: false, config: null } }); }
  if (u.pathname === '/api/1/dx/charging/history') return out(200, { data: [{ siteLocationName: '강남', vin: VIN, chargeStartDateTime: '2026-12-01' }], totalResults: 1 });
  return out(200, { response: {} });
}); }).listen(0);
let cookie = '';
const req = (m, p, o, ck = cookie) => new Promise((ok, no) => { const r = http.request(BASE + p, { method: m, headers: { ...(ck ? { cookie: ck } : {}), ...(o && typeof o === 'object' ? { 'content-type': 'application/json' } : o ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) } }, (s) => { const a = []; s.on('data', (x) => a.push(x)); s.on('end', () => { const t = Buffer.concat(a).toString(); let j = null; try { j = JSON.parse(t); } catch {} ok({ code: s.statusCode, h: s.headers, t, j }); }); }); r.on('error', no); if (o) r.write(typeof o === 'object' ? JSON.stringify(o) : o); r.end(); });

(async () => {
  let srv, browser;
  const done = async (c) => { try { await browser?.close(); } catch {} srv?.kill('SIGKILL'); tesla.close(); process.exit(c); };
  try {
    // 가짜 테슬라 차 인증서: 루트 → 중간 CA(이것만 서버가 믿음) → 차
    const sh = (c) => cp.execSync(c, { cwd: TLSD, stdio: 'pipe', shell: '/bin/bash' });
    sh(`for k in root ca car bad; do openssl ecparam -name prime256v1 -genkey -noout -out $k.key; done
      openssl req -x509 -new -key root.key -subj /CN=Root -days 9 -out root.crt
      openssl req -new -key ca.key -subj "/CN=Tesla Motors Product Issuing CA" -out ca.csr; openssl x509 -req -in ca.csr -CA root.crt -CAkey root.key -set_serial 2 -days 9 -extfile <(echo basicConstraints=CA:TRUE) -out ca.crt
      openssl req -new -key car.key -subj /CN=${VIN} -out car.csr; openssl x509 -req -in car.csr -CA ca.crt -CAkey ca.key -set_serial 3 -days 9 -extfile <(echo extendedKeyUsage=clientAuth) -out car.crt
      openssl req -new -key bad.key -subj /CN=OTHERVIN -out bad.csr; openssl x509 -req -in bad.csr -CA ca.crt -CAkey ca.key -set_serial 4 -days 9 -extfile <(echo extendedKeyUsage=clientAuth) -out bad.crt
      openssl req -x509 -new -key bad.key -subj /CN=${VIN} -days 9 -out self.crt; cat ca.crt root.crt > trust.crt`);
    const T = `http://127.0.0.1:${tesla.address().port}`; let out = '';
    srv = cp.spawn(process.execPath, ['--no-warnings', 'server.js', '#e2e-tesla'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PUBLIC_URL: BASE, RTSP_TUNNEL_PORT: '18954', HTTP_TUNNEL_PORT: '18480', MEDIAMTX_API: 'http://127.0.0.1:1', TESLA_AUTH: T, TESLA_TOKEN: T + '/token', TESLA_API: T, TESLA_TICK_MS: '3600000', TESLA_STREAM_PORT: String(SP), TESLA_CLIENT_CA: TLSD + '/trust.crt' } });
    srv.stdout.on('data', (d) => out += d); srv.stderr.on('data', (d) => out += d); process.on('exit', () => { if (process.exitCode) console.error(out.slice(-3000)); });
    for (let i = 0; i < 40; i++) { try { if ((await req('GET', '/healthz')).code === 200) break; } catch {} await sleep(200); }
    assert.notStrictEqual((await req('GET', '/api/world/14/13973/6350.json', null, '')).code, 200, '3D 지도 자료도 로그인 뒤에만');
    // 공개 키: 로그인 없이, 첫 설정 전에도
    let r = await req('GET', '/.well-known/appspecific/com.tesla.3p.public-key.pem'); assert.strictEqual(r.code, 200);
    assert.strictEqual(crypto.createPublicKey(r.t).asymmetricKeyDetails.namedCurve, 'prime256v1'); assert(!/PRIVATE/.test(r.t));
    const code = fs.readFileSync(path.join(DATA, 'control/setup-code.txt'), 'utf8').trim();
    r = await req('POST', '/setup', new URLSearchParams({ code, user: 'admin', pass: 'password123' }).toString()); cookie = r.h['set-cookie'][0].split(';')[0];
    assert.notStrictEqual((await req('GET', '/api/tesla', null, '')).code, 200, '로그인 없이는 못 봄');
    r = await req('GET', '/api/tesla'); assert(r.j && !r.j.configured && !r.j.linked && r.j.redirect === BASE + '/api/tesla/callback');
    r = await req('GET', '/api/tesla/login'); assert.strictEqual(r.h.location, '/#tesla-setup', '앱 키 없이 로그인 → 설정으로');
    assert.strictEqual((await req('POST', '/api/tesla/app', { clientId: 'x', clientSecret: 'y' })).code, 400);
    r = await req('POST', '/api/tesla/app', { clientId: 'client-id-123456', clientSecret: 'ta-secret.good' }); assert(r.j.ok && r.j.configured && !r.t.includes('ta-secret'));
    // 로그인: state 가 틀리면 거절, 한 번 쓴 state 는 못 씀
    r = await req('GET', '/api/tesla/login'); let au = new URL(r.h.location); assert.strictEqual(au.pathname, '/authorize'); assert(au.searchParams.get('scope').includes('vehicle_location') && !/vehicle_cmds/.test(au.searchParams.get('scope')), '차 조작 권한은 요청하지 않음');
    r = await req('GET', '/api/tesla/callback?code=CODE1&state=wrong'); assert(r.h.location.startsWith('/#tesla-fail='));
    r = await req('GET', '/api/tesla/callback?code=CODE1&state=' + au.searchParams.get('state')); assert(r.h.location.startsWith('/#tesla-fail='), '버려진 state');
    au = new URL((await req('GET', '/api/tesla/login')).h.location);
    r = await req('GET', '/api/tesla/callback?code=CODE1&state=' + au.searchParams.get('state')); assert.strictEqual(r.h.location, '/#tesla', decodeURIComponent(r.h.location));
    assert.deepStrictEqual(S.regBody, { domain: '127.0.0.1' }, '등록 안 된 계정이면 도메인 등록 뒤 이어서');
    r = await req('POST', '/api/tesla/refresh'); let s = r.j.sum; assert(r.j.ok, r.t);
    assert.deepStrictEqual([s.soc, s.rangeKm, s.odoKm, s.shift, s.tires.fl, s.open, s.locked, s.lat], [72, 387, 19868.3, 'P', 42.1, ['트렁크'], true, 37.51]);
    assert(!/TOKENLEAK|"A\d|"R\d/.test(r.t), '토큰이 화면으로 나가지 않음');
    console.log('OK 공개 키·앱 키·로그인(state)·도메인 등록·요약(단위 변환)');

    // 전체 정보: 실패한 항목은 이유와 함께, 나머지는 그대로
    r = await req('GET', '/api/tesla/all'); const ex = Object.fromEntries(r.j.extra.map((e) => [e.id, e])); assert.strictEqual(r.j.extra.length, 19);
    assert(ex.drivers.error.includes('권한') && ex.alerts.data.recent_alerts.length === 1 && ex.charging.data.totalResults === 1 && ex.fleet.data.unpaired_vins && !r.t.includes('TOKENLEAK'));
    const n0 = S.calls.length; await req('GET', '/api/tesla/all'); assert.strictEqual(S.calls.length, n0, '방금 읽은 것은 다시 부르지 않음(요금)');
    assert(S.calls.every((c) => c.startsWith('GET ') || c === 'POST /api/1/vehicles/fleet_status'), '차 명령·깨우기 없음');
    console.log('OK 모든 정보(19가지)·저장해 두고 재사용');

    // 토큰 만료 → 새로 고침 토큰은 한 번만(동시 요청에도)
    S.access = 'EXPIRED'; const [a, b] = await Promise.all([req('POST', '/api/tesla/refresh'), req('POST', '/api/tesla/refresh')]); assert(a.j.ok && b.j.ok && !S.used.length);
    // 충전 중 → 완료 알림, 타이어 경고 알림
    S.chg = 'Charging'; await sleep(1100); await req('POST', '/api/tesla/refresh'); S.chg = 'Complete'; S.soc = 80; S.tire = true; await sleep(1100); await req('POST', '/api/tesla/refresh');
    r = await req('GET', '/api/alerts?limit=50'); assert(/충전 완료 · 80%/.test(r.t) && /타이어 공기압/.test(r.t), r.t.slice(0, 500));
    // 자는 차: 깨우지 않고 마지막 보고값, 위치는 전에 읽은 값 유지
    await sleep(1100); S.online = false; r = await req('POST', '/api/tesla/refresh'); assert(r.j.ok && r.j.state === 'asleep' && r.j.src === 'cached' && r.j.sum.soc === 70 && r.j.sum.lat === 37.51, r.t.slice(0, 600));
    assert(!S.calls.some((c) => c.includes('wake_up')));
    // 위치 권한만 없으면 위치 빼고
    S.online = true; S.loc = false; await sleep(2100); r = await req('POST', '/api/tesla/refresh'); assert(r.j.ok && r.j.noLoc && r.j.sum.soc === 80, r.t.slice(0, 400));
    // ---- 스트리밍: 주소 → 키 확인 → 설정(모르는 신호는 빼고 다시) → 차가 붙어 신호를 보냄 ----
    assert.strictEqual((await req('POST', '/api/tesla/stream', { on: true, host: '1.2.3.4:8449' })).code, 400, '숫자 IP 거절');
    S.regBody = null; r = await req('POST', '/api/tesla/stream', { on: true, host: 'localhost.test:' + SP }); assert(r.j.stream.on && r.j.stream.paired === false && /키/.test(r.j.stream.note), JSON.stringify(r.j.stream)); assert(S.regBody && !FT.posts, '키가 없으면 설정을 보내지 않음');
    FT.paired = true; r = await req('POST', '/api/tesla/stream/check'); assert(r.j.stream.pushed && r.j.stream.synced && FT.posts === 2 && !FT.cfg.fields.MilesSinceReset && FT.cfg.fields.VehicleSpeed.interval_seconds === 1, JSON.stringify(r.j));
    assert(FT.cfg.hostname === 'localhost.test' && FT.cfg.port === SP && /BEGIN CERT/.test(FT.cfg.ca) && FT.cfg.exp > nowS());
    const WebSocket = require(path.join(ROOT, 'node_modules/ws')), PJ = require(path.join(ROOT, 'src/tesla-proto.json')), wire = require(path.join(ROOT, 'src/tesla-wire'));
    const car = (crt, key) => new Promise((ok) => { const w = new WebSocket(`wss://127.0.0.1:${SP}/`, { servername: 'localhost.test', ca: FT.cfg.ca, ...(crt ? { cert: fs.readFileSync(`${TLSD}/${crt}.crt`), key: fs.readFileSync(`${TLSD}/${key}.key`) } : {}) }); w.on('open', () => ok(w)); w.on('error', (e) => ok(e)); });
    for (const [c, k, why] of [[null, null, '인증서 없음'], ['self', 'bad', '스스로 만든 인증서'], ['bad', 'bad', '다른 차']]) { const w = await car(c, k); const st = await new Promise((ok) => { if (!(w instanceof WebSocket)) return ok('refused'); w.on('close', () => ok('refused')); w.on('error', () => ok('refused')); setTimeout(() => ok('open'), 800); }); assert.strictEqual(st, 'refused', why); }
    const ws = await car('car', 'car'); assert(ws instanceof WebSocket, String(ws) + JSON.stringify((await req('GET', '/api/tesla')).j.stream.refused)); let acks = 0; ws.on('message', (d) => { const a = wire.readEnvelope(d); if (a.type === 5 && a.topic === 'V') acks++; });
    // 신호 만들기(Protobuf + FlatBuffers) — 읽는 쪽은 tesla-wire-unit 에서 공식 라이브러리 결과로 따로 확인
    const vi = (n) => { const o = []; n = BigInt(n); do { let c = Number(n & 127n); n >>= 7n; o.push(n ? c | 128 : c); } while (n); return Buffer.from(o); }, ld = (no, b) => Buffer.concat([vi(no << 3 | 2), vi(b.length), b]), dbl = (no, x) => { const b = Buffer.alloc(8); b.writeDoubleLE(x); return Buffer.concat([vi(no << 3 | 1), b]); };
    const VAL = (x) => (x && x.gear ? Buffer.concat([vi(9 << 3), vi(x.gear)]) : x && x.lat ? ld(7, Buffer.concat([dbl(1, x.lat), dbl(2, x.lon)])) : typeof x === 'boolean' ? Buffer.concat([vi(6 << 3), vi(x ? 1 : 0)]) : dbl(5, x));
    const send = (ts, o) => { const pb = Buffer.concat([...Object.entries(o).map(([k, x]) => ld(1, Buffer.concat([vi(8), vi(wire.FIELD_ID.get(k)), ld(2, VAL(x))]))), ld(2, Buffer.concat([vi(8), vi(ts)]))]);
      const vec = (d) => { const b = Buffer.alloc(4 + d.length + 4 - d.length % 4); b.writeUInt32LE(d.length); d.copy(b, 4); return b; }, h = Buffer.alloc(72);
      h.writeUInt32LE(20, 0); [14, 24, 4, 8, 20, 12, 16].forEach((x, i) => h.writeUInt16LE(x, 4 + i * 2)); h.writeInt32LE(16, 20); h[40] = 4; h.writeUInt32LE(60 - 32, 32);
      [10, 12, 4, 0, 8].forEach((x, i) => h.writeUInt16LE(x, 44 + i * 2)); h.writeInt32LE(16, 60); h.writeUInt32LE(ts, 64);
      const A1 = vec(Buffer.from('t')), B1 = vec(Buffer.from('V')), P1 = vec(pb); let at = 72; h.writeUInt32LE(at - 24, 24); at += A1.length; h.writeUInt32LE(at - 28, 28); at += B1.length; h.writeUInt32LE(at - 68, 68); ws.send(Buffer.concat([h, A1, B1, P1])); };
    const t1 = nowS() - 60; S.sec = t1;
    for (let i = 0; i < 60; i++) send(t1 + i, { VehicleSpeed: 50, LongitudinalAcceleration: i === 20 ? 3.5 : i === 40 ? -3.6 : 0.2, LateralAcceleration: 0.1, PedalPosition: 40, BrakePedalPos: 0, PackVoltage: 380, PackCurrent: -100, GradeEstimatePercent: 5, Gear: { gear: 5 }, ...(i % 10 ? {} : { Location: { lat: 37.6 + i * 1e-4, lon: 127.1 }, EnergyRemaining: 50 - i * 0.01, BatteryLevel: 66.6, Odometer: 12400 + i / 60 }) });
    await sleep(700); r = await req('GET', '/api/tesla'); s = r.j.sum;
    assert(r.j.stream.connected && r.j.state === 'online' && acks === 60, acks + ' ' + JSON.stringify(r.j.stream)); assert.deepStrictEqual([s.kmh, s.shift, s.soc, s.kw, s.tires.fl], [80.5, 'D', 66.6, 38, 42.1], JSON.stringify(s));
    r = await req('GET', `/api/tesla/sec?from=${t1}&to=${t1 + 60}`); assert.strictEqual(r.j.length, 60); assert.deepStrictEqual([r.j[20].la, r.j[59].v, r.j[59].p, r.j[59].g], [3.5, 80.5, 40, 5]);
    r = await req('GET', '/api/tesla'); assert(r.j.stream.sigToday === 60 * 9 + 6 * 4 && r.j.use.usd < 0.2, JSON.stringify(r.j.stream));
    // 무료 상한에 닿으면 차에 넣은 설정까지 지우고 멈춤 → 올리면 다시
    { const { DatabaseSync } = require('node:sqlite'), d = new DatabaseSync(path.join(DATA, 'dashpic.db')); d.exec('PRAGMA busy_timeout=5000'); const u = JSON.parse(d.prepare("SELECT v FROM kv WHERE k='teslaUse'").get().v); d.prepare("UPDATE kv SET v=? WHERE k='teslaUse'").run(JSON.stringify({ ...u, sig: 1.2e6 }));
      await req('POST', '/api/tesla/stream/check'); r = await req('GET', '/api/tesla'); assert(FT.dels === 1 && !r.j.stream.pushed && /무료 상한/.test(r.j.stream.note), JSON.stringify(r.j.stream)); const nc = S.calls.length; r = await req('POST', '/api/tesla/refresh'); assert(!r.j.ok && /무료 상한/.test(r.j.error) && S.calls.length === nc, '상한이면 조회도 안 함');
      d.prepare("UPDATE kv SET v=? WHERE k='teslaUse'").run(JSON.stringify({ ...u, sig: 0, total: S.calls.length, today: S.calls.length })); d.close(); }
    r = await req('POST', '/api/tesla/stream/check'); assert(r.j.stream.pushed, JSON.stringify(r.j.stream)); ws.close(); await sleep(200); r = await req('GET', '/api/tesla'); assert(!r.j.stream.connected && r.j.state === 'asleep');
    r = await req('POST', '/api/tesla/stream', { on: false }); assert(FT.dels === 2 && !r.j.stream.on); await req('POST', '/api/tesla/stream', { on: true });
    console.log('OK 스트리밍(차 인증서만·설정 서명·1초 기록·무료 상한에서 멈춤·끄기)');
    // 429 → 쉬는 동안 부르지 않음
    S.limit = true; r = await req('POST', '/api/tesla/refresh'); assert(!r.j.ok && /막았/.test(r.j.error)); S.limit = false; const n1 = S.calls.length; r = await req('POST', '/api/tesla/refresh'); assert(!r.j.ok && S.calls.length === n1);
    assert.strictEqual(r.j.use.today, S.calls.length, '사용량 = 실제 호출 수');
    assert((await req('GET', '/api/tesla/hist?days=7')).j.length >= 3);
    console.log('OK 토큰 새로 고침·알림·자는 차·위치 권한 없음·요청 제한·사용량');

    // 항목별 이력: 바뀐 값만
    r = await req('GET', '/api/tesla/signal?k=charge_state.battery_level'); assert.deepStrictEqual(r.j.map((x) => x[1]), ['72', '80', '70', '80'], r.t);
    // 모든 항목의 변화와 txt
    r = await req('GET', '/api/tesla/metrics?days=7'); { const b = r.j.list.find((x) => x.k === 'charge_state.battery_level'); assert(b && b.v === '80%' && b.prev === '70%' && b.was === '72%' && b.diff === 8 && b.n === 3 && /주차/.test(b.use), JSON.stringify(b)); assert(r.j.derived.length >= 10 && r.j.derived.every((x) => x.how && x.from) && r.j.changed >= 1); }
    r = await req('GET', '/api/tesla/all.txt?days=7'); assert(/attachment/.test(r.h['content-disposition']) && r.t.charCodeAt(0) === 0xfeff && /72% → 80% \(\+8\)/.test(r.t) && /계산: /.test(r.t) && /battery_level\): 80%/.test(r.t) && /정비 이력/.test(r.t), r.t.slice(0, 1500)); assert(!/access_token|refresh_token|Bearer/i.test(r.t), '토큰은 들어가지 않음');
    assert.notStrictEqual((await req('GET', '/api/tesla/all.txt', null, '')).code, 200); assert.notStrictEqual((await req('GET', '/api/insight/today', null, '')).code, 200);
    // 분석: 20일치를 넣고 답을 아는 값과 비교
    const { DatabaseSync } = require('node:sqlite'), sdb = new DatabaseSync(path.join(DATA, 'dashpic.db')); sdb.exec('PRAGMA busy_timeout=5000; BEGIN; DELETE FROM tesla_hist');
    const hi = sdb.prepare('INSERT INTO tesla_hist(ts, j) VALUES (?, ?)'), ti = sdb.prepare('INSERT INTO trips(start_ts, end_ts, dist_m, max_kmh, moving_s) VALUES (?,?,?,?,?)'), gi = sdb.prepare("INSERT OR REPLACE INTO gps(ts, src, fix, lat, lon, kmh, alt) VALUES (?, 'phone', 1, 37.5, 127, ?, ?)");
    let odo = 20000, rng = 400; const t0 = nowS() - 20 * 86400, F = 500, base = (ts, o) => hi.run(ts, JSON.stringify({ ts, soc: (o.rangeKm ?? rng) / F * 100, rangeKm: rng, odoKm: odo, shift: 'P', charging: 'Disconnected', sentry: false, outC: 5, tires: { fl: 42, fr: 42, rl: 42, rr: 42 }, ...o }));
    for (let d = 0; d < 20; d++) {
      const s0 = t0 + d * 86400, cold = d % 2, sen = d % 2 === 1, tw = { outC: cold ? -5 : 15, tires: { fl: 42 - d * 0.15, fr: 42, rl: 42, rr: 42 } };
      base(s0, tw); ti.run(s0 + 60, s0 + 3660, 60000, 90, 3600); for (let i = 0; i <= 60; i++) gi.run(s0 + 60 + i * 60, 60, i <= 30 ? 20 + i * 5 : 170 - (i - 30) * 5);
      for (let i = 1; i < 60; i++) base(s0 + 60 + i * 60, { ...tw, shift: 'D', kmh: 60, kw: i % 3 ? 20 : -15, rangeKm: rng - i, odoKm: odo + i });
      odo += 60; rng -= cold ? 100 : 60; base(s0 + 3800, { ...tw, sentry: sen }); rng -= sen ? 10 : 2.5; base(s0 + 3800 + 43200, { ...tw, sentry: sen });   // 12시간 주차
      const a = rng, up = 400 - rng; for (let i = 0; i <= 6; i++) { rng = a + up * i / 6; base(s0 + 50000 + i * 600, { ...tw, charging: i < 6 ? 'Charging' : 'Complete', addedKwh: up * i / 6 * 0.15, chargeKw: 11, soc: rng / F * 100 }); }
      rng = 400;
    }
    sdb.exec('COMMIT'); sdb.close();
    r = await req('GET', '/api/tesla/analysis?days=30'); const an = r.j; assert.strictEqual(r.code, 200, r.t.slice(0, 300));
    assert.deepStrictEqual([an.totals.trips, an.totals.km, an.full, an.pack], [20, 1200, 500, 75], JSON.stringify(an.totals) + an.pack + ' ' + an.full);
    assert.deepStrictEqual(an.byTemp.map((x) => [x.name, x.eff]), [['0°C 미만', 60], ['10~20°C', 100]]); assert.strictEqual(an.eff, 75);
    assert(an.trips.every((t) => t.climb && Math.abs(t.climb.up - 150) <= 15 && t.climb.max >= 160 && t.avg === 60 && t.kwMin === -15), JSON.stringify(an.trips[0]));
    assert.deepStrictEqual([an.park.sentryOn.pctDay, an.park.sentryOff.pctDay], [4, 0.4], JSON.stringify(an.park)); assert.strictEqual(an.charges.length, 20);
    assert.strictEqual(an.slow.length, 1); assert.strictEqual(an.slow[0].k, 'fl'); assert(an.tips.some((x) => x.includes('앞 왼쪽')));
    console.log('OK 분석(전비·기온·고도·방전·충전·용량·타이어 새는 바퀴)');
    // 차 명령: 기본은 꺼짐 → 켜고 다시 로그인해야 권한이 생김, 위험한 것은 확인, 값은 무료 상한에 셈
    r = await req('POST', '/api/tesla/cmd', { cmd: 'honk' }); assert(r.code === 400 && /켜/.test(r.j.error), r.t);
    r = await req('POST', '/api/tesla/cfg', { cmd: true }); assert(r.j.cfg.cmd && !r.j.cmdReady); r = await req('POST', '/api/road/send', { lat: 37.5, lon: 127 }); assert(r.code === 400 && /다시 로그인/.test(r.j.error), r.t);
    au = new URL((await req('GET', '/api/tesla/login')).h.location); assert(/vehicle_cmds/.test(au.searchParams.get('scope'))); r = await req('GET', '/api/tesla/callback?code=CODE1&state=' + au.searchParams.get('state')); assert.strictEqual(r.h.location, '/#tesla'); await sleep(300);
    r = await req('POST', '/api/tesla/cmd', { cmd: 'unlock' }); assert(r.code === 400 && /확인/.test(r.j.error), r.t); { const u0 = (await req('GET', '/api/tesla')).j.use; r = await req('POST', '/api/road/send', { lat: 37.5, lon: 127 }); assert(r.j.ok, r.t); assert(S.calls.includes('POST /api/1/vehicles/' + VIN + '/command/navigation_gps_request')); const u1 = (await req('GET', '/api/tesla')).j; assert(u1.cmdReady && Math.abs(u1.use.cmdUsd - u0.cmdUsd - 0.001) < 1e-9, JSON.stringify(u1.use)); }
    assert.strictEqual((await req('POST', '/api/road/send', { lat: 1, lon: 1 })).code, 400); console.log('OK 차 명령(권한·확인·요금)');

    const CHROME = process.env.CHROME || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((f) => fs.existsSync(f));
    if (CHROME) {
      const { chromium } = require(path.join(ROOT, 'node_modules/playwright-core')); browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
      const c = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true }); const [k, ...v] = cookie.split('='); await c.addCookies([{ name: k, value: v.join('='), url: BASE }]);
      const page = await c.newPage(), errs = []; page.on('pageerror', (e) => errs.push(e.message));
      await page.goto(BASE + '/#tesla'); await sleep(1500);
      assert.strictEqual(await page.$eval('#tsName', (e) => e.textContent), '<b>주니퍼</b>', '이름은 글자로만');
      assert(/80%/.test(await page.$eval('#tsBody', (e) => e.textContent)));
      if (process.env.SHOT) await (await page.$('#tsCard')).screenshot({ path: process.env.SHOT + '/card.png' });
      await page.evaluate(() => document.getElementById('tsAll').click()); await sleep(900);
      assert(await page.$$eval('#tsAllBody details', (l) => l.length) >= 25);
      if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT + '/all.png' });
      assert(await page.$('#tsM .ts-ch') && await page.$$eval('#tsDv .ts-dv > div', (l) => l.length) >= 10, '달라진 값·가공 값');
      await page.fill('#tsQ', '타이어'); assert(await page.$$eval('#tsAllBody .ts-kv div', (l) => l.length) >= 4);
      await page.fill('#tsQ', ''); await page.evaluate(() => document.querySelector('[data-sig="charge_state.battery_level"]').click()); await sleep(400); assert(await page.$('.ts-sigv svg'), '항목 이력 그래프');
      await page.evaluate(() => { document.getElementById('tsClose').click(); document.getElementById('tsAnB').click(); }); await sleep(900);
      assert(await page.$$eval('#tsAnBody .ts-an', (l) => l.length) >= 7); assert(await page.$eval('#tsAnBody', (e) => e.offsetParent !== null), '전기차 화면이 열림'); assert(await page.$$eval('#evMonB .ev-m > div', (l) => l.length) >= 1, '달마다 충전');
      if (process.env.SHOT) { await page.evaluate(() => document.getElementById('toasts').replaceChildren()); await page.screenshot({ path: process.env.SHOT + '/an1.png' }); await page.evaluate(() => { scrollTo(0, 1150); }); await sleep(200); await page.screenshot({ path: process.env.SHOT + '/an2.png' }); }
      await page.evaluate(() => document.querySelector('#tsAnBody [data-a]').click()); await sleep(1500); assert(await page.$eval('#sim', (e) => e.classList.contains('on')), '주행 → 시뮬레이터');
      if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT + '/sim.png', fullPage: false });
      await page.evaluate(() => { closeSim(); tsOpenSetup(); }); await sleep(900);
      if (process.env.SHOT) await (await page.$('#secTesla')).screenshot({ path: process.env.SHOT + '/setup.png' });
      assert(await page.evaluate(() => { const b = document.getElementById('secTesla').getBoundingClientRect(); return [...document.querySelectorAll('#tsSetup *')].every((e) => e.getBoundingClientRect().right <= b.right + 1); }), '설정 칸이 오른쪽으로 잘리지 않음');
      assert(!(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)), '가로로 넘치지 않음');
      await req('POST', '/api/tesla/unlink'); await page.reload(); await sleep(1200); await page.evaluate(() => tsOpenSetup()); await sleep(700);
      if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT + '/steps.png' });
      assert(await page.$eval('#saveBar', (e) => e.hidden), '바꾼 것이 없으면 저장 막대가 없음');
      assert.deepStrictEqual(errs, []); console.log('OK 화면(카드·모든 정보·찾기·설정)');
    } else await req('POST', '/api/tesla/unlink');
    r = await req('GET', '/api/tesla'); assert(!r.j.linked && !r.j.sum && r.j.configured);
    console.log('E2E-TESLA PASS'); await done(0);
  } catch (e) { console.error('E2E-TESLA FAIL', e); process.exitCode = 1; await done(1); }
})();
