// 웹 화면 연기 테스트(실제 크롬): 모든 탭·관리 섹션을 열어 보며 자바스크립트 오류가 없는지.
//  서버 API 테스트로는 못 잡는 화면 오류(없는 요소 참조 등)를 잡는다. 크롬: CHROME 또는 /usr/bin/google-chrome
//  사용: node test/ui-smoke.js .   (env UI_PORT, UI_DATA)
const fs = require('fs'), path = require('path'), cp = require('child_process'), http = require('http'), assert = require('assert');
const ROOT = path.resolve(process.argv[2] || '.');
const { chromium } = require(path.join(ROOT, 'node_modules/playwright-core'));
const PORT = +(process.env.UI_PORT || 8499), BASE = `http://127.0.0.1:${PORT}`;
const DATA = process.env.UI_DATA || fs.mkdtempSync('/tmp/dpui-');
const CHROME = process.env.CHROME || ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((f) => fs.existsSync(f));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const post = (p, body, type) => new Promise((ok, no) => { const r = http.request(BASE + p, { method: 'POST', headers: { 'content-type': type } }, (res) => { res.resume(); ok(res); }); r.on('error', no); r.end(body); });

(async () => {
  if (!CHROME) { console.log('크롬 없음 — 건너뜀'); process.exit(0); }
  const srv = cp.spawn(process.execPath, ['--no-warnings', 'server.js', '#ui'], { cwd: ROOT, env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, RTSP_TUNNEL_PORT: '18854', HTTP_TUNNEL_PORT: '18480', MEDIAMTX_API: 'http://127.0.0.1:1', MEDIAMTX_HLS: 'http://127.0.0.1:1' }, stdio: 'ignore' });
  let browser;
  const errors = [];
  try {
    for (let i = 0; i < 40; i++) { try { await new Promise((ok, no) => http.get(BASE + '/healthz', (r) => { r.resume(); r.statusCode === 200 ? ok() : no(); }).on('error', no)); break; } catch { await sleep(250); } }
    const code = fs.readFileSync(path.join(DATA, 'control/setup-code.txt'), 'utf8').trim();
    const r = await post('/setup', new URLSearchParams({ code, user: 'admin', pass: 'password123' }).toString(), 'application/x-www-form-urlencoded');
    const cookie = r.headers['set-cookie'][0].split(';')[0].split('=');
    browser = await chromium.launch({ executablePath: CHROME, args: ['--no-sandbox'] });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.addCookies([{ name: cookie[0], value: cookie.slice(1).join('='), url: BASE }]);
    await ctx.route(/basemaps\.cartocdn\.com/, (rt) => rt.abort());   // 지도 타일(외부)은 막는다
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|net::ERR_|ERR_FAILED|status of 40[134]|status of 50[23]/.test(m.text())) errors.push('console: ' + m.text()); });
    await page.goto(BASE + '/', { waitUntil: 'load' });
    await sleep(1500);
    const tabs = await page.$$eval('nav [data-tab]', (l) => [...new Set(l.map((b) => b.dataset.tab))]).catch(() => []);
    assert(tabs.length >= 4, '탭: ' + tabs.join(','));
    for (const t of tabs) { await page.evaluate((x) => document.querySelector(`[data-tab="${x}"]`).click(), t); await sleep(600); }
    // 관리: 모든 섹션 열기
    await page.evaluate(() => document.querySelector('[data-tab="settings"]').click()); await sleep(1500);
    const n = await page.$$eval('#adminBody .as-h', (l) => { l.forEach((b) => { if (b.getAttribute('aria-expanded') !== 'true') b.click(); }); return l.length; });
    await sleep(1200);
    const forms = await page.$$eval('#adminBody .form', (l) => l.map((f) => f.children.length));
    assert(forms.every((x) => x > 0), '빈 설정 상자 없음: ' + forms.join(','));
    // 2단계 인증 시작 화면(QR)까지
    await page.evaluate(() => document.getElementById('tfStart').click()); await sleep(800);
    assert(await page.$eval('#tfQr', (e) => e.innerHTML.includes('<svg')), '2단계 인증 QR');
    // 운행기록부 요약·차량 목록이 그려짐
    assert(await page.$eval('#carList', (e) => e.textContent.includes('내 차')), '차량 목록');
    // 로그인 화면(2단계)
    const p2 = await ctx.newPage(); p2.on('pageerror', (e) => errors.push('login pageerror: ' + e.message));
    await p2.goto(BASE + '/login?step=otp&e=otp'); await sleep(300);
    assert(await p2.$eval('#f2', (e) => !e.hidden) && await p2.$eval('#err2', (e) => e.textContent.length > 0), '2단계 입력 화면');
    // 주행 시뮬레이터: 위치·상태 이력을 DB에 넣고 열어서 시각을 옮기면 지도·속도·상태가 바뀌는지
    const t0 = Math.floor(Date.now() / 1000) - 3600;
    const { DatabaseSync } = require('node:sqlite'); const sdb = new DatabaseSync(path.join(DATA, 'dashpic.db')); sdb.exec('PRAGMA busy_timeout=5000');
    const ig = sdb.prepare('INSERT INTO gps (ts, src, fix, lat, lon, kmh, acc, bearing, alt, clip, raw) VALUES (?, ?, 1, ?, ?, ?, NULL, ?, NULL, NULL, NULL)');
    for (let i = 0; i <= 120; i++) ig.run(t0 + i, 'cam', 37.5 + i * 0.0002, 127.0 + i * 0.0001, i < 60 ? 30 : 80, 25);
    const it = sdb.prepare('INSERT INTO tele (ts, k, v) VALUES (?, ?, ?)');
    it.run(t0, 'getadasattr.adas_fcw', '1'); it.run(t0, 'getdvrstate.recordstate', 'recording'); it.run(t0 + 90, 'getdvrstate.recordstate', 'stopped');
    // 전방·후방 클립(4초짜리 견본)을 t0+40에 하나씩
    const kn = (ts, cam) => `NO${new Date((ts + 9 * 3600) * 1000).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)}-000777${cam}.MP4`;
    for (const cam of ['F', 'R']) {
      const nm = kn(t0 + 40, cam), day = `${nm.slice(2, 6)}-${nm.slice(6, 8)}-${nm.slice(8, 10)}`;
      fs.mkdirSync(path.join(DATA, 'clips', day), { recursive: true });
      fs.copyFileSync(path.join(__dirname, 'sample.mp4'), path.join(DATA, 'clips', day, nm));
      sdb.prepare('INSERT INTO clips (name, counter, kind, cam, ts, day, size, on_phone, on_server) VALUES (?, 777, ?, ?, ?, ?, ?, 0, 1)').run(nm, 'NO', cam, t0 + 40, day, fs.statSync(path.join(__dirname, 'sample.mp4')).size);
    }
    // 서버 녹화 조각(전방, t0+60부터 4초)과 번호판 하나
    fs.mkdirSync(path.join(DATA, 'rec', 'cam'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, 'sample.mp4'), path.join(DATA, 'rec', 'cam', '2026-12-19_03-00-00-000000.mp4'));
    sdb.prepare('INSERT INTO recs (file, side, ts, dur, size, state) VALUES (?, ?, ?, ?, ?, 2)').run('cam/2026-12-19_03-00-00-000000.mp4', 'front', t0 + 60, 4, 1000);
    sdb.prepare('INSERT INTO plates (ts, plate, conf, n, raw, side, file, lat, lon, img) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)').run(t0 + 61, '12가3456', 0.9, 3, '12가3456', 'front', 'cam/2026-12-19_03-00-00-000000.mp4', 37.51, 127.0);
    sdb.prepare('INSERT INTO objs (ts, side, person, car, truck, bus, moto, bike, fv) VALUES (?, ?, 1, 2, 0, 0, 0, 0, 0.45)').run(t0 + 61, 'front');
    sdb.prepare('INSERT INTO pbox (ts, side, plate, x1, y1, x2, y2) VALUES (?, ?, ?, 0.4, 0.5, 0.6, 0.6)').run(t0 + 61.2, 'front', '12가3456');
    sdb.prepare("INSERT INTO fevents (start, end, peak, thumb, objects, caption, risk, scene) VALUES (?, ?, 6, ?, ?, ?, '위험', ?)").run(t0 + 100, t0 + 104, t0 + 102, JSON.stringify({ person: 0.91 }), '사람이 차 문 손잡이를 잡아당김', JSON.stringify({ contact: true }));
    // 1초 사진(영상 없는 t0+100~104)
    for (let k = 0; k < 5; k++) { const ts = t0 + 100 + k, ki = new Date((ts + 9 * 3600) * 1000).toISOString(); const dd = path.join(DATA, 'frames', ki.slice(0, 10), ki.slice(11, 13)); fs.mkdirSync(dd, { recursive: true }); fs.copyFileSync(path.join(__dirname, 'frame.jpg'), path.join(dd, ts + '.jpg')); }
    sdb.close();
    await page.evaluate((q) => openSim(q, '테스트'), { from: t0 - 5, to: t0 + 130 }); await sleep(1200);
    await page.evaluate(() => simPlay(false));
    await page.evaluate((t) => simSeek(t), t0 + 30); await sleep(200);
    assert(await page.evaluate(() => $('sMx').querySelectorAll('.mxl').length >= 5 && !!$('sMx').querySelector('[data-lane="spd2"]')), '센서 그래프(고도·경사·가감속·속도 비교·배터리)');
    await page.evaluate(() => { const c = document.querySelector('[data-mx="sat"]'); c.click(); });
    assert(await page.evaluate(() => !!$('sMx').querySelector('[data-lane="sat"],[data-empty="sat"]')), '그래프 고르기');
    const a1 = await page.evaluate(() => ({ kmh: $('sKmh').textContent, st: $('sState').textContent, nov: $('svF').classList.contains('nov') && $('svR').classList.contains('nov'), tl: $('sTl').innerHTML.length }));
    await page.evaluate((t) => simSeek(t), t0 + 100); await sleep(200);
    const a2 = await page.evaluate(() => ({ kmh: $('sKmh').textContent, st: $('sState').textContent, ll: SIM.mk.getLatLng() }));
    assert(a1.kmh === '30' && a2.kmh === '80', '속도 변화 ' + a1.kmh + '→' + a2.kmh);
    assert(a1.st.includes('recording') && a2.st.includes('stopped') && a1.st.includes('fcw'), '상태 변화: ' + a2.st.slice(0, 200));
    assert(a1.nov && a1.tl > 200 && a2.ll.lat > 37.51, '영상 없음 표시·타임라인·마커 이동');
    // 영상 구간: 전방·후방이 같은 시각으로 함께 재생
    await page.evaluate((t) => simSeek(t), t0 + 41); await page.evaluate(() => simPlay(true)); await sleep(1500);
    const vv = await page.evaluate(() => ({ f: $('sV').currentTime, r: $('sVR').currentTime, fp: !$('sV').paused, rp: !$('sVR').paused, nf: $('svF').classList.contains('nov'), nr: $('svR').classList.contains('nov'), msg: $('sMsg').textContent, t: SIM.t }));
    assert(!vv.nf && !vv.nr && vv.f > 0.5 && vv.r > 0.5 && Math.abs(vv.f - vv.r) < 0.6, '전방·후방 동시 재생: ' + JSON.stringify(vv));
    assert(vv.msg.includes('전방') && vv.msg.includes('후방'), vv.msg);
    const r1 = await page.evaluate(() => [$('svF').getBoundingClientRect(), $('svR').getBoundingClientRect()].map((x) => ({ x: x.x, y: x.y, w: x.width, h: x.height })));
    assert(r1[0].w > 200 && r1[1].w > 200 && (r1[0].x + r1[0].w <= r1[1].x + 1 || r1[0].y + r1[0].h <= r1[1].y + 1), '각자 칸(겹치지 않음): ' + JSON.stringify(r1));
    if (process.env.UI_SHOT) await page.screenshot({ path: process.env.UI_SHOT.replace('.png', '-a.png') });
    await page.click('#svR'); await sleep(300);
    const r2 = await page.evaluate(() => ({ rw: $('svR').getBoundingClientRect().width, fv: getComputedStyle($('svF')).display, rp: !$('sVR').paused }));
    assert(r2.rw > r1[1].w * 1.5 && r2.fv === 'none', '눌러서 확대: ' + JSON.stringify(r2));
    await page.click('#svR'); await sleep(200);
    assert(await page.evaluate(() => getComputedStyle($('svF')).display !== 'none' && !$('sVid').classList.contains('zoom')), '다시 누르면 원래대로');
    await page.evaluate(() => simPlay(false));
    // 서버 녹화 구간: 전방은 서버 녹화가, 후방은 없음 · 번호판·주변 차/사람 표시
    await page.evaluate((t) => simSeek(t), t0 + 61.2); await page.evaluate(() => simPlay(true)); await sleep(1200); await page.evaluate(() => simPlay(false));
    const sr = await page.evaluate(() => ({ src: $('sV').getAttribute('src'), t: $('sV').currentTime, msg: $('sMsg').textContent, st: $('sState').textContent, ev: $('sEvents').textContent, nr: $('svR').classList.contains('nov') }));
    assert(sr.src === '/rec/cam/2026-12-19_03-00-00-000000.mp4' && sr.t > 1 && sr.msg.includes('서버 녹화') && sr.nr, '서버 녹화 재생: ' + JSON.stringify(sr));
    assert(sr.st.includes('12가3456') && sr.st.includes('승용차 2') && sr.st.includes('사람 1') && sr.ev.includes('번호판 12가3456'), '번호판·주변 표시: ' + sr.st.slice(0, 200));
    assert(sr.st.includes('화면 폭 45% · 가까움'), '앞차 거리');
    await page.evaluate((t) => simSeek(t), t0 + 61.2); await sleep(300);
    const bxs = await page.evaluate(() => { const b = document.querySelector('#bxF .pbx'); const r = b && b.getBoundingClientRect(), v = $('sV').getBoundingClientRect(); return b && { txt: b.textContent, w: r.width / v.width, x: (r.left - v.left) / v.width }; });
    assert(bxs && bxs.txt === '12가3456' && bxs.w > 0.15 && bxs.w < 0.25 && bxs.x > 0.35 && bxs.x < 0.5, '번호판 상자: ' + JSON.stringify(bxs));
    await page.evaluate((t) => simSeek(t), t0 + 63.5); await sleep(200);
    assert.strictEqual(await page.$eval('#bxF', (e) => e.children.length), 0, '그 시각이 지나면 상자 사라짐');
    assert(await page.evaluate(() => $('sVR').classList.contains('flip180')), '후방 180° 기본');
    await page.click('#sFlip'); assert(await page.evaluate(() => !$('sVR').classList.contains('flip180') && $('svR').classList.contains('big') === false), '180° 끄기(확대 안 됨)');
    await page.click('#sFlip');
    // 영상 없는 시각: 1초 사진으로
    await page.evaluate((t) => simSeek(t), t0 + 102.3); await sleep(400);
    const ph = await page.evaluate(() => ({ hid: $('sImg').hidden, src: $('sImg').getAttribute('src'), w: $('sImg').naturalWidth, msg: $('sMsg').textContent }));
    assert(!ph.hid && /\/frames\/.+\/\d{10}\.jpg$/.test(ph.src) && ph.w > 100 && ph.msg.includes('1초 사진'), '1초 사진 표시: ' + JSON.stringify(ph));
    await page.evaluate((t) => simSeek(t), t0 + 61.2); await sleep(300);
    assert(await page.evaluate(() => $('sImg').hidden), '영상 있으면 영상');
    if (process.env.UI_SHOT) await page.screenshot({ path: process.env.UI_SHOT });
    await page.evaluate(() => closeSim());
    // 실시간 탭: 새로 인식한 번호판(서버가 SSE로 보냄) → 띠에 나타나고 누르면 그때 영상
    await page.evaluate(() => document.querySelector('[data-tab="live"]').click()); await sleep(300);
    await page.evaluate((t) => addLivePlates([{ id: 1, ts: t, plate: '12가3456', conf: 0.9 }], true), t0 + 61);
    assert(await page.$eval('#livePlates', (e) => !e.hidden && e.textContent.includes('12가3456')), '실시간 최근 인식 띠');
    await page.click('#livePlateRow .lpl'); await sleep(900);
    assert(await page.evaluate(() => $('sim').classList.contains('on') && $('sTitle').textContent.includes('번호판')), '띠에서 시뮬레이터로');
    await page.evaluate(() => closeSim());
    // 클립 탭: 하루 서버 녹화 타임라인 → 누르면 시뮬레이터, 보관·내보내기 버튼
    await page.evaluate(() => document.querySelector('[data-tab="clips"]').click()); await sleep(700); await page.click('.subnav[data-of=clips] [data-pane=day]');
    await page.evaluate((d) => { $('recDay').value = d; return loadRecDay(); }, new Date((t0 + 60 + 9 * 3600) * 1000).toISOString().slice(0, 10)); await sleep(300);
    if (process.env.UI_SHOT) await page.screenshot({ path: process.env.UI_SHOT.replace('.png', '-recday.png'), clip: { x: 0, y: 0, width: 1280, height: 420 } });
    assert(await page.$eval('#recDayBar', (e) => e.querySelectorAll('rect:not([y="46"])').length === 1 && e.querySelectorAll('rect[y="46"]').length === 1 && e.querySelectorAll('circle').length === 0), '하루 타임라인(녹화·1초 사진)');
    await page.evaluate((t) => { const r = $('recDayBar').getBoundingClientRect(); const t0d = Date.parse($('recDay').value + 'T00:00:00+09:00') / 1000;
      $('recDayBar').dispatchEvent(new MouseEvent('click', { clientX: r.left + ((t - t0d) / 86400) * r.width, clientY: r.top + 10, bubbles: true })); }, t0 + 61); await sleep(1200);
    const ks = await page.evaluate(() => ({ on: $('sim').classList.contains('on'), keep: !$('sKeep').hidden, exp: !$('sExport').hidden, title: $('sTitle').textContent }));
    assert(ks.on && ks.keep && ks.exp && ks.title.includes('서버 녹화'), '타임라인 → 시뮬레이터·보관·내보내기: ' + JSON.stringify(ks));
    await page.evaluate(() => document.getElementById('sKeep').click()); await sleep(500);
    assert(await page.$eval('#sKeep', (e) => e.textContent === '보관됨'), '보관');
    await page.evaluate(() => closeSim());
    await page.evaluate(() => document.querySelector('[data-tab="plates"]').click()); await sleep(500);
    await page.fill('#plQ', '12나3456'); await page.evaluate(() => { pane('plates', 'list'); if (plGroup) $('plGroup').click(); $('plFuzzy').click(); }); await sleep(800);
    assert(await page.$eval('#plList', (e) => e.textContent.includes('12가3456')), '비슷한 번호도');
    await page.evaluate(() => $('plFuzzy').click()); await page.fill('#plQ', ''); await sleep(500);
    // 기록 검색(주차 장면 설명) → 누르면 시뮬레이터
    await page.evaluate(() => document.querySelector('[data-tab="plates"]').click()); await sleep(500);
    await page.click('.subnav[data-of=plates] [data-pane=search]'); await page.fill('#srQ', '손잡이'); await sleep(900);
    assert(await page.$eval('#srRes', (e) => e.textContent.includes('주차') && e.textContent.includes('손잡이')), '기록 검색');
    await page.click('#srRes .srr'); await sleep(900);
    assert(await page.evaluate(() => $('sim').classList.contains('on') && !$('sPkg').hidden), '검색 → 시뮬레이터(증거로 보존 버튼)');
    await page.evaluate(() => closeSim()); await page.fill('#srQ', '');
    // 빠른 이동(Ctrl+K): 메뉴·날짜
    await page.keyboard.press('Control+k'); await sleep(300);
    assert(await page.$eval('#cmdk', (e) => e.classList.contains('on')), 'Ctrl+K 열림');
    await page.fill('#cmdkQ', '어제'); await sleep(300);
    assert(await page.$eval('#cmdkR', (e) => e.textContent.includes('주행 기록 보기')), '날짜 해석');
    await page.fill('#cmdkQ', '알림'); await sleep(300); await page.keyboard.press('Enter'); await sleep(500);
    assert(await page.evaluate(() => tab === 'alerts' && !$('cmdk').classList.contains('on')), 'Enter로 이동');
    await sleep(800); assert(await page.$eval('#alerts', (e) => !e.querySelector('.al') || !!e.querySelector('[data-sim]')), '알림마다 그때 영상');
    // 주행 탭: 운전 점수 그래프(30칸)
    await page.evaluate(() => document.querySelector('[data-tab="trips"]').click()); await sleep(900);
    assert(await page.$eval('#scoreChart', (e) => e.children.length === 30), '운전 점수 30일');
    // 실시간 탭: 지금 보존·녹화 멈춤
    await page.evaluate(() => document.querySelector('[data-tab="live"]').click()); await sleep(300);
    await page.click('#saveNow'); await sleep(700);
    assert(await page.evaluate(() => fetch('/api/packages').then((r) => r.json()).then((l) => (l.items || l).some((p) => (p.title || '').startsWith('지금 보존')))), '지금 보존 → 증거 패키지');
    await page.selectOption('#privSel', '30'); await sleep(800);
    assert(await page.$eval('#privTxt', (e) => !e.hidden && e.textContent.includes('멈춤')), '녹화 멈춤 표시');
    await page.selectOption('#privSel', '0'); await sleep(800);
    assert(await page.$eval('#privTxt', (e) => e.hidden), '멈춤 해제');
    // 인식 탭: 주차 중 장면 카드(사진·대상·위험·AI 설명) + 번호판 카드·검색·묶기
    await page.evaluate(() => document.querySelector('[data-tab="plates"]').click()); await sleep(800);
    await page.evaluate((d) => { $('scDay').value = d; return loadScenes(); }, new Date((t0 + 100 + 9 * 3600) * 1000).toISOString().slice(0, 10)); await sleep(500);
    const scx = await page.$eval('#scList', (e) => ({ t: e.textContent, img: e.querySelector('img')?.getAttribute('src') }));
    assert(scx.t.includes('사람 91%') && scx.t.includes('위험') && scx.t.includes('접촉') && scx.t.includes('손잡이') && /^\/frames\//.test(scx.img), '장면 카드: ' + JSON.stringify(scx));
    assert(await page.$eval('#scSum', (e) => e.textContent.includes('주차 중 움직임 1건')), '하루 요약');
    assert(await page.$eval('#scHour', (e) => e.querySelectorAll('rect').length === 24), '시간대별 움직임');
    assert(await page.$eval('#scList a[download]', (e) => /\/api\/frames\/export\?from=\d+&to=\d+/.test(e.getAttribute('href'))), '영상 받기');
    // 제외 영역 편집: 끌어서 그리기 → 저장
    await page.click('.subnav[data-of=plates] [data-pane=scene]'); await page.click('#scMask'); await sleep(800);
    if (await page.evaluate(() => $('maskDlg').classList.contains('on'))) {
      const bb = await page.$eval('#mkImg', (e) => { const r = e.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
      await page.mouse.move(bb.x + bb.w * 0.1, bb.y + bb.h * 0.1); await page.mouse.down(); await page.mouse.move(bb.x + bb.w * 0.5, bb.y + bb.h * 0.4, { steps: 5 }); await page.mouse.up();
      assert.strictEqual(await page.$$eval('#mkWrap .mkr:not(.draft)', (l) => l.length), 1, '영역 그리기: ' + JSON.stringify(bb) + ' ' + await page.evaluate(() => JSON.stringify(mkRects) + ' ' + $('mkImg').naturalWidth + ' ' + $('mkImg').src));
      await page.click('#mkSave'); await sleep(600);
      const sm = await page.evaluate(() => fetch('/api/admin/settings').then((r) => r.json()).then((j) => JSON.parse(j.settings.sceneMask)));
      assert(sm.length === 1 && Math.abs(sm[0][0] - 0.1) < 0.02 && Math.abs(sm[0][3] - 0.4) < 0.02, '저장: ' + JSON.stringify(sm));
    } else errors.push('제외 영역 창이 안 열림');
    await page.click('#scList [data-ssim]'); await sleep(900);
    assert(await page.evaluate(() => $('sim').classList.contains('on') && $('sEvents').textContent.includes('주차 중 사람')), '장면 → 시뮬레이터');
    await page.evaluate(() => closeSim());
    await page.click('.subnav[data-of=plates] [data-pane=list]');
    assert(await page.$eval('#plList', (e) => e.textContent.includes('12가3456') && e.querySelector('[data-sim]')), '번호판 카드');
    assert(await page.$eval('#plList', (e) => !!e.querySelector('[data-reread]')), '원본으로 다시 읽기 버튼');
    await page.fill('#plQ', '9999'); await sleep(700);
    assert(await page.$eval('#plList', (e) => e.textContent.includes('찾는 번호판이 없습니다')), '검색');
    await page.fill('#plQ', '3456'); await sleep(700); await page.click('#plGroup'); await sleep(600);
    assert(await page.$eval('#plList', (e) => e.textContent.includes('1번')), '차별로 묶기');
    await page.evaluate(() => $('plFreq').click()); await sleep(700);
    assert(await page.$eval('#plList', (e) => !e.textContent.includes('12가3456') || e.textContent.includes('일에 걸쳐')), '자주 본 차(하루만 본 차는 빠짐)');
    await page.evaluate(() => $('plFreq').click()); await sleep(500);
    if (process.env.UI_SHOT) await page.screenshot({ path: process.env.UI_SHOT.replace('.png', '-plates.png') });
    await page.mouse.click(5, 700); await page.keyboard.press('Escape'); assert(await page.evaluate(() => $('themeBtn').offsetParent && document.querySelector('.hmore a[href="/logout"]').offsetParent), 'PC: 테마·로그아웃 보임');
    // 폰 크기: 가로로 넘치지 않고, 라이브 영상·주행 목록이 첫 화면 가까이에 있고, 하위 화면은 하나씩만 보인다
    await page.setViewportSize({ width: 390, height: 844 }); await sleep(300);
    for (const t of tabs) {
      await page.evaluate((x) => show(x), t); await sleep(500);
      for (const p of await page.$$eval(`#tab-${t} .subnav [data-pane]`, (l) => l.map((b) => b.dataset.pane)).then((l) => (l.length ? l : [null]))) {
        if (p) await page.click(`.subnav[data-of=${t}] [data-pane=${p}]`); await sleep(150);
        const o = await page.evaluate((x) => ({ w: document.documentElement.scrollWidth - innerWidth, n: document.querySelectorAll(`.pane.on[data-in="${x}"]`).length, small: [...document.querySelectorAll('.tab.on button, .tab.on a.btn')].filter((b) => b.offsetParent && b.getBoundingClientRect().height < 30 && !b.closest('.leaflet-control')).map((b) => b.id || b.textContent.trim().slice(0, 14)) }), t);
        assert(o.w <= 0 && (!p || o.n === 1) && !o.small.length, `폰 화면 ${t}/${p}: ` + JSON.stringify(o));
      }
    }
    await page.evaluate(() => { show('live'); $('tab-live').classList.remove('parked'); }); assert(await page.$eval('#vwrap', (e) => e.getBoundingClientRect().top < 420), '라이브 영상은 첫 화면에');
    await page.evaluate(() => { show('trips'); pane('trips', 'list'); }); await sleep(300); assert(await page.$eval('#tripMap', (e) => e.getBoundingClientRect().top < 500), '경로 지도는 첫 화면에');
    await page.evaluate(() => { show('settings'); openSec('secRec'); }); await sleep(300); assert(await page.evaluate(() => $('secRec').classList.contains('open') && !$('as-net').classList.contains('open')), '관리: 고른 항목만 펼침');
    await page.fill('#asQ2', '보존 기간'); await sleep(200); assert(await page.evaluate(() => $('secRetain').offsetParent && !$('secBle').offsetParent), '설정 찾기');
    console.log(`탭 ${tabs.length}개, 관리 섹션 ${n}개 열어 봄`);
    if (errors.length) throw new Error('화면 오류:\n' + errors.join('\n'));
    console.log('UI SMOKE PASS');
    await browser.close(); srv.kill('SIGKILL'); process.exit(0);
  } catch (e) {
    console.error('UI SMOKE FAIL', e.message);
    if (browser) await browser.close().catch(() => {});
    srv.kill('SIGKILL'); process.exit(1);
  }
})();
