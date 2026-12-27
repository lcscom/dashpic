'use strict';
// 1초 사진: 폰이 대시캠에 붙어 라이브가 서버로 오는 동안, 라이브 화면을 원래 크기 그대로 1초에 한 장씩 JPEG로 쌓는다.
//  data/frames/YYYY-MM-DD/HH/<epoch초>.jpg  (폴더는 한국 날짜·시, 파일 이름은 시간대와 무관한 epoch)
//  MediaMTX의 cam 경로(내부망 RTSP)를 ffmpeg가 읽는다. 끊기면 다시 붙는다.
const fs = require('fs'), path = require('path'), cp = require('child_process');

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/, HOUR_RE = /^\d{2}$/, FILE_RE = /^(\d{10})\.jpg$/;

function create({ env, cfg, log, now = () => Math.floor(Date.now() / 1000), spawn = cp.spawn }) {
  const root = path.join(env.DATA_DIR, 'frames');
  fs.mkdirSync(root, { recursive: true });
  const src = env.FRAME_SRC || 'rtsp://mediamtx:8554/cam';
  let stalled = false;
  let proc = null, want = false, timer = null, backoff = 2000, startedAt = 0, lastErr = '', lastWrite = 0, stalls = 0, restarts = 0;
  const stallSec = +(env.FRAME_STALL_SEC || 30);

  const kst = (ts) => new Date((ts + 9 * 3600) * 1000).toISOString();
  const dirOf = (ts) => { const k = kst(ts); return path.join(root, k.slice(0, 10), k.slice(11, 13)); };

  function args() {
    const c = cfg();
    const input = /^rtsp:/.test(src) ? ['-rtsp_transport', 'tcp', '-timeout', '15000000', '-i', src] : ['-re', '-stream_loop', '-1', '-i', src];
    // 출력 파일 이름: ffmpeg의 strftime(%s = epoch). 폴더는 우리가 미리 만든다(현재·다음 시간)
    return ['-hide_banner', '-loglevel', 'error', '-nostdin', ...input, '-an', '-vf', 'fps=1', '-q:v', String(c.frameQuality), '-f', 'image2', '-strftime', '1',
      path.join(root, 'cur', '%s.jpg')];
  }
  // ffmpeg는 한 폴더(cur)에 쓰고, 1초마다 날짜·시 폴더로 옮긴다(ffmpeg의 폴더 자동 생성 옵션이 판마다 달라서)
  let mover = null;
  function moveCur() {
    const cur = path.join(root, 'cur');
    let names; try { names = fs.readdirSync(cur); } catch { return; }
    const t = now();
    for (const n of names) {
      const m = FILE_RE.exec(n); if (!m) continue;
      const ts = +m[1];
      if (t - ts < 1) continue;   // 지금 쓰는 중일 수 있음
      const d = dirOf(ts);
      try { fs.mkdirSync(d, { recursive: true }); fs.renameSync(path.join(cur, n), path.join(d, n)); lastWrite = Date.now(); } catch {}
    }
    // 멈춤 감시: ffmpeg가 살아 있는데 사진이 안 나오면(라이브가 끊기지 않고 멈춤) 죽이고 다시 붙는다
    if (proc && want && Date.now() - Math.max(lastWrite, startedAt) > stallSec * 1000) {
      stalls++; stalled = true; lastErr = `${stallSec}초 동안 사진 없음 — 다시 연결`;
      log('1초 사진 멈춤 감지', lastErr);
      try { proc.kill('SIGKILL'); } catch {}
    }
  }

  function start() {
    if (proc || !want) return;
    fs.mkdirSync(path.join(root, 'cur'), { recursive: true });
    lastErr = '';
    proc = spawn('ffmpeg', args(), { stdio: ['ignore', 'ignore', 'pipe'] });
    startedAt = Date.now(); restarts++;
    let err = '';
    proc.stderr.on('data', (d) => { err = (err + d).slice(-500); });
    proc.on('close', (code) => {
      proc = null;
      if (err) lastErr = err.trim().split('\n').pop();
      if (!want) return;
      if (Date.now() - startedAt > 60000 || stalled) backoff = 2000; else backoff = Math.min(60000, backoff * 2);   // 멈춤으로 끊은 건 바로 다시
      stalled = false;
      log('1초 사진: 라이브가 끊겨 다시 연결', `${Math.round(backoff / 1000)}초 뒤`, lastErr.slice(0, 120));
      timer = setTimeout(start, backoff);
    });
    proc.on('error', (e) => { lastErr = e.message; });
    if (!mover) mover = setInterval(moveCur, 1000);
    log('1초 사진 시작', src);
  }
  function stop() {
    clearTimeout(timer); timer = null;
    if (proc) { try { proc.kill('SIGTERM'); } catch {} }
    setTimeout(moveCur, 1500);
  }
  /** 켜기·끄기(서버 녹화와 같은 조건 + 설정) */
  function setActive(on) {
    on = !!on;
    if (on === want) return;
    want = on;
    if (on) { backoff = 2000; start(); log('1초 사진: 폰·대시캠 연결 → 시작'); } else { stop(); log('1초 사진 멈춤'); }
  }

  function safeList(d) { try { return fs.readdirSync(d); } catch { return []; } }
  /** 구간의 사진 시각들(초) */
  function list(from, to) {
    const out = [];
    for (let h = Math.floor((from + 9 * 3600) / 3600) * 3600 - 9 * 3600; h < to; h += 3600) {
      for (const n of safeList(dirOf(h))) { const m = FILE_RE.exec(n); if (m && +m[1] >= from && +m[1] < to) out.push(+m[1]); }
    }
    return out.sort((a, b) => a - b);
  }
  const fileOf = (ts) => path.join(dirOf(ts), `${ts}.jpg`);
  // 푸시 알림에 사진을 붙이기 위한 서명된 주소(로그인 없이 그 사진 한 장만, 기간 한정)
  const keyFile = path.join(env.DATA_DIR, 'control', 'img.key');
  let key = ''; try { key = fs.readFileSync(keyFile, 'utf8').trim(); } catch {}
  if (key.length < 32) { key = require('crypto').randomBytes(32).toString('hex'); try { fs.mkdirSync(path.dirname(keyFile), { recursive: true }); fs.writeFileSync(keyFile, key, { mode: 0o600 }); } catch {} }
  const sig = (ts, exp) => require('crypto').createHmac('sha256', key).update(`${ts}.${exp}`).digest('hex').slice(0, 32);
  function signedPath(ts, ttl = 3 * 86400) { if (!fs.existsSync(fileOf(ts))) return null; const exp = now() + ttl; return `/fimg/${ts}-${exp}-${sig(ts, exp)}.jpg`; }
  function verifySigned(p) {
    const m = /^\/fimg\/(\d{10})-(\d{10})-([0-9a-f]{32})\.jpg$/.exec(p || ''); if (!m) return null;
    const [, ts, exp, s] = m; if (+exp < now()) return null;
    const want = sig(+ts, +exp); if (!require('crypto').timingSafeEqual(Buffer.from(want), Buffer.from(s))) return null;
    const f = fileOf(+ts); return fs.existsSync(f) ? f : null;
  }
  const urlOf = (ts) => `/frames/${kst(ts).slice(0, 10)}/${kst(ts).slice(11, 13)}/${ts}.jpg`;
  /** /frames/<날짜>/<시>/<epoch>.jpg → 파일 경로(형식이 맞을 때만) */
  function resolve(rel) {
    const m = /^(\d{4}-\d{2}-\d{2})\/(\d{2})\/(\d{10})\.jpg$/.exec(rel || ''); if (!m) return null;
    const f = path.join(root, m[1], m[2], m[3] + '.jpg');
    return fs.existsSync(f) ? f : null;
  }
  /** 하루 시간별 장수 */
  function day(d) {
    if (!DAY_RE.test(d)) return null;
    const out = {};
    for (const h of safeList(path.join(root, d))) if (HOUR_RE.test(h)) out[h] = safeList(path.join(root, d, h)).filter((n) => FILE_RE.test(n)).length;
    return out;
  }

  // 용량: 시 폴더마다 합계를 기억(지난 시간 폴더는 안 바뀜)
  const sizeCache = new Map();
  function hourSize(d, h) {
    const p = path.join(root, d, h); const key = `${d}/${h}`;
    const isCur = key === kst(now()).slice(0, 10) + '/' + kst(now()).slice(11, 13);
    if (!isCur && sizeCache.has(key)) return sizeCache.get(key);
    let s = 0; for (const n of safeList(p)) { try { s += fs.statSync(path.join(p, n)).size; } catch {} }
    if (!isCur) sizeCache.set(key, s);
    return s;
  }
  function usage() {
    let bytes = 0, hours = 0, first = null;
    for (const d of safeList(root).filter((x) => DAY_RE.test(x)).sort()) for (const h of safeList(path.join(root, d)).filter((x) => HOUR_RE.test(x)).sort()) {
      bytes += hourSize(d, h); hours++; if (!first) first = `${d} ${h}시`;
    }
    return { bytes, hours, first };
  }
  // 증거 보존: 패키지 구간의 1초 사진을 따로 복사해 둔다(시간 폴더 보존·비상 정리와 무관하게 남음)
  const evDir = (id) => path.join(env.DATA_DIR, 'evidence', 'frames', String(id).replace(/[^0-9a-f]/g, ''));
  function keepRange(id, from, to, max = 1800) {
    const ts = list(from, to); if (!ts.length) return 0;
    const d = evDir(id); fs.mkdirSync(d, { recursive: true });
    const step = Math.max(1, Math.ceil(ts.length / max)); let n = 0;
    for (let i = 0; i < ts.length; i += step) { try { fs.copyFileSync(fileOf(ts[i]), path.join(d, `${ts[i]}.jpg`)); n++; } catch {} }
    return n;
  }
  function keptList(id) { return safeList(evDir(id)).map((n) => FILE_RE.exec(n)).filter(Boolean).map((m) => +m[1]).sort((a, b) => a - b); }
  function keptFile(id, ts) { const f = path.join(evDir(id), `${ts}.jpg`); return fs.existsSync(f) ? f : (fs.existsSync(fileOf(ts)) ? fileOf(ts) : null); }
  function dropKept(id) { try { fs.rmSync(evDir(id), { recursive: true, force: true }); } catch {} }
  /** 디스크 비상 정리용: 가장 오래된 시간 폴더 하나를 지운다(지금 쓰는 시간은 빼고). 반환: 지운 바이트 */
  function dropOldestHour() {
    const curKey = kst(now()).slice(0, 10) + '/' + kst(now()).slice(11, 13);
    for (const d of safeList(root).filter((x) => DAY_RE.test(x)).sort()) {
      const hs = safeList(path.join(root, d)).filter((x) => HOUR_RE.test(x)).sort();
      if (!hs.length) { try { fs.rmdirSync(path.join(root, d)); } catch {} continue; }
      const h = hs[0]; if (`${d}/${h}` === curKey) return 0;
      const b = hourSize(d, h); sizeCache.delete(`${d}/${h}`);
      try { fs.rmSync(path.join(root, d, h), { recursive: true, force: true }); } catch {}
      if (hs.length === 1) { try { fs.rmdirSync(path.join(root, d)); } catch {} }
      return Math.max(1, b);
    }
    return 0;
  }
  /** 보존: 날수 지난 날짜 폴더, 용량 넘으면 오래된 시간 폴더부터 */
  function retention() {
    const c = cfg(); let removed = 0;
    const cutDay = kst(now() - c.frameDays * 86400).slice(0, 10);
    const rm = (p) => { try { fs.rmSync(p, { recursive: true, force: true }); removed++; } catch {} };
    for (const d of safeList(root).filter((x) => DAY_RE.test(x))) if (d < cutDay) { rm(path.join(root, d)); for (const k of [...sizeCache.keys()]) if (k.startsWith(d)) sizeCache.delete(k); }
    if (c.frameMaxGb > 0) {
      const cap = c.frameMaxGb * 1e9;
      let { bytes } = usage();
      outer: for (const d of safeList(root).filter((x) => DAY_RE.test(x)).sort()) {
        for (const h of safeList(path.join(root, d)).filter((x) => HOUR_RE.test(x)).sort()) {
          if (bytes <= cap) break outer;
          bytes -= hourSize(d, h); sizeCache.delete(`${d}/${h}`); rm(path.join(root, d, h));
        }
        if (!safeList(path.join(root, d)).length) rm(path.join(root, d));
      }
    }
    if (removed) log('1초 사진 정리', `${removed}개 폴더`);
    return removed;
  }
  /** 마지막 사진이 몇 초 전인지(2분 안에 없으면 null) */
  const lastAgo = () => { const t = now(); for (let s = 0; s < 120; s++) if (fs.existsSync(fileOf(t - s)) || fs.existsSync(path.join(root, 'cur', `${t - s}.jpg`))) return s; return null; };
  function status() {
    const last = lastAgo();
    return { active: want, running: !!proc, lastAgo: last, error: lastErr, stalls, restarts, ...usage() };
  }

  /** 가장 최근 1초 사진 (maxAgeMs 안이면 Buffer, 아니면 null) — 외부 앱 사진 주소가 씀 */
  function latest(maxAgeMs = 3000) {
    const t = now(); let best = 0, bestP = '';
    const scan = (d, skipNow) => { let ns; try { ns = fs.readdirSync(d); } catch { return; } for (const n of ns) { const m = FILE_RE.exec(n); if (!m) continue; const ts = +m[1]; if (skipNow && t - ts < 1) continue; if (ts > best) { best = ts; bestP = path.join(d, n); } } };
    scan(path.join(root, 'cur'), true); scan(dirOf(t), false);
    if (!best || (t - best) * 1000 > maxAgeMs + 1000) return null;
    try { return fs.readFileSync(bestP); } catch { return null; }
  }
  return { keepRange, keptList, keptFile, dropKept, dropOldestHour, signedPath, verifySigned, setActive, list, fileOf, urlOf, resolve, day, retention, status, lastAgo, moveCur, latest, stop: () => { want = false; stop(); clearInterval(mover); } };
}

module.exports = { create };
