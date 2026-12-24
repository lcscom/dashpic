'use strict';
// 서버 상시 녹화 + 인식
//  - MediaMTX가 폰이 중계하는 라이브를 1분 조각(fMP4)으로 data/rec/<경로>/ 에 녹화한다(원본 파일 업로드 없음)
//  - 여기서는 그 조각을 목록(recs)에 올리고, 인식 작업자(vision 컨테이너)에게 하나씩 넘기고,
//    결과(번호판·사물 수)를 저장하고, 보존 기간·용량을 지킨다.
const fs = require('fs'), path = require('path'), crypto = require('crypto'), cp = require('child_process');

const SEG_RE = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}(?:-\d+)?\.mp4$/;
const OBJ_KEYS = ['person', 'car', 'truck', 'bus', 'moto', 'bike'];

function create({ db, env, cfg, log, now = () => Math.floor(Date.now() / 1000), probe, alerts = null, broadcast = () => {}, clipFile = () => null, frameJobs = null }) {
  const recDir = path.join(env.DATA_DIR, 'rec');
  const plateDir = path.join(env.DATA_DIR, 'plates');
  const ctlDir = path.join(env.DATA_DIR, 'control');
  for (const d of [recDir, plateDir, ctlDir]) fs.mkdirSync(d, { recursive: true });
  db.exec(`
    CREATE TABLE IF NOT EXISTS recs (
      file TEXT PRIMARY KEY, side TEXT NOT NULL, ts INTEGER NOT NULL, dur REAL NOT NULL, size INTEGER NOT NULL,
      state INTEGER NOT NULL DEFAULT 0, tries INTEGER NOT NULL DEFAULT 0, at INTEGER, err TEXT, plates INTEGER, objs TEXT);
    CREATE INDEX IF NOT EXISTS recs_ts ON recs(ts);
    CREATE INDEX IF NOT EXISTS recs_state ON recs(state, ts);
    CREATE TABLE IF NOT EXISTS plates (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, plate TEXT NOT NULL, conf REAL NOT NULL, n INTEGER NOT NULL,
      raw TEXT, side TEXT, file TEXT, lat REAL, lon REAL, img INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS plates_ts ON plates(ts);
    CREATE INDEX IF NOT EXISTS plates_plate ON plates(plate, ts);
    CREATE TABLE IF NOT EXISTS objs (ts INTEGER NOT NULL, side TEXT NOT NULL, person INTEGER, car INTEGER, truck INTEGER, bus INTEGER, moto INTEGER, bike INTEGER, PRIMARY KEY (ts, side));
  `);

  try { db.exec('ALTER TABLE recs ADD COLUMN keep INTEGER NOT NULL DEFAULT 0'); } catch {}
  for (const q of ['ALTER TABLE objs ADD COLUMN fv REAL', 'ALTER TABLE objs ADD COLUMN ph REAL']) { try { db.exec(q); } catch {} }
  try { db.exec("ALTER TABLE plates ADD COLUMN src TEXT NOT NULL DEFAULT 'live'"); } catch {}
  try { db.exec('ALTER TABLE recs ADD COLUMN shift INTEGER'); } catch {}
  try { db.exec('ALTER TABLE recs ADD COLUMN redo INTEGER NOT NULL DEFAULT 0'); } catch {}
  // ok: 1 글자까지 확인된 번호 · 0 번호판은 봤지만 못 읽음(목록·통계·알림에서 빼고, 4K 원본을 받아 확인)
  // 예전 기록 중 정밀 모델이나 4K 원본으로 확실히 읽은 것만 1로 두고 나머지는 0(다시 읽기에서 확인되면 1)
  try { db.exec('ALTER TABLE plates ADD COLUMN ok INTEGER NOT NULL DEFAULT 1'); db.exec("UPDATE plates SET ok = 0 WHERE NOT ((src = 'orig' AND conf >= 0.6) OR (raw LIKE 'syl:%' AND conf >= 0.7))"); } catch {}
  // 전체 다시 읽기: 녹화가 남은 조각은 통째로 다시, 녹화가 지워진 번호판은 저장된 번호판 사진으로 다시
  db.exec('CREATE TABLE IF NOT EXISTS pjobs (id INTEGER PRIMARY KEY, state INTEGER NOT NULL DEFAULT 0, at INTEGER)');
  // 원본으로 다시 읽기: 폰이 대시캠 원본(4K)을 올리면 그걸로 번호판을 다시 읽어 저화질 라이브 판독을 고친다
  db.exec(`CREATE TABLE IF NOT EXISTS cjobs (name TEXT PRIMARY KEY, ts INTEGER NOT NULL, side TEXT NOT NULL, state INTEGER NOT NULL DEFAULT 0, tries INTEGER NOT NULL DEFAULT 0, at INTEGER, why TEXT, plates INTEGER, err TEXT);`);
  db.exec(`CREATE TABLE IF NOT EXISTS pbox (ts REAL NOT NULL, side TEXT NOT NULL, plate TEXT NOT NULL, x1 REAL, y1 REAL, x2 REAL, y2 REAL);
    CREATE INDEX IF NOT EXISTS pbox_ts ON pbox(ts);`);
  // 인식 작업자가 쓸 비밀 값(데이터 폴더에 두어 vision 컨테이너가 읽는다)
  const tokFile = path.join(ctlDir, 'vision.token');
  let token = '';
  try { token = fs.readFileSync(tokFile, 'utf8').trim(); } catch {}
  if (!/^[0-9a-f]{64}$/.test(token)) { token = crypto.randomBytes(32).toString('hex'); fs.writeFileSync(tokFile, token + '\n', { mode: 0o644 }); }
  const checkToken = (t) => typeof t === 'string' && t.length === token.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(token));

  const status = { worker: null, lastDone: null, lastError: null };
  const sideOf = (dir) => (dir === 'cam2' ? 'rear' : 'front');
  let sideHint = () => 'front';   // 녹화 중인 화면(전방/후방): server.js가 알려 줌

  const probeDur = probe || ((file) => {
    try {
      const out = cp.execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { timeout: 15000 }).toString().trim();
      const d = parseFloat(out); return Number.isFinite(d) && d > 0 ? d : null;
    } catch { return null; }
  });

  /** 끝난 조각을 목록에 올림. 녹화 중인 맨 마지막 조각은 다음 조각이 생기거나 90초 동안 안 바뀌면 끝난 것으로 본다 */
  function scan() {
    const ins = db.prepare('INSERT OR IGNORE INTO recs (file, side, ts, dur, size) VALUES (?, ?, ?, ?, ?)');
    const has = db.prepare('SELECT 1 FROM recs WHERE file = ?');
    let added = 0;
    for (const dir of safeList(recDir)) {
      const full = path.join(recDir, dir);
      let names; try { if (!fs.statSync(full).isDirectory()) continue; names = fs.readdirSync(full).filter((n) => SEG_RE.test(n)).sort(); } catch { continue; }
      names.forEach((n, i) => {
        const rel = `${dir}/${n}`;
        if (has.get(rel)) return;
        let st; try { st = fs.statSync(path.join(full, n)); } catch { return; }
        const age = Date.now() / 1000 - st.mtimeMs / 1000;
        const last = i === names.length - 1;
        if (age < 8 || (last && age < 90)) return;
        if (st.size < 2048) { if (age > 600) try { fs.unlinkSync(path.join(full, n)); } catch {} return; }
        const dur = probeDur(path.join(full, n)); if (!dur) { if (age > 600) ins.run(rel, sideOf(dir), Math.floor(st.mtimeMs / 1000 - 60), 0, st.size); return; }
        // 시작 시각 = 마지막 기록 시각 − 길이 (컨테이너 시간대와 무관)
        ins.run(rel, dir === 'cam' ? sideHint() : sideOf(dir), Math.round(st.mtimeMs / 1000 - dur), dur, st.size); added++;
      });
    }
    return added;
  }
  function safeList(d) { try { return fs.readdirSync(d); } catch { return []; } }
  /** 가장 최근 녹화 조각이 마지막으로 바뀐 뒤 지난 초(녹화가 끊겼는지) */
  function lastWriteAge() {
    let newest = 0;
    for (const dir of safeList(recDir)) for (const n of safeList(path.join(recDir, dir))) { try { newest = Math.max(newest, fs.statSync(path.join(recDir, dir, n)).mtimeMs); } catch {} }
    return newest ? Date.now() / 1000 - newest / 1000 : Infinity;
  }

  /** 원본 다시 읽기 대기열에 올림(파일이 서버에 올라오면 처리) */
  // 번호판 다시 읽기용 원본 조각(폰이 4K 원본에서 ±1.5초만 잘라 올림): <원본 이름>~<시작 ms>.mp4
  const CUT_RE = /^(EV|PA|NO)(\d{8})-(\d{6})-\d+([FR])~(\d{1,6})\.mp4$/;
  const cutDir = path.join(env.DATA_DIR, 'cuts');
  const cutPath = (name) => { if (!CUT_RE.test(String(name || ''))) return null; fs.mkdirSync(cutDir, { recursive: true }); return path.join(cutDir, name); };
  function queueCut(name, why = '원본 조각') {
    const m = CUT_RE.exec(String(name || '')); if (!m) return false;
    const ts = Math.round(Date.parse(`${m[2].slice(0, 4)}-${m[2].slice(4, 6)}-${m[2].slice(6, 8)}T${m[3].slice(0, 2)}:${m[3].slice(2, 4)}:${m[3].slice(4, 6)}+09:00`) / 1000 + +m[5] / 1000);
    db.prepare("INSERT INTO cjobs (name, ts, side, why) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET state = 0, why = excluded.why").run(name, ts, m[4] === 'R' ? 'rear' : 'front', why);
    return true;
  }
  // 지금 찍기 원본 사진(4K): 파일은 스냅샷 폴더에 그대로 두고 번호판만 읽는다
  const PHOTO_RE = /^ORIG_(\d{8})-(\d{6})-\d{3}_([FR])\.jpg$/;
  const photoPath = (name) => (PHOTO_RE.test(String(name || '')) ? path.join(env.DATA_DIR, 'snaps', 'orig', name) : null);
  function queuePhoto(name) {
    const m = PHOTO_RE.exec(String(name || '')); if (!m) return false;
    const ts = Date.parse(`${m[1].slice(0, 4)}-${m[1].slice(4, 6)}-${m[1].slice(6, 8)}T${m[2].slice(0, 2)}:${m[2].slice(2, 4)}:${m[2].slice(4, 6)}+09:00`) / 1000;
    if (!Number.isFinite(ts)) return false;
    db.prepare("INSERT INTO cjobs (name, ts, side, why) VALUES (?, ?, ?, '지금 찍기 원본 사진') ON CONFLICT(name) DO UPDATE SET state = 0").run(name, ts, m[3] === 'R' ? 'rear' : 'front');
    return true;
  }
  function queueClip(name, why) {
    const m = /^(EV|PA|NO)(\d{8})-(\d{6})-\d+([FR])\.MP4$/.exec(String(name || '')); if (!m) return false;
    const ts = Date.parse(`${m[2].slice(0, 4)}-${m[2].slice(4, 6)}-${m[2].slice(6, 8)}T${m[3].slice(0, 2)}:${m[3].slice(2, 4)}:${m[3].slice(4, 6)}+09:00`) / 1000;
    db.prepare("INSERT INTO cjobs (name, ts, side, why) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET state = CASE WHEN state = 4 THEN 0 ELSE state END, why = excluded.why").run(name, ts, m[4] === 'R' ? 'rear' : 'front', String(why || '').slice(0, 40));
    return true;
  }
  /** 작업자에게 다음 조각: 원본 다시 읽기 먼저, 그다음 새 녹화 중 가장 오래된 것(밀리면 최신), 멈춘 작업은 10분 뒤 다시 */
  function next() {
    const c = cfg();
    if (!c.vision) return null;
    const t = now();
    for (const j of db.prepare('SELECT * FROM cjobs WHERE (state = 0) OR (state = 2 AND at < ? AND tries < 3) ORDER BY ts DESC LIMIT 20').all(t - 900)) {
      if (PHOTO_RE.test(j.name)) {
        const pf = photoPath(j.name);
        if (!fs.existsSync(pf)) { db.prepare('UPDATE cjobs SET state = 4, err = ? WHERE name = ?').run('사진이 지워짐', j.name); continue; }
        db.prepare('UPDATE cjobs SET state = 2, at = ?, tries = tries + 1 WHERE name = ?').run(t, j.name);
        status.worker = t;
        return { kind: 'photo', file: path.relative(env.DATA_DIR, pf), id: 'clip:' + j.name, side: j.side, ts: j.ts, minConf: c.plateMinConf / 100, rotate: j.side === 'rear' && c.rearRotate180 ? 180 : 0, osdBand: c.plateOsdBand / 100 };
      }
      const f = clipFile(j.name);
      if (!f) { if (t - (j.at || t) > 3 * 86400) db.prepare('UPDATE cjobs SET state = 4, err = ? WHERE name = ?').run('원본이 3일 안에 올라오지 않음', j.name); else if (!j.at) db.prepare('UPDATE cjobs SET at = ? WHERE name = ?').run(t, j.name); continue; }
      db.prepare('UPDATE cjobs SET state = 2, at = ?, tries = tries + 1 WHERE name = ?').run(t, j.name);
      return { file: path.relative(env.DATA_DIR, f), id: 'clip:' + j.name, side: j.side, ts: j.ts, dur: j.name.includes('~') ? 4 : 60, fps: Math.max(3, c.visionFps), objects: false, plates: true, osd: false, minConf: c.plateMinConf / 100, rotate: j.side === 'rear' && c.rearRotate180 ? 180 : 0, clip: true, osdBand: c.plateOsdBand / 100 };
    }
    // 1초 사진 장면 분석(1분 묶음) — 녹화 조각보다 먼저(주차 감시는 늦으면 의미가 줄어듦)
    if (frameJobs) { const fj = frameJobs.next(sideHint()); if (fj) { status.worker = t; return fj; } }
    // 밀리면(30개 넘게 대기) 최신 것부터: 지금 막 지나간 차를 먼저 찾고, 오래된 것은 한가할 때. 다시 읽기(redo)는 새 조각 다음
    const queued = db.prepare('SELECT COUNT(*) AS n FROM recs WHERE state = 0 AND dur > 0 AND redo = 0').get().n;
    let r = db.prepare(`SELECT * FROM recs WHERE dur > 0 AND redo = 0 AND ((state = 0) OR (state = 1 AND at < ? AND tries < 3)) ORDER BY ts ${queued > 30 ? 'DESC' : ''} LIMIT 1`).get(t - 600);
    status.worker = t;
    if (!r) {
      // 번호판 사진 다시 읽기(20장씩) — 녹화가 이미 지워진 기록
      db.prepare('UPDATE pjobs SET state = 0 WHERE state = 1 AND at < ?').run(t - 900);
      const pj = db.prepare('SELECT j.id, p.plate FROM pjobs j JOIN plates p ON p.id = j.id WHERE j.state = 0 ORDER BY j.id DESC LIMIT 20').all();
      db.prepare('DELETE FROM pjobs WHERE state = 0 AND id NOT IN (SELECT id FROM plates)').run();
      if (pj.length) {
        const items = pj.map((x) => ({ id: x.id, plate: x.plate, file: (() => { const f = imgPath(x.id, false); return f && fs.existsSync(f) ? path.relative(env.DATA_DIR, f) : null; })() })).filter((x) => x.file);
        const ids = pj.map((x) => x.id);
        db.prepare(`UPDATE pjobs SET state = 1, at = ? WHERE id IN (${ids.map(() => '?').join(',')})`).run(t, ...ids);
        const noImg = ids.filter((id) => !items.some((x) => x.id === id));
        if (noImg.length) db.prepare(`DELETE FROM pjobs WHERE id IN (${noImg.map(() => '?').join(',')})`).run(...noImg);
        if (items.length) return { kind: 'crops', id: 'crops:' + t + ':' + ids[0], items };
      }
      r = db.prepare('SELECT * FROM recs WHERE dur > 0 AND redo = 1 AND ((state = 0) OR (state = 1 AND at < ? AND tries < 3)) ORDER BY ts DESC LIMIT 1').get(t - 600);
    }
    if (!r) return null;
    db.prepare('UPDATE recs SET state = 1, at = ?, tries = tries + 1 WHERE file = ?').run(t, r.file);
    return { file: 'rec/' + r.file, id: r.file, side: r.side, ts: r.ts, dur: r.dur, fps: c.visionFps, objects: c.visionObjects, plates: c.visionPlates, minConf: c.plateMinConf / 100, rotate: r.side === 'rear' && c.rearRotate180 ? 180 : 0, osdBand: c.plateOsdBand / 100 };
  }

  const gpsAt = db.prepare('SELECT lat, lon FROM gps WHERE fix = 1 AND ts BETWEEN ? AND ? ORDER BY ABS(ts - ?) LIMIT 1');
  /** 작업자 결과 저장 */
  /** 원본 다시 읽기 결과: 가까운 시각(±90초)의 비슷한 라이브 판독(같은 길이, 두 글자까지 다름)을 원본 판독으로 고친다 */
  function doneClip(o) {
    const name = String(o.id).slice(5), j = db.prepare('SELECT * FROM cjobs WHERE name = ?').get(name);
    if (!j) return { ok: false, error: '작업 없음' };
    if (o.error) { db.prepare('UPDATE cjobs SET state = CASE WHEN tries >= 3 THEN 4 ELSE 0 END, err = ? WHERE name = ?').run(String(o.error).slice(0, 300), name); return { ok: true }; }
    let fixed = 0, added = 0;
    const own = normPlate(cfg().logbookPlate);
    for (const p of (Array.isArray(o.plates) ? o.plates : []).slice(0, 200)) {
      if (p.ok === false) continue;
      const plate = String(p.plate || ''); if (!/^[가-힣]{0,2}\d{2,3}[가-힣]\d{4}$/.test(plate)) continue;
      if (own && (plate === own || plate.endsWith(own))) continue;
      const ts = Math.round(+p.t || j.ts), conf = Math.max(0, Math.min(1, +p.conf || 0));
      const near = db.prepare('SELECT id, plate, conf, ok FROM plates WHERE ok = 1 AND ts BETWEEN ? AND ? ORDER BY ABS(ts - ?)').all(ts - 90, ts + 90, ts);
      const same = near.find((x) => x.plate === plate);
      const close = near.find((x) => x.plate !== plate && x.plate.length === plate.length && [...x.plate].filter((ch, i) => ch !== plate[i]).length <= 2);
      // 원본 조각(±1.5초)은 그 번호판을 겨냥해 자른 것 — 글자가 많이 달라도 바로 옆(±3초) 같은 쪽 라이브 판독을 고친다
      const aimed = name.includes('~') && !same && !close ? db.prepare("SELECT id, plate, conf, ok FROM plates WHERE side = ? AND ok = 0 AND ts BETWEEN ? AND ? ORDER BY ABS(ts - ?) LIMIT 1").get(j.side, ts - 4, ts + 4, ts) : null;
      const hit = same || close || aimed;
      if (hit) {
        db.prepare("UPDATE plates SET plate = ?, conf = MAX(conf, ?), src = 'orig', ok = 1, raw = ? WHERE id = ?").run(plate, conf, close && !same ? `라이브 ${hit.plate} → 원본` : String(p.raw || '').slice(0, 40), hit.id);
        if (p.img) writeImgs(hit.id, ts, p);
        if ((close || aimed) && !same) fixed++;
      } else {
        const g = gpsAt.get(ts - 10, ts + 10, ts) || {};
        const id = db.prepare("INSERT INTO plates (ts, plate, conf, n, raw, side, file, lat, lon, img, src) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'orig')").run(ts, plate, conf, Math.max(1, Math.floor(+p.n || 1)), String(p.raw || '').slice(0, 40), j.side, 'clip:' + name, g.lat ?? null, g.lon ?? null).lastInsertRowid;
        if (p.img) writeImgs(id, ts, p);
        added++;
      }
    }
    db.prepare('UPDATE cjobs SET state = 3, at = ?, plates = ?, err = NULL WHERE name = ?').run(now(), fixed + added, name);
    if (name.includes('~')) try { fs.unlinkSync(cutPath(name)); } catch {}   // 원본 조각은 읽고 나면 지움(번호판 사진은 따로 저장됨)
    // 원본에서 번호를 확인했으면 그 앞뒤의 '못 읽음' 기록은 같은 장면이므로 지우고, 같은 차를 다르게 읽은 기록은 합친다
    if (fixed || added || (o.plates || []).some((p) => p.ok !== false)) {
      const span = name.includes('~') || PHOTO_RE.test(name) ? 6 : 60;
      for (const x of db.prepare('SELECT id FROM plates WHERE side = ? AND ok = 0 AND ts BETWEEN ? AND ?').all(j.side, j.ts - 4, j.ts + span)) removePlate(x.id);
      try { mergeSimilar(j.ts - 200); } catch (e) { log('번호판 합치기 오류', e.message); }
    }
    if (fixed || added) broadcast({ t: 'platesFixed', clip: name, fixed, added, photo: PHOTO_RE.test(name) });
    return { ok: true, fixed, added };
  }

  /** 화면 글자(OSD)로 시각 맞추기·위치 채우기. 녹화 시작 시각은 파일 시각으로 잡아 몇 초 어긋날 수 있다 */
  const insOsdGps = db.prepare("INSERT INTO gps (ts, src, fix, lat, lon, kmh) VALUES (?, 'osd', 1, ?, ?, ?)");
  const gpsNear = db.prepare('SELECT 1 FROM gps WHERE fix = 1 AND ts BETWEEN ? AND ? LIMIT 1');
  function applyOsd(r, osd) {
    if (!Array.isArray(osd) || !osd.length) return 0;
    const offs = osd.filter((x) => Number.isFinite(+x.epoch)).map((x) => +x.epoch - (r.ts + +x.off)).sort((a, b) => a - b);
    let shift = 0;
    if (offs.length >= 2) {
      const med = offs[Math.floor(offs.length / 2)];
      if (Math.abs(med) <= 900 && offs.filter((x) => Math.abs(x - med) <= 2).length >= Math.ceil(offs.length * 0.6)) shift = Math.round(med);
    }
    if (shift) db.prepare('UPDATE recs SET ts = ts + ?, shift = ? WHERE file = ?').run(shift, shift, r.file);
    for (const x of osd) {
      const ts = Math.round(r.ts + shift + +x.off);
      if (!Number.isFinite(+x.lat) || !Number.isFinite(+x.lon) || Math.abs(+x.lat - 36) > 4 || Math.abs(+x.lon - 128) > 5) continue;
      if (!gpsNear.get(ts - 3, ts + 3)) insOsdGps.run(ts, +x.lat, +x.lon, Number.isFinite(+x.kmh) ? +x.kmh : null);
    }
    return shift;
  }

  function done(o) {
    if (String(o.id || '').startsWith('clip:')) return doneClip(o);
    if (String(o.id || '').startsWith('fr:') && frameJobs) return frameJobs.done(o);
    if (String(o.id || '').startsWith('crops:')) return doneCrops(o);
    const r = db.prepare('SELECT * FROM recs WHERE file = ?').get(String(o.id || ''));
    if (!r) return { ok: false, error: '조각 없음' };
    const t = now();
    if (o.error) {
      db.prepare('UPDATE recs SET state = CASE WHEN tries >= 3 THEN 3 ELSE 0 END, err = ?, at = ? WHERE file = ?').run(String(o.error).slice(0, 300), t, r.file);
      status.lastError = { at: t, file: r.file, error: String(o.error).slice(0, 300) };
      return { ok: true };
    }
    // 화면 시각으로 맞춘 만큼 결과의 시각도 옮긴다
    const shift = o.error ? 0 : applyOsd(r, o.osd);
    if (shift) { r.ts += shift; for (const x of o.plates || []) x.t = +x.t + shift; for (const x of o.objs || []) x[0] = +x[0] + shift; for (const x of o.boxes || []) x[0] = +x[0] + shift; }
    const plates = Array.isArray(o.plates) ? o.plates.slice(0, 200) : [];
    const objs = Array.isArray(o.objs) ? o.objs.slice(0, 7200) : [];
    const insP = db.prepare('INSERT INTO plates (ts, plate, conf, n, raw, side, file, lat, lon, img) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const prevSeen = db.prepare('SELECT id, plate, conf, n, src FROM plates WHERE ok = 1 AND plate = ? AND ts BETWEEN ? AND ? ORDER BY ts DESC LIMIT 1');
    const nearSame = db.prepare('SELECT id, plate, conf, n, src FROM plates WHERE ok = 1 AND side = ? AND ts BETWEEN ? AND ? ORDER BY ABS(ts - ?)');
    const own = normPlate(cfg().logbookPlate);
    const fresh = [];
    const insO = db.prepare('INSERT OR REPLACE INTO objs (ts, side, person, car, truck, bus, moto, bike, fv, ph) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const insB = db.prepare('INSERT INTO pbox (ts, side, plate, x1, y1, x2, y2) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const own0 = normPlate(cfg().logbookPlate);
    const unit = (x) => Math.max(0, Math.min(1, +x || 0));
    db.exec('BEGIN');
    try {
      if (r.redo) {   // 다시 읽기: 이 조각의 예전 라이브 판독을 지우고 새로 넣는다(4K 원본으로 고친 기록은 둠)
        for (const x of db.prepare("SELECT id FROM plates WHERE file = ? AND src = 'live'").all(r.file)) removePlate(x.id);
        db.prepare('DELETE FROM pbox WHERE side = ? AND ts BETWEEN ? AND ?').run(r.side, r.ts - 2, r.ts + r.dur + 2);
        db.prepare('UPDATE recs SET redo = 0 WHERE file = ?').run(r.file);
        reread.recsDone++;
      }
      for (const x of objs) {
        if (!Array.isArray(x) || !Number.isFinite(+x[0])) continue;
        const c = x[1] || {}; const v = OBJ_KEYS.map((k) => Math.max(0, Math.min(99, Math.floor(+c[k] || 0))));
        const fv = unit(c.fv), ph = unit(c.ph);
        if (v.some((n) => n > 0) || fv || ph) insO.run(Math.round(+x[0]), r.side, ...v, fv || null, ph || null);
      }
      for (const b of Array.isArray(o.boxes) ? o.boxes.slice(0, 3000) : []) {
        if (!Array.isArray(b) || !/^[가-힣]{0,2}\d{2,3}[가-힣]\d{4}$/.test(String(b[1]))) continue;
        if (own0 && (b[1] === own0 || String(b[1]).endsWith(own0))) continue;
        insB.run(+b[0], r.side, b[1], unit(b[2]), unit(b[3]), unit(b[4]), unit(b[5]));
      }
      let n = 0;
      for (const p of plates) {
        if (p.ok === false) {   // 번호판은 봤지만 못 읽음: 가까이에 확인된 기록이나 같은 표시가 없을 때만 남긴다
          const ts = Math.round(+p.t || r.ts);
          if (db.prepare('SELECT 1 FROM plates WHERE side = ? AND ts BETWEEN ? AND ? AND (ok = 0 OR src = \'orig\') LIMIT 1').get(r.side, ts - 6, ts + 6)) continue;
          const g = gpsAt.get(ts - 10, ts + 10, ts) || {};
          const id = db.prepare("INSERT INTO plates (ts, plate, conf, n, raw, side, file, lat, lon, img, ok) VALUES (?, '', 0, ?, '', ?, ?, ?, ?, 0, 0)").run(ts, Math.max(1, Math.floor(+p.n || 1)), r.side, r.file, g.lat ?? null, g.lon ?? null).lastInsertRowid;
          if (typeof p.img === 'string') writeImgs(Number(id), ts, p);
          continue;
        }
        const plate = String(p.plate || ''); if (!/^[가-힣]{0,2}\d{2,3}[가-힣]\d{4}$/.test(plate)) continue;
        if (own && (plate === own || plate.endsWith(own) || own.endsWith(plate))) continue;   // 내 차(운행기록부 번호) — 후방·반사로 보이는 것
        const ts = Math.round(+p.t || r.ts); const g = gpsAt.get(ts - 10, ts + 10, ts) || {};
        const hasImg = typeof p.img === 'string' && p.img.length < 400000;
        // 1분 조각 경계에 걸친 같은 차, 또는 같은 차를 글자 하나둘 다르게 읽은 것: 90초 안 같은 쪽에 있으면 합친다
        // (더 확실한 쪽의 번호·사진으로)
        const dup = prevSeen.get(plate, ts - 90, ts + 90) || nearSame.all(r.side, ts - 90, ts + 90, ts).find((x) => sameCar(x.plate, plate));
        if (dup) {
          const pc = Math.max(0, Math.min(1, +p.conf || 0));
          const better = (pc > dup.conf || !!r.redo) && dup.src !== 'orig';   // 다시 읽기 결과는 예전 판독보다 우선
          db.prepare('UPDATE plates SET n = n + ?, conf = MAX(conf, ?) WHERE id = ?').run(Math.max(1, Math.floor(+p.n || 1)), pc, dup.id);
          if (better && dup.plate && dup.plate !== plate) {
            db.prepare('UPDATE plates SET plate = ?, raw = ? WHERE id = ?').run(plate, `라이브 ${dup.plate} → ${plate}`.slice(0, 40), dup.id);
            db.prepare('UPDATE pbox SET plate = ? WHERE plate = ? AND side = ? AND ts BETWEEN ? AND ?').run(plate, dup.plate, r.side, ts - 120, ts + 120);
          }
          if (hasImg && better) writeImgs(dup.id, ts, p);
          continue;
        }
        const id = insP.run(ts, plate, Math.max(0, Math.min(1, +p.conf || 0)), Math.max(1, Math.floor(+p.n || 1)), String(p.raw || '').slice(0, 40), r.side, r.file, g.lat ?? null, g.lon ?? null, hasImg ? 1 : 0).lastInsertRowid;
        if (hasImg) writeImgs(id, ts, p);
        fresh.push({ id: Number(id), ts, plate, conf: +p.conf || 0, lat: g.lat ?? null, lon: g.lon ?? null });
        n++;
      }
      const sum = {}; for (const x of objs) for (const k of OBJ_KEYS) sum[k] = Math.max(sum[k] || 0, +(x[1] || {})[k] || 0);
      db.prepare('UPDATE recs SET state = 2, at = ?, err = NULL, plates = ?, objs = ? WHERE file = ?').run(t, n, JSON.stringify(sum), r.file);
      db.exec('COMMIT');
      status.lastDone = { at: t, file: r.file, plates: n };
      if (reread.startedAt && !db.prepare('SELECT COUNT(*) AS n FROM recs WHERE redo = 1').get().n && !db.prepare('SELECT COUNT(*) AS n FROM pjobs').get().n) finishReread();
      if (fresh.length && !r.redo) { try { afterPlates(fresh); } catch (e) { log('번호판 후처리 오류', e.message); } }
      return { ok: true, plates: n };
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }

  function writeImgs(id, ts, p) {
    const day = new Date((ts + 9 * 3600) * 1000).toISOString().slice(0, 10);
    fs.mkdirSync(path.join(plateDir, day), { recursive: true });
    if (typeof p.img === 'string' && p.img.length < 400000) fs.writeFileSync(path.join(plateDir, day, `${id}.jpg`), Buffer.from(p.img, 'base64'));
    if (typeof p.frame === 'string' && p.frame.length < 1500000) fs.writeFileSync(path.join(plateDir, day, `${id}f.jpg`), Buffer.from(p.frame, 'base64'));
    db.prepare('UPDATE plates SET img = 1 WHERE id = ?').run(id);
  }

  const followSent = new Map();
  /** 새로 본 번호판 뒤처리: 실시간 화면에 알림 · 충격 알림에 주변 번호판 붙이기 · 따라오는 차 감지 */
  function afterPlates(fresh) {
    broadcast({ t: 'plates', list: fresh.map((x) => ({ id: x.id, ts: x.ts, plate: x.plate, conf: x.conf })) });
    // 충격(주행·주차) 앞뒤 1분 안에 본 번호판을 그 알림에 덧붙인다(뺑소니 등 증거)
    const imp = db.prepare("SELECT id, ts, detail FROM alerts WHERE type IN ('impact', 'parkimpact') AND ts BETWEEN ? AND ?");
    for (const x of fresh) for (const a of imp.all(x.ts - 60, x.ts + 60)) {
      const d = a.detail || '';
      if (d.includes(x.plate)) continue;
      db.prepare('UPDATE alerts SET detail = ? WHERE id = ?').run((d.includes('주변 번호판') ? `${d} · ${x.plate}` : `${d}${d ? ' · ' : ''}주변 번호판 ${x.plate}`).slice(0, 500), a.id);
    }
    // 따라오는 차: 30분 안에 따로 3번 이상(같은 차가 90초 넘게 떨어져 다시 보임), 10분 넘게, 3km 넘게 떨어진 곳에서
    const c = cfg();
    if (!c.followAlert || !alerts) return;
    const t = now();
    for (const x of fresh) {
      if (followSent.has(x.plate) && t - followSent.get(x.plate) < 7200) continue;
      const rows = db.prepare('SELECT ts, lat, lon FROM plates WHERE ok = 1 AND plate = ? AND ts >= ? ORDER BY ts').all(x.plate, x.ts - 1800);
      if (rows.length < 3 || rows.at(-1).ts - rows[0].ts < 600) continue;
      const pts = rows.filter((r) => r.lat != null);
      let far = 0;
      for (const a of pts) for (const b of pts) far = Math.max(far, distM(a, b));
      if (far < 3000) continue;
      followSent.set(x.plate, t);
      alerts.raise({ type: 'follow', level: 'warn', title: `같은 차가 계속 보입니다 · ${x.plate}`, detail: `최근 ${Math.round((rows.at(-1).ts - rows[0].ts) / 60)}분 동안 ${rows.length}번, ${(far / 1000).toFixed(1)}km 넘게 떨어진 곳에서 다시 보였습니다. 우연일 수 있으니 서버 녹화로 확인하세요.`, lat: x.lat, lon: x.lon, key: 'follow:' + x.plate, dedupe: 7200 });
    }
  }

  const imgPath = (id, frame) => {
    const p = db.prepare('SELECT ts FROM plates WHERE id = ?').get(id); if (!p) return null;
    const day = new Date((p.ts + 9 * 3600) * 1000).toISOString().slice(0, 10);
    return path.join(plateDir, day, `${id}${frame ? 'f' : ''}.jpg`);
  };
  const recPath = (rel) => {
    const m = /^(cam2?)\/([^/]+)$/.exec(rel || ''); if (!m || !SEG_RE.test(m[2])) return null;
    return path.join(recDir, m[1], m[2]);
  };

  function list(from, to) {
    return db.prepare('SELECT file, side, ts, dur, state, keep, plates FROM recs WHERE ts < ? AND ts + dur > ? AND dur > 0 ORDER BY ts').all(to, from)
      .map((r) => ({ side: r.side, ts: r.ts, dur: r.dur, url: '/rec/' + r.file, done: r.state === 2, keep: !!r.keep, plates: r.plates || 0 }));
  }
  function plateList({ q = '', from = 0, to = 0, limit = 200, group = false, fuzzy = false, unread = false } = {}) {
    const where = unread && !group && !q ? [] : ['ok = 1']; const args = [];   // unread: 못 읽은 것도
    const qq = String(q).replace(/\s/g, '');
    if (fuzzy && qq.length >= 4) {   // 한 글자 잘못 읽힌 것까지(번호판 어디에 있든)
      const cand = db.prepare(`SELECT DISTINCT plate FROM plates WHERE ok = 1 AND ts >= ? ${to ? 'AND ts < ?' : ''} LIMIT 50000`).all(from || 0, ...(to ? [to] : [])).map((r) => r.plate).filter((pl) => nearMatch(pl, qq));
      if (!cand.length) return [];
      const ph = cand.slice(0, 500).map(() => '?').join(',');
      const w2 = [`plate IN (${ph})`, ...(from ? ['ts >= ?'] : []), ...(to ? ['ts < ?'] : [])].join(' AND ');
      const a2 = [...cand.slice(0, 500), ...(from ? [from] : []), ...(to ? [to] : [])];
      if (group) return db.prepare(`SELECT plate, COUNT(*) AS times, MAX(ts) AS last, MIN(ts) AS first, MAX(id) AS id FROM plates WHERE ${w2} GROUP BY plate ORDER BY last DESC LIMIT ?`).all(...a2, limit);
      return db.prepare(`SELECT id, ts, plate, conf, n, raw, side, lat, lon, img, src, ok FROM plates WHERE ${w2} ORDER BY ts DESC LIMIT ?`).all(...a2, limit);
    }
    if (qq) { where.push('plate LIKE ?'); args.push('%' + qq.replace(/[%_]/g, '') + '%'); }
    if (from) { where.push('ts >= ?'); args.push(from); }
    if (to) { where.push('ts < ?'); args.push(to); }
    const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
    if (group) return db.prepare(`SELECT plate, COUNT(*) AS times, MAX(ts) AS last, MIN(ts) AS first, MAX(id) AS id FROM plates ${w} GROUP BY plate ORDER BY last DESC LIMIT ?`).all(...args, limit);
    return db.prepare(`SELECT id, ts, plate, conf, n, raw, side, lat, lon, img, src, ok FROM plates ${w} ORDER BY ts DESC LIMIT ?`).all(...args, limit);
  }
  function objsRange(from, to) {
    return db.prepare('SELECT * FROM objs WHERE ts >= ? AND ts < ? ORDER BY ts LIMIT 20000').all(from, to).map((o) => [o.ts, o.side, ...OBJ_KEYS.map((k) => o[k] || 0), o.fv || 0, o.ph || 0]);
  }
  function boxRange(from, to) {
    return db.prepare('SELECT ts, side, plate, x1, y1, x2, y2 FROM pbox WHERE ts >= ? AND ts < ? ORDER BY ts LIMIT 20000').all(from, to).map((b) => [b.ts, b.side, b.plate, b.x1, b.y1, b.x2, b.y2]);
  }
  /** 영상으로 본 위험: 앞차 근접(앞차가 화면 너비의 기준 이상, 속도 이상, 2초 이상) · 보행자 근접. gps: [[ts, lat, lon, kmh], ...] */
  function hazards(from, to, gps) {
    const c = cfg(); const out = [];
    const rows = db.prepare("SELECT ts, fv, ph FROM objs WHERE side = 'front' AND ts >= ? AND ts < ? AND (fv > 0 OR ph > 0) ORDER BY ts").all(from, to);
    const kmhAt = (t) => { let lo = 0, hi = gps.length - 1, r = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (gps[m][0] <= t) { r = m; lo = m + 1; } else hi = m - 1; } return r >= 0 && t - gps[r][0] <= 5 ? gps[r][3] : null; };
    const run = (key, test, minLen, title) => {
      let st = null, last = null, peak = 0, v = 0;
      const flush = () => { if (st != null && last - st + 1 >= minLen) out.push([st, key, title(peak, v)]); st = null; };
      for (const r of rows) {
        const k = kmhAt(r.ts), hit = test(r, k);
        if (hit && st != null && r.ts - last <= 2) { last = r.ts; peak = Math.max(peak, hit); v = Math.max(v, k || 0); continue; }
        flush();
        if (hit) { st = last = r.ts; peak = hit; v = k || 0; }
      }
      flush();
    };
    run('tailgate', (r, k) => (k != null && k >= c.tailgateKmh && r.fv >= c.tailgateRatio / 100 ? r.fv : 0), 2, (p, v) => `앞차 근접 ${Math.round(v)}km/h`);
    run('pedestrian', (r, k) => (k != null && k >= 10 && r.ph >= c.pedestrianRatio / 100 ? r.ph : 0), 1, (p, v) => `보행자 근접 ${Math.round(v)}km/h`);
    return out.sort((a, b) => a[0] - b[0]);
  }
  /** 디스크 비상 정리용: 보관 안 한 가장 오래된 녹화 조각 하나. 반환: 지운 바이트 */
  function dropOldestRec() {
    const r = db.prepare('SELECT file, size FROM recs WHERE keep = 0 ORDER BY ts LIMIT 1').get(); if (!r) return 0;
    const f = recPath(r.file); if (f) try { fs.unlinkSync(f); } catch {}
    db.prepare('DELETE FROM recs WHERE file = ?').run(r.file);
    return Math.max(1, r.size);
  }
  /** 보관: 이 구간 녹화는 보존 기간·용량과 상관없이 남긴다(충격 앞뒤는 자동) */
  function setKeep(from, to, on) {
    return db.prepare('UPDATE recs SET keep = ? WHERE ts < ? AND ts + dur > ?').run(on ? 1 : 0, to, from).changes;
  }
  /** 하루 녹화 목록(타임라인용) */
  function day(dayStr) {
    const t0 = Date.parse(dayStr + 'T00:00:00+09:00') / 1000; if (!Number.isFinite(t0)) return null;
    return db.prepare('SELECT ts, dur, side, keep, plates, state FROM recs WHERE ts >= ? AND ts < ? AND dur > 0 ORDER BY ts').all(t0, t0 + 86400)
      .map((r) => ({ ts: r.ts, dur: Math.round(r.dur), side: r.side, keep: !!r.keep, plates: r.plates || 0, done: r.state === 2 }));
  }
  /** 내보내기: 구간에 걸친 조각 파일(시간 순, 한쪽 화면) */
  function filesFor(from, to, side) {
    return db.prepare('SELECT file, ts, dur FROM recs WHERE side = ? AND ts < ? AND ts + dur > ? AND dur > 0 ORDER BY ts').all(side, to, from)
      .map((r) => ({ path: recPath(r.file), ts: r.ts, dur: r.dur })).filter((x) => x.path && fs.existsSync(x.path));
  }
  /** 화면 아래 글자 띠(OSD)에서 읽힌 가짜 번호판 정리 — 상자 가운데가 띠 안이면 지움(재생 화면 기준이라 전·후방 같음) */
  function purgeOsd(band) {
    if (!(band > 0)) return 0;
    const ids = db.prepare(`SELECT DISTINCT p.id FROM plates p JOIN pbox b ON b.plate = p.plate AND b.ts BETWEEN p.ts - 3 AND p.ts + 3
      WHERE (b.y1 + b.y2) / 2 >= ?`).all(1 - band).map((r) => r.id);
    for (const id of ids) removePlate(id);
    const nb = db.prepare('DELETE FROM pbox WHERE (y1 + y2) / 2 >= ?').run(1 - band).changes;
    if (ids.length || nb) log('화면 아래 글자를 번호판으로 잘못 읽은 기록 정리', ids.length + '건');
    return ids.length;
  }
  const reread = { recsDone: 0, cropsDone: 0, cropsFixed: 0, startedAt: null };
  /** 전체 다시 읽기 시작: 녹화가 남아 있는 끝난 조각은 통째로 다시(트랙·자리 투표), 녹화가 없는 번호판은 저장된 번호판 사진으로 다시.
   *  새로 녹화되는 조각이 늘 먼저이고, 다시 읽기는 한가할 때 최신 것부터 */
  function startReread(days = 0) {
    const t = now(), from = days > 0 ? t - days * 86400 : 0;
    let recs = 0;
    for (const r of db.prepare('SELECT file FROM recs WHERE state IN (2, 3) AND dur > 0 AND ts >= ? AND EXISTS (SELECT 1 FROM plates p WHERE p.file = recs.file)').all(from)) {
      const f = recPath(r.file); if (!f || !fs.existsSync(f)) continue;
      db.prepare('UPDATE recs SET state = 0, redo = 1, tries = 0 WHERE file = ?').run(r.file); recs++;
    }
    // 녹화가 다시 읽힐 조각의 번호판은 조각이 처리하고, 나머지는 사진으로
    const crops = db.prepare(`INSERT OR IGNORE INTO pjobs (id) SELECT p.id FROM plates p WHERE p.ts >= ? AND p.img = 1 AND (p.src = 'orig' OR p.src = 'live'
      AND NOT EXISTS (SELECT 1 FROM recs r WHERE r.file = p.file AND r.redo = 1))`).run(from).changes;
    Object.assign(reread, { recsDone: 0, cropsDone: 0, cropsFixed: 0, startedAt: t });
    log('번호판 전체 다시 읽기 시작', `녹화 조각 ${recs}개 · 번호판 사진 ${crops}장`);
    return { recs, crops };
  }
  function rereadStatus() {
    const recsLeft = db.prepare('SELECT COUNT(*) AS n FROM recs WHERE redo = 1').get().n;
    const cropsLeft = db.prepare('SELECT COUNT(*) AS n FROM pjobs').get().n;
    return { ...reread, recsLeft, cropsLeft, running: recsLeft + cropsLeft > 0 };
  }
  /** 번호판 사진 다시 읽기 결과: 정밀 모델이 형식에 맞게 확실히(0.6 이상) 읽었고 예전과 다르면 고친다 */
  function doneCrops(o) {
    let fixed = 0;
    for (const x of Array.isArray(o.items) ? o.items.slice(0, 50) : []) {
      const id = Math.floor(+x.id); if (!id) continue;
      db.prepare('DELETE FROM pjobs WHERE id = ?').run(id); reread.cropsDone++;
      const plate = String(x.plate || ''), conf = Math.max(0, Math.min(1, +x.conf || 0));
      if (!/^[가-힣]{0,2}\d{2,3}[가-힣]\d{4}$/.test(plate) || conf < 0.6) {
        // 예전 인식기가 원본에서 읽은 번호인데 지금 방식으로 확인되지 않으면 번호로 보여 주지 않는다(직접 지우지는 않음)
        db.prepare("UPDATE plates SET ok = 0 WHERE id = ? AND src = 'orig' AND raw NOT LIKE 'syl:%'").run(id);
        continue;
      }
      const old = db.prepare('SELECT plate, conf, side, ts, ok FROM plates WHERE id = ?').get(id); if (!old || (old.ok && old.plate === plate)) continue;
      db.prepare('UPDATE plates SET plate = ?, conf = ?, raw = ?, ok = 1 WHERE id = ?').run(plate, conf, old.ok ? `라이브 ${old.plate} → 다시 읽음`.slice(0, 40) : 'syl:' + plate, id);
      db.prepare('UPDATE pbox SET plate = ? WHERE plate = ? AND side = ? AND ts BETWEEN ? AND ?').run(plate, old.plate, old.side, old.ts - 120, old.ts + 120);
      fixed++; reread.cropsFixed++;
    }
    if (!db.prepare('SELECT COUNT(*) AS n FROM pjobs').get().n && !db.prepare('SELECT COUNT(*) AS n FROM recs WHERE redo = 1').get().n) finishReread();
    if (fixed) broadcast({ t: 'platesFixed', fixed, added: 0, reread: true });
    return { ok: true, fixed };
  }
  function finishReread() {
    if (!reread.startedAt) return;
    const m = mergeSimilar(0);
    log('번호판 전체 다시 읽기 끝', `조각 ${reread.recsDone} · 사진 ${reread.cropsDone}(고침 ${reread.cropsFixed}) · 합침 ${m}`);
    reread.startedAt = null;
  }
  /** 이미 저장된 기록 정리: 같은 쪽 90초 안의 같은 차(글자 하나둘 다르게 읽음)를 하나로 — 더 확실한(또는 원본으로 고친) 쪽을 남기고 횟수를 더한다 */
  function mergeSimilar(sinceTs = 0) {
    const rows = db.prepare('SELECT id, ts, plate, conf, n, side, src FROM plates WHERE ok = 1 AND ts >= ? ORDER BY side, ts').all(sinceTs);
    const rank = (x) => (x.src === 'orig' ? 2 : 0) + x.conf;
    let merged = 0, open = [];
    db.exec('BEGIN');
    try {
      for (const x of rows) {
        open = open.filter((k) => k.side === x.side && x.ts - k.ts <= 90);
        const k = open.find((o) => sameCar(o.plate, x.plate));
        if (!k) { open.push({ ...x }); continue; }
        const [keep, drop] = rank(x) > rank(k) ? [x, k] : [k, x];
        db.prepare('UPDATE plates SET n = n + ?, conf = MAX(conf, ?) WHERE id = ?').run(drop.n || 1, drop.conf, keep.id);
        db.prepare('UPDATE pbox SET plate = ? WHERE plate = ? AND side = ? AND ts BETWEEN ? AND ?').run(keep.plate, drop.plate, x.side, drop.ts - 120, drop.ts + 120);
        removePlate(drop.id); merged++;
        Object.assign(k, keep === x ? x : k, { n: (k.n || 1) + (drop.n || 1), ts: Math.max(k.ts, x.ts) });
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    if (merged) log('같은 차를 다르게 읽은 번호판 기록 합침', merged + '건');
    return merged;
  }
  function removePlate(id) {
    for (const f of [imgPath(id, false), imgPath(id, true)]) if (f) try { fs.unlinkSync(f); } catch {}
    return db.prepare('DELETE FROM plates WHERE id = ?').run(id).changes;
  }

  /** 보존: 녹화는 날수·용량, 번호판은 날수 */
  function retention() {
    const c = cfg(); const t = now();
    const delRec = (r) => { const f = recPath(r.file); if (f) try { fs.unlinkSync(f); } catch {} db.prepare('DELETE FROM recs WHERE file = ?').run(r.file); };
    let removed = 0;
    for (const r of db.prepare('SELECT file FROM recs WHERE ts < ? AND keep = 0').all(t - c.liveRecDays * 86400)) { delRec(r); removed++; }
    if (c.liveRecMaxGb > 0) {
      let total = db.prepare('SELECT COALESCE(SUM(size), 0) AS s FROM recs').get().s;
      const cap = c.liveRecMaxGb * 1e9;
      if (total > cap) for (const r of db.prepare('SELECT file, size FROM recs WHERE keep = 0 ORDER BY ts').all()) { if (total <= cap) break; delRec(r); total -= r.size; removed++; }
    }
    for (const p of db.prepare('SELECT id FROM plates WHERE ts < ?').all(t - c.plateDays * 86400)) removePlate(p.id);
    db.prepare('DELETE FROM objs WHERE ts < ?').run(t - c.liveRecDays * 86400);
    db.prepare('DELETE FROM pbox WHERE ts < ?').run(t - c.liveRecDays * 86400);
    for (const d of safeList(plateDir)) { try { if (!fs.readdirSync(path.join(plateDir, d)).length) fs.rmdirSync(path.join(plateDir, d)); } catch {} }
    if (removed) log('서버 녹화 정리', `${removed}개`);
    return removed;
  }

  function stats() {
    const r = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes, MIN(ts) AS first, MAX(ts + dur) AS last, SUM(state = 0 AND dur > 0) AS queued, SUM(state = 3) AS failed FROM recs').get();
    const p = db.prepare('SELECT COALESCE(SUM(ok), 0) AS n, COUNT(DISTINCT CASE WHEN ok = 1 THEN plate END) AS uniq, COALESCE(SUM(ok = 0), 0) AS unread FROM plates').get();
    const cj = db.prepare('SELECT SUM(state IN (0, 2)) AS waiting, SUM(state = 3) AS done FROM cjobs').get();
    return { reread: rereadStatus(), clips: cj, recs: r, plates: p, worker: status.worker, workerAlive: !!status.worker && now() - status.worker < 120, lastDone: status.lastDone, lastError: status.lastError };
  }

  return { startReread, rereadStatus, mergeSimilar, purgeOsd, queuePhoto, queueCut, cutPath, dropOldestRec, queueClip, applyOsd, boxRange, hazards, setKeep, day, filesFor, lastWriteAge, scan, next, done, list, plateList, objsRange, removePlate, retention, stats, checkToken, imgPath, recPath, setSideHint: (f) => { sideHint = f; }, token: () => token };
}

function normPlate(v) { const t = String(v || '').replace(/[\s-]/g, ''); return /^[가-힣]{0,2}\d{2,3}[가-힣]\d{4}$/.test(t) ? t : ''; }
/** 같은 길이 구간과 한 글자까지 다르거나(오인식), 그대로 들어 있으면 */
function nearMatch(plate, q) {
  if (plate.includes(q)) return true;
  if (q.length < 4 || plate.length < q.length) return false;
  for (let i = 0; i + q.length <= plate.length; i++) {
    let d = 0; for (let j = 0; j < q.length && d < 2; j++) if (plate[i + j] !== q[j]) d++;
    if (d <= 1) return true;
  }
  return false;
}
/** 같은 차를 다르게 읽은 것(지역명 무시): 한 글자 다름 · 뒤 4자리 같고 두 글자까지 다름 · 앞자리 빠짐 · 한글+뒤 4자리 같음(2↔3자리 앞번호) */
function sameCar(a, b) {
  a = String(a || '').replace(/^[가-힣]{2}(?=\d)/, ''); b = String(b || '').replace(/^[가-힣]{2}(?=\d)/, '');
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length === b.length) {
    let d = 0; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d++;
    return d <= 1 || (d <= 2 && a.slice(-4) === b.slice(-4));
  }
  const [sh, lo] = a.length < b.length ? [a, b] : [b, a];
  return lo.length - sh.length === 1 && (lo.endsWith(sh) || lo.slice(-5) === sh.slice(-5));
}
function distM(a, b) { const R = 6371e3, r = Math.PI / 180; const x = (b.lon - a.lon) * r * Math.cos(((a.lat + b.lat) / 2) * r), y = (b.lat - a.lat) * r; return Math.hypot(x, y) * R; }

module.exports = { create, OBJ_KEYS, normPlate, nearMatch, sameCar };
