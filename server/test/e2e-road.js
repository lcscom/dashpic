// 주행 안내 통합 테스트: 가짜 공공데이터포털·Overpass·TMAP·OSRM·날씨·뉴스·AI + 실제 허브 + 가짜 폰(위치), 크롬이 있으면 차 화면까지
// 사용: node test/e2e-road.js .   (env RD_PORT, RD_DATA, SHOT=폴더)
const http = require('http'), fs = require('fs'), path = require('path'), assert = require('assert'), cp = require('child_process');
const ROOT = path.resolve(process.argv[2] || '.'), PORT = +(process.env.RD_PORT || 8699), BASE = `http://127.0.0.1:${PORT}`, DATA = process.env.RD_DATA || fs.mkdtempSync('/tmp/dprd-');
const WebSocket = require(path.join(ROOT, 'node_modules/ws')), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await f(); if (v) return v; await sleep(150); } return null; };
const M = 1 / 111195, at = (m) => 37.4 + m * M, S = { calls: [], ai: null, tmapDown: false, aiDown: false };
const STD = [['A', 2000, { regltSe: '01', lmttVe: '60' }], ['P', 2500, { regltSe: '04' }], ['C', 3200, { regltSe: '01+02', lmttVe: '30', prtcareaType: '02' }], ['S', 5000, { regltSe: '01', regltSctnLcSe: '01', ovrspdRegltSctnLt: '3', lmttVe: '80' }], ['E', 8000, { regltSe: '01', regltSctnLcSe: '02', lmttVe: '80' }]];
const line = []; for (let m = 0; m <= 9000; m += 100) line.push([127, at(m)]);
const fake = http.createServer((q, s) => { let b = ''; q.on('data', (x) => b += x); q.on('end', () => {
  const u = new URL(q.url, 'http://x'), p = u.pathname, out = (o, c = 200) => { s.writeHead(c, { 'content-type': 'application/json' }); s.end(typeof o === 'string' ? o : JSON.stringify(o)); }; S.calls.push(p);
  if (p === '/data') { if (u.searchParams.get('serviceKey') !== 'DATAKEY+1234/=') return out('<OpenAPI_ServiceResponse><returnReasonCode>SERVICE KEY IS NOT REGISTERED</returnReasonCode></OpenAPI_ServiceResponse>'); return out({ response: { header: { resultCode: '00' }, body: { totalCount: String(STD.length), items: +u.searchParams.get('pageNo') === 1 ? STD.map(([id, m, o]) => ({ mnlssRegltCameraManageNo: id, latitude: String(at(m)), longitude: '127.0001', itlpc: '시험로 ' + id, ...o })) : [] } } }); }
  if (p === '/over' && S.overDown) return out({}, 504);
  if (p === '/over') { const d = decodeURIComponent(b.slice(5)); if (/around/.test(d)) return out({ elements: [{ type: 'way', tags: { maxspeed: '50', name: '시험로' }, geometry: [{ lat: at(-1000), lon: 127 }, { lat: at(9500), lon: 127 }] }] });
    return out({ elements: [{ type: 'node', id: 1, lat: at(2010), lon: 127, tags: { highway: 'speed_camera', maxspeed: '60' } }, { type: 'node', id: 2, lat: at(4200), lon: 127.0002, tags: { highway: 'rest_area', name: '시험쉼터' } }, { type: 'node', id: 3, lat: at(6000), lon: 127.002, tags: { amenity: 'charging_station', brand: 'Tesla', name: '시험 슈퍼차저' } }, { type: 'node', id: 4, lat: at(4500), lon: 127.05, tags: { highway: 'speed_camera', maxspeed: '60' } }, { type: 'node', id: 5, lat: at(4500), lon: 127.06, tags: { highway: 'speed_camera' } }] }); }
  if (p === '/tmap/pois') { if (q.headers.appkey !== 'tmapkey-123456') return out({}, 403); if (u.searchParams.get('searchKeyword') === '없는곳') return s.writeHead(204).end(); return out({ searchPoiInfo: { pois: { poi: [{ name: '시험역 <b>', upperAddrName: '서울', middleAddrName: '시험구', frontLat: String(at(9000)), frontLon: '127' }] } } }); }
  if (p === '/tmap/routes') { if (S.tmapDown) return out({}, 429); return out({ features: [{ geometry: { type: 'Point', coordinates: line[0] }, properties: { totalTime: 600, turnType: 200 } }, { geometry: { type: 'LineString', coordinates: line }, properties: {} }, { geometry: { type: 'Point', coordinates: line[70] }, properties: { turnType: 13, description: '우회전 후 시험로' } }, { geometry: { type: 'Point', coordinates: line[90] }, properties: { turnType: 201, description: '도착' } }] }); }
  if (p.startsWith('/route/v1')) return out({ routes: [{ duration: 700, geometry: { coordinates: line }, legs: [{ steps: [{ maneuver: { type: 'depart', location: line[0] } }, { name: '', maneuver: { type: 'arrive', location: line[90] } }] }] }] });
  if (p === '/v1/forecast') return out({ current: { temperature_2m: -2.4, weather_code: 71, precipitation: 0.2, wind_speed_10m: 9 }, hourly: { time: ['2026-12-28T08:00', '2026-12-28T09:00', '2026-12-28T10:00'], temperature_2m: [-2, -1, 0], precipitation_probability: [70, 80, 20], weather_code: [71, 71, 3] } });
  if (p === '/v1/air-quality') return out({ current: { pm10: 40, pm2_5: 50 } });
  if (p === '/rss/search') return out('<rss><item><title><![CDATA[시험 뉴스 & 하나]]></title></item></rss>');
  if (p === '/v1/chat/completions') { if (S.aiDown) return out({}, 500); S.ai = JSON.parse(b); return out({ choices: [{ message: { content: '**눈이 오니** 조심하세요.' } }] }); }
  return out({}, 404);
}); }).listen(0);
let cookie = '';
const req = (m, p, o, ck = cookie) => new Promise((ok, no) => { const raw = Buffer.isBuffer(o), r = http.request(BASE + p, { method: m, headers: { ...(ck ? { cookie: ck } : {}), ...(raw ? { 'content-type': 'text/csv' } : o && typeof o === 'object' ? { 'content-type': 'application/json' } : o ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) } }, (s) => { const a = []; s.on('data', (x) => a.push(x)); s.on('end', () => { const t = Buffer.concat(a).toString(); let j = null; try { j = JSON.parse(t); } catch {} ok({ code: s.statusCode, h: s.headers, t, j }); }); }); r.on('error', no); r.end(raw ? o : o && typeof o === 'object' ? JSON.stringify(o) : o || undefined); });
(async () => {
  let srv, browser, out = ''; const done = async (c) => { try { await browser?.close(); } catch {} srv?.kill('SIGKILL'); fake.close(); if (c) console.error(out.slice(-3000)); process.exit(c); };
  try {
    await sleep(50); const F = `http://127.0.0.1:${fake.address().port}`;
    srv = cp.spawn(process.execPath, ['--no-warnings', 'server.js', '#e2e-road'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, AGENT_TOKEN: 'agenttok', PUBLIC_URL: BASE, RTSP_TUNNEL_PORT: '18955', HTTP_TUNNEL_PORT: '18481', MEDIAMTX_API: 'http://127.0.0.1:1', DATA_GO_BASE: F + '/data', OVERPASS: F + '/over', TMAP_BASE: F, OSRM_BASE: F, METEO_BASE: F, AIR_BASE: F, NEWS_BASE: F, FX_BASE: F, YAHOO_BASE: F, ROAD_TICK_MS: '400' } });
    srv.stdout.on('data', (d) => out += d); srv.stderr.on('data', (d) => out += d);
    await until(async () => { try { return (await req('GET', '/healthz')).code === 200; } catch { return false; } });
    const code = fs.readFileSync(path.join(DATA, 'control/setup-code.txt'), 'utf8').trim(); let r = await req('POST', '/setup', new URLSearchParams({ code, user: 'admin', pass: 'password123' }).toString()); cookie = r.h['set-cookie'][0].split(';')[0];
    assert.notStrictEqual((await req('GET', '/api/road', null, '')).code, 200);
    // ---- 자료 받기: 키가 틀리면 이유를 알려 주고, 맞으면 주정차를 빼고 저장, 같은 자리 OSM 은 하나로 ----
    const set = async (o) => { const x = await req('PUT', '/api/admin/settings', o); assert(x.code < 300, x.t.slice(0, 300)); };
    await set({ dataGoKey: 'WRONGKEY-1234' }); r = await req('POST', '/api/road/refresh', {}); assert(/인증키/.test(r.j.info.stdErr) && r.j.info.osm.n === 3, r.t);
    await set({ dataGoKey: 'DATAKEY+1234/=', tmapKey: 'tmapkey-123456', roadVoicePhone: true, priceHome: 150, priceFast: 400 }); r = await until(async () => { const x = await req('GET', '/api/road'); return x.j.info.std && !x.j.info.busy && x; }); assert(r, '키를 저장하면 누르지 않아도 받음'); r = await req('POST', '/api/road/refresh', {}); assert(!r.j.info.stdErr && !r.j.info.osmErr && r.j.info.std.n === 4 && r.j.info.total === 6, r.t);
    assert.strictEqual((await req('PUT', '/api/admin/settings', { dataGoKey: '한글키입니다한글키입니다' })).code, 400);
    S.overDown = true; r = await req('POST', '/api/road/refresh', {}); assert(/단속 —.*HTTP 504/.test(r.j.info.osmErr) && r.j.info.total === 6, '실패해도 있던 자료 유지: ' + r.t); S.overDown = false; await req('POST', '/api/road/refresh', {});
    console.log('OK 단속 자료(인증키 오류·주정차 제외·겹침 정리)');
    // ---- 폰이 위치를 보냄 ----
    const ws = new WebSocket(BASE.replace('http', 'ws') + '/agent', { headers: { authorization: 'Bearer agenttok' } }), said = []; ws.on('message', (d) => { try { const o = JSON.parse(d); if (o.t === 'say') said.push(o.text); } catch {} }); await new Promise((ok, no) => { ws.on('open', ok); ws.on('error', no); });
    ws.send(JSON.stringify({ t: 'hello', app: '0.29.0' })); let m = 0, ts = Math.floor(Date.now() / 1000) - 420; const send = () => ws.send(JSON.stringify({ t: 'gps', src: 'phone', ts, fix: true, lat: at(m), lon: 127, kmh: S.v, bearing: 0 }));
    const drive = async (to, v) => { S.v = v; while (m < to) { send(); m += v / 3.6; ts++; if (ts % 20 === 0) await sleep(15); } send(); await sleep(250); };
    await drive(1500, 72); r = (await req('GET', '/api/road')).j;
    assert(r.next.lim === 60 && Math.abs(r.next.d - 500) < 40 && r.next.over === 12 && r.next.fine === 40000 && r.limit === 60, JSON.stringify(r.next)); assert(said.some((x) => /과속 단속, 제한 60/.test(x)), '폰으로도 말함: ' + said);
    assert(r.cams.length === 2 && r.chargers.length === 1 && r.chargers[0].tesla && r.wx.temp === -2.4 && r.wx.pm === '나쁨');
    // ---- 목적지: 검색 → 안내 → 이탈 없이 진행 ----
    r = await req('GET', '/api/road/search?q=' + encodeURIComponent('시험역')); assert(r.j.list[0].addr === '서울 시험구' && r.j.list[0].d > 7000, r.t); assert.deepStrictEqual((await req('GET', '/api/road/search?q=' + encodeURIComponent('없는곳'))).j.list, []);
    r = await req('POST', '/api/road/go', r.j.list[0].name ? { name: '시험역', lat: at(9000), lon: 127 } : {}); assert(r.j.nav.src === 'TMAP' && r.j.nav.cams === 3, r.t); assert(said.some((x) => /시험역까지.*단속/.test(x)), said.join('|'));
    assert.strictEqual((await req('POST', '/api/road/go', { lat: 1, lon: 2 })).code, 400);
    await drive(3400, 50); r = (await req('GET', '/api/road')).j; assert(r.nav.step.text === '우회전 후 시험로' && Math.abs(r.nav.rem - 5600) < 60 && r.rest.name === '시험쉼터', JSON.stringify([r.nav, r.rest]));
    await drive(6500, 95); r = (await req('GET', '/api/road')).j; assert(r.section && r.section.over && Math.abs(r.section.avg - 95) < 4 && r.section.target < 80 && r.limit === 80 && r.limitSrc === '구간단속', JSON.stringify(r.section));
    r = (await req('GET', '/api/road/charge')).j; assert(Array.isArray(r.list));
    let shotRoad = null;
    // ---- 차 화면 ----
    const CH = process.env.CHROME || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((f) => fs.existsSync(f));
    if (CH && fs.existsSync(CH)) {
      browser = await require(path.join(ROOT, 'node_modules/playwright-core')).chromium.launch({ executablePath: CH, args: ['--no-sandbox'] }); const errs = [], ck = cookie.split('=');
      for (const [name, vw, vh] of [['tesla', 1180, 820], ['phone', 390, 844], ['wide', 1600, 760]]) {
        const ctx = await browser.newContext({ viewport: { width: vw, height: vh } }); await ctx.addCookies([{ name: ck[0], value: ck.slice(1).join('='), url: BASE }]); const page = await ctx.newPage();
        page.on('pageerror', (e) => errs.push(name + ' ' + e.message)); page.on('console', (x) => { if (x.type() === 'error' && !/Failed to load|ERR_/.test(x.text())) errs.push(name + ' ' + x.text()); });
        await page.goto(BASE + '/car', { waitUntil: 'load' }); await page.waitForFunction(() => document.getElementById('spd').textContent === '95', null, { timeout: 8000 });
        assert(await page.$eval('#sec', (e) => !e.hidden && /95/.test(e.textContent)), '구간단속 표시'); assert(await page.$eval('#nav', (e) => /우회전 후 시험로/.test(e.textContent))); assert(await page.$eval('#lim', (e) => e.textContent.includes('80')));
        const ov = await page.evaluate(() => [document.documentElement.scrollWidth - innerWidth, [...document.querySelectorAll('button')].filter((b) => b.offsetParent && b.getBoundingClientRect().height < 44).map((b) => b.id || b.textContent.trim()).slice(0, 5)]); assert(ov[0] <= 0 && !ov[1].length, name + ' 화면 넘침·작은 버튼: ' + ov);
        if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/car-${name}.png` });
        for (const id of ['bDest', 'bAsk', 'bCar', 'bApps', 'bCam']) { await page.click('#' + id); await sleep(350); assert(await page.$eval('#sheet', (e) => !e.hidden), id); if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/car-${name}-${id}.png` }); await page.click('#sheetX'); }
        assert.strictEqual(await page.evaluate(() => document.querySelectorAll('[data-video]').length), 0);
        await page.click('#bHud'); await sleep(200); assert(await page.$eval('body', (e) => e.classList.contains('hud'))); if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/car-${name}-hud.png` }); await page.click('body'); await ctx.close();
      }
      { const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } }); await ctx.addCookies([{ name: ck[0], value: ck.slice(1).join('='), url: BASE }]); const page = await ctx.newPage(); page.on('pageerror', (e) => errs.push('main ' + e.message)); await page.goto(BASE + '/', { waitUntil: 'load' });
        await page.waitForFunction(() => /구간단속/.test(document.getElementById('roadBody')?.textContent || ''), null, { timeout: 8000 }); if (process.env.SHOT) await (await page.$('#roadCard')).screenshot({ path: process.env.SHOT + '/road-card.png' });
        await page.evaluate(() => document.querySelector('[data-tab="settings"]').click()); await sleep(1200); await page.evaluate(() => document.querySelector('#secRoad .as-h').click()); await sleep(500); assert(await page.$eval('#roadInfo', (e) => /공공데이터 4곳/.test(e.textContent))); if (process.env.SHOT) await (await page.$('#secRoad')).screenshot({ path: process.env.SHOT + '/road-setup.png' });
        await page.goto(BASE + '/teslacam', { waitUntil: 'load' }); await sleep(300); assert(await page.$eval('#tcDir', (e) => e.webkitdirectory)); if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT + '/teslacam0.png' });
        // 주행 데이터(SEI)가 든 영상을 만들어 넣는다: 20m/s 로 달리다 2초쯤 급제동, 주행보조 해제. 앞 = 데이터만, 뒤 = 재생되는 견본
        const pbv = (no, n) => [no << 3, n], pbf = (no, x) => { const b = Buffer.alloc(4); b.writeFloatLE(x); return [no << 3 | 5, ...b]; }, nals = []; for (let i = 0; i < 180; i++) { const v = i < 72 ? 20 : Math.max(4, 20 - (i - 72) * .3), body = [...pbv(2, 1), ...pbf(4, v), ...pbf(6, 3), ...pbv(9, i >= 72 ? 1 : 0), ...pbv(10, i < 70 ? 1 : 0)], esc = []; let z = 0; for (const c of body) { if (z >= 2 && c <= 3) { esc.push(3); z = 0; } esc.push(c); z = c === 0 ? z + 1 : 0; } for (const n of [[6, 5, 16, 0x42, 0x42, 0x69, ...esc, 0x80], [0x41, 1, 2, 3]]) { const l = Buffer.alloc(4); l.writeUInt32BE(n.length); nals.push(l, Buffer.from(n)); } }
        const md = Buffer.concat(nals), hd = Buffer.alloc(8); hd.writeUInt32BE(md.length + 8); hd.write('mdat', 4); const mv = Buffer.alloc(36); mv.writeUInt32BE(36); mv.write('moov', 4); mv.writeUInt32BE(28, 8); mv.write('mvhd', 12); mv.writeUInt32BE(1000, 28); mv.writeUInt32BE(5000, 32);
        const T0 = '2026-12-28_08-00-00', file = (n, b, t) => ({ name: n, mimeType: t || 'video/mp4', buffer: b }); await page.setInputFiles('#tcFiles', [file(T0 + '-front.mp4', Buffer.concat([mv, hd, md])), file(T0 + '-back.mp4', fs.readFileSync(path.join(__dirname, 'sample.mp4'))), file('event.json', Buffer.from(JSON.stringify({ timestamp: '2026-12-28T08:00:03', reason: 'user_interaction_honk', city: 'Seoul' })), 'application/json')]);
        await page.waitForFunction(() => /급제동/.test(document.getElementById('finds').textContent), null, { timeout: 8000 }); const tx = await page.evaluate(() => [document.getElementById('finds').textContent, document.getElementById('stat').textContent]); assert(/FSD 해제/.test(tx[0]) && /72km\/h/.test(tx[1]) && /급제동1번/.test(tx[1]), JSON.stringify(tx));
        await page.click('#pp'); await sleep(900); assert(await page.$eval('#v_back', (v) => v.currentTime > .2), '재생'); assert(await page.$eval('#hud', (e) => !e.hidden)); assert(/^http.*#sim=\d{10}$/.test(await page.$eval('#dp', (a) => a.href))); if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT + '/teslacam1.png' }); await page.setViewportSize({ width: 390, height: 844 }); await sleep(300); assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)); if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT + '/teslacam2.png' }); await ctx.close(); }
      assert.deepStrictEqual(errs, []); console.log('OK 차 화면(가로·세로·넓은 화면·HUD)·웹 카드·설정·테슬라캠');
    } else console.log('크롬 없음 — 화면은 건너뜀');
    await drive(8300, 95); r = (await req('GET', '/api/road')).j; assert(!r.section && said.some((x) => /구간단속 끝/.test(x)), said.slice(-4).join('|'));
    S.tmapDown = true; r = await req('POST', '/api/road/go', { name: '집', lat: at(9000), lon: 127 }); assert.strictEqual(r.j.nav.src, 'OSRM', 'TMAP 이 안 되면 OSRM'); await drive(9000, 40); assert.strictEqual((await req('GET', '/api/road')).j.nav, null, '도착'); assert(said.some((x) => /도착했습니다/.test(x)));
    r = (await req('GET', '/api/road/search')).j; assert(r.recent && r.list.length === 1, '최근 목적지(같은 곳은 하나)');
    console.log('OK 실시간 안내(단속·과태료·구간 평균·경로·쉼터·도착·폰 음성)');
    // ---- 내 지점·숨기기·CSV ----
    r = await req('POST', '/api/road/spot', { lim: 40 }); assert.strictEqual(r.j.info.mine, 1); const id = (await req('GET', '/api/road')).j.cams.find((c) => c.type === 'mobile').id; r = await req('POST', '/api/road/hide', { id }); assert.strictEqual(r.j.info.mine, 0);
    r = await req('POST', '/api/road/import', Buffer.from('위도,경도,단속구분,제한속도\n1,2')); assert.strictEqual(r.code, 400); assert.strictEqual((await req('GET', '/api/road')).j.info.std.n, 4, '잘못된 파일이면 있던 것 유지');
    r = await req('POST', '/api/road/import', Buffer.from(`위도,경도,단속구분,제한속도,설치장소\n${at(2000)},127.0001,1,60,시험\n${at(3200)},127.0001,1,30,학교\n`)); assert(r.j.ok && r.j.n === 2, r.t);
    // ---- 지난 주행 되짚기: 저장된 위치로 통과 기록 ----
    ws.close(); const { DatabaseSync } = require('node:sqlite'), sdb = new DatabaseSync(path.join(DATA, 'dashpic.db')); sdb.exec('PRAGMA busy_timeout=5000'); const t0 = Math.floor(Date.now() / 1000) - 7200, ins = sdb.prepare("INSERT INTO gps (ts, src, fix, lat, lon, kmh, bearing) VALUES (?, 'cam', 1, ?, 127, 90, 0)");
    for (let i = 0; i < 160; i++) ins.run(t0 + i, at(i * 25)); sdb.prepare('INSERT INTO trips(start_ts, end_ts, start_lat, start_lon, end_lat, end_lon, dist_m, max_kmh) VALUES (?,?,?,127,?,127,4000,90)').run(t0, t0 + 160, at(0), at(4000));
    r = await until(async () => { const x = (await req('GET', '/api/road/passes?days=7')).j; return x.over >= 2 && x; }); assert(r && r.fine === 70000 + 100000, JSON.stringify(r && [r.n, r.over, r.fine, r.list]));
    console.log('OK 내 지점·CSV·지난 주행 단속 통과');
    // ---- 비서: AI 없이도 사실로 답하고, 있으면 AI 로, AI 가 죽으면 다시 사실로 ----
    r = await req('POST', '/api/assist', { id: 'weather' }); assert(!r.j.ai && /눈, -2도/.test(r.j.text), r.t); r = await req('POST', '/api/assist', { q: '오늘 뉴스 알려줘' }); assert(/시험 뉴스 & 하나/.test(r.j.text), r.t);
    await set({ aiBaseUrl: F + '/v1', aiModel: 'm' }); r = await req('POST', '/api/assist', { id: 'weather' }); assert(r.j.ai && r.j.text === '눈이 오니 조심하세요.' && /지금 날씨/.test(S.ai.messages.at(-1).content), r.t); S.aiDown = true; r = await req('POST', '/api/assist', { id: 'today' }); assert(!r.j.ai && /오늘 주행/.test(r.j.text));
    r = await req('POST', '/api/assist/buttons', { buttons: [{ name: '내 버튼', src: ['money'], prompt: 'x' }] }); assert.strictEqual(r.j.buttons.length, 1); assert.strictEqual((await req('POST', '/api/assist/buttons', { buttons: [{ name: 'x', src: ['nope'] }] })).code, 400); await req('POST', '/api/assist/buttons', { reset: true });
    assert.strictEqual((await req('POST', '/api/tesla/cmd', { cmd: 'lock' })).code, 400, '테슬라 연결 전에는 명령 없음'); assert.strictEqual((await req('POST', '/api/assist', {})).code, 400);
    assert(!/주행 안내 오류/.test(out)); console.log('OK 비서(자료·AI·대체)\nE2E-ROAD PASS'); await done(0);
  } catch (e) { console.error('E2E-ROAD 실패:', e.stack); await done(1); }
})();
