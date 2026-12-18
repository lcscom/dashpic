'use strict';
// 내장 SQLite(Node 22 node:sqlite). 위치·주행·클립·이벤트·지오펜스를 한 파일에 보관한다.
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');

function open(dataDir) {
  const file = path.join(dataDir, 'dashpic.db');
  const fresh = !fs.existsSync(file);
  const db = new DatabaseSync(file);
  // 다른 연결(백업 스크립트·sqlite3 CLI)이 잠깐 잠가도 바로 실패하지 않게
  db.exec('PRAGMA busy_timeout = 5000');
  // 지운 만큼 파일이 줄어들도록(점진 VACUUM). 새 DB거나 작은 기존 DB면 한 번 전환한다.
  if (db.prepare('PRAGMA auto_vacuum').get().auto_vacuum !== 2) {
    let size = 0; try { size = fs.statSync(file).size; } catch {}
    if (fresh || size < 256e6) { db.exec('PRAGMA auto_vacuum = INCREMENTAL'); if (!fresh) db.exec('VACUUM'); }
  }
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS gps (
      ts INTEGER NOT NULL, src TEXT NOT NULL, fix INTEGER NOT NULL,
      lat REAL, lon REAL, kmh REAL, acc REAL, bearing REAL, alt REAL, clip TEXT, raw TEXT,
      PRIMARY KEY (src, ts)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS gps_clip ON gps(clip);
    CREATE INDEX IF NOT EXISTS gps_ts ON gps(ts);
    CREATE INDEX IF NOT EXISTS gps_lat ON gps(lat);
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
    CREATE INDEX IF NOT EXISTS clips_day ON clips(day, ts);
    CREATE INDEX IF NOT EXISTS clips_kind_ts ON clips(kind, ts);
    CREATE INDEX IF NOT EXISTS clips_phone ON clips(on_phone);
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
  // 이후에 더한 열(이미 있으면 오류 → 무시)
  for (const q of ['ALTER TABLE trips ADD COLUMN tag TEXT', 'ALTER TABLE trips ADD COLUMN note TEXT', 'ALTER TABLE clips ADD COLUMN lite INTEGER NOT NULL DEFAULT 0', 'ALTER TABLE geofences ADD COLUMN profile TEXT', 'ALTER TABLE clips ADD COLUMN tier TEXT', 'ALTER TABLE clips ADD COLUMN car TEXT', 'ALTER TABLE trips ADD COLUMN car TEXT', 'ALTER TABLE gps ADD COLUMN car TEXT', 'ALTER TABLE alerts ADD COLUMN car TEXT', 'ALTER TABLE geofences ADD COLUMN car TEXT']) { try { db.exec(q); } catch {} }
  const kvGet = db.prepare('SELECT v FROM kv WHERE k = ?');
  const kvSet = db.prepare('INSERT INTO kv(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v');
  db.kv = {
    get(k) { const r = kvGet.get(k); if (!r) return null; try { return JSON.parse(r.v); } catch { return null; } },
    set(k, v) { kvSet.run(k, JSON.stringify(v)); },
  };
  /** 트랜잭션(중첩 호출 시 바깥 트랜잭션에 합류) */
  db.tx = (fn) => {
    if (db.isTransaction) return fn();
    db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
  };
  /** 상태 확인용 */
  db.ping = () => { try { return db.prepare('SELECT 1 x').get().x === 1; } catch { return false; } };
  /** 주기 정비: WAL 체크포인트·빈 페이지 반환·통계 갱신 */
  db.maintain = () => {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.exec('PRAGMA incremental_vacuum(20000)');
    db.exec('PRAGMA optimize');
  };
  return db;
}

module.exports = { open };
