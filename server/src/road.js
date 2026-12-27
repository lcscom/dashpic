'use strict';
// 주행 안내(테슬라픽에서 옮김): 단속 카메라·구간단속·제한속도·휴게소·충전소·돌발·경로 안내.
//   서버가 폰·대시캠 GPS 로 한 번만 계산해 차 화면(/car)·웹·폰 음성이 같은 안내를 쓴다(테슬라 브라우저의 GPS 가 필요 없음).
//   단속 자료: 공공데이터포털 '전국무인교통단속카메라표준데이터'(인증키 또는 CSV) + OpenStreetMap + 내가 넣은 지점.
const { haversine, num, now } = require('./util');

const rad = Math.PI / 180;
const brg = (a, b) => { const y = Math.sin((b.lon - a.lon) * rad) * Math.cos(b.lat * rad), x = Math.cos(a.lat * rad) * Math.sin(b.lat * rad) - Math.sin(a.lat * rad) * Math.cos(b.lat * rad) * Math.cos((b.lon - a.lon) * rad); return (Math.atan2(y, x) / rad + 360) % 360; };
const adiff = (a, b) => Math.abs(((a - b + 540) % 360) - 180);
/** 점 p 를 선분 a-b 에 내린 거리(m)와 위치(0~1) */
function proj(p, a, b) { const k = Math.cos(a[0] * rad) * 111320, bx = (b[1] - a[1]) * k, by = (b[0] - a[0]) * 110540, px = (p.lon - a[1]) * k, py = (p.lat - a[0]) * 110540, L = bx * bx + by * by; const t = L ? Math.max(0, Math.min(1, (px * bx + py * by) / L)) : 0; return { d: Math.hypot(px - bx * t, py - by * t), t }; }

const TYPE = { fixed: '과속 단속', signal: '신호 단속', signal_speed: '신호·과속 단속', section: '구간단속', section_start: '구간단속 시작', section_end: '구간단속 끝', mobile: '이동식 단속', lane: '전용차로 단속', etc: '단속' };
const SPEED = new Set(['fixed', 'signal_speed', 'section', 'section_start', 'section_end', 'mobile']);
const isSec = (c) => /^section/.test(c.type);
// 무인단속 과태료(승용차, 참고용 어림. 실제 부과액은 다를 수 있음): [초과 km/h 이하, 일반, 어린이보호구역]
const FINE = [[20, 40000, 70000], [40, 70000, 100000], [60, 100000, 130000], [Infinity, 130000, 160000]];
const fineOf = (over, child) => (over > 0 ? FINE.find((x) => over <= x[0])[child ? 2 : 1] : 0);

// ======================= 자료 읽기 =======================
const PICK = { lat: ['latitude', '위도'], lon: ['longitude', '경도'], lim: ['lmttVe', '제한속도'], kind: ['regltSe', '단속구분'], sec: ['regltSctnLcSe', '단속구간위치구분'], len: ['ovrspdRegltSctnLt', '과속단속구간길이'], zone: ['prtcareaType', '보호구역구분'], place: ['itlpc', '설치장소'], id: ['mnlssRegltCameraManageNo', '무인교통단속카메라관리번호'] };
const val = (r, k) => { for (const n of PICK[k]) if (r[n] != null) return String(r[n]).trim(); return ''; };
/** 표준데이터 한 줄 → 단속 지점(주정차 등은 null). 코드: 단속 01 속도·02 신호·03 통행위반·04 주정차 / 구간 01 시점·02 종점 / 구역 01 노인·02 어린이 */
function fromStd(r, i) {
  const lat = parseFloat(val(r, 'lat')), lon = parseFloat(val(r, 'lon')); if (!(lat > 32 && lat < 39.5 && lon > 124 && lon < 132)) return null;
  const kind = val(r, 'kind'), codes = new Set((kind.match(/\d+/g) || []).map(Number)), sec = val(r, 'sec'), zr = val(r, 'zone'), place = val(r, 'place');
  const speed = codes.has(1) || /속도|과속/.test(kind), signal = codes.has(2) || /신호/.test(kind);
  if (!speed && !signal && (codes.has(4) || /주정차|주차/.test(kind))) return null;
  const lim = parseInt(val(r, 'lim'), 10) || null, L = parseFloat(val(r, 'len')) || 0, len = L > 0 ? Math.round(L < 100 ? L * 1000 : L) : 0;
  const s1 = /시작|시점/.test(sec) || +sec === 1, s2 = /종료|종점|끝/.test(sec) || +sec === 2;
  let type; if (/구간/.test(kind) || s1 || s2 || len > 0) type = s2 && !s1 ? 'section_end' : s1 ? 'section_start' : 'section'; else if (speed && signal) type = 'signal_speed'; else if (speed) type = 'fixed'; else if (signal) type = 'signal'; else if (codes.has(3) || /전용|통행|차로/.test(kind)) type = 'lane'; else type = lim ? 'fixed' : 'etc';
  return { id: 'g' + (val(r, 'id') || i) + '_' + lat.toFixed(5) + lon.toFixed(5), lat, lon, lim, type, len, zone: /어린이/.test(zr) || +zr === 2 ? 'child' : /노인/.test(zr) || +zr === 1 ? 'elder' : null, rear: /후면/.test(place + kind) ? 1 : 0, name: place.slice(0, 80), dir: null, src: '공공데이터' };
}
function parseCsv(t) {
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < t.length; i++) { const c = t[i]; if (q) { if (c === '"') { if (t[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; } else if (c === '"') q = true; else if (c === ',') { row.push(f); f = ''; } else if (c === '\n') { row.push(f); rows.push(row); row = []; f = ''; } else if (c !== '\r') f += c; }
  if (f || row.length) { row.push(f); rows.push(row); }
  const h = (rows.shift() || []).map((s) => s.replace(/^\uFEFF/, '').trim()); if (!h.some((x) => /위도|latitude/.test(x))) throw new Error('위도·경도 칸이 없습니다. "전국무인교통단속카메라표준데이터" CSV 인지 확인하세요');
  return rows.filter((r) => r.length > 3).map((r) => Object.fromEntries(h.map((k, i) => [k, r[i]])));
}
/** Overpass 응답 → 단속·장소 */
function fromOsm(els) {
  const nodes = new Map(els.filter((e) => e.type === 'node').map((e) => [e.id, e])), cams = [], poi = [], used = new Set();
  for (const e of els) if (e.type === 'relation' && e.tags?.enforcement === 'average_speed') {
    const f = nodes.get(e.members?.find((m) => m.role === 'from')?.ref), t = nodes.get(e.members?.find((m) => m.role === 'to')?.ref); if (f?.lat == null || t?.lat == null) continue;
    const lim = parseInt(e.tags.maxspeed, 10) || null, base = { lim, zone: null, rear: 0, name: e.tags.name || '', dir: Math.round(brg(f, t)), src: 'OSM' }; used.add(f.id); used.add(t.id);
    cams.push({ ...base, id: `o${e.id}s`, lat: f.lat, lon: f.lon, type: 'section_start', len: Math.round(haversine(f, t) * 1.08) }, { ...base, id: `o${e.id}e`, lat: t.lat, lon: t.lon, type: 'section_end', len: 0 });
  }
  for (const e of els) {
    const t = e.tags || {}, lat = e.lat ?? e.center?.lat, lon = e.lon ?? e.center?.lon; if (lat == null) continue;
    if (t.highway === 'speed_camera' && !used.has(e.id)) { const d = parseFloat(t.direction); cams.push({ id: 'o' + e.id, lat, lon, lim: parseInt(t.maxspeed, 10) || null, type: 'fixed', len: 0, zone: null, rear: 0, name: t.name || '', dir: Number.isFinite(d) ? Math.round(d) : null, src: 'OSM' }); }
    else if (t.highway === 'services' || t.highway === 'rest_area') poi.push({ id: e.type[0] + e.id, kind: t.highway === 'services' ? 'services' : 'rest', name: t['name:ko'] || t.name || (t.highway === 'services' ? '휴게소' : '졸음쉼터'), lat, lon, kw: null, tesla: 0 });
    else if (t.amenity === 'charging_station') { const op = [t.operator, t.brand, t.network, t.name].filter(Boolean).join(' '); poi.push({ id: e.type[0] + e.id, kind: 'charge', name: t['name:ko'] || t.name || t.operator || t.brand || '충전소', lat, lon, kw: parseFloat(String(t['charging_station:output'] || t['socket:type2_combo:output'] || t.maxpower || '').replace(/[^\d.]/g, '')) || null, tesla: /tesla|테슬라/i.test(op) ? 1 : 0 }); }
  }
  return { cams, poi };
}

// ======================= 안내 엔진(위치 하나씩) =======================
const CELL = 0.05;
function index(list) { const m = new Map(); for (const c of list) { const k = Math.floor(c.lat / CELL) + ',' + Math.floor(c.lon / CELL); (m.get(k) || m.set(k, []).get(k)).push(c); } return m; }
function nearOf(ix, p, r) { const gi = Math.floor(p.lat / CELL), gj = Math.floor(p.lon / CELL), out = []; for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) for (const c of ix.get((gi + i) + ',' + (gj + j)) || []) { const d = haversine(p, c); if (d < r) out.push({ c, d }); } return out; }

/** cfg(): {alertDist, margin} / say(text, 급함) / onPass(기록) / onSection(기록). 지난 주행 되짚기에도 같은 엔진을 쓴다 */
function engine({ cams, cfg, say = () => {}, onPass = () => {}, onSection = () => {}, limitOf = () => null }) {
  let prev = null, head = null, sec = null, lastEnd = null; const told = new Map(), tr = new Map(), done = new Map();   // done: 막 지난 지점(두 번 세지 않게)
  const st = { next: null, limit: null, limitSrc: null, section: null };
  const km = (m) => (m >= 1000 ? `${(m / 1000).toFixed(1)}킬로미터` : `${Math.max(50, Math.round(m / 50) * 50)}미터`);
  function endSec(p) {
    const s = sec; if (!s) return; sec = null; st.section = null; const t = p.ts - s.t0; if (s.run < s.len * 0.5 || t < 5) return;
    const avg = Math.round(Math.min(s.run, s.len) / t * 3.6), over = s.lim ? avg - s.lim : 0, fine = over > cfg().margin ? fineOf(over, s.zone === 'child') : 0;
    onSection({ ts: p.ts, id: s.id, name: s.name, len: s.len, lim: s.lim, avg, dur: t, fine, lat: p.lat, lon: p.lon });
    say(fine ? `구간단속 끝. 평균 ${avg}킬로미터, 제한보다 ${over} 빨랐습니다.` : `구간단속 끝. 평균 ${avg}킬로미터, 정상입니다.`, false);
  }
  function step(p, route) {
    if (prev && p.ts <= prev.ts) return st;
    if (prev && p.ts - prev.ts > 120) { prev = null; sec = null; st.section = null; tr.clear(); told.clear(); }
    const moved = prev ? haversine(prev, p) : 0, kmh = p.kmh ?? (prev ? moved / (p.ts - prev.ts) * 3.6 : 0);
    if (p.bearing != null && kmh > 5) head = p.bearing; else if (prev && moved > 8) head = brg(prev, p);
    const c0 = cfg(), moving = kmh > 8 && head != null, hit = Math.max(45, moved * 0.6 + 20), near = nearOf(cams(), p, 3000);
    let best = null;
    if (sec) { sec.run += moved; }
    for (const { c, d } of near) {
      if (c.dir != null && moving && adiff(c.dir, head) > 90 && c.src === 'OSM' && isSec(c)) continue;
      const ahead = moving ? adiff(brg(p, c), head) < 38 || d < 35 : false;
      if (ahead && c.type !== 'section_end' && !(sec && isSec(c)) && (!best || d < best.d)) best = { c, d };
      if (moving && d < hit) {
        if (!sec && (c.type === 'section_start' || c.type === 'section') && c.len > 200 && lastEnd !== c.id) { sec = { id: c.id, t0: p.ts, run: 0, len: c.len, lim: c.lim, zone: c.zone, name: c.name }; say(`구간단속 시작. 제한 ${c.lim || '-'}킬로미터, 구간 ${(c.len / 1000).toFixed(1)}킬로미터.`, true); }
        else if (sec && c.id !== sec.id && isSec(c) && c.type !== 'section_start' && sec.run > sec.len * 0.5) { lastEnd = c.id; endSec(p); }
      }
      if (d < 90 && moving && !(p.ts - done.get(c.id) < 180) && c.type !== 'section_end' && (c.lim || /signal/.test(c.type))) { let t = tr.get(c.id); if (!t) tr.set(c.id, t = { min: 1e9, c, b: brg(p, c) }); if (d < t.min) { t.min = d; t.kmh = kmh; t.lat = p.lat; t.lon = p.lon; t.ts = p.ts; } }
    }
    for (const [id, t] of tr) if (haversine(p, t.c) > t.min + 30 || p.ts - t.ts > 60) { tr.delete(id); done.set(id, p.ts); if (done.size > 500) done.clear(); if (t.min < 60) { const v = Math.round(t.kmh), sp = SPEED.has(t.c.type) && !isSec(t.c), over = t.c.lim && sp ? v - t.c.lim : null, fine = over > c0.margin ? fineOf(over, t.c.zone === 'child') : 0; onPass({ ts: t.ts, id, type: t.c.type, lim: t.c.lim, kmh: v, over, fine, name: t.c.name, lat: t.c.lat, lon: t.c.lon }); if (fine) say(`통과 속도 ${v}, 제한보다 ${over} 빨랐습니다.`, false); } }
    if (route) { const x = route.cams.find((q) => q.at > route.along + 2 && q.c.type !== 'section_end' && !(sec && isSec(q.c))); if (x && (!best || x.at - route.along < best.d + 150)) best = { c: x.c, d: x.at - route.along }; }
    // ---- 말하기: 멀리서 한 번, 가까이서 넘고 있으면 한 번 더 ----
    if (best && moving) {
      const { c, d } = best, over = c.lim ? Math.round(kmh - c.lim) : 0, sp = SPEED.has(c.type), k = told.get(c.id) || 0;
      if (k < 1 && d <= Math.max(c0.alertDist, kmh * 6)) { told.set(c.id, 1); say(`${km(d)} 앞 ${c.zone === 'child' ? '어린이보호구역 ' : ''}${c.rear ? '후면 ' : ''}${TYPE[c.type]}${c.lim && sp ? `, 제한 ${c.lim}` : ''}.${sp && over > c0.margin ? ` ${over}킬로미터 넘었습니다.` : ''}`, true); }
      else if (k < 2 && sp && d <= 220 && over > c0.margin) { told.set(c.id, 2); say(`감속하세요. 제한 ${c.lim}.`, true); }
    }
    for (const id of told.keys()) if (!near.some((x) => x.c.id === id)) told.delete(id);
    if (sec) {
      const t = p.ts - sec.t0, avg = t > 3 ? sec.run / t * 3.6 : kmh, rem = Math.max(0, sec.len - sec.run), left = sec.lim ? sec.len / (sec.lim / 3.6) - t : null;
      const target = !sec.lim ? null : rem <= 0 ? sec.lim : left <= 0 ? 0 : Math.min(sec.lim, Math.floor(rem / left * 3.6));
      st.section = { name: sec.name, lim: sec.lim, len: sec.len, run: Math.round(sec.run), rem: Math.round(rem), avg: Math.round(avg), target, over: !!sec.lim && avg > sec.lim };
      const kmN = Math.floor(sec.run / 1000); if (kmN > (sec.said || 0) && rem > 300 && avg > (sec.lim || 999)) { sec.said = kmN; say(`평균 ${Math.round(avg)}, 제한을 넘었습니다. ${target}킬로미터 이하로 가세요.`, true); }
      if (sec.run > sec.len + 200) { lastEnd = null; endSec(p); }
    }
    const rl = limitOf(p, head, kmh), camLim = best && best.d <= c0.alertDist && best.c.lim && SPEED.has(best.c.type) ? best.c.lim : null;
    st.limit = st.section?.lim || camLim || rl?.max || null; st.limitSrc = st.section ? '구간단속' : camLim ? '단속' : rl ? rl.name || '도로' : null;
    st.next = best ? { id: best.c.id, type: best.c.type, label: TYPE[best.c.type], lim: best.c.lim, d: Math.round(best.d), child: best.c.zone === 'child', rear: !!best.c.rear, name: best.c.name, src: best.c.src, lat: best.c.lat, lon: best.c.lon, over: best.c.lim && SPEED.has(best.c.type) ? Math.max(0, Math.round(kmh - best.c.lim)) : 0, fine: best.c.lim && SPEED.has(best.c.type) && kmh - best.c.lim > c0.margin ? fineOf(kmh - best.c.lim, best.c.zone === 'child') : 0 } : null;
    st.head = head; st.kmh = Math.round(kmh); prev = p; return st;
  }
  return { step, state: st, stop: () => { if (prev) endSec(prev); } };
}

// ======================= 경로 =======================
/** 경로 준비: 누적 거리, 갈림길 위치, 경로 위 단속·장소 */
function prepRoute(r, ix) {
  const c = r.coords, cum = [0]; for (let i = 1; i < c.length; i++) cum.push(cum[i - 1] + haversine({ lat: c[i - 1][0], lon: c[i - 1][1] }, { lat: c[i][0], lon: c[i][1] }));
  r.cum = cum; r.dist = cum[cum.length - 1]; r.idx = 0; r.along = 0; r.off = 0; r.said = {};
  let k = 0; for (const s of r.steps) { let bd = 1e9, bi = k; for (let i = k; i < c.length; i++) { const d = haversine({ lat: s.lat, lon: s.lon }, { lat: c[i][0], lon: c[i][1] }); if (d < bd) { bd = d; bi = i; } else if (d > bd + 3000) break; } s.at = cum[bi]; k = bi; }
  r.cams = along(r, ix, 40).filter((x) => { if (x.c.dir == null || !isSec(x.c)) return true; const i = x.i; return adiff(x.c.dir, brg({ lat: c[i][0], lon: c[i][1] }, { lat: c[i + 1][0], lon: c[i + 1][1] })) < 90; });
  return r;
}
function along(r, ix, w) {
  const best = new Map(), c = r.coords;
  for (let i = 0; i < c.length - 1; i++) { const a = c[i], gi = Math.floor(a[0] / CELL), gj = Math.floor(a[1] / CELL); for (let x = -1; x <= 1; x++) for (let y = -1; y <= 1; y++) for (const q of ix.get((gi + x) + ',' + (gj + y)) || []) { if (Math.abs(q.lat - a[0]) > 0.03 + w / 1e5 && Math.abs(q.lat - c[i + 1][0]) > 0.03 + w / 1e5) continue; const j = proj(q, a, c[i + 1]); const o = best.get(q); if (j.d < w && (!o || j.d < o.d)) best.set(q, { c: q, d: j.d, i, at: r.cum[i] + j.t * (r.cum[i + 1] - r.cum[i]) }); } }
  return [...best.values()].sort((a, b) => a.at - b.at);
}
function progress(r, p) {
  const c = r.coords; let bd = 1e9, bi = r.idx, bt = 0; const scan = (a, b) => { for (let i = Math.max(0, a); i < Math.min(c.length - 1, b); i++) { const q = proj(p, c[i], c[i + 1]); if (q.d < bd) { bd = q.d; bi = i; bt = q.t; } } };
  scan(r.idx - 2, r.idx + 200); if (bd > 300) scan(0, c.length);
  if (bd > 60) r.off++; else r.off = 0;
  if (bd <= 60 || r.off < 4) { r.idx = bi; r.along = r.cum[bi] + bt * (r.cum[bi + 1] - r.cum[bi]); }
  r.rem = Math.max(0, r.dist - r.along); return r;
}

module.exports = { brg, adiff, proj, fromStd, parseCsv, fromOsm, index, nearOf, engine, prepRoute, along, progress, fineOf, TYPE, SPEED, isSec, num, now };
