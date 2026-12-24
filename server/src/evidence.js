'use strict';
// 2차 기능(서버 쪽)
//  1 녹화 건강: 폰이 보내는 대시캠 녹화 목록(시작 시각)으로 주행 중 녹화 공백 찾기
//  2·10 증거 패키지: 충격·'지금 보존' 시각 앞뒤 구간의 클립·궤적·감지·알림 묶음 + 기한 있는 공유 링크(로그인 없이 그 묶음만)
//  4 대시캠 설정 이력: 폰이 읽은 설정을 날짜별로 보관, 대시픽이 바꾸지 않은 변경 감지
//  6 운전 점수: 폰 GPS(1초)의 속도·방향 변화로 급가속·급감속·급회전·과속
const crypto = require('crypto');
const { now, haversine } = require('./util');

const PKG_MAX = 200;
const CFG_MAX = 30;
const SECRET_KEY = /key|pass|token|secret|ssid/i;

function create({ db, cfg, alerts, log }) {
  const kv = (k, d) => db.kv.get(k) ?? d;

  // ---------------- 증거 패키지 ----------------
  const packages = () => kv('packages', []);
  const savePkgs = (l) => db.kv.set('packages', l.slice(0, PKG_MAX));

  /** 같은 시각(±60초) 패키지가 있으면 그것을 돌려준다 */
  const hooks = { create: [], remove: [] };
  function makePackage({ kind, ts, title, before = 90, after = 60, source = '' }) {
    ts = Math.floor(ts);
    const l = packages();
    const dup = l.find((p) => Math.abs(p.center - ts) <= 60 && p.kind === kind);
    if (dup) return dup;
    const p = { id: crypto.randomBytes(4).toString('hex'), kind, title: String(title).slice(0, 80), source: String(source).slice(0, 40),
      center: ts, from: ts - before, to: ts + after, created: now(), share: null, views: 0 };
    savePkgs([p, ...l]);
    log('증거 패키지', p.id, p.title);
    for (const f of hooks.create) try { f(p); } catch (e) { log('증거 패키지 후처리 오류', e.message); }
    return p;
  }
  const getPkg = (id) => packages().find((p) => p.id === id) || null;
  function updatePkg(id, f) { const l = packages(); const i = l.findIndex((p) => p.id === id); if (i < 0) return null; l[i] = f({ ...l[i] }); savePkgs(l); return l[i]; }
  /** blur: 공유 링크로는 가림본(사람 흐리게·소리 없음)만 보인다 */
  function share(id, days, opts = {}) {
    days = [1, 7, 30].includes(+days) ? +days : 7;
    return updatePkg(id, (p) => ({ ...p, share: { token: crypto.randomBytes(32).toString('hex'), expires: now() + days * 86400, days, blur: !!opts.blur } }));
  }
  const unshare = (id) => updatePkg(id, (p) => ({ ...p, share: null }));
  const removePkg = (id) => { const l = packages(); if (l.find((p) => p.id === id)?.hold) return false;   // 법적 보존 중이면 안 지움
    const n = l.filter((p) => p.id !== id); savePkgs(n); if (n.length !== l.length) for (const f of hooks.remove) try { f(id); } catch {} return n.length !== l.length; };
  /** 유효한 공유 토큰 → 패키지(만료·취소면 null). 시간 비교가 토큰 길이로 새지 않게 길이부터 확인 */
  function byToken(tok) {
    if (typeof tok !== 'string' || !/^[0-9a-f]{64}$/.test(tok)) return null;
    const p = packages().find((x) => x.share && crypto.timingSafeEqual(Buffer.from(x.share.token), Buffer.from(tok)));
    return p && p.share.expires > now() ? p : null;
  }
  const countView = (id) => updatePkg(id, (p) => ({ ...p, views: (p.views || 0) + 1 }));
  /** 보존 정리에서 빼야 할 클립 시간 구간 */
  const protectedRanges = () => packages().map((p) => [p.from - 60, p.to + 60]);

  // ---------------- 녹화 공백 ----------------
  /** 폰이 보낸 대시캠 주행 녹화 시작 시각들(전방 F·후방 R)을 합쳐 7일치 보관 → 주행 중 공백 알림 */
  function ingestRecIndex(o) {
    const cut = now() - 7 * 86400;
    const idx = kv('recIndex', { F: [], R: [] });
    for (const side of ['F', 'R']) {
      const add = (Array.isArray(o[side]) ? o[side] : []).map(Number).filter((t) => Number.isFinite(t) && t > cut && t < now() + 600).map(Math.floor);
      idx[side] = [...new Set([...(idx[side] || []).filter((t) => t > cut), ...add])].sort((a, b) => a - b);
    }
    db.kv.set('recIndex', idx);
    // 끝난 주행과 겹치는 2분 넘는 공백 → 한 번만 알림
    const done = new Set(kv('gapAlerted', []));
    const trips = db.prepare('SELECT * FROM trips WHERE end_ts >= ? ORDER BY start_ts').all(cut);
    for (const side of ['F', 'R']) {
      for (const g of gapsOf(idx[side])) {
        const t = trips.find((x) => x.start_ts < g[1] && x.end_ts > g[0]);
        if (!t) continue;
        const a = Math.max(g[0], t.start_ts), b = Math.min(g[1], t.end_ts);
        if (b - a < 120) continue;
        const key = `${side}:${g[0]}`;
        if (done.has(key)) continue;
        done.add(key);
        alerts.raise({ type: 'recgap', level: 'warn', title: `${side === 'F' ? '전방' : '후방'} 녹화 공백 ${Math.round((b - a) / 60)}분`,
          detail: `주행 중 ${new Date((a + 9 * 3600) * 1000).toISOString().slice(11, 16)}~${new Date((b + 9 * 3600) * 1000).toISOString().slice(11, 16)} (KST) 녹화 파일 없음`, key: `recgap:${key}`, dedupe: 86400 });
      }
    }
    db.kv.set('gapAlerted', [...done].slice(-500));
  }
  /** 연속 녹화 사이 빈 구간 [끝, 다음 시작] (한 파일 60초 + 여유 30초 넘게 빈 것) */
  function gapsOf(starts) {
    const out = [];
    for (let i = 1; i < starts.length; i++) if (starts[i] - starts[i - 1] > 90) out.push([starts[i - 1] + 60, starts[i]]);
    return out;
  }
  /** 구간 [a,b]와 겹치는 공백(전·후방) */
  function gapsIn(a, b) {
    const idx = kv('recIndex', { F: [], R: [] });
    const res = [];
    for (const side of ['F', 'R']) {
      const s = idx[side] || [];
      if (!s.length || s[0] > b || s.at(-1) < a) continue;   // 이 구간 목록이 없으면 판단하지 않음
      for (const g of gapsOf(s)) if (g[0] < b && g[1] > a) res.push({ side, from: Math.max(g[0], a), to: Math.min(g[1], b) });
    }
    return res;
  }

  // ---------------- 대시캠 설정 이력 ----------------
  /** 응답 문자열들 → 평평한 키:값 (비밀 값 제외) */
  function flatten(data) {
    const flat = {};
    for (const [cgi, txt] of Object.entries(data || {})) {
      if (typeof txt !== 'string') continue;
      for (const m of txt.matchAll(/"([A-Za-z_][\w]{0,40})"\s*:\s*(?:"([^"\\]{0,40})"|(-?[\d.]{1,16}))/g)) {
        if (SECRET_KEY.test(m[1])) continue;
        flat[`${cgi.replace(/\.cgi$/, '')}.${m[1]}`] = m[2] ?? m[3];
      }
    }
    return flat;
  }
  function ingestCamCfg(o) {
    const flat = flatten(o.data);
    if (!Object.keys(flat).length) return null;
    const hist = kv('camCfg', []);
    const prev = hist[0]?.flat;
    const CLOCK = /(^|\.)(systime|time|timestamp|date|ts)$/i;   // 시각은 늘 바뀌므로 설정 변경이 아님
    const diff = prev ? Object.keys({ ...prev, ...flat }).filter((k) => !CLOCK.test(k) && k in prev && k in flat && prev[k] !== flat[k]).map((k) => ({ key: k, from: prev[k], to: flat[k] })) : [];
    const entry = { ts: now(), reason: String(o.reason || '').slice(0, 20), flat, diff };
    if (!prev || diff.length || o.reason === 'manual' || now() - hist[0].ts > 86400) db.kv.set('camCfg', [entry, ...hist].slice(0, CFG_MAX));
    if (diff.length && o.reason !== 'after-change' && cfg().phone.features.cfgWatch) {
      alerts.raise({ type: 'camcfg', level: 'warn', title: `대시캠 설정 변경 감지 ${diff.length}개`,
        detail: diff.slice(0, 8).map((d) => `${d.key}: ${d.from} → ${d.to}`).join(', '), dedupe: 600 });
    }
    return entry;
  }
  const camCfg = () => kv('camCfg', []);

  // ---------------- 운전 점수 ----------------
  /** 폰 GPS(1초 간격) → 급가속·급감속(초당 11km/h)·급회전(가로 0.4g)·과속(기준 30초 이상) */
  function driveScore(a, b) {
    const pts = db.prepare("SELECT ts, lat, lon, kmh, bearing FROM gps WHERE src = 'phone' AND fix = 1 AND ts >= ? AND ts <= ? ORDER BY ts").all(a, b);
    const limit = cfg().scoreSpeedKmh;
    const ev = [];
    let distM = 0, overSince = null;
    const last = (type, ts) => ev.length && ev.at(-1).type === type && ts - ev.at(-1).ts < 5;   // 같은 동작을 여러 번 세지 않게
    for (let i = 1; i < pts.length; i++) {
      const p = pts[i - 1], q = pts[i], dt = q.ts - p.ts;
      if (dt <= 0 || dt > 2 || p.kmh == null || q.kmh == null) { overSince = null; continue; }
      distM += haversine(p, q);
      const dv = (q.kmh - p.kmh) / dt;
      if (dv >= 11 && !last('accel', q.ts)) ev.push({ type: 'accel', ts: q.ts, lat: q.lat, lon: q.lon, v: +dv.toFixed(1) });
      if (dv <= -11 && !last('brake', q.ts)) ev.push({ type: 'brake', ts: q.ts, lat: q.lat, lon: q.lon, v: +dv.toFixed(1) });
      if (p.bearing != null && q.bearing != null && q.kmh > 15) {
        let db_ = Math.abs(q.bearing - p.bearing); if (db_ > 180) db_ = 360 - db_;
        const lat = (q.kmh / 3.6) * (db_ * Math.PI / 180) / dt / 9.81;   // 가로 가속도(g)
        if (lat >= 0.4 && db_ < 90 && !last('turn', q.ts)) ev.push({ type: 'turn', ts: q.ts, lat: q.lat, lon: q.lon, v: +lat.toFixed(2) });
      }
      if (q.kmh > limit) {
        if (overSince == null) overSince = q.ts;
        else if (q.ts - overSince === 30) ev.push({ type: 'speed', ts: q.ts, lat: q.lat, lon: q.lon, v: Math.round(q.kmh) });
      } else overSince = null;
    }
    const n = (t) => ev.filter((e) => e.type === t).length;
    const per10 = distM > 500 ? 10000 / Math.max(distM, 5000) : 0;   // 짧은 주행에서 한 번의 실수가 점수를 다 깎지 않게 5km 미만은 5km로
    const penalty = (n('accel') + n('brake') + n('turn')) * per10 * 4 + n('speed') * 5;
    return { points: pts.length, distM: Math.round(distM), score: pts.length < 30 ? null : Math.max(0, Math.round(100 - penalty)),
      accel: n('accel'), brake: n('brake'), turn: n('turn'), speeding: n('speed'), limitKmh: limit, events: ev.slice(0, 300) };
  }

  /** 법적 보존 표시(켜면 지우기 막힘) */
  const setHold = (id, on, reason) => updatePkg(id, (p) => ({ ...p, hold: on ? { at: now(), reason } : null }));
  return { setHold, onCreate: (f) => hooks.create.push(f), onRemove: (f) => hooks.remove.push(f), makePackage, getPkg, packages, share, unshare, removePkg, byToken, countView, protectedRanges,
    ingestRecIndex, gapsIn, gapsOf, ingestCamCfg, camCfg, flatten, driveScore };
}

module.exports = { create };
