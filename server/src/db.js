'use strict';
// 내장 SQLite(Node 22 node:sqlite). 위치·주행·클립·이벤트·지오펜스를 한 파일에 보관한다.
const { DatabaseSync } = require('node:sqlite');
const path = require('path');

function open(dataDir) {
  const db = new DatabaseSync(path.join(dataDir, 'dashpic.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS gps (
      ts INTEGER NOT NULL, src TEXT NOT NULL, fix INTEGER NOT NULL,
      lat REAL, lon REAL, kmh REAL, acc REAL, bearing REAL, alt REAL, clip TEXT, raw TEXT,
      PRIMARY KEY (src, ts)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS gps_clip ON gps(clip);
    CREATE INDEX IF NOT EXISTS gps_ts ON gps(ts);
    CREATE TABLE IF NOT EXISTS trips (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      start_ts INTEGER NOT NULL, end_ts INTEGER NOT NULL,
      dist_m REAL NOT NULL DEFAULT 0, max_kmh REAL NOT NULL DEFAULT 0, moving_s INTEGER NOT NULL DEFAULT 0,
      start_lat REAL, start_lon REAL, end_lat REAL, end_lon REAL, events INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS trips_start ON trips(start_ts);
    CREATE TABLE IF NOT EXISTS clips (
      name TEXT PRIMARY KEY, counter INTEGER NOT NULL, kind TEXT NOT NULL, cam TEXT NOT NULL,
      ts INTEGER NOT NULL, day TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0,
      on_phone INTEGER NOT NULL DEFAULT 0, on_server INTEGER NOT NULL DEFAULT 0, poster INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS clips_ts ON clips(ts);
    CREATE TABLE IF NOT EXISTS alerts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, type TEXT NOT NULL, level TEXT NOT NULL,
      title TEXT NOT NULL, detail TEXT, lat REAL, lon REAL, clip TEXT
    );
    CREATE INDEX IF NOT EXISTS alerts_ts ON alerts(ts);
    CREATE TABLE IF NOT EXISTS geofences (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL,
      radius_m REAL NOT NULL, on_enter INTEGER NOT NULL DEFAULT 1, on_exit INTEGER NOT NULL DEFAULT 1,
      inside INTEGER
    );
    CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
  `);
  const kvGet = db.prepare('SELECT v FROM kv WHERE k = ?');
  const kvSet = db.prepare('INSERT INTO kv(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v');
  db.kv = {
    get(k) { const r = kvGet.get(k); return r ? JSON.parse(r.v) : null; },
    set(k, v) { kvSet.run(k, JSON.stringify(v)); },
  };
  return db;
}

module.exports = { open };
