'use strict';
// 위치 수신 → 저장, 주행(트립) 분할, 지오펜스 판정, 내 차 위치.
// 대표 위치: 카메라 GPS가 측위 중이면 그것, 10초 이상 끊기면 폰 GPS로 대체.
const { haversine, num, now } = require('./util');

const TRIP_GAP_S = 300;      // 5분 이상 위치가 끊기면 주행 종료
const TRIP_START_KMH = 8;    // 이 속도를 넘어야 새 주행 시작
const MIN_TRIP_M = 300;      // 이보다 짧은 주행은 잡음으로 보고 삭제
const MAX_MPS = 70;          // 이보다 빠른 점프(252 km/h)는 GPS 튐으로 무시

function create({ db, alerts, broadcast }) {
  const insGps = db.prepare(`INSERT OR REPLACE INTO gps(ts, src, fix, lat, lon, kmh, acc, bearing, alt, clip, raw)
                             VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
  const newTrip = db.prepare('INSERT INTO trips(start_ts, end_ts, start_lat, start_lon, end_lat, end_lon, max_kmh) VALUES(?,?,?,?,?,?,?)');
  const updTrip = db.prepare('UPDATE trips SET end_ts=?, end_lat=?, end_lon=?, dist_m=?, max_kmh=?, moving_s=? WHERE id=?');
  const delTrip = db.prepare('DELETE FROM trips WHERE id=?');
  const getTrip = db.prepare('SELECT * FROM trips WHERE id=?');
  const bumpTripEvents = db.prepare('UPDATE trips SET events = events + 1 WHERE id=?');
  const fences = db.prepare('SELECT * FROM geofences');
  const setInside = db.prepare('UPDATE geofences SET inside=? WHERE id=?');

  let lastCamFix = 0;
  let trip = null; // {id, dist, max, moving, last:{ts,lat,lon,kmh}}

  // 재시작 시 진행 중이던 주행 이어받기
  const open = db.prepare('SELECT * FROM trips ORDER BY end_ts DESC LIMIT 1').get();
  if (open && now() - open.end_ts < TRIP_GAP_S) {
    trip = { id: open.id, dist: open.dist_m, max: open.max_kmh, moving: open.moving_s, last: { ts: open.end_ts, lat: open.end_lat, lon: open.end_lon, kmh: 0 } };
  }

  function closeTrip(reason) {
    if (!trip) return;
    const row = getTrip.get(trip.id);
    if (row && row.dist_m < MIN_TRIP_M) delTrip.run(trip.id);
    else if (row) broadcast({ t: 'trip', trip: row, closed: true, reason });
    trip = null;
  }

  function tripStep(p) {
    if (trip && p.ts - trip.last.ts > TRIP_GAP_S) closeTrip('gap');
    if (!trip) {
      if ((p.kmh ?? 0) < TRIP_START_KMH) return;
      const r = newTrip.run(p.ts, p.ts, p.lat, p.lon, p.lat, p.lon, p.kmh || 0);
      trip = { id: Number(r.lastInsertRowid), dist: 0, max: p.kmh || 0, moving: 0, last: p };
      broadcast({ t: 'trip', trip: getTrip.get(trip.id), started: true });
      return;
    }
    const dt = p.ts - trip.last.ts;
    if (dt <= 0) return;
    const d = haversine(trip.last, p);
    if (d / dt > MAX_MPS) return;
    trip.dist += d;
    trip.max = Math.max(trip.max, p.kmh || 0);
    if ((p.kmh ?? d / dt * 3.6) > 3) trip.moving += dt;
    trip.last = p;
    updTrip.run(p.ts, p.lat, p.lon, trip.dist, trip.max, trip.moving, trip.id);
  }

  function fenceStep(p, replay) {
    for (const f of fences.all()) {
      const inside = haversine(f, p) <= f.radius_m ? 1 : 0;
      if (f.inside === inside) continue;
      setInside.run(inside, f.id);
      if (f.inside === null || replay) continue;      // 첫 판정·과거 데이터는 알림 없이 상태만 맞춘다
      if ((inside && f.on_enter) || (!inside && f.on_exit)) {
        alerts.raise({ type: 'geofence', level: 'warn', title: `${f.name} ${inside ? '진입' : '이탈'}`,
          detail: `반경 ${Math.round(f.radius_m)}m`, lat: p.lat, lon: p.lon, ts: p.ts, key: `fence:${f.id}:${inside}`, dedupe: 120 });
      }
    }
  }

  /** 앱이 보낸 gps 메시지 하나 처리. replay=true면 오프라인 버퍼에서 늦게 온 데이터. */
  function ingest(o, replay = false) {
    let ts = num(o.ts); if (!ts) return null;
    ts = Math.floor(ts);
    if (ts < 946684800 || ts > now() + 86400) return null;    // 2000년 이전·미래 시각(시계 오류)은 버림
    const src = o.src === 'phone' ? 'phone' : 'cam';
    const fin = (v) => { const n = num(v); return n !== null && Number.isFinite(n) ? n : null; };
    let lat = fin(o.lat), lon = fin(o.lon);
    if (lat === null || lon === null || Math.abs(lat) > 90 || Math.abs(lon) > 180) { lat = null; lon = null; }
    const fix = o.fix && lat !== null ? 1 : 0;
    const clip = typeof o.clip === 'string' && o.clip ? o.clip.slice(0, 64) : null;
    const raw = typeof o.raw === 'string' ? o.raw.slice(0, 2000) : null;
    // 진행 방향: 폰 GPS는 bearing, 대시캠은 NMEA RMC의 8번째 칸(진행 방위, 도)
    let bearing = fin(o.bearing);
    if (bearing === null && raw) { const m = /\$G[NPL]RMC,[^,]*,A,[^,]*,[NS],[^,]*,[EW],[^,]*,([\d.]+)/.exec(raw); if (m) bearing = fin(m[1]); }
    const p = { ts, src, fix, lat, lon, kmh: fin(o.kmh), acc: fin(o.acc), bearing: bearing !== null && bearing >= 0 && bearing <= 360 ? bearing : null, alt: fin(o.alt), clip };
    insGps.run(ts, src, fix, p.lat, p.lon, p.kmh, p.acc, p.bearing, p.alt, p.clip, raw);
    if (!fix) return p;
    if (src === 'cam') lastCamFix = Math.max(lastCamFix, ts);
    else if (ts - lastCamFix < 10) return p;   // 카메라 GPS가 살아 있으면 폰 위치는 기록만
    tripStep(p);
    fenceStep(p, replay);
    const car = db.kv.get('car');
    if (!car || ts >= car.ts) db.kv.set('car', { lat: p.lat, lon: p.lon, ts, src, kmh: p.kmh, parkedAt: car?.parkedAt ?? null, moving: (p.kmh || 0) > 3 });
    return p;
  }

  /** 대시캠 전원/와이파이가 꺼지면 마지막 위치를 주차 위치로 고정 */
  function markParked(reason) {
    const car = db.kv.get('car');
    if (!car) return null;
    car.parkedAt = now(); car.moving = false; car.reason = reason;
    db.kv.set('car', car);
    closeTrip('parked');
    return car;
  }
  function markDriving() {
    const car = db.kv.get('car');
    if (car && car.parkedAt) { car.parkedAt = null; db.kv.set('car', car); }
  }

  function tick() { if (trip && now() - trip.last.ts > TRIP_GAP_S) closeTrip('timeout'); }
  function currentTripId() { return trip ? trip.id : null; }
  function countEvent() { if (trip) bumpTripEvents.run(trip.id); }

  return { ingest, markParked, markDriving, tick, currentTripId, countEvent };
}

module.exports = { create, TRIP_GAP_S };
