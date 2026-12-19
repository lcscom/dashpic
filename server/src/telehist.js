'use strict';
// 주행 기록 시뮬레이터용 텔레메트리 이력: 폰이 대시캠에서 10초마다 읽는 상태(getdvrstate·getsdstate·getadasattr·
// getgpsstatus·gettpmsinfo·getusbsupplystate·getparkingattr …)와 폰 기능 상태(ADAS 프로필·주차·조용한 모드 …)를
// '바뀐 값만' 시각과 함께 쌓는다(값은 다음 변경까지 유지 → 저장량이 작다). 재생할 때는 t 시점의 값 = t 이전 마지막 변경.
//   키 = 명령.경로(예: getdvrstate.Result.recstate), 값 = 짧은 문자열·숫자. 배열은 길이만(위성 목록 등)
const { now } = require('./util');

const SKIP = /^(getsystime|getfilecount|getcapability|getdvrlog|getEdogVersion)\b|\.ResultCode$|(^|\.)(time|timestamp|systime|date|ts)$/i;
const MAXKEYS = 300, MAXVAL = 80;

function flatten(o, pre, out, depth = 0) {
  if (out.size >= MAXKEYS) return out;
  if (o == null) return out;
  if (Array.isArray(o)) { out.set(pre + '.length', String(o.length)); return out; }
  if (typeof o === 'object') {
    if (depth >= 4) return out;
    for (const [k, v] of Object.entries(o)) if (/^[\w-]{1,40}$/.test(k)) flatten(v, pre ? `${pre}.${k}` : k, out, depth + 1);
    return out;
  }
  const v = typeof o === 'number' ? String(+o.toFixed(4)) : String(o);
  if (v.length <= MAXVAL && !SKIP.test(pre)) out.set(pre, v);
  return out;
}

function create({ db }) {
  db.exec(`CREATE TABLE IF NOT EXISTS tele (ts INTEGER NOT NULL, k TEXT NOT NULL, v TEXT, PRIMARY KEY (k, ts));
           CREATE INDEX IF NOT EXISTS tele_ts ON tele(ts);`);
  const ins = db.prepare('INSERT OR REPLACE INTO tele(ts, k, v) VALUES (?, ?, ?)');
  let last = null;   // 키 → 마지막 값(첫 사용 때 DB에서)
  const loadLast = () => {
    last = new Map();
    for (const r of db.prepare('SELECT k, v FROM tele t WHERE ts = (SELECT MAX(ts) FROM tele WHERE k = t.k)').all()) last.set(r.k, r.v);
  };
  /** 바뀐 값만 기록. 반환: 기록한 개수 */
  function record(ts, prefix, data) {
    if (!last) loadLast();
    if (!Number.isFinite(ts) || ts <= 0) ts = now();
    const m = flatten(data, prefix, new Map());
    let n = 0;
    db.exec('BEGIN');
    try {
      for (const [k, v] of m) if (last.get(k) !== v) { ins.run(ts, k, v); last.set(k, v); n++; }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return n;
  }
  /** [from, to) 구간: 키별 [[ts, 값], …] — 첫 항목은 from 이전 마지막 값(구간 시작 때의 상태) */
  function range(from, to) {
    const out = {};
    for (const r of db.prepare('SELECT k, v, MAX(ts) ts FROM tele WHERE ts < ? GROUP BY k').all(from)) out[r.k] = [[r.ts, r.v]];
    for (const r of db.prepare('SELECT ts, k, v FROM tele WHERE ts >= ? AND ts < ? ORDER BY ts LIMIT 50000').all(from, to)) (out[r.k] ||= []).push([r.ts, r.v]);
    return out;
  }
  const prune = (before) => db.prepare('DELETE FROM tele WHERE ts < ? AND (k, ts) NOT IN (SELECT k, MAX(ts) FROM tele GROUP BY k)').run(before).changes;
  return { record, range, prune, flatten: (o, p) => Object.fromEntries(flatten(o, p, new Map())) };
}

/** GPS로 본 운전 이벤트(급가속·급제동·과속): 연속 두 점의 속도 변화율 */
function harsh(pts, { accel = 11, brake = -11, speeding = 0 } = {}) {   // km/h/초 기준(대략 0.3g)
  const out = [];
  for (let i = 1; i < pts.length; i++) {
    const [t0, , , v0] = pts[i - 1], [t1, , , v1] = pts[i];
    const dt = t1 - t0;
    if (v0 == null || v1 == null || dt <= 0 || dt > 3) continue;
    const a = (v1 - v0) / dt;
    if (a <= brake) out.push([t1, 'brake', `급제동 ${Math.round(v0)}→${Math.round(v1)}km/h`]);
    else if (a >= accel) out.push([t1, 'accel', `급가속 ${Math.round(v0)}→${Math.round(v1)}km/h`]);
    if (speeding > 0 && v1 > speeding && v0 <= speeding) out.push([t1, 'speed', `${speeding}km/h 넘음(${Math.round(v1)})`]);
  }
  // 같은 종류가 5초 안에 이어지면 하나로
  return out.filter((e, i) => !out.slice(0, i).some((p) => p[1] === e[1] && e[0] - p[0] < 5));
}

module.exports = { create, harsh, flatten };
