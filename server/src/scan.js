'use strict';
// 3D 복원(주차·주행 영상 분석): 구간 영상을 하나로 만들고 → 인식 작업자(vision/scan.py)에게 넘기고 → 결과를 보관한다.
//   결과 파일: data/scans/<id>.mp4(재생용) · <id>.json.gz(길·3D 점·차 자리·윤곽·글자·상황) · <id>.jpg(목록 그림)
const fs = require('fs'), path = require('path'), zlib = require('zlib'), { spawn } = require('child_process');
const { num, now } = require('./util');
const ST = { wait: 0, prep: 1, ready: 2, run: 3, done: 4, fail: 5 };
const MAX_S = 180;

function create({ db, env, cfg, log, vision, media, track, teslaSec = () => [], broadcast = () => {}, notify = () => {} }) {
  const dir = path.join(env.DATA_DIR, 'scans'); fs.mkdirSync(dir, { recursive: true });
  db.exec(`CREATE TABLE IF NOT EXISTS scans (id INTEGER PRIMARY KEY AUTOINCREMENT, a REAL NOT NULL, b REAL NOT NULL, side TEXT NOT NULL DEFAULT 'front', state INTEGER NOT NULL DEFAULT 0, p REAL NOT NULL DEFAULT 0, w TEXT, title TEXT,
      why TEXT NOT NULL DEFAULT 'manual', trip INTEGER, parked INTEGER NOT NULL DEFAULT 0, tries INTEGER NOT NULL DEFAULT 0, err TEXT, at INTEGER NOT NULL, upd INTEGER NOT NULL, seg TEXT, sum TEXT, keep INTEGER NOT NULL DEFAULT 0, size INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS scans_a ON scans(a); CREATE TABLE IF NOT EXISTS scantrip (trip INTEGER PRIMARY KEY, at INTEGER NOT NULL);`);
  const f = (id, ext) => path.join(dir, `${+id}.${ext}`), row = (id) => db.prepare('SELECT * FROM scans WHERE id = ?').get(+id);
  const FF = env.FFMPEG || 'ffmpeg', sh = (bin, args, s) => new Promise((ok) => { let o = '', e = ''; const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] }), t = setTimeout(() => p.kill('SIGKILL'), s * 1000); p.stdout.on('data', (d) => { if (o.length < 1e5) o += d; }); p.stderr.on('data', (d) => { if (e.length < 3000) e += d; }); p.on('error', () => { clearTimeout(t); ok({ ok: false, o, e: '실행 실패' }); }); p.on('close', (c) => { clearTimeout(t); ok({ ok: c === 0, o, e }); }); });
  const probe = async (file) => { const r = await sh('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], 20); return parseFloat(r.o) || 0; };
  const set = (id, o) => { const k = Object.keys(o); db.prepare(`UPDATE scans SET ${k.map((x) => x + ' = ?').join(', ')}, upd = ? WHERE id = ?`).run(...k.map((x) => o[x]), now(), id); const r = row(id); if (r) broadcast({ t: 'scan', id, state: r.state, p: r.p, w: r.w }); };

  // ======================= 영상 모으기 =======================
  /** 구간을 덮는 파일들. 폰이 올린 원본·720p(선명)가 충분하면 그것, 아니면 서버 녹화 */
  async function sources(a, b, side) {
    const cam = side === 'rear' ? 'R' : 'F', clips = [], recs = [];
    for (const c of db.prepare('SELECT name, ts FROM clips WHERE cam = ? AND ts > ? AND ts < ? ORDER BY ts').all(cam, a - 200, b)) { const l = media.liteOf(c.name), file = l && fs.existsSync(l) ? l : media.playable(c.name); if (file) clips.push({ file, ts: c.ts }); }
    for (const r of db.prepare('SELECT file, ts, dur FROM recs WHERE side = ? AND ts + dur > ? AND ts < ? AND dur > 1 ORDER BY ts').all(side, a, b)) { const file = path.join(env.DATA_DIR, 'rec', r.file); if (fs.existsSync(file)) recs.push({ file, ts: r.ts, dur: r.dur }); }
    for (const c of clips) c.dur = await probe(c.file);
    const cut = (l) => { const o = []; let end = a; for (const s of l.filter((x) => x.dur > 1)) { const x = Math.max(s.ts, end), y = Math.min(s.ts + s.dur, b); if (y - x < 1) continue; o.push({ file: s.file, ss: +(x - s.ts).toFixed(2), len: +(y - x).toFixed(2), ts: x }); end = y; } return { l: o, cover: o.reduce((n, x) => n + x.len, 0) }; };
    const C = cut(clips), R = cut(recs); return C.cover >= 10 && C.cover >= R.cover * 0.85 ? { ...C, kind: 'clip' } : { ...R, kind: 'rec' };
  }
  /** 영상 하나로: 가로 1280, 초당 15장, 후방은 바로 세움 */
  async function prepare(r) {
    set(r.id, { state: ST.prep, p: 0.01, w: '영상 모으는 중', tries: r.tries + 1 });
    const up = f(r.id, 'up'), isUp = fs.existsSync(up), S = isUp ? { l: [{ file: up, ss: 0, len: Math.min(MAX_S, await probe(up)), ts: r.a }], cover: 0, kind: 'upload' } : await sources(r.a, r.b, r.side); S.cover = S.l.reduce((n, x) => n + x.len, 0);
    if (S.cover < 8) throw new Error(isUp ? '영상이 너무 짧거나 읽을 수 없습니다' : '이 구간의 영상이 서버에 없습니다');
    const rot = !isUp && r.side === 'rear' && cfg().rearRotate180, args = ['-v', 'error', '-y']; for (const s of S.l) args.push('-ss', String(s.ss), '-t', String(s.len), '-i', s.file);
    args.push('-filter_complex', S.l.map((_, i) => `[${i}:v:0]fps=15,scale=1280:-2:flags=area,setsar=1,format=yuv420p${rot ? ',hflip,vflip' : ''}[v${i}]`).join(';') + ';' + S.l.map((_, i) => `[v${i}]`).join('') + `concat=n=${S.l.length}:v=1:a=0[o]`, '-map', '[o]', '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-g', '30', '-movflags', '+faststart', '-threads', '2', f(r.id, 'tmp.mp4'));
    let x = await sh(FF, args, 1500);
    if (!x.ok && S.l.length > 1) {   // 크기가 다른 영상이 섞임 → 첫 영상 크기로
      args[args.indexOf('-filter_complex') + 1] = S.l.map((_, i) => `[${i}:v:0]fps=15,scale=1280:720,setsar=1,format=yuv420p${rot ? ',hflip,vflip' : ''}[v${i}]`).join(';') + ';' + S.l.map((_, i) => `[v${i}]`).join('') + `concat=n=${S.l.length}:v=1:a=0[o]`; x = await sh(FF, args, 1500);
    }
    if (!x.ok) throw new Error('영상을 만들지 못했습니다: ' + x.e.split('\n')[0].slice(0, 120));
    fs.renameSync(f(r.id, 'tmp.mp4'), f(r.id, 'mp4')); try { fs.unlinkSync(up); } catch {}
    let vt = 0; const seg = S.l.map((s) => { const o = [+vt.toFixed(2), +s.ts.toFixed(2), s.len]; vt += s.len; return o; }); set(r.id, { state: ST.ready, p: 0.04, w: '차례를 기다리는 중', seg: JSON.stringify({ kind: S.kind, l: seg }), size: fs.statSync(f(r.id, 'mp4')).size });
  }
  /** 속도계(테슬라 초 단위 → 대시캠·폰 GPS): [[영상 초, km/h]] */
  function speed(seg) {
    const o = []; for (const [vt, ts, len] of seg.l) { const t = teslaSec(ts, ts + len).filter((x) => x.kmh != null), g = t.length > 5 ? t.map((x) => [x.ts, x.kmh]) : track(ts, ts + len + 1, 1e6).filter((x) => x[3] != null).map((x) => [x[0], x[3]]); for (const [s, k] of g) o.push([+(vt + s - ts).toFixed(1), +(+k).toFixed(1)]); } return o;
  }

  // ======================= 작업자와 주고받기 =======================
  function next() {
    if (!cfg().vision) return null; const t = now();
    db.prepare('UPDATE scans SET state = CASE WHEN tries >= 3 THEN 5 ELSE 2 END, err = CASE WHEN tries >= 3 THEN ? ELSE err END WHERE state = 3 AND upd < ?').run('분석이 여러 번 멈췄습니다', t - 1800);
    const r = db.prepare("SELECT * FROM scans WHERE state = 2 ORDER BY why = 'auto', at LIMIT 1").get(); if (!r) return null; const seg = JSON.parse(r.seg);
    set(r.id, { state: ST.run, p: 0.05, w: '분석 시작', tries: r.tries + 1 }); const up = seg.kind === 'upload', ck = `${seg.kind}:${r.side}`;
    return { kind: 'scan', id: 'scan:' + r.id, file: `scans/${r.id}.mp4`, side: r.side, parked: !!r.parked, speed: up ? null : speed(seg), camH: cfg().scanCamH / 100, osdBand: up ? 0 : cfg().plateOsdBand / 100, bandTop: r.side === 'rear' && !!cfg().rearRotate180, calib: up ? null : (db.kv.get('scanCalib') || {})[ck] || null };
  }
  function progress(o) { const id = +String(o.id || '').slice(5), r = row(id); if (!r || r.state !== ST.run) return { ok: false, stop: true }; set(id, { p: Math.max(0, Math.min(0.99, +o.p || 0)), w: String(o.w || '').slice(0, 40) }); return { ok: true }; }
  function done(o) {
    const id = +String(o.id || '').slice(5), r = row(id); if (!r) return { ok: false };
    if (o.error) { const e = String(o.error).slice(0, 300); set(id, { state: r.tries >= 3 || /움직이지|복원하지|짧습니다/.test(e) ? ST.fail : ST.ready, err: e, w: null }); log('3D 복원 실패', id, e); return { ok: true }; }
    const d = o.data; if (!d || !Array.isArray(d.poses) || !Array.isArray(d.events)) { set(id, { state: ST.fail, err: '결과를 읽지 못했습니다' }); return { ok: false }; }
    const seg = JSON.parse(r.seg); if (d.calib && seg.kind !== 'upload') { const c = db.kv.get('scanCalib') || {}; c[`${seg.kind}:${r.side}`] = d.calib; db.kv.set('scanCalib', c); } delete d.calib;
    d.seg = seg.l; d.kind = seg.kind; d.side = r.side; fs.writeFileSync(f(id, 'json.gz~'), zlib.gzipSync(JSON.stringify(d))); fs.renameSync(f(id, 'json.gz~'), f(id, 'json.gz'));
    const end = d.events[d.events.length - 1] || {}, sum = { dur: d.dur, m: d.path.length ? d.path[d.path.length - 1][5] : 0, cars: d.cars.length, pts: d.pts.n, signs: [...new Set(d.signs.map((s) => s.name))].slice(0, 12), end: end.title, sub: end.sub, scale: d.scale, est: d.est, took: d.took };
    if (typeof o.jpg === 'string') fs.writeFileSync(f(id, 'jpg'), Buffer.from(o.jpg, 'base64'));
    set(id, { state: ST.done, p: 1, w: null, err: null, sum: JSON.stringify(sum), size: fs.statSync(f(id, 'mp4')).size + fs.statSync(f(id, 'json.gz')).size }); log('3D 복원 완료', id, `${sum.cars}대 ${sum.pts}점 ${sum.took}초`); if (r.why === 'auto') notify({ ...sum, id, ts: r.b }); return { ok: true };
  }

  // ======================= 만들기 =======================
  function add({ a, b, side = 'front', parked = false, why = 'manual', trip = null, title = null, upload = false }) {
    a = +a; b = +b; if (!(b - a >= 8) && !upload) throw new Error('8초 이상 골라 주세요'); if (b - a > MAX_S) { if (parked) a = b - MAX_S; else b = a + MAX_S; }
    const same = !upload && db.prepare('SELECT id FROM scans WHERE side = ? AND ABS(a - ?) < 3 AND ABS(b - ?) < 3 AND state < 5').get(side, a, b); if (same) return same.id;
    if (why === 'manual' && db.prepare('SELECT COUNT(*) n FROM scans WHERE state < 4').get().n >= 10) throw new Error('기다리는 분석이 많습니다. 끝난 뒤 다시 해 주세요');
    return Number(db.prepare('INSERT INTO scans(a, b, side, parked, why, trip, title, at, upd) VALUES (?,?,?,?,?,?,?,?,?)').run(a, b, side === 'rear' ? 'rear' : 'front', parked ? 1 : 0, why, trip, title, now(), now()).lastInsertRowid);
  }
  /** 주행이 끝나면: 마지막으로 찍힌 영상까지의 3분(지하로 들어가면 GPS 가 먼저 끊기므로 주행 끝이 아니라 영상 끝을 본다) */
  function auto() {
    if (!cfg().scanAuto) return; const t = now(); const l = db.prepare('SELECT t.id, t.end_ts FROM trips t LEFT JOIN scantrip s ON s.trip = t.id WHERE s.trip IS NULL AND t.end_ts BETWEEN ? AND ? AND t.dist_m > 500 ORDER BY t.end_ts DESC LIMIT 3').all(t - 12 * 3600, t - 600);
    for (const x of l) {
      const mark = () => db.prepare('INSERT OR REPLACE INTO scantrip(trip, at) VALUES (?, ?)').run(x.id, t);
      if (db.prepare("SELECT COUNT(*) n FROM scans WHERE why = 'auto' AND at > ?").get(t - 86400).n >= cfg().scanDaily) { mark(); continue; }
      let end = x.end_ts; const nx = db.prepare('SELECT start_ts s FROM trips WHERE start_ts > ? ORDER BY start_ts LIMIT 1').get(x.end_ts + 1)?.s || t, lim = Math.min(nx, x.end_ts + 900);
      const vids = [...db.prepare("SELECT ts, 60 AS dur FROM clips WHERE cam = 'F' AND kind = 'NO' AND (on_server = 1 OR on_phone = 1) AND ts BETWEEN ? AND ?").all(x.end_ts - 120, lim), ...db.prepare("SELECT ts, dur FROM recs WHERE side = 'front' AND ts BETWEEN ? AND ?").all(x.end_ts - 120, lim)].sort((p, q) => p.ts - q.ts);
      for (const v of vids) if (v.ts <= end + 90) end = Math.max(end, Math.min(lim, v.ts + v.dur));
      if (!vids.length) { if (t - x.end_ts > 6 * 3600) mark(); continue; }
      // 선명한 폰 영상이 올라올 시간을 준다(최대 45분)
      const ready = db.prepare("SELECT name FROM clips WHERE cam = 'F' AND ts BETWEEN ? AND ?").all(end - 150, end).filter((c) => media.playable(c.name) || fs.existsSync(media.liteOf(c.name) || '')).length; if (ready < 2 && t - end < 2700) continue;
      mark(); try { add({ a: end - 150, b: end, parked: true, why: 'auto', trip: x.id }); } catch (e) { log('3D 복원 자동 추가 실패', e.message); }
    }
  }
  let busy = false;
  async function tick() {
    if (busy) return; busy = true;
    try { auto(); const r = db.prepare("SELECT * FROM scans WHERE state = 0 OR (state = 1 AND upd < ?) ORDER BY why = 'auto', at LIMIT 1").get(now() - 1800); if (r) try { await prepare(r); } catch (e) { set(r.id, { state: ST.fail, err: e.message, w: null }); log('3D 복원 준비 실패', r.id, e.message); } } finally { busy = false; }
  }
  const pub = (r) => ({ id: r.id, a: r.a, b: r.b, side: r.side, state: r.state, p: r.p, w: r.w, title: r.title, why: r.why, parked: !!r.parked, err: r.err, at: r.at, keep: !!r.keep, img: fs.existsSync(f(r.id, 'jpg')), ...(r.sum ? { sum: JSON.parse(r.sum) } : {}) });
  function remove(id) { const r = row(id); if (!r) return false; db.prepare('DELETE FROM scans WHERE id = ?').run(+id); for (const e of ['mp4', 'tmp.mp4', 'json.gz', 'json.gz~', 'jpg', 'up']) try { fs.unlinkSync(f(id, e)); } catch {} return true; }
  function retention() {
    const t = now(); for (const r of db.prepare('SELECT id FROM scans WHERE keep = 0 AND at < ?').all(t - cfg().scanDays * 86400)) remove(r.id); db.prepare('DELETE FROM scantrip WHERE at < ?').run(t - 30 * 86400);
    for (const n of fs.readdirSync(dir)) { const m = /^(\d+|part-[\w-]+)\./.exec(n); if (!m) continue; const st = fs.statSync(path.join(dir, n)); if (Date.now() - st.mtimeMs > 86400e3 && (m[1].startsWith('part') || !row(m[1]))) try { fs.unlinkSync(path.join(dir, n)); } catch {} }
  }
  /** 내 영상 올리기: 조각으로 받아 이어 붙임(Cloudflare 100MB 제한) */
  const partOf = (key) => { if (!/^[\w-]{8,40}$/.test(String(key))) throw new Error('잘못된 요청'); return path.join(dir, `part-${key}.bin`); };
  function part(key, off, buf) { const p = partOf(key), cur = fs.existsSync(p) ? fs.statSync(p).size : 0; if (off !== cur) return { ok: false, size: cur }; if (cur + buf.length > 3e9) throw new Error('3GB까지 올릴 수 있습니다'); fs.appendFileSync(p, buf); return { ok: true, size: cur + buf.length }; }
  async function finish(key, o) {
    const p = partOf(key); if (!fs.existsSync(p)) throw new Error('올린 영상이 없습니다'); const d = await probe(p); if (d < 8) { fs.unlinkSync(p); throw new Error('8초 이상인 영상만 분석할 수 있습니다'); }
    const id = add({ a: now(), b: now() + Math.min(d, MAX_S), parked: !!o.parked, title: String(o.title || '올린 영상').replace(/[\u0000-\u001f<>]/g, '').slice(0, 60), upload: true }); fs.renameSync(p, f(id, 'up')); return id;
  }
  return { next, progress, done, add, tick, retention, remove, part, finish, file: f, ST,
    list: (n = 60) => db.prepare('SELECT * FROM scans ORDER BY a DESC, id DESC LIMIT ?').all(n).map(pub), get: (id) => { const r = row(id); return r && pub(r); },
    near: (a, b) => db.prepare('SELECT * FROM scans WHERE b > ? AND a < ? ORDER BY a').all(a, b).map(pub),
    edit(id, o) { const r = row(id); if (!r) throw new Error('없는 분석입니다'); if (o.keep !== undefined) set(id, { keep: o.keep ? 1 : 0 }); if (o.title !== undefined) set(id, { title: String(o.title || '').replace(/[\u0000-\u001f<>]/g, '').slice(0, 60) || null }); if (o.redo) { if (!fs.existsSync(f(id, 'mp4'))) set(id, { state: ST.wait, tries: 0, err: null, p: 0 }); else set(id, { state: ST.ready, tries: 0, err: null, p: 0.04 }); } } };
}
module.exports = { create, MAX_S };
