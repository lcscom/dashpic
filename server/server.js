// 대시픽 중계 서버 — https://dashpic.withpic.app
//  폰(에이전트) ─WS /agent─▶ hub ─▶ SQLite(위치·주행·클립·알림·설정), SSE(/api/stream) ─▶ 웹
//  MediaMTX ─rtsp://hub:18554─▶ (폰 터널) ─▶ 대시캠 RTSP
//  모든 운영 설정은 관리 UI(DB)에서. 호스트 에이전트(deploy/agent.sh)가 자동 업데이트·터널을 맡는다.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { parseClip, kstDay, dayRange, num, now } = require('./src/util');
const PKG = require('./package.json');

// 실행 환경(설정 아님): 포트·경로·내부 주소만. 운영 설정은 DB.
const env = {
  PORT: 8080, DATA_DIR: path.join(__dirname, 'data'), MEDIAMTX_HLS: 'http://mediamtx:8888',
  RTSP_TUNNEL_PORT: 18554, HTTP_TUNNEL_PORT: 18080, TUNNEL_BIND: '0.0.0.0',
  ...Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== '')),
};
fs.mkdirSync(env.DATA_DIR, { recursive: true });

const log = (...a) => console.log(new Date().toISOString(), ...a);
const db = require('./src/db').open(env.DATA_DIR);
const settings = require('./src/settings').create(db, env);
const cfg = () => settings.get();
const sse = new Set();
const broadcast = (o) => { const s = `data: ${JSON.stringify(o)}\n\n`; for (const r of sse) r.write(s); };
const alerts = require('./src/alerts').create({ db, broadcast, cfg, log });
const tracker = require('./src/tracker').create({ db, alerts, broadcast });
const media = require('./src/media').create({ db, env, cfg, log, broadcast });
const auth = require('./src/auth').create({ db, settings, env, log });
const control = require('./src/control').create({ env, log });
const mediamtx = require('./src/mediamtx').create({ env, log });

const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };
const syncHost = (s) => control.writeConfig({ autoUpdate: s.autoUpdate, branch: s.updateBranch, hostname: hostOf(s.publicUrl) });
syncHost(cfg());
mediamtx.apply(cfg());
settings.onChange((s, prev) => {
  syncHost(s);
  if (s.livePath !== prev.livePath || s.livePath2 !== prev.livePath2) mediamtx.apply(s);
  if (JSON.stringify(s.phone) !== JSON.stringify(prev.phone)) sendConfig();
});
control.watchResetAdmin(() => { const code = auth.resetAdmin(); log('관리자 초기화 — 새 설정 코드 발급', code); });

// ---------- 실시간 상태 ----------
const state = {
  agent: null, hello: null, phone: null, telemetry: null, lastSeen: 0,
  gps: { cam: null, phone: null }, camOnline: null, offlineTimer: null, offlineAlerted: false,
  phoneLogs: [],   // 폰이 5초마다 보내는 로그(최근 1000줄)
};
const tunnel = require('./src/tunnel').create({
  getAgent: () => state.agent, bind: env.TUNNEL_BIND, log,
  mappings: { [env.RTSP_TUNNEL_PORT]: 554, [env.HTTP_TUNNEL_PORT]: 80 },
});

function snapshot() {
  return {
    online: !!state.agent, lastSeen: state.lastSeen, hello: state.hello, phone: state.phone,
    camOnline: state.camOnline, gps: state.gps, telemetry: state.telemetry,
    car: db.kv.get('car'), tripId: tracker.currentTripId(),
    tunnel: { active: tunnel.active(), ...tunnel.stats },
  };
}

/** 폰에 동작 설정을 내려보낸다(연결 시·설정 변경 시) */
function sendConfig() {
  if (!state.agent) return;
  const s = cfg();
  state.agent.send(JSON.stringify({ t: 'config', ...s.phone, livePath: s.livePath, publicUrl: s.publicUrl }));
}

// ---------- 원격 명령 ----------
const pending = new Map();
function sendCmd(cgi, params, op = null, timeoutMs = 20000, extra = {}) {
  return new Promise((resolve) => {
    if (!state.agent) return resolve({ ok: false, error: '폰 오프라인' });
    const id = crypto.randomUUID();
    const t = setTimeout(() => { pending.delete(id); resolve({ ok: false, error: '시간 초과' }); }, timeoutMs);
    pending.set(id, (r) => { clearTimeout(t); resolve(r); });
    state.agent.send(JSON.stringify({ t: 'cmd', id, cgi: cgi || '', params: params || {}, ...(op ? { op } : {}), ...extra }));
  });
}

// ---------- 에이전트 메시지 ----------
let lastSd = null;
function onAgent(o, replay = false) {
  state.lastSeen = Date.now();
  switch (o.t) {
    case 'batch':   // 오프라인 동안 쌓인 메시지
      for (const it of o.items || []) onAgent(it, true);
      return;
    case 'hello': state.hello = { ...o, at: now() }; break;
    case 'gps': {
      const p = tracker.ingest(o, replay);
      if (!p) return;
      if (!replay) state.gps[p.src] = { ...o, src: p.src };
      if (replay) return;
      break;
    }
    case 'telemetry': {
      state.telemetry = o;
      const sd = o.data?.getsdstate?.Result?.sdstate ?? null;
      if (sd !== null && lastSd !== null && sd !== lastSd) alerts.raise({ type: 'sd', level: 'warn', title: 'SD 카드 상태 변경', detail: `${lastSd} → ${sd}` });
      lastSd = sd ?? lastSd;
      break;
    }
    case 'cam': {      // 대시캠 Wi-Fi 연결 상태(= 대시캠 전원)
      const was = state.camOnline; state.camOnline = !!o.online;
      if (was === state.camOnline || replay || (was === null && !o.online)) break;
      if (!o.online) {
        const car = tracker.markParked('cam-off');
        alerts.raise({ type: 'park', level: 'info', title: '대시캠 꺼짐 · 주차 위치 저장', lat: car?.lat, lon: car?.lon, silent: !cfg().alertCamPower });
      } else {
        tracker.markDriving();
        alerts.raise({ type: 'drive', level: 'info', title: '대시캠 연결됨', silent: !cfg().alertCamPower });
      }
      break;
    }
    case 'status': {   // 폰 상태: 배터리·충전·데이터 사용량
      state.phone = { ...o, at: now() };
      if (o.battery != null && o.battery <= cfg().batteryAlertPct && !o.charging) alerts.raise({ type: 'battery', level: 'warn', title: `폰 배터리 ${o.battery}%`, detail: '충전기 연결을 확인하세요', dedupe: 3600 });
      if (o.capReached) alerts.raise({ type: 'data', level: 'info', title: '오늘 LTE 업로드 한도 도달', detail: '이벤트 클립만 계속 올립니다', dedupe: 43200 });
      break;
    }
    case 'inventory': {   // 폰 보유 클립 전체 목록(연결 시마다) → '폰에만 있음' 표시와 폰 공간 정리 반영
      const n = media.syncInventory((o.clips || []).slice(0, 5000));
      if (n) broadcast({ t: 'clips' });
      return;
    }
    case 'clip': {
      if (o.status === 'phone_deleted') { media.setPhone(o.name, 0); break; }
      const c = media.register(o.name, { size: o.size || 0, onPhone: o.status === 'phone' ? 1 : 0 });
      if (!c || replay) break;
      if (o.status === 'phone' && c.kind !== 'NO' && c.cam === 'F') {
        const car = db.kv.get('car');
        tracker.countEvent();
        alerts.raise({
          type: c.kind === 'EV' ? 'impact' : 'parking', level: c.kind === 'EV' ? 'critical' : 'warn',
          title: c.kind === 'EV' ? '충격 이벤트 녹화' : '주차 중 이벤트 녹화',
          detail: new Date((c.ts + 9 * 3600) * 1000).toISOString().slice(11, 19) + ' (KST)',
          lat: car?.lat, lon: car?.lon, clip: c.front, key: `clip:${c.counter}`, dedupe: 86400,
        });
      }
      break;
    }
    case 'logs': {     // 폰 로그(관리 UI 실시간 표시)
      const lines = (o.lines || []).map(String).slice(-500);
      state.phoneLogs.push(...lines);
      if (state.phoneLogs.length > 1000) state.phoneLogs.splice(0, state.phoneLogs.length - 1000);
      broadcast({ t: 'phonelogs', lines });
      return;
    }
    case 'diag': {     // 폰 진단 결과 → 보관, 영상 있는 경로를 찾았으면 라이브 기본 경로에 자동 적용
      const d = { ts: o.ts || now(), source: o.source, paired: !!o.paired, livePath: o.livePath || null, items: (o.items || []).slice(0, 60) };
      db.kv.set('phoneDiag', d);
      if (d.livePath && cfg().liveAutoFromPhone && d.livePath !== cfg().livePath) {
        try { settings.update({ livePath: d.livePath }); alerts.raise({ type: 'live', level: 'info', title: '라이브 경로 자동 적용', detail: d.livePath, silent: true }); } catch {}
      }
      broadcast({ t: 'phonediag', diag: d });
      return;
    }
    case 'crash': {    // 폰 앱 오류 보고
      const c = { ts: o.ts || now(), text: String(o.text || '').slice(0, 8000) };
      const list = [c, ...(db.kv.get('phoneCrashes') || [])].slice(0, 20);
      db.kv.set('phoneCrashes', list);
      alerts.raise({ type: 'crash', level: 'warn', title: '폰 앱 오류 보고', detail: c.text.split('\n').slice(0, 2).join(' · ').slice(0, 200), dedupe: 600 });
      return;
    }
    case 'cmdres': { const f = pending.get(o.id); if (f) { pending.delete(o.id); f(o); } return; }
    default: return;
  }
  broadcast(o);
}

function agentGone() {
  clearTimeout(state.offlineTimer);
  if (!state.camOnline) return;  // 대시캠도 꺼져 있으면(주차 후 하차) 정상 상황
  state.offlineTimer = setTimeout(() => {
    if (state.agent) return;
    state.offlineAlerted = true;
    const car = db.kv.get('car');
    alerts.raise({ type: 'phone', level: 'warn', title: '폰 연결 끊김', detail: '대시캠은 켜져 있었는데 폰이 응답하지 않습니다', lat: car?.lat, lon: car?.lon, dedupe: 1800 });
  }, cfg().phoneOfflineAlertS * 1000);
}

// ---------- HTTP 도우미 ----------
const json = (res, code, o) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); };
const body = (req, max = 8 << 20) => new Promise((ok, no) => {
  const c = []; let n = 0;
  req.on('data', (d) => { n += d.length; if (n > max) { no(new Error('too large')); req.destroy(); } else c.push(d); });
  req.on('end', () => ok(Buffer.concat(c))); req.on('error', no);
});
const STATIC = { '/': 'index.html', '/index.html': 'index.html', '/login': 'login.html', '/setup': 'setup.html', '/app': 'app.html', '/manifest.webmanifest': 'manifest.webmanifest', '/icon.svg': 'icon.svg' };
// 외부 CDN 없이 서버가 직접 제공(차량 브라우저·사내망에서도 동작)
const VENDOR = {
  'leaflet.js': require.resolve('leaflet/dist/leaflet.js'),
  'leaflet.css': require.resolve('leaflet/dist/leaflet.css'),
  'hls.min.js': require.resolve('hls.js/dist/hls.min.js'),
};
const LEAFLET_IMG = path.join(path.dirname(require.resolve('leaflet/dist/leaflet.js')), 'images');
const MIME = { '.apk': 'application/vnd.android.package-archive', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.html': 'text/html; charset=utf-8', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.mp4': 'video/mp4' };

function serveFile(req, res, file, cache = 'no-cache') {
  fs.stat(file, (e, st) => {
    if (e || !st.isFile()) return json(res, 404, { error: 'not found' });
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
    const h = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': cache };
    if (m && (m[1] || m[2])) {
      const start = m[1] ? +m[1] : Math.max(0, st.size - +m[2]);
      const end = m[1] && m[2] ? Math.min(+m[2], st.size - 1) : st.size - 1;
      if (start > end) { res.writeHead(416, { 'content-range': `bytes */${st.size}` }); return res.end(); }
      res.writeHead(206, { ...h, 'content-range': `bytes ${start}-${end}/${st.size}`, 'content-length': end - start + 1 });
      return fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...h, 'content-length': st.size });
    fs.createReadStream(file).pipe(res);
  });
}

/** 대표 궤적: 카메라 측위점 + 카메라가 10초 이상 비는 구간의 폰 점. 최대 n점으로 솎는다. */
function track(from, to, n = 4000) {
  const rows = db.prepare('SELECT ts, src, lat, lon, kmh FROM gps WHERE fix = 1 AND ts >= ? AND ts < ? ORDER BY ts').all(from, to);
  const cam = rows.filter((r) => r.src === 'cam');
  const camTs = cam.map((r) => r.ts);
  const near = (ts) => { let lo = 0, hi = camTs.length - 1; while (lo <= hi) { const mid = (lo + hi) >> 1; if (Math.abs(camTs[mid] - ts) < 10) return true; if (camTs[mid] < ts) lo = mid + 1; else hi = mid - 1; } return false; };
  const pts = rows.filter((r) => r.src === 'cam' || !near(r.ts));
  const step = Math.max(1, Math.ceil(pts.length / n));
  return pts.filter((_, i) => i % step === 0 || i === pts.length - 1).map((r) => [r.ts, +r.lat.toFixed(6), +r.lon.toFixed(6), r.kmh == null ? null : +r.kmh.toFixed(1), r.src === 'cam' ? 0 : 1]);
}

function clipGroups(where, args) {
  const rows = db.prepare(`SELECT * FROM clips WHERE ${where} ORDER BY ts DESC, cam LIMIT 800`).all(...args);
  const hasGps = db.prepare('SELECT 1 FROM gps WHERE clip = ? LIMIT 1');
  const g = new Map();
  for (const r of rows) {
    const k = r.counter;
    if (!g.has(k)) g.set(k, { counter: k, kind: r.kind, ts: r.ts, day: r.day, front: null, rear: null, gps: false });
    const it = g.get(k);
    it[r.cam === 'F' ? 'front' : 'rear'] = { name: r.name, size: r.size, server: !!r.on_server, phone: !!r.on_phone, poster: !!r.poster };
    if (r.cam === 'F') it.gps = !!hasGps.get(r.name);
  }
  return [...g.values()];
}

// ---------- 라우터 ----------
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  try {
    if (p === '/healthz') return json(res, 200, { ok: true, agent: !!state.agent });

    // 업로드(폰 전용, Bearer)
    if (p === '/api/upload' || p === '/api/upload/status') {
      if (!auth.agent(req)) return json(res, 401, { error: 'unauthorized' });
      const name = u.searchParams.get('name') || '';
      const file = media.fileOf(name);
      if (!file) return json(res, 400, { error: 'bad name' });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (fs.existsSync(file)) return json(res, 200, { size: fs.statSync(file).size, done: true });
      const part = file + '.part';
      const have = fs.existsSync(part) ? fs.statSync(part).size : 0;
      if (p === '/api/upload/status') return json(res, 200, { size: have });
      if (req.method !== 'POST') return json(res, 405, {});
      const off = +u.searchParams.get('offset'), total = +u.searchParams.get('total');
      if (off !== have) return json(res, 409, { size: have });
      const b = await body(req, 16 << 20);
      fs.appendFileSync(part, b);
      const size = have + b.length;
      if (total && size >= total) {
        fs.renameSync(part, file);
        media.register(name, { size, onServer: 1 });
        media.makePoster(name);
        log('업로드 완료', name);
        broadcast({ t: 'clip', name, status: 'server', size, uploaded: true });
      }
      return json(res, 200, { size });
    }

    // 첫 실행 설정(관리자 계정 생성)
    if (p === '/setup') {
      if (!auth.needsSetup()) { res.writeHead(303, { location: '/' }); return res.end(); }
      if (req.method === 'POST') {
        const f = new URLSearchParams((await body(req, 4096)).toString());
        const r = auth.setup(req, f.get('code') || '', (f.get('user') || '').trim(), f.get('pass') || '');
        if (r.cookie) { res.writeHead(303, { 'set-cookie': r.cookie, location: '/#admin' }); return res.end(); }
        res.writeHead(303, { location: '/setup?e=' + encodeURIComponent(r.error) }); return res.end();
      }
      return serveFile(req, res, path.join(__dirname, 'public', 'setup.html'));
    }
    if (auth.needsSetup() && (p === '/' || p === '/login' || p === '/index.html')) { res.writeHead(303, { location: '/setup' }); return res.end(); }

    // 앱 배포: /app (설치 안내), /app/dashpic.apk, /api/app/latest (폰 앱 자동 업데이트 확인)
    if (p === '/app/dashpic.apk') return serveFile(req, res, path.join(env.DATA_DIR, 'app', 'dashpic.apk'), 'no-cache');
    if (p === '/api/app/latest') {
      try { return json(res, 200, { ...JSON.parse(fs.readFileSync(path.join(env.DATA_DIR, 'app', 'version.json'), 'utf8')), url: '/app/dashpic.apk' }); }
      catch { return json(res, 404, { error: '아직 받은 APK가 없습니다(업데이트 에이전트 확인)' }); }
    }

    // 로그인
    if (p === '/login' && req.method === 'POST') {
      const f = new URLSearchParams((await body(req, 4096)).toString());
      const r = auth.login(req, f.get('user') || '', f.get('pass') || '');
      if (r.cookie) { res.writeHead(303, { 'set-cookie': r.cookie, location: '/' }); return res.end(); }
      res.writeHead(303, { location: r.locked ? '/login?e=locked' : '/login?e=1' }); return res.end();
    }
    if (p === '/logout') { res.writeHead(303, { 'set-cookie': auth.logoutCookie, location: '/login' }); return res.end(); }
    if (p === '/login' || p === '/app' || p === '/manifest.webmanifest' || p === '/icon.svg') return serveFile(req, res, path.join(__dirname, 'public', STATIC[p]));
    if (p.startsWith('/vendor/')) {
      const f = p.slice(8);
      if (VENDOR[f]) return serveFile(req, res, VENDOR[f], 'public, max-age=604800');
      if (/^images\/[\w-]+\.png$/.test(f)) return serveFile(req, res, path.join(LEAFLET_IMG, path.basename(f)), 'public, max-age=604800');
      return json(res, 404, {});
    }

    // 이하 뷰어 인증
    if (!auth.viewer(req)) {
      if (p === '/' || p === '/index.html') { res.writeHead(303, { location: '/login' }); return res.end(); }
      return json(res, 401, { error: 'login required' });
    }
    if (STATIC[p]) return serveFile(req, res, path.join(__dirname, 'public', STATIC[p]));

    if (p === '/api/state') return json(res, 200, snapshot());
    if (p === '/api/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no', connection: 'keep-alive' });
      res.write('retry: 3000\n\n');
      res.write(`data: ${JSON.stringify({ t: 'state', ...snapshot() })}\n\n`);
      sse.add(res);
      const k = setInterval(() => res.write(': k\n\n'), 15000);
      req.on('close', () => { sse.delete(res); clearInterval(k); });
      return;
    }
    if (p === '/api/days') {
      const rows = db.prepare(`SELECT day, SUM(n) n, SUM(dist) dist, SUM(clips) clips FROM (
          SELECT date(start_ts + 32400, 'unixepoch') day, COUNT(*) n, SUM(dist_m) dist, 0 clips FROM trips GROUP BY day
          UNION ALL SELECT day, 0, 0, COUNT(*) FROM clips GROUP BY day)
        GROUP BY day ORDER BY day DESC LIMIT 90`).all();
      return json(res, 200, rows);
    }
    if (p === '/api/trips') {
      const [a, b] = dayRange(u.searchParams.get('day') || kstDay(now()));
      return json(res, 200, db.prepare('SELECT * FROM trips WHERE start_ts >= ? AND start_ts < ? ORDER BY start_ts DESC').all(a, b));
    }
    if (p === '/api/track') {
      let from = num(u.searchParams.get('from')), to = num(u.searchParams.get('to'));
      const tripId = num(u.searchParams.get('trip'));
      if (tripId) { const t = db.prepare('SELECT * FROM trips WHERE id=?').get(tripId); if (!t) return json(res, 404, {}); from = t.start_ts - 5; to = t.end_ts + 5; }
      if (!from || !to) [from, to] = dayRange(u.searchParams.get('day') || kstDay(now()));
      return json(res, 200, track(from, to));
    }
    if (p === '/api/clips') {
      const day = u.searchParams.get('day'), kind = u.searchParams.get('kind');
      const w = [], a = [];
      if (day) { w.push('day = ?'); a.push(day); }
      if (kind) { w.push('kind = ?'); a.push(kind); }
      return json(res, 200, clipGroups(w.join(' AND ') || '1=1', a));
    }
    if (p.startsWith('/api/clipgps/')) {
      const c = parseClip(decodeURIComponent(p.slice(13)));
      if (!c) return json(res, 400, {});
      const pts = db.prepare("SELECT ts, lat, lon, kmh FROM gps WHERE clip = ? AND fix = 1 AND src = 'cam' ORDER BY ts").all(c.front);
      if (pts.length) return json(res, 200, { clip: c.front, start: pts[0].ts, by: 'clip', points: pts.map((r) => [r.ts, r.lat, r.lon, r.kmh]) });
      // 충격·주차 클립은 GPS 로그에 이름이 안 남을 수 있음 → 녹화 시각부터 90초 구간의 대표 궤적으로 대체
      const t = track(c.ts - 2, c.ts + 90);
      return json(res, 200, { clip: c.front, start: c.ts, by: 'time', points: t.map((r) => [r[0], r[1], r[2], r[3]]) });
    }
    if (p.startsWith('/clips/')) {
      const file = media.fileOf(decodeURIComponent(path.basename(p)));
      return file ? serveFile(req, res, file, 'private, max-age=86400') : json(res, 404, {});
    }
    if (p.startsWith('/posters/')) {
      const name = decodeURIComponent(path.basename(p)).replace(/\.jpg$/, '.MP4');
      return parseClip(name) ? serveFile(req, res, media.posterOf(name), 'private, max-age=86400') : json(res, 404, {});
    }
    if (p === '/api/alerts') {
      const lim = Math.min(500, +(u.searchParams.get('limit') || 100));
      return json(res, 200, db.prepare('SELECT * FROM alerts ORDER BY id DESC LIMIT ?').all(lim));
    }
    if (p === '/api/car') return json(res, 200, db.kv.get('car') || {});
    if (p === '/api/setup-qr') {   // 폰 앱 설정용 QR: 폰 카메라로 찍으면 앱이 서버 주소·토큰을 자동 저장
      const link = u.searchParams.get('kind') === 'app' ? `${cfg().publicUrl}/app`
        : `dashpic://setup?s=${encodeURIComponent(cfg().publicUrl)}&t=${encodeURIComponent(settings.agentToken())}`;
      const svg = await require('qrcode').toString(link, { type: 'svg', margin: 2, errorCorrectionLevel: 'M', color: { dark: '#0e1116', light: '#ffffff' } });
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' });
      return res.end(svg);
    }
    if (p === '/api/geofences') {
      if (req.method === 'GET') return json(res, 200, db.prepare('SELECT * FROM geofences ORDER BY id').all());
      if (req.method === 'POST') {
        const o = JSON.parse((await body(req, 4096)).toString() || '{}');
        const lat = num(o.lat), lon = num(o.lon), r = num(o.radius_m);
        if (!o.name || lat === null || lon === null || !r || r < 30 || r > 50000) return json(res, 400, { error: '이름·좌표·반경(30m~50km)을 확인하세요' });
        const x = db.prepare('INSERT INTO geofences(name, lat, lon, radius_m, on_enter, on_exit) VALUES(?,?,?,?,?,?)')
          .run(String(o.name).slice(0, 40), lat, lon, r, o.on_enter === false ? 0 : 1, o.on_exit === false ? 0 : 1);
        return json(res, 200, { id: Number(x.lastInsertRowid) });
      }
      if (req.method === 'DELETE') { db.prepare('DELETE FROM geofences WHERE id = ?').run(num(u.searchParams.get('id'))); return json(res, 200, { ok: true }); }
      return json(res, 405, {});
    }
    if (p === '/api/stats') {
      const [a, b] = dayRange(kstDay(now()));
      const today = db.prepare('SELECT COUNT(*) n, COALESCE(SUM(dist_m),0) dist, COALESCE(MAX(max_kmh),0) vmax, COALESCE(SUM(moving_s),0) mv FROM trips WHERE start_ts >= ? AND start_ts < ?').get(a, b);
      const week = db.prepare('SELECT COALESCE(SUM(dist_m),0) dist FROM trips WHERE start_ts >= ?').get(now() - 7 * 86400);
      const clips = db.prepare("SELECT kind, COUNT(*) n, COALESCE(SUM(size),0) bytes FROM clips WHERE on_server = 1 GROUP BY kind").all();
      return json(res, 200, { today, week, clips, disk: media.diskInfo(), phone: state.phone });
    }
    // ---------- 관리 API ----------
    if (p === '/api/admin/settings') {
      if (req.method === 'GET') return json(res, 200, { settings: cfg(), user: auth.user() });
      if (req.method === 'PUT') {
        try { return json(res, 200, { settings: settings.update(JSON.parse((await body(req, 65536)).toString() || '{}')) }); }
        catch (e) { return json(res, 400, { error: e.message }); }
      }
      return json(res, 405, {});
    }
    if (p === '/api/admin/token' && req.method === 'POST') {   // 폰 토큰 재발급 → 기존 폰 연결 끊김, QR 다시 찍기
      settings.rotateAgentToken();
      if (state.agent) state.agent.close(4001, 'token rotated');
      return json(res, 200, { ok: true });
    }
    if (p === '/api/admin/password' && req.method === 'POST') {
      const o = JSON.parse((await body(req, 4096)).toString() || '{}');
      const r = auth.changePassword(req, o.old || '', o.new || '');
      if (r.error) return json(res, 400, r);
      res.writeHead(200, { 'set-cookie': r.cookie, 'content-type': 'application/json' }); return res.end('{"ok":true}');
    }
    if (p === '/api/admin/system') {
      let appInfo = null; try { appInfo = JSON.parse(fs.readFileSync(path.join(env.DATA_DIR, 'app', 'version.json'), 'utf8')); } catch {}
      return json(res, 200, {
        version: PKG.version, uptime: Math.round(process.uptime()), node: process.version,
        host: control.status(), pending: control.pending(), disk: media.diskInfo(), app: appInfo,
        phone: { online: !!state.agent, status: state.phone, hello: state.hello }, tunnel: { active: tunnel.active(), ...tunnel.stats },
      });
    }
    if (p === '/api/admin/control' && req.method === 'POST') {
      const o = JSON.parse((await body(req, 8192)).toString() || '{}');
      const args = {};
      if (o.action === 'tunnel_token') {
        if (!/^[A-Za-z0-9._=-]{40,}$/.test(String(o.token || '').trim())) return json(res, 400, { error: '터널 토큰 형식이 아닙니다' });
        args.token = String(o.token).trim();
      }
      if (o.action === 'tunnel_login' || o.action === 'tunnel_token') args.hostname = hostOf(cfg().publicUrl);
      try { return json(res, 200, { id: control.request(o.action, args) }); } catch (e) { return json(res, 400, { error: e.message }); }
    }
    if (p === '/api/admin/phone') {
      return json(res, 200, { online: !!state.agent, logs: state.phoneLogs.slice(-500), diag: db.kv.get('phoneDiag'), crashes: db.kv.get('phoneCrashes') || [] });
    }
    if (p === '/api/admin/phone/diag' && req.method === 'POST') {   // 폰에 진단 실행 요청(결과는 'diag' 메시지로 따로 도착)
      return json(res, 200, await sendCmd('', {}, 'diag', 90000));
    }
    if (p === '/api/admin/phone/crashes' && req.method === 'DELETE') { db.kv.set('phoneCrashes', []); return json(res, 200, { ok: true }); }
    if (p === '/api/admin/test-alert' && req.method === 'POST') {
      const s = cfg();
      if (!s.ntfyUrl && !s.webhookUrl) return json(res, 400, { error: 'ntfy 또는 웹훅 주소를 먼저 저장하세요' });
      return json(res, 200, { results: await alerts.test() });
    }

    if (p === '/api/clips/fetch' && req.method === 'POST') {   // 폰에만 있는 클립을 서버로 올리라고 요청
      const o = JSON.parse((await body(req, 65536)).toString() || '{}');
      const names = (Array.isArray(o.names) ? o.names : []).filter((n) => parseClip(n)).slice(0, 50);
      if (!names.length) return json(res, 400, { ok: false, error: '클립 이름 없음' });
      return json(res, 200, await sendCmd('', {}, 'upload', 15000, { names }));
    }
    if (p === '/api/cmd' && req.method === 'POST') {
      const o = JSON.parse((await body(req, 8192)).toString() || '{}');
      if (!/^[A-Za-z]+\.cgi$/.test(o.cgi || '')) return json(res, 400, { error: 'cgi 형식 오류' });
      return json(res, 200, await sendCmd(o.cgi, o.params));
    }
    if (p.startsWith('/hls/')) {
      const up = http.request(env.MEDIAMTX_HLS + p.slice(4) + u.search, { headers: req.headers.range ? { range: req.headers.range } : {} }, (r) => {
        res.writeHead(r.statusCode, { 'content-type': r.headers['content-type'] || 'application/octet-stream', 'cache-control': 'no-cache' });
        r.pipe(res);
      });
      up.on('error', () => json(res, 502, { error: '라이브 서버(mediamtx) 연결 실패' }));
      req.on('close', () => up.destroy());
      return up.end();
    }
    json(res, 404, { error: 'not found' });
  } catch (e) { log('오류', p, e.message); if (!res.headersSent) json(res, 500, { error: String(e.message || e) }); }
});

// ---------- 폰 WebSocket ----------
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 << 20 });
server.on('upgrade', (req, sock, head) => {
  if (new URL(req.url, 'http://x').pathname !== '/agent' || !auth.agent(req)) { sock.destroy(); return; }
  wss.handleUpgrade(req, sock, head, (ws) => {
    if (state.agent) state.agent.close(4000, 'replaced');
    state.agent = ws; state.lastSeen = Date.now();
    clearTimeout(state.offlineTimer);
    if (state.offlineAlerted) { state.offlineAlerted = false; alerts.raise({ type: 'phone', level: 'info', title: '폰 다시 연결됨', silent: true }); }
    log('폰 연결', req.headers['cf-connecting-ip'] || req.socket.remoteAddress);
    broadcast({ t: 'online', online: true });
    sendConfig();
    ws.on('message', (d, isBin) => {
      if (isBin) return tunnel.onFrame(d);
      let o; try { o = JSON.parse(d); } catch { return; }
      try { onAgent(o); } catch (e) { log('메시지 처리 오류', o.t, e.message); }
    });
    ws.on('close', () => {
      if (state.agent !== ws) return;
      state.agent = null;
      tunnel.closeAll();
      log('폰 연결 끊김');
      broadcast({ t: 'online', online: false });
      agentGone();
    });
    let alive = true;
    ws.on('pong', () => { alive = true; });
    const ping = setInterval(() => {
      if (ws.readyState !== 1) return clearInterval(ping);
      if (!alive) { ws.terminate(); return clearInterval(ping); }
      alive = false; ws.ping();
    }, 20000);
  });
});

setInterval(() => tracker.tick(), 30000);
setInterval(() => { try { media.retention(); } catch (e) { log('정리 오류', e.message); } }, 3600e3);
setTimeout(() => { try { media.retention(); } catch {} }, 10000);

server.listen(+env.PORT, () => {
  log(`대시픽 서버 v${PKG.version} :${env.PORT} (${cfg().publicUrl})`);
  if (auth.needsSetup()) log(`첫 실행: 웹에서 관리자 계정을 만드세요. 설정 코드 ${auth.setupCode()}`);
});
module.exports = { server, db };
