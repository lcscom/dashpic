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
