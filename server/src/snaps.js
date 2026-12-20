'use strict';
// 스냅샷·사람 감지 장면 보관: data/snaps/<ts>-<rand>.jpg + kv 'snaps'(최근 500개 메타데이터)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { now } = require('./util');

const MAX = 500;
const FILE_RE = /^\d{10}-[0-9a-f]{6}\.jpg$/;
const ORIG_RE = /^ORIG_\d{8}-\d{6}-\d{3}_[FR]\.jpg$/;   // 폰이 따로 올리는 대시캠 원본 사진(4K)

function create({ db, env, log }) {
  const dir = path.join(env.DATA_DIR, 'snaps');
  const origDir = path.join(dir, 'orig');
  fs.mkdirSync(origDir, { recursive: true });
  const origOf = (name) => (ORIG_RE.test(name || '') ? path.join(origDir, name) : null);
  const rmSnap = (s) => { fs.rmSync(path.join(dir, s.file), { force: true }); if (s.orig) for (const f of [origOf(s.orig), origOf(s.orig) + '.part']) if (f) fs.rmSync(f, { force: true }); };
  const list = () => db.kv.get('snaps') || [];

  /** 폰이 보낸 {ts, source, note, persons, score, clip, jpg(base64)} → 메타데이터(실패 시 null) */
  function save(o) {
    if (typeof o.jpg !== 'string' || o.jpg.length < 100 || o.jpg.length > 12 << 20) return null;
    const buf = Buffer.from(o.jpg, 'base64');
    if (buf[0] !== 0xff || buf[1] !== 0xd8) { log('스냅샷 거부: JPEG 아님'); return null; }
    const ts = Number.isFinite(+o.ts) && +o.ts > 1.5e9 ? Math.floor(+o.ts) : now();
    const file = `${ts}-${crypto.randomBytes(3).toString('hex')}.jpg`;
    fs.writeFileSync(path.join(dir, file), buf);
    const s = {
      file, ts, size: buf.length,
      source: String(o.source || '').slice(0, 40), note: String(o.note || '').slice(0, 200),
      persons: Math.max(0, Math.min(99, Math.floor(+o.persons || 0))), score: Math.max(0, Math.min(100, Math.floor(+o.score || 0))),
      clip: typeof o.clip === 'string' ? o.clip.slice(0, 64) : null,
      vehicles: Math.max(0, Math.min(99, Math.floor(+o.vehicles || 0))), repeat: !!o.repeat,
      orig: typeof o.orig === 'string' && ORIG_RE.test(o.orig) ? o.orig : null,
      motion: Math.max(0, Math.min(100, Math.round(+o.motion || 0))), loiter: Math.max(0, Math.min(86400, Math.floor(+o.loiter || 0))),
    };
    const l = [s, ...list()];
    for (const old of l.splice(MAX)) rmSnap(old);
    db.kv.set('snaps', l);
    return s;
  }

  const fileOf = (name) => (FILE_RE.test(name) ? path.join(dir, name) : null);
  function query({ persons = false, limit = 60, since = 0 } = {}) {
    return list().filter((s) => (!persons || s.persons > 0 || s.vehicles > 0) && s.ts >= since).slice(0, Math.max(1, Math.min(MAX, limit)))
      .map((s) => { if (!s.orig) return s; const st = (() => { try { return fs.statSync(origOf(s.orig)); } catch { return null; } })(); return { ...s, origSize: st ? st.size : 0 }; });
  }
  function between(a, b) { return list().filter((s) => s.ts >= a && s.ts <= b); }
  function remove(name) {
    if (!FILE_RE.test(name)) return false;
    const l = list(); const i = l.findIndex((s) => s.file === name);
    if (i < 0) return false;
    const [gone] = l.splice(i, 1); db.kv.set('snaps', l);
    rmSnap(gone);
    return true;
  }
  return { save, fileOf, origOf, query, between, remove, dir };
}

module.exports = { create };
