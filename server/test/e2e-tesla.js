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
  if (u.pathname === '/api/1/vehicles/fleet_status') { assert.deepStrictEqual(JSON.parse(b), { vins: [VIN] }); return out(200, { response: { key_paired_vins: [], unpaired_vins: [VIN] } }); }
  if (u.pathname === '/api/1/dx/charging/history') return out(200, { data: [{ siteLocationName: '강남', vin: VIN, chargeStartDateTime: '2026-12-01' }], totalResults: 1 });
  return out(200, { response: {} });
}); }).listen(0);
let cookie = '';
const req = (m, p, o, ck = cookie) => new Promise((ok, no) => { const r = http.request(BASE + p, { method: m, headers: { ...(ck ? { cookie: ck } : {}), ...(o && typeof o === 'object' ? { 'content-type': 'application/json' } : o ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) } }, (s) => { const a = []; s.on('data', (x) => a.push(x)); s.on('end', () => { const t = Buffer.concat(a).toString(); let j = null; try { j = JSON.parse(t); } catch {} ok({ code: s.statusCode, h: s.headers, t, j }); }); }); r.on('error', no); if (o) r.write(typeof o === 'object' ? JSON.stringify(o) : o); r.end(); });

(async () => {
  let srv, browser;
  const done = async (c) => { try { await browser?.close(); } catch {} srv?.kill('SIGKILL'); tesla.close(); process.exit(c); };
  try {
    const T = `http://127.0.0.1:${tesla.address().port}`; let out = '';
    srv = cp.spawn(process.execPath, ['--no-warnings', 'server.js', '#e2e-tesla'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, PUBLIC_URL: BASE, RTSP_TUNNEL_PORT: '18954', HTTP_TUNNEL_PORT: '18480', MEDIAMTX_API: 'http://127.0.0.1:1', TESLA_AUTH: T, TESLA_TOKEN: T + '/token', TESLA_API: T, TESLA_TICK_MS: '3600000' } });
    srv.stdout.on('data', (d) => out += d); srv.stderr.on('data', (d) => out += d); process.on('exit', () => { if (process.exitCode) console.error(out.slice(-3000)); });
    for (let i = 0; i < 40; i++) { try { if ((await req('GET', '/healthz')).code === 200) break; } catch {} await sleep(200); }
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
    // 429 → 쉬는 동안 부르지 않음
    S.limit = true; r = await req('POST', '/api/tesla/refresh'); assert(!r.j.ok && /막았/.test(r.j.error)); S.limit = false; const n1 = S.calls.length; r = await req('POST', '/api/tesla/refresh'); assert(!r.j.ok && S.calls.length === n1);
    assert.strictEqual(r.j.use.today, S.calls.length, '사용량 = 실제 호출 수');
    assert((await req('GET', '/api/tesla/hist?days=7')).j.length >= 3);
    console.log('OK 토큰 새로 고침·알림·자는 차·위치 권한 없음·요청 제한·사용량');

    // 항목별 이력: 바뀐 값만
    r = await req('GET', '/api/tesla/signal?k=charge_state.battery_level'); assert.deepStrictEqual(r.j.map((x) => x[1]), ['72', '80', '70', '80'], r.t);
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
      await page.fill('#tsQ', '타이어'); assert(await page.$$eval('#tsAllBody .ts-kv div', (l) => l.length) >= 4);
      await page.fill('#tsQ', ''); await page.evaluate(() => document.querySelector('[data-sig="charge_state.battery_level"]').click()); await sleep(400); assert(await page.$('.ts-sigv svg'), '항목 이력 그래프');
      await page.evaluate(() => { document.getElementById('tsClose').click(); document.getElementById('tsAnB').click(); }); await sleep(900);
      assert(await page.$$eval('#tsAnBody .ts-an', (l) => l.length) >= 7);
      if (process.env.SHOT) { await page.evaluate(() => document.getElementById('toasts').replaceChildren()); await page.screenshot({ path: process.env.SHOT + '/an1.png' }); await page.evaluate(() => { document.getElementById('tsAnDlg').scrollTop = 1150; }); await sleep(200); await page.screenshot({ path: process.env.SHOT + '/an2.png' }); }
      await page.evaluate(() => document.querySelector('#tsAnBody [data-a]').click()); await sleep(1500); assert(await page.$eval('#sim', (e) => e.classList.contains('on')), '주행 → 시뮬레이터');
      if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT + '/sim.png', fullPage: false });
      await page.evaluate(() => { closeSim(); tsOpenSetup(); }); await sleep(900);
      if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT + '/setup.png' });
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
