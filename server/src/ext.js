'use strict';
// 외부 앱 연동(내부망 전용): 다른 앱·NVR·홈 어시스턴트·VLC 가 전방·후방 라이브를 가져가게
//   주소: http://<서버 내부망 IP>:8080/ext/<공유 키>/…  (키는 관리 → 외부 앱 연동에서 만들고 바꿈)
//     streams.json            쓸 수 있는 주소 목록·상태
//     front.jpg | rear.jpg    최신 한 장 (?w=가로 픽셀)
//     front.mjpg | rear.mjpg  MJPEG (?fps=1~15 &w=) — <img src> 로 바로
//     hls/front/index.m3u8    저지연 HLS (mediamtx 중계 — 상대 주소라 키가 경로에 남아 조각도 그대로 인증)
//     state.json              연결·GPS·속도 등 최신 상태
//   RTSP(가장 가벼움·지연 최소): rtsp://dashpic:<키>@<서버 IP>:8554/cam (전방) · /cam2 (후방) — mediamtx 가 /internal/mtx-auth 로 물어봄
//
// 알고리즘
//   · 같은 카메라·같은 크기·같은 fps 를 보는 사람이 여럿이어도 ffmpeg 는 하나(공유 변환기) → 장을 나눠 줌
//   · 느린 받는 쪽은 그 장을 건너뜀(소켓에 1MB 넘게 밀리면) — 다른 사람·서버를 느리게 하지 않음
//   · 아무도 안 보면 15초 뒤 변환기 끔 · 끊기면 1·2·4…30초 뒤 다시 · 동시에 변환기 4개·받는 쪽 설정값까지
//   · 사진(jpg): 변환기가 돌고 있으면 그 최신 장(2초 이내), 아니면 1초 사진 쌓기의 최신 장(전방, 3초 이내), 아니면 1fps 변환기를 잠깐 켜 첫 장(6초까지)
//   · 내부망 전용: Cloudflare 를 거친 요청(cf-ray·cf-connecting-ip)은 거절, 보낸 쪽 IP 가 허용 대역이어야
const net = require('net');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const CAMS = { front: 'cam', rear: 'cam2' };
const SOI = Buffer.from([0xff, 0xd8]), EOI = Buffer.from([0xff, 0xd9]);

/** 'a.b.c.d/n, …' → BlockList (IPv4·IPv6) */
function blockList(spec) {
  const bl = new net.BlockList();
  for (const raw of String(spec || '').split(/[\s,]+/).filter(Boolean)) {
    const [ip, b] = raw.split('/'); const k = net.isIP(ip); if (!k) continue;
    const bits = b == null ? (k === 4 ? 32 : 128) : +b;
    try { bl.addSubnet(ip, bits, k === 4 ? 'ipv4' : 'ipv6'); } catch {}
  }
  return bl;
}
const plainIp = (ip) => String(ip || '').replace(/^::ffff:/, '');
const inList = (bl, ip) => { ip = plainIp(ip); const k = net.isIP(ip); return !!k && bl.check(ip, k === 4 ? 'ipv4' : 'ipv6'); };
/** 이 컨테이너가 붙은 도커 망들 (mediamtx·vision 이 여기서 옴) */
function ownNets() {
  const bl = new net.BlockList(); let n = 0;
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) {
    if (a.internal || !a.cidr) continue;
    const [ip, b] = a.cidr.split('/');
    try { bl.addSubnet(ip, +b, a.family === 'IPv6' || a.family === 6 ? 'ipv6' : 'ipv4'); n++; } catch {}
  }
  return { bl, n };
}
const safeEq = (a, b) => { a = Buffer.from(String(a || '')); b = Buffer.from(String(b || '')); return a.length === b.length && a.length >= 16 && crypto.timingSafeEqual(a, b); };

/** 이어 오는 바이트에서 JPEG 한 장씩 꺼냄 (ffmpeg image2pipe mjpeg) */
function jpegSplitter(onFrame, max = 8 << 20) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      const s = buf.indexOf(SOI); if (s < 0) { buf = Buffer.alloc(0); return; }
      const e = buf.indexOf(EOI, s + 2); if (e < 0) { if (s > 0) buf = buf.subarray(s); if (buf.length > max) buf = Buffer.alloc(0); return; }
      onFrame(Buffer.from(buf.subarray(s, e + 2)));
      buf = buf.subarray(e + 2);
    }
  };
}

const { hlsQuery } = require('./routes/live');

function create({ cfg, env, log, frames, snapshot, rtspBase = 'rtsp://mediamtx:8554', spawnFn = spawn, now = () => Date.now() }) {
  const tx = new Map(); // key → 변환기
  const stats = { mjpegClients: 0, snaps: 0, denied: 0, frames: 0 };
  let nets = ownNets(), netsAt = now();

  // ---------- 공유 변환기 ----------
  function transcoder(side, fps, w) {
    const key = `${side}|${fps}|${w}`;
    let t = tx.get(key);
    if (t) return t;
    if (tx.size >= 4) { // 오래 안 본 것부터 정리
      const idle = [...tx.values()].filter((x) => !x.clients.size).sort((a, b) => a.usedAt - b.usedAt)[0];
      if (!idle) return null;
      idle.stop();
    }
    t = { key, side, fps, w, clients: new Set(), last: null, lastAt: 0, waiters: [], proc: null, backoff: 1000, usedAt: now(), idleT: null, restartT: null, stopped: false, err: '' };
    const args = () => ['-hide_banner', '-loglevel', 'error', '-rtsp_transport', 'tcp', '-timeout', '8000000', '-i', `${rtspBase}/${CAMS[side]}`, '-an',
      '-vf', `fps=${fps},scale='min(${w},iw)':-2`, '-q:v', '5', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'];
    const start = () => {
      if (t.stopped) return;
      const pr = spawnFn('ffmpeg', args(), { stdio: ['ignore', 'pipe', 'pipe'] });
      t.proc = pr;
      const split = jpegSplitter((f) => {
        t.last = f; t.lastAt = now(); t.backoff = 1000; t.err = ''; stats.frames++;
        for (const wt of t.waiters.splice(0)) wt(f);
        for (const c of t.clients) c(f);
      });
      pr.stdout.on('data', split);
      let errTxt = ''; pr.stderr.on('data', (d) => { errTxt = (errTxt + d).slice(-400); });
      pr.on('error', (e) => { t.err = String(e.message || e); });
      pr.on('close', () => {
        if (t.proc !== pr) return;
        t.proc = null;
        if (t.stopped) return;
        t.err = errTxt.trim().split('\n').pop() || t.err || '끊김';
        t.restartT = setTimeout(start, t.backoff); t.backoff = Math.min(30000, t.backoff * 2); // 카메라·폰이 없으면 천천히 다시
      });
    };
    t.stop = () => { t.stopped = true; clearTimeout(t.idleT); clearTimeout(t.restartT); try { t.proc?.kill('SIGKILL'); } catch {} tx.delete(key); for (const wt of t.waiters.splice(0)) wt(null); };
    t.touch = () => { t.usedAt = now(); clearTimeout(t.idleT); t.idleT = setTimeout(() => { if (!t.clients.size) t.stop(); }, 15000); t.idleT.unref?.(); };
    tx.set(key, t); start(); t.touch();
    return t;
  }

  // ---------- 인증 ----------
  function gate(req, keyInPath) {
    const s = cfg();
    if (!s.extApi) return { code: 404, error: '외부 앱 연동이 꺼져 있어요 (관리 → 외부 앱 연동)' };
    if (req.headers['cf-ray'] || req.headers['cf-connecting-ip']) { stats.denied++; return { code: 403, error: '내부망 전용입니다 (공개 주소로는 쓸 수 없어요)' }; }
    const ip = plainIp(req.socket.remoteAddress);
    if (!inList(blockList(s.extCidrs), ip)) { stats.denied++; return { code: 403, error: `허용 대역이 아닌 주소: ${ip}` }; }
    const given = keyInPath || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '') || '';
    if (!safeEq(given, s.extKey)) { stats.denied++; return { code: 401, error: '키가 맞지 않아요' }; }
    return null;
  }
  const internalIp = (ip) => { if (now() - netsAt > 60000) { nets = ownNets(); netsAt = now(); } return inList(nets.bl, ip) || ['127.0.0.1', '::1'].includes(plainIp(ip)); };

  /** mediamtx 의 인증 질문 (authMethod: http) — 200 이면 허용 */
  function mtxAuth(o) {
    const action = String(o.action || ''), ip = plainIp(o.ip), pathN = String(o.path || '');
    if (['api', 'metrics', 'pprof'].includes(action)) return internalIp(ip); // (보통 mediamtx 에서 제외됨)
    if (internalIp(ip)) return true; // 허브·인식기 등 서버 안의 컨테이너
    const s = cfg();
    if (!s.extApi || !s.extRtsp) return false;
    if (action !== 'read') return false; // 밖에서는 라이브 읽기만 (녹화 재생·올리기 없음)
    if (!['cam', 'cam2'].includes(pathN)) return false;
    if (!inList(blockList(s.extCidrs), ip)) return false;
    return safeEq(o.password, s.extKey) || safeEq(o.token, s.extKey) || safeEq(new URLSearchParams(String(o.query || '')).get('key'), s.extKey);
  }

  // ---------- 응답 ----------
  const urls = (base, key) => {
    const host = base;
    const out = {};
    for (const side of Object.keys(CAMS)) out[side] = {
      jpeg: `${host}/ext/${key}/${side}.jpg`, mjpeg: `${host}/ext/${key}/${side}.mjpg`, hls: `${host}/ext/${key}/hls/${side}/index.m3u8`,
      rtsp: cfg().extRtsp ? `rtsp://dashpic:${key}@${host.replace(/^https?:\/\//, '').replace(/:\d+$/, '')}:8554/${CAMS[side]}` : null,
    };
    return out;
  };
  function writeJpeg(res, f) { res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': f.length, 'cache-control': 'no-store' }); res.end(f); }
  async function snap(side, w) {
    stats.snaps++;
    const fresh = [...tx.values()].find((t) => t.side === side && t.last && now() - t.lastAt < 2000 && (!w || t.w <= w + 1));
    if (fresh) return fresh.last;
    if (side === 'front' && !w && frames?.latest) { const f = frames.latest(3000); if (f) return f; } // 1초 사진 쌓기의 원본 크기 최신 장
    const t = transcoder(side, 1, w || cfg().extMaxWidth);
    if (!t) return null;
    t.touch();
    if (t.last && now() - t.lastAt < 2000) return t.last;
    return await new Promise((r) => { const tm = setTimeout(() => r(null), 6000); t.waiters.push((f) => { clearTimeout(tm); r(f); }); });
  }
  function mjpeg(req, res, side, fps, w) {
    const s = cfg();
    if (stats.mjpegClients >= s.extMaxClients) return { code: 429, error: `동시 시청은 ${s.extMaxClients}개까지` };
    const t = transcoder(side, fps, w);
    if (!t) return { code: 503, error: '변환기가 모두 사용 중이에요' };
    const B = 'dashpicframe';
    res.writeHead(200, { 'content-type': `multipart/x-mixed-replace; boundary=${B}`, 'cache-control': 'no-store', connection: 'close', 'x-accel-buffering': 'no' });
    stats.mjpegClients++;
    const send = (f) => {
      if (res.writableLength > 1 << 20) return; // 느린 받는 쪽: 이 장은 건너뜀
      res.write(`--${B}\r\nContent-Type: image/jpeg\r\nContent-Length: ${f.length}\r\n\r\n`); res.write(f); res.write('\r\n');
    };
    if (t.last && now() - t.lastAt < 3000) send(t.last);
    t.clients.add(send);
    const bye = () => { if (!t.clients.delete(send)) return; stats.mjpegClients--; t.touch(); };
    res.on('close', bye); req.on('close', bye);
    return null;
  }

  /** /ext/… 처리 (처리했으면 true) */
  async function handle(req, res, p, u, { json, http, pipeline }) {
    const m = /^\/ext\/([A-Za-z0-9_-]{16,80})(\/.*)?$/.exec(p);
    if (!m && p !== '/ext' && !p.startsWith('/ext/')) return false;
    if (req.method !== 'GET' && req.method !== 'HEAD') { json(res, 405, {}); return true; }
    const g = gate(req, m ? m[1] : '');
    if (g) { json(res, g.code, { error: g.error }); return true; }
    const key = m[1], rest = m[2] || '/';
    const s = cfg();
    const base = `http://${String(req.headers.host || 'localhost').replace(/[^\w.:[\]-]/g, '')}`;
    if (rest === '/' || rest === '/streams.json') {
      const st = snapshot?.() || {};
      json(res, 200, { ok: true, online: !!st.online, camOnline: !!st.camOnline, note: 'A810 은 라이브를 한 번에 한 화면만 내보내요 — 전방·후방을 동시에 보면 한쪽이 끊길 수 있어요', streams: urls(base, key),
        state: `${base}/ext/${key}/state.json`, transcoders: [...tx.values()].map((t) => ({ side: t.side, fps: t.fps, w: t.w, clients: t.clients.size, live: !!t.last && now() - t.lastAt < 3000, err: t.err || undefined })) });
      return true;
    }
    if (rest === '/state.json') {
      const st = snapshot?.() || {};
      json(res, 200, { online: !!st.online, camOnline: !!st.camOnline, gps: st.gps || null, telemetry: st.telemetry || null, tripId: st.tripId || null, at: Math.floor(now() / 1000) });
      return true;
    }
    const w = Math.max(160, Math.min(s.extMaxWidth, Math.round(+u.searchParams.get('w') || s.extMaxWidth)));
    let mm;
    if ((mm = /^\/(front|rear)\.jpe?g$/.exec(rest))) {
      const f = await snap(mm[1], u.searchParams.get('w') ? w : 0);
      if (!f) { json(res, 503, { error: '지금 영상이 없어요 (폰·대시캠 연결 확인)' }); return true; }
      writeJpeg(res, f); return true;
    }
    if ((mm = /^\/(front|rear)\.mjpe?g$/.exec(rest))) {
      const fps = Math.max(1, Math.min(15, Math.round(+u.searchParams.get('fps') || s.extMjpegFps)));
      const e = mjpeg(req, res, mm[1], fps, w);
      if (e) json(res, e.code, { error: e.error });
      return true;
    }
    if ((mm = /^\/hls\/(front|rear)\/([\w.-]{1,80})$/.exec(rest))) { // LL-HLS 중계 (조각 이름은 상대 주소 → 키가 든 이 경로 아래로 옴)
      const up = http.request(`${env.MEDIAMTX_HLS || 'http://mediamtx:8888'}/${CAMS[mm[1]]}/${mm[2]}${hlsQuery(mm[2], u.search)}`, { method: req.method, timeout: 25000 }, (r) => {
        const h = { 'content-type': r.headers['content-type'] || 'application/octet-stream', 'cache-control': 'no-cache', 'access-control-allow-origin': '*' };
        for (const k of ['content-length']) if (r.headers[k]) h[k] = r.headers[k];
        res.writeHead(r.statusCode, h); pipeline(r, res, () => {});
      });
      up.on('timeout', () => up.destroy(new Error('timeout')));
      up.on('error', () => { if (!res.headersSent) json(res, 502, { error: '라이브 변환기 연결 실패' }); });
      res.on('close', () => up.destroy());
      up.end(); return true;
    }
    json(res, 404, { error: '없는 주소예요 — streams.json 을 보세요' }); return true;
  }

  const newKey = () => crypto.randomBytes(24).toString('base64url');
  const close = () => { for (const t of [...tx.values()]) t.stop(); };
  return { handle, mtxAuth, internalIp, newKey, close, stats: () => ({ ...stats, transcoders: tx.size }), _tx: tx };
}

module.exports = { create, blockList, inList, jpegSplitter, CAMS };
