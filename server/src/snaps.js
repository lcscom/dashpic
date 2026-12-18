'use strict';
// 스냅샷·사람 감지 장면 보관: data/snaps/<ts>-<rand>.jpg + kv 'snaps'(최근 500개 메타데이터)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { now } = require('./util');

const MAX = 500;
const FILE_RE = /^\d{10}-[0-9a-f]{6}\.jpg$/;

function create({ db, env, log }) {
  const dir = path.join(env.DATA_DIR, 'snaps');
  fs.mkdirSync(dir, { recursive: true });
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
      motion: Math.max(0, Math.min(100, Math.round(+o.motion || 0))), loiter: Math.max(0, Math.min(86400, Math.floor(+o.loiter || 0))),
    };
    const l = [s, ...list()];
    for (const old of l.splice(MAX)) fs.rmSync(path.join(dir, old.file), { force: true });
    db.kv.set('snaps', l);
    return s;
  }

  const fileOf = (name) => (FILE_RE.test(name) ? path.join(dir, name) : null);
  function query({ persons = false, limit = 60, since = 0 } = {}) {
    return list().filter((s) => (!persons || s.persons > 0 || s.vehicles > 0) && s.ts >= since).slice(0, Math.max(1, Math.min(MAX, limit)));
  }
  function between(a, b) { return list().filter((s) => s.ts >= a && s.ts <= b); }
  function remove(name) {
    if (!FILE_RE.test(name)) return false;
    const l = list(); const i = l.findIndex((s) => s.file === name);
    if (i < 0) return false;
    l.splice(i, 1); db.kv.set('snaps', l);
    fs.rmSync(path.join(dir, name), { force: true });
    return true;
  }
  return { save, fileOf, query, between, remove, dir };
}

module.exports = { create };
