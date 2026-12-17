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
    db.exec('BEGIN');
    try {
      for (const [name, size, uploaded] of list) {
        if (!parseClip(name)) continue;
        have.add(name);
        const before = db.prepare('SELECT on_phone FROM clips WHERE name = ?').get(name);
        register(name, { size: size || 0, onPhone: 1 });
        if (!before || !before.on_phone) changed++;
        void uploaded;
      }
      for (const r of db.prepare('SELECT name FROM clips WHERE on_phone = 1').all()) if (!have.has(r.name)) { setPhone(r.name, 0); changed++; }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return changed;
  }

  const fileOf = (name) => { const c = parseClip(name); return c && path.join(clipsDir, c.day, name); };
  const posterOf = (name) => path.join(postersDir, name.replace(/\.MP4$/, '.jpg'));

  function register(name, { size = 0, onPhone = 0, onServer = 0 } = {}) {
    const c = parseClip(name); if (!c) return null;
    upsert.run(name, c.counter, c.kind, c.cam, c.ts, c.day, size, onPhone, onServer);
    return c;
  }

  let ffmpegOk = null;
  function makePoster(name) {
    const src = fileOf(name), out = posterOf(name);
    if (ffmpegOk === false || !src || fs.existsSync(out)) return;
    const p = spawn(env.FFMPEG || 'ffmpeg', ['-v', 'error', '-ss', '2', '-i', src, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '5', '-y', out]);
    p.on('error', () => { ffmpegOk = false; log('ffmpeg 없음: 썸네일 생략'); });
    p.on('close', (code) => { if (code === 0 && fs.existsSync(out)) { ffmpegOk = true; setPoster.run(name); broadcast({ t: 'poster', name }); } });
  }

  function dirSize(dir) {
    let n = 0;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      n += e.isDirectory() ? dirSize(p) : fs.statSync(p).size;
    }
    return n;
  }

  /** 보존 정책: 일반 주행 N일, 이벤트·주차 M일, 전체 용량 상한(일반 → 오래된 순으로 삭제) */
  function retention() {
    const t = now(), s = cfg();
    const keepNormal = s.retainDaysNormal * 86400;
    const keepEvent = s.retainDaysEvent * 86400;
    const cap = s.maxClipsGb * 1e9;
    const del = (row, why) => {
      for (const f of [fileOf(row.name), fileOf(row.name) + '.part', posterOf(row.name)]) if (f && fs.existsSync(f)) fs.rmSync(f);
      db.prepare('DELETE FROM clips WHERE name = ?').run(row.name);
      log('정리', row.name, why);
    };
    for (const r of db.prepare("SELECT name FROM clips WHERE kind = 'NO' AND ts < ?").all(t - keepNormal)) del(r, '보존기간(일반)');
    for (const r of db.prepare("SELECT name FROM clips WHERE kind <> 'NO' AND ts < ?").all(t - keepEvent)) del(r, '보존기간(이벤트)');
    if (cap > 0) {
      let used = dirSize(clipsDir);
      const order = db.prepare("SELECT name, size, kind FROM clips WHERE on_server = 1 ORDER BY (kind <> 'NO'), ts").all();
      for (const r of order) { if (used <= cap) break; used -= r.size; del(r, '용량 상한'); }
    }
    const gpsDays = s.retainDaysGps;
    db.prepare('DELETE FROM gps WHERE ts < ?').run(t - gpsDays * 86400);
    // 빈 날짜 폴더 정리
    for (const d of fs.readdirSync(clipsDir)) { const p = path.join(clipsDir, d); if (fs.statSync(p).isDirectory() && !fs.readdirSync(p).length) fs.rmdirSync(p); }
  }

  function diskInfo() {
    let free = null;
    try { const s = fs.statfsSync(env.DATA_DIR); free = s.bavail * s.bsize; } catch {}
    return { clipsBytes: dirSize(clipsDir), freeBytes: free };
  }

  return { register, setPhone, syncInventory, fileOf, posterOf, makePoster, retention, diskInfo, clipsDir };
}

module.exports = { create };
