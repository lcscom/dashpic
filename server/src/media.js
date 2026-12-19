'use strict';
// 클립 파일 관리: 등록, 썸네일(ffmpeg), 보존 기간·용량 정리
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { parseClip, now } = require('./util');

function create({ db, env, cfg, log, broadcast }) {
  const clipsDir = path.join(env.DATA_DIR, 'clips');
  const postersDir = path.join(env.DATA_DIR, 'posters');
  fs.mkdirSync(clipsDir, { recursive: true });
  fs.mkdirSync(postersDir, { recursive: true });

  const upsert = db.prepare(`INSERT INTO clips(name, counter, kind, cam, ts, day, size, on_phone, on_server)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(name) DO UPDATE SET
      size = MAX(clips.size, excluded.size), on_phone = MAX(clips.on_phone, excluded.on_phone), on_server = MAX(clips.on_server, excluded.on_server)`);
  const setPoster = db.prepare('UPDATE clips SET poster = 1 WHERE name = ?');
  const setPhoneQ = db.prepare('UPDATE clips SET on_phone = ? WHERE name = ?');
  const setPhone = (name, v) => setPhoneQ.run(v ? 1 : 0, name);

  /** 폰이 보낸 전체 보유 목록으로 동기화: 목록에 없는 클립은 '폰에 없음' 처리. 바뀐 개수를 돌려준다. */
  function syncInventory(list) {
    const have = new Set();
    let changed = 0;
    const before = db.prepare('SELECT on_phone FROM clips WHERE name = ?');
    db.tx(() => {
      for (const it of list) {
        if (!Array.isArray(it)) continue;
        const [name, size] = it;
        if (typeof name !== 'string' || !parseClip(name)) continue;
        have.add(name);
        const b = before.get(name);
        register(name, { size: Number.isFinite(+size) && +size > 0 ? Math.floor(+size) : 0, onPhone: 1 });
        if (!b || !b.on_phone) changed++;
      }
      for (const r of db.prepare('SELECT name FROM clips WHERE on_phone = 1').all()) if (!have.has(r.name)) { setPhone(r.name, 0); changed++; }
    });
    return changed;
  }

  const fileOf = (name) => { const c = parseClip(name); return c && path.join(clipsDir, c.day, name); };
  const posterOf = (name) => path.join(postersDir, name.replace(/\.MP4$/, '.jpg'));
  /** 4차 2 LTE 경량본(720p), 5 공유 가림본 */
  const liteOf = (name) => { const f = fileOf(name); return f && f.replace(/\.MP4$/, '.lite.mp4'); };
  const blurOf = (name) => { const f = fileOf(name); return f && f.replace(/\.MP4$/, '.blur.mp4'); };
  /** 원본이 있으면 원본, 없으면 경량본 */
  // 5차 6 계층화: 옮긴 클립은 tier가 경로를 알려 준다(폴더 파일 또는 S3 캐시)
  let tier = null;
  const setTier = (t) => { tier = t; };
  const playable = (name) => [fileOf(name), liteOf(name)].find((f) => f && fs.existsSync(f)) || tier?.localPath(name) || null;
  /** 재생·가공(ffmpeg)용 로컬 경로 — 옮긴 클립이면 받아 온다 */
  const ensureLocal = async (name) => playable(name) || (tier ? await tier.fetch(name) : null);
  function registerLite(name, size) {
    const c = register(name, {}); if (!c) return null;
    db.prepare('UPDATE clips SET lite = 1, size = CASE WHEN on_server = 1 THEN size ELSE ? END WHERE name = ?').run(size, name);
    return c;
  }

  function register(name, { size = 0, onPhone = 0, onServer = 0 } = {}) {
    const c = parseClip(name); if (!c) return null;
    upsert.run(name, c.counter, c.kind, c.cam, c.ts, c.day, size, onPhone, onServer);
    return c;
  }

  // 썸네일: 동시에 2개까지, 60초 넘게 걸리면 중단(깨진 파일에서 ffmpeg가 멈추는 경우 대비)
  let ffmpegOk = null, running = 0;
  const queue = [];
  function makePoster(name) {
    const src = playable(name), out = posterOf(name);
    if (ffmpegOk === false || !src || fs.existsSync(out) || queue.includes(name)) return;
    if (queue.length > 500) return;
    queue.push(name); pump();
  }
  function pump() {
    while (running < 2 && queue.length) {
      const name = queue.shift(), src = playable(name), out = posterOf(name);
      running++;
      let done = false;
      const fin = () => { if (done) return; done = true; running--; clearTimeout(t); setImmediate(pump); };
      const p = spawn(env.FFMPEG || 'ffmpeg', ['-v', 'error', '-ss', '2', '-i', src, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '5', '-y', out], { stdio: 'ignore' });
      const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} log('썸네일 시간 초과', name); }, 60000);
      p.on('error', () => { ffmpegOk = false; queue.length = 0; log('ffmpeg 없음: 썸네일 생략'); fin(); });
      p.on('close', (code) => {
        fin();
        try { if (code === 0 && fs.existsSync(out)) { ffmpegOk = true; setPoster.run(name); broadcast({ t: 'poster', name }); } } catch (e) { log('썸네일 등록 오류', e.message); }
      });
    }
  }

  function dirSize(dir) {
    let n = 0;
    let list = [];
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
    for (const e of list) {
      const p = path.join(dir, e.name);
      try { n += e.isDirectory() ? dirSize(p) : fs.statSync(p).size; } catch {}   // 정리 중 사라진 파일
    }
    return n;
  }
  const rm = (f) => { try { fs.rmSync(f, { force: true }); } catch (e) { log('삭제 실패', f, e.code || e.message); } };

  /** 보존 정책: 일반 주행 N일, 이벤트·주차 M일, 전체 용량 상한(일반 → 오래된 순으로 삭제) */
  /** 증거 패키지 구간처럼 지우면 안 되는 시간 구간을 알려 주는 함수(서버가 연결) */
  let protect = () => [];
  const setProtect = (f) => { protect = f; };
  function retention() {
    const t = now(), s = cfg();
    const ranges = protect();
    const kept = (name) => { const r = db.prepare('SELECT ts FROM clips WHERE name = ?').get(name); return r && ranges.some(([a, b]) => r.ts >= a && r.ts <= b); };
    const keepNormal = s.retainDaysNormal * 86400;
    const keepEvent = s.retainDaysEvent * 86400;
    const cap = s.maxClipsGb * 1e9;
    const del = (row, why) => {
      if (kept(row.name)) return;   // 증거 패키지에 묶인 클립은 보존 기간·용량 정리에서 뺀다
      for (const f of [fileOf(row.name), fileOf(row.name) + '.part', posterOf(row.name), liteOf(row.name), liteOf(row.name) + '.part', blurOf(row.name)]) if (f) rm(f);
      const tr = db.prepare('SELECT tier FROM clips WHERE name = ?').get(row.name)?.tier;
      if (tr && tier) tier.remove(row.name, tr);
      db.prepare('DELETE FROM clips WHERE name = ?').run(row.name);
      log('정리', row.name, why);
    };
    for (const r of db.prepare("SELECT name FROM clips WHERE kind = 'NO' AND ts < ?").all(t - keepNormal)) del(r, '보존기간(일반)');
    for (const r of db.prepare("SELECT name FROM clips WHERE kind <> 'NO' AND ts < ?").all(t - keepEvent)) del(r, '보존기간(이벤트)');
    if (cap > 0) {
      let used = dirSize(clipsDir);
      const order = db.prepare("SELECT name, size, kind FROM clips WHERE on_server = 1 ORDER BY (kind <> 'NO'), ts").all();
      for (const r of order) { if (used <= cap) break; if (kept(r.name)) continue; used -= r.size; del(r, '용량 상한'); }
    }
    // 위치·알림 기록 보존(한 번에 너무 많이 지워 DB를 오래 잠그지 않도록 나눠서)
    const cut = t - s.retainDaysGps * 86400;
    for (let i = 0; i < 200; i++) { const r = db.prepare('DELETE FROM gps WHERE (src, ts) IN (SELECT src, ts FROM gps WHERE ts < ? LIMIT 20000)').run(cut); if (r.changes < 20000) break; }
    try { db.prepare('DELETE FROM tele WHERE ts < ? AND (k, ts) NOT IN (SELECT k, MAX(ts) FROM tele GROUP BY k)').run(cut); } catch {}   // 텔레메트리 이력도 위치 보존 기간을 따름
    db.prepare('DELETE FROM alerts WHERE ts < ?').run(t - Math.max(s.retainDaysEvent, 30) * 86400);
    const nAlerts = db.prepare('SELECT COUNT(*) n FROM alerts').get().n;
    if (nAlerts > 50000) db.prepare('DELETE FROM alerts WHERE id <= (SELECT id FROM alerts ORDER BY id DESC LIMIT 1 OFFSET 50000)').run();
    // 끊긴 업로드 조각(.part)이 7일 넘게 이어지지 않으면 삭제
    let days = [];
    try { days = fs.readdirSync(clipsDir); } catch {}
    for (const d of days) {
      const p = path.join(clipsDir, d);
      try {
        if (!fs.statSync(p).isDirectory()) continue;
        for (const f of fs.readdirSync(p)) if (f.endsWith('.part')) { const fp = path.join(p, f); if (fs.statSync(fp).mtimeMs < Date.now() - 7 * 86400e3) { rm(fp); log('정리', f, '끊긴 업로드'); } }
        if (!fs.readdirSync(p).length) fs.rmdirSync(p);   // 빈 날짜 폴더
      } catch {}
    }
    diskCache = null;
  }

  // 클립 폴더 크기는 파일이 많으면 비싸므로 1분 캐시, 남은 공간은 매번
  let diskCache = null;
  const freeBytes = () => { try { const s = fs.statfsSync(env.DATA_DIR); return s.bavail * s.bsize; } catch { return null; } };
  function diskInfo() {
    if (!diskCache || Date.now() - diskCache.at > 60000) diskCache = { at: Date.now(), clipsBytes: dirSize(clipsDir) };
    return { clipsBytes: diskCache.clipsBytes, freeBytes: freeBytes() };
  }

  return { register, registerLite, setPhone, syncInventory, fileOf, liteOf, blurOf, playable, setTier, ensureLocal, posterOf, makePoster, retention, setProtect, diskInfo, freeBytes, clipsDir };
}

module.exports = { create };
