'use strict';
// 서버 운영: 2 DB 백업  3 무거운 작업 큐(DB에 기록, 재시작 후 이어서, 재시도·실패 알림)  5 서버 상태·디스크 경보
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { now, kstDay } = require('./util');
const offsite = require('./offsite');

const BK_RE = /^dashpic-\d{8}-\d{6}\.db$/;
const KST = 9 * 3600;

function create({ db, env, cfg, alerts, media, logs, log }) {
  const kv = (k, d) => db.kv.get(k) ?? d;
  const localBk = path.join(env.DATA_DIR, 'backups');

  // ---------------- 2 백업 ----------------
  /** 백업 위치: 설정한 폴더(기본 /backup — compose가 호스트 /opt/dashpic/backup을 붙임)에 쓸 수 있으면 거기, 아니면 데이터 폴더 */
  function bkDir() {
    const want = cfg().backupDir;
    if (want) { try { fs.mkdirSync(want, { recursive: true }); fs.accessSync(want, fs.constants.W_OK); return want; } catch {} }
    fs.mkdirSync(localBk, { recursive: true });
    return localBk;
  }
  /** 일관된 사본: SQLite VACUUM INTO(쓰는 중에도 안전) → 무결성 확인 → 오래된 것 정리 */
  function backup(why = 'manual') {
    const dir = bkDir();
    const stamp = new Date((now() + KST) * 1000).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const name = `dashpic-${stamp}.db`, file = path.join(dir, name), tmp = file + '.tmp';
    const t0 = Date.now();
    try {
      fs.rmSync(tmp, { force: true });
      db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
      const { DatabaseSync } = require('node:sqlite');
      const chk = new DatabaseSync(tmp, { readOnly: true });
      const r = chk.prepare('PRAGMA quick_check').get(); chk.close();
      if (Object.values(r)[0] !== 'ok') throw new Error('무결성 확인 실패');
      fs.renameSync(tmp, file);
      const keep = cfg().backupKeep;
      const all = list(dir);
      for (const old of all.slice(keep)) fs.rmSync(path.join(dir, old.file), { force: true });
      const info = { file: name, dir, size: fs.statSync(file).size, ms: Date.now() - t0, why, ts: now() };
      db.kv.set('lastBackup', info);
      log('백업 완료', name, Math.round(info.size / 1e6) + 'MB', dir);
      if (offsite.target(cfg()) && cfg().offsitePass) add('offsite', { file }, 'offsite:' + name);   // 5차 5 외부 사본(재시도는 작업 큐가)
      return info;
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      db.kv.set('lastBackup', { error: e.message, ts: now(), why });
      log('백업 실패', e.message);
      alerts.raise({ type: 'backup', level: 'warn', title: '서버 백업 실패', detail: e.message, dedupe: 6 * 3600 });
      return { error: e.message };
    }
  }
  function list(dir = bkDir()) {
    try {
      return fs.readdirSync(dir).filter((f) => BK_RE.test(f)).map((f) => ({ file: f, size: fs.statSync(path.join(dir, f)).size }))
        .sort((a, b) => b.file.localeCompare(a.file));
    } catch { return []; }
  }
  const backupFile = (name) => (BK_RE.test(name) ? path.join(bkDir(), name) : null);

  // ---------------- 3 작업 큐 ----------------
  const handlers = {};
  const MAX_TRIES = 3;
  let running = false;
  const jobs = () => kv('jobs', []);
  const saveJobs = (l) => db.kv.set('jobs', l);
  function upd(id, patch) { const l = jobs(); const j = l.find((x) => x.id === id); if (j) Object.assign(j, patch, { updated: now() }); saveJobs(l); return j; }
  /** type별 처리 함수 등록. fn(args) → true(성공) / false·throw(실패) */
  const register = (type, fn, title) => { handlers[type] = { fn, title }; };
  function add(type, args, key) {
    const l = jobs();
    if (key && l.some((j) => j.key === key && (j.state === 'queued' || j.state === 'running'))) return null;   // 같은 일은 한 번
    const j = { id: crypto.randomBytes(4).toString('hex'), type, key: key || null, args, state: 'queued', tries: 0, err: null, created: now(), updated: now(), next: 0 };
    l.push(j);
    // 끝난 작업은 최근 100개만
    const done = l.filter((x) => x.state === 'done' || x.state === 'failed');
    const drop = new Set(done.slice(0, Math.max(0, done.length - 100)).map((x) => x.id));
    saveJobs(l.filter((x) => !drop.has(x.id)));
    setImmediate(pump);
    return j;
  }
  async function pump() {
    if (running) return;
    running = true;
    try {
      for (;;) {
        const j = jobs().find((x) => x.state === 'queued' && (x.next || 0) <= now());
        if (!j) break;
        const h = handlers[j.type];
        if (!h) { upd(j.id, { state: 'failed', err: '처리기 없음' }); continue; }
        upd(j.id, { state: 'running', tries: j.tries + 1 });
        let ok = false, err = null;
        try { ok = (await h.fn(j.args)) !== false; } catch (e) { err = e.message; }
        if (ok) { upd(j.id, { state: 'done', err: null }); continue; }
        err = err || '실패';
        if (j.tries + 1 >= MAX_TRIES) {
          upd(j.id, { state: 'failed', err });
          alerts.raise({ type: 'job', level: 'warn', title: `${h.title || j.type} 작업 실패`, detail: `${MAX_TRIES}번 시도 · ${err}`, dedupe: 600 });
        } else upd(j.id, { state: 'queued', err, next: now() + 60 * (j.tries + 1) });   // 1분, 2분 뒤 다시
      }
    } finally { running = false; }
  }
  /** 시작할 때: 하던 작업은 다시 대기로(재시작 전에 끊긴 것) */
  function resume() {
    const l = jobs(); let n = 0;
    for (const j of l) if (j.state === 'running') { j.state = 'queued'; n++; }
    saveJobs(l);
    if (n) log('작업 재개', n + '개');
    setImmediate(pump);
  }
  function retry(id) { const j = upd(id, { state: 'queued', tries: 0, next: 0, err: null }); setImmediate(pump); return !!j; }

  // ---------------- 5차 5 외부 사본·복원 점검 ----------------
  const TABLES = ['clips', 'trips', 'gps', 'alerts', 'kv'];
  /** SQLite 파일을 읽기 전용으로 열어 전체 무결성 검사 + 표별 행 수 */
  function inspect(file) {
    const { DatabaseSync } = require('node:sqlite');
    const d = new DatabaseSync(file, { readOnly: true });
    try {
      const ic = Object.values(d.prepare('PRAGMA integrity_check').get())[0];
      const counts = {};
      for (const t of TABLES) { try { counts[t] = d.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n; } catch { counts[t] = null; } }
      const admin = (() => { try { return !!d.prepare("SELECT 1 FROM kv WHERE k = 'admin'").get(); } catch { return false; } })();
      return { ok: ic === 'ok' && admin && TABLES.every((t) => counts[t] !== null), integrity: ic, counts, admin };
    } finally { d.close(); }
  }
  const liveCounts = () => Object.fromEntries(TABLES.map((t) => { try { return [t, db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n]; } catch { return [t, null]; } }));
  async function pushOffsite({ file }) {
    const c = cfg(), t = offsite.target(c);
    if (!t || !c.offsitePass) return true;   // 그사이 꺼짐
    if (!fs.existsSync(file)) throw new Error('백업 파일이 없어짐(보관 개수로 정리됨)');
    const name = path.basename(file) + '.enc', tmp = path.join(env.DATA_DIR, 'tmp-' + name);
    const t0 = Date.now();
    try {
      await offsite.encryptFile(file, tmp, c.offsitePass);
      await t.put(name, tmp);
      const size = fs.statSync(tmp).size;
      const all = (await t.list()).filter((x) => offsite.ENC_RE.test(x.file)).sort((a, b) => b.file.localeCompare(a.file));
      for (const old of all.slice(c.offsiteKeep)) await t.del(old.file).catch((e) => log('외부 사본 정리 실패', old.file, e.message));
      db.kv.set('lastOffsite', { file: name, size, ms: Date.now() - t0, ts: now(), type: c.offsiteType, count: Math.min(all.length, c.offsiteKeep) });
      log('외부 사본 올림', name, c.offsiteType);
      return true;
    } catch (e) { db.kv.set('lastOffsite', { error: e.message, ts: now(), type: c.offsiteType }); throw e; }
    finally { fs.rmSync(tmp, { force: true }); }
  }
  register('offsite', pushOffsite, '백업 외부 사본');

  /** 복원 점검: 최신 로컬 백업과(설정돼 있으면) 최신 외부 사본을 실제로 풀어 열어 본다 */
  async function restoreCheck(why = 'manual') {
    const live = liveCounts();
    const judge = (r) => { if (!r.ok) return r; const shrink = TABLES.filter((k) => live[k] > 0 && r.counts[k] === 0); return shrink.length ? { ...r, ok: false, err: '비어 있는 표: ' + shrink.join(', ') } : r; };
    const out = { ts: now(), why, live };
    const lf = list()[0];
    if (!lf) out.local = { ok: false, err: '로컬 백업 없음' };
    else { try { out.local = { file: lf.file, ...judge(inspect(path.join(bkDir(), lf.file))) }; } catch (e) { out.local = { file: lf.file, ok: false, err: e.message }; } }
    const c = cfg(), t = offsite.target(c);
    if (t && c.offsitePass) {
      const enc = path.join(env.DATA_DIR, 'tmp-rc.enc'), plain = path.join(env.DATA_DIR, 'tmp-rc.db');
      try {
        const latest = (await t.list()).filter((x) => offsite.ENC_RE.test(x.file)).sort((a, b) => b.file.localeCompare(a.file))[0];
        if (!latest) out.remote = { ok: false, err: '외부 사본 없음' };
        else {
          await t.get(latest.file, enc);
          await offsite.decryptFile(enc, plain, c.offsitePass);
          out.remote = { file: latest.file, ...judge(inspect(plain)) };
        }
      } catch (e) { out.remote = { ok: false, err: e.message }; }
      finally { fs.rmSync(enc, { force: true }); fs.rmSync(plain, { force: true }); }
    }
    out.ok = !!out.local?.ok && (out.remote ? out.remote.ok : true);
    db.kv.set('restoreCheck', out);
    log('복원 점검', out.ok ? '통과' : '실패', out.local?.err || '', out.remote?.err || '');
    if (!out.ok) alerts.raise({ type: 'backup', level: 'warn', title: '백업 복원 점검 실패', detail: [out.local && !out.local.ok && `로컬: ${out.local.err || out.local.integrity}`, out.remote && !out.remote.ok && `외부: ${out.remote.err || out.remote.integrity}`].filter(Boolean).join(' · '), dedupe: 6 * 3600 });
    return out;
  }

  // ---------------- 5 상태·경보 ----------------
  function dirBytes(d) {
    let n = 0;
    try { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); n += f.isDirectory() ? dirBytes(p) : fs.statSync(p).size; } } catch {}
    return n;
  }
  function diskPct() {
    try { const s = fs.statfsSync(env.DATA_DIR); return { total: s.blocks * s.bsize, free: s.bavail * s.bsize, pct: Math.round((1 - s.bavail / s.blocks) * 100) }; } catch { return null; }
  }
  function status(extra = {}) {
    const d = diskPct();
    const l = jobs();
    let dbSize = 0; try { dbSize = fs.statSync(path.join(env.DATA_DIR, 'dashpic.db')).size; } catch {}
    return {
      ts: now(), uptimeS: Math.round(process.uptime()), node: process.version, memMb: Math.round(process.memoryUsage().rss / 1e6),
      disk: d, dbBytes: dbSize,
      dirs: { clips: media.diskInfo().clipsBytes, snaps: dirBytes(path.join(env.DATA_DIR, 'snaps')), highlights: dirBytes(path.join(env.DATA_DIR, 'highlights')),
        timelapse: dirBytes(path.join(env.DATA_DIR, 'timelapse')), backups: list().reduce((a, b) => a + b.size, 0) },
      jobs: { queued: l.filter((j) => j.state === 'queued').length, running: l.filter((j) => j.state === 'running').length, failed: l.filter((j) => j.state === 'failed').length, recent: l.slice(-30).reverse() },
      backup: { last: kv('lastBackup', null), dir: bkDir(), files: list().slice(0, 30), offsite: kv('lastOffsite', null), offsiteType: cfg().offsiteType, restoreCheck: kv('restoreCheck', null) },
      errors1h: logs.errorsSince(now() - 3600), logs: logs.recent(200),
      ...extra,
    };
  }
  /** 10분마다: 디스크 90%↑ 경보, 정해진 시각(KST)에 하루 한 번 백업 */
  function tick() {
    const d = diskPct();
    if (d && d.pct >= cfg().diskAlertPct) alerts.raise({ type: 'disk', level: d.pct >= 97 ? 'critical' : 'warn', title: `서버 디스크 ${d.pct}% 사용`, detail: `남은 공간 ${(d.free / 1e9).toFixed(1)}GB — 보존 기간·용량 상한을 줄이거나 디스크를 늘리세요`, dedupe: 6 * 3600 });
    const h = new Date((now() + KST) * 1000).getUTCHours();
    const lb = kv('lastBackup', null);
    if (cfg().backupKeep > 0 && h === cfg().backupHour && (!lb || kstDay(lb.ts) !== kstDay(now()))) backup('daily');
    // 매주 정한 요일, 백업 1시간 뒤 복원 점검
    const dow = new Date((now() + KST) * 1000).getUTCDay(), rc = kv('restoreCheck', null);
    if (cfg().restoreCheckDow >= 0 && dow === cfg().restoreCheckDow && h === (cfg().backupHour + 1) % 24 && (!rc || kstDay(rc.ts) !== kstDay(now())))
      restoreCheck('weekly').catch((e) => log('복원 점검 오류', e.message));
  }

  return { backup, list, backupFile, bkDir, register, add, resume, retry, jobs, pump, status, tick, restoreCheck, inspect };
}

module.exports = { create };
