'use strict';
// 테슬라가 준 모든 값: 이름·단위·어디에 쓰는지, 지난 기록과 견준 변화, txt 로 내려받기.
//   변화는 tesla_sig(값이 바뀔 때만 쌓는 이력)에서 센다. 이력이 없으면 비워 두고 지어내지 않는다.
const NAMES = require('./tesla-names');
const D = 86400, MI = 1.609344;
const r = (v, d = 1) => { const p = 10 ** d; return Math.round(v * p) / p; };
const GROUPS = { stream: '초 단위 스트리밍 신호', charge_state: '충전·배터리', climate_state: '공조·온도', drive_state: '주행', location_data: '위치', vehicle_state: '차량 상태', closures_state: '문·창문', vehicle_config: '차량 사양', gui_settings: '화면 설정', charge_schedule_data: '충전 예약', preconditioning_schedule_data: '예열 예약',
  x_vehicle: '차량 기본 정보', x_alerts: '최근 차량 경고', x_service: '정비 상태', x_history: '정비 이력', x_charging: '슈퍼차저 충전 이력', x_warranty: '보증', x_options: '차량 옵션', x_drivers: '운전자', x_invites: '차량 공유 초대', x_mobile: '모바일 접근 허용', x_fleet: '앱 연동 상태', x_me: '계정', x_orders: '주문', x_region: '지역', x_features: '계정 기능', x_products: '등록된 제품' };
const TIME = /timestamp|_as_of$|_time$|_at$|\.ts$|last_seen|api_version|schema_version/i;

// [항목, 단위, 바꾸는 계산, 어떻게 쓰나]. 위에서부터 처음 맞는 것
const mi = (v) => v * MI, psi = (v) => v * 14.5038;
const RULES = [
  [/^(battery_range|RatedRange)$/, 'km', mi, '마일 → km. 주행 앞뒤로 줄어든 양이 쓴 배터리이고, 전비·요금·길별 필요 배터리를 여기서 계산'],
  [/^(est_battery_range|EstBatteryRange|ideal_battery_range)$/, 'km', mi, '마일 → km. 표시 거리와 견주어 요즘 운전 습관이 거리를 얼마나 줄이는지 봄'],
  [/^(odometer|Odometer)$/, 'km', mi, '마일 → km. 주행 거리·정기 점검 주기·전비의 분모'],
  [/^(battery_level|BatteryLevel|usable_battery_level|Soc)$/, '%', null, '주차 중 소모, 충전량, 도착 때 남을 배터리 계산'],
  [/^(charge_limit_soc|ChargeLimitSoc)$/, '%', null, '완충 알림의 기준'],
  [/^(speed|VehicleSpeed|charge_rate)$/, 'km/h', mi, '마일 → km. 3D 복원의 크기와 속도, 대시캠 속도와 견주기'],
  [/^(power|charger_power|ACChargingPower|DCChargingPower)$/, 'kW', null, '경로 전력 색, 충전 속도와 급속·완속 구분'],
  [/^(charge_energy_added|EnergyRemaining|NominalFullPackEnergyKwh|LifetimeEnergyGainedRegen|LifetimeEnergyUsed)$/, 'kWh', null, '배터리 용량을 알아내 % 를 kWh 와 요금으로 바꿈. 회생제동은 주행 앞뒤 차이로'],
  [/^PackCurrent$/, 'A', null, '전류 × 전압 ÷ 1000 = 쓰는 전력(kW)'], [/^PackVoltage$/, 'V', null, '전류 × 전압 ÷ 1000 = 쓰는 전력(kW)'], [/^charger_voltage$/, 'V', null, '충전 출력 확인'], [/current/i, 'A', null, '충전 출력 확인'],
  [/^(PedalPosition|BrakePedalPos)$/, '%', null, '밟는 정도의 평균과 급조작 횟수'],
  [/^(LongitudinalAcceleration|LateralAcceleration)$/, 'm/s²', null, '3 넘으면 급가속·급제동, 옆으로 4 넘으면 급회전으로 셈'],
  [/^GradeEstimatePercent$/, '%', null, '속도와 곱해 오르막·내리막 높이를 합함'], [/^DiTorque/, 'Nm', null, '앞뒤 구동 힘 비교'],
  [/^(tpms_pressure|TpmsPressure)/, 'psi', psi, 'bar → psi. 바퀴끼리 견주어 한쪽만 빠지면 알림(바깥 온도에 따라 함께 오르내리는 것은 제외)'], [/^tpms_rcp/, 'psi', psi, 'bar → psi. 권장 공기압'],
  [/(^|_)temp(_|$)|Temp/, '°C', null, '기온별 전비, 배터리·모터 온도 흐름'],
  [/(minutes_to|MinutesTo|MinutesDelay|minutes_delay)/, '분', null, '도착·완충 예상 시각'], [/^TimeToFullCharge$/, '시간', null, '완충 예상 시각'],
  [/(miles_to_arrival|MilesToArrival|MilesSinceReset)/, 'km', mi, '마일 → km. 도착까지 거리'], [/(energy_at_arrival|EnergyPercentAtTripArrival)/, '%', null, '도착 때 배터리'],
  [/^(latitude|longitude|native_latitude|native_longitude|lat|lon|Location)$/, '', null, '주차 위치, 주행 경로, 집 충전 구분, 3D 지도 위 자리'], [/^(heading|GpsHeading)$/, '°', null, '3D 지도에서 차가 보는 방향'],
  [/^(shift_state|Gear)$/, '', null, '주차와 신호 대기 구분, 주행 시작·끝'],
  [/^(locked|Locked|df|dr|pf|pr|ft|rt|DoorState|.*_window|.*Window)$/, '', null, '주차 중 열림·잠기지 않음 알림'], [/^(sentry_mode|SentryMode)$/, '', null, '감시 모드 켠 날과 끈 날의 배터리 소모 비교'],
  [/^(charging_state|DetailedChargeState|fast_charger_present|fast_charger_type)$/, '', null, '충전 시작·끝 나누기와 월별 충전비'], [/^(car_version|Version)$/, '', null, '업데이트된 날 찾기'], [/(TpmsSoftWarnings|TpmsHardWarnings|tpms_.*_warning)/, '', null, '타이어 경고 알림'],
  [/(is_climate_on|HvacPower|seat_heater|defrost|preconditioning)/, '', null, '주차 중 소모와 전비가 나빠진 까닭 찾기'], [/(route_destination|DestinationName)/, '', null, '지금 가는 곳 표시'],
];
const memo = new Map();
function rule(k) { let x = memo.get(k); if (x === undefined) { x = RULES.find((q) => q[0].test(k)) || null; if (memo.size < 5000) memo.set(k, x); } return x; }
const leaf = (k) => k.split('.').pop();
const nameOf = (k) => k.split('.').slice(1).map((x) => NAMES[x] || x).join(' › ') || k;
/** 저장된 글자 → 화면 값. 숫자면 단위까지 바꾼 숫자도 */
function value(k, v) {
  if (v == null || v === '') return { t: '-', n: null }; const l = leaf(k), q = rule(l), n = v !== '' && v !== 'true' && v !== 'false' ? Number(v) : NaN;
  if (v === 'true') return { t: '예', n: null }; if (v === 'false') return { t: '아니요', n: null };
  if (!Number.isFinite(n)) return { t: String(v), n: null };
  if (TIME.test(k) && n > 1e9) return { t: new Date((n > 1e11 ? n / 1000 : n) * 1000 + 9 * 3600e3).toISOString().slice(0, 16).replace('T', ' '), n: null };
  if (/^(df|dr|pf|pr|ft|rt|.*_window)$/.test(l)) return { t: n > 0 ? '열림' : '닫힘', n: null };
  if (/lat|lon/i.test(l) && Math.abs(n) < 181) return { t: String(n), n: null };
  const x = q?.[2] ? q[2](n) : n, d = Math.abs(x) >= 100 && q?.[1] !== 'V' ? (q?.[1] === 'km' ? 1 : 0) : Math.abs(x) >= 10 ? 1 : 2, y = Number.isInteger(x) ? x : r(x, d);
  return { t: y.toLocaleString('ko-KR', { maximumFractionDigits: 3 }) + (q?.[1] ? (q[1] === '%' ? '%' : ' ' + q[1]) : ''), n: y, unit: q?.[1] || '' };
}

/** 모든 항목: 지금 값, 바로 앞 값, days 일 전 값, 그 사이 바뀐 횟수·범위, 지난 기록과 견준 판단 */
function metrics({ db, now, days = 7 }) {
  const T = now(), from = T - days * D, first = new Map(), out = [];
  const agg = new Map(db.prepare("SELECT k, COUNT(*) n, MIN(CAST(v AS REAL)) lo, MAX(CAST(v AS REAL)) hi FROM tesla_sig WHERE ts > ? GROUP BY k").all(from).map((x) => [x.k, x]));
  const base = db.prepare('SELECT ts, v FROM tesla_sig WHERE k = ? AND ts <= ? ORDER BY ts DESC LIMIT 1'), old = db.prepare('SELECT ts, v FROM tesla_sig WHERE k = ? ORDER BY ts LIMIT 1'), prev = db.prepare('SELECT ts, v FROM tesla_sig WHERE k = ? AND ts < ? ORDER BY ts DESC LIMIT 1'), range = db.prepare('SELECT COUNT(*) n, MIN(CAST(v AS REAL)) lo, MAX(CAST(v AS REAL)) hi, MIN(ts) t0 FROM tesla_sig WHERE k = ? AND ts < ? AND ts > ?');
  for (const x of db.prepare('SELECT k, MAX(ts) ts, v FROM tesla_sig GROUP BY k').all()) {
    const g = x.k.split('.')[0], V = value(x.k, x.v), o = { k: x.k, g, name: nameOf(x.k), v: V.t, unit: V.unit || '', ts: x.ts, use: rule(leaf(x.k))?.[3] || '', n: 0 }; if (TIME.test(x.k)) o.time = true;
    const p = prev.get(x.k, x.ts); if (p) { o.prev = value(x.k, p.v).t; o.prevTs = p.ts; }
    const b = base.get(x.k, from) || old.get(x.k); if (b && b.ts < x.ts) { const B = value(x.k, b.v); o.was = B.t; o.wasTs = b.ts; if (B.n != null && V.n != null) o.diff = r(V.n - B.n, 2); }
    const a = agg.get(x.k), had = b && b.ts <= from; if (a) { o.n = had ? a.n : a.n - 1; if (V.n != null && a.n > 1) { o.lo = value(x.k, String(Math.min(a.lo, had && Number.isFinite(+b.v) ? +b.v : a.lo))).t; o.hi = value(x.k, String(Math.max(a.hi, had && Number.isFinite(+b.v) ? +b.v : a.hi))).t; } }
    // 지난 90일 기록(20번 넘게, 일주일 넘게)에 없던 값이면 알린다. 늘 늘기만 하는 값(누적)은 빼고
    if (V.n != null && !o.time && x.ts > from && !/odometer|Lifetime|SinceReset|energy_added|lat|lon|heading/i.test(leaf(x.k))) { const q = range.get(x.k, x.ts, T - 90 * D); if (q.n >= 20 && x.ts - q.t0 > 7 * D) { const w = (h) => value(x.k, String(h)).t !== V.t; if (+x.v > q.hi && w(q.hi)) o.odd = `최근 기록 중 가장 높음(전에는 ${value(x.k, String(q.hi)).t})`; else if (+x.v < q.lo && w(q.lo)) o.odd = `최근 기록 중 가장 낮음(전에는 ${value(x.k, String(q.lo)).t})`; } }
    out.push(o);
  }
  return { ts: T, days, groups: GROUPS, list: out, total: out.length, changed: out.filter((x) => x.n > 0 && !x.time).length, odd: out.filter((x) => x.odd).length };
}

/** 가공해서 얻는 값: 무엇을 어떻게 계산하나 + 지금 값 + 앞선 같은 길이 기간과 비교 */
function derived(A, B) {
  const n = (v, u, d = 0) => (v == null || !Number.isFinite(v) ? null : { v: r(v, d), u }), out = [];
  const add = (name, how, from, f) => { const a = A && f(A), b = B && f(B); out.push({ name, how, from, v: a ? `${a.v.toLocaleString('ko-KR')}${a.u}` : null, prev: b ? `${b.v.toLocaleString('ko-KR')}${b.u}` : null, diff: a && b ? r(a.v - b.v, 2) : null }); };
  add('배터리 용량', '한 번에 15% 넘게 충전한 때의 넣은 전력량 ÷ 오른 비율. 차가 직접 알려 주면 그 값', '충전한 전력량, 배터리 %', (x) => n(x.pack, 'kWh', 1));
  add('가득 찼을 때 거리', '표시 거리 ÷ 배터리 %. 40% 넘을 때만 써서 하루 가운데값', '주행가능 거리, 배터리 %', (x) => n(x.full, 'km'));
  add('효율', '실제로 간 거리 ÷ 줄어든 표시 거리. 100%면 표시된 만큼 감', '누적 거리, 주행가능 거리', (x) => n(x.eff, '%'));
  add('쓴 전기', '줄어든 표시 거리 ÷ 가득 찼을 때 거리 × 배터리 용량', '주행가능 거리, 배터리 용량', (x) => (x.totals?.kwh ? n(x.totals.kwh, 'kWh', 1) : null));
  add('전기 1kWh로 간 거리', '실제로 간 거리 ÷ 쓴 전기', '누적 거리, 쓴 전기', (x) => { const l = (x.trips || []).filter((t) => t.kwh > 0), k = l.reduce((a, t) => a + t.kwh, 0); return k > 0 ? n(l.reduce((a, t) => a + (t.odoKm > 0 ? t.odoKm : t.km), 0) / k, 'km', 1) : null; });
  add('주행 요금', '쓴 전기 × 마지막 충전들의 kWh당 값', '쓴 전기, 설정의 충전 단가', (x) => (x.totals?.won ? n(x.totals.won, '원') : null));
  add('주차 중 소모(감시 모드 켬)', '3시간 넘게 서 있던 동안 줄어든 % ÷ 날수', '배터리 %, 감시 모드', (x) => n(x.park?.sentryOn?.pctDay, '%/일', 1));
  add('주차 중 소모(감시 모드 끔)', '3시간 넘게 서 있던 동안 줄어든 % ÷ 날수', '배터리 %, 감시 모드', (x) => n(x.park?.sentryOff?.pctDay, '%/일', 1));
  add('오른 높이', '대시캠·폰 GPS 고도에서 5m 넘게 바뀐 것만 더함. 테슬라는 고도를 주지 않음', 'GPS 고도', (x) => (x.totals?.climb != null ? n(x.totals.climb, 'm') : null));
  add('충전 횟수', '충전 상태가 이어진 구간 + 읽지 못한 사이 3% 넘게 오른 것', '충전 상태, 배터리 %', (x) => n(x.charges?.length || 0, '번'));
  return out;
}

const when = (t) => (t ? new Date(t * 1000 + 9 * 3600e3).toISOString().slice(0, 16).replace('T', ' ') : '-');
/** 받은 원본을 한 줄씩 끝까지 편다(이력보다 깊거나 목록인 것까지) */
function* lines(o, pre = '') { if (o === null || typeof o !== 'object') { yield [pre, o]; return; } const l = Array.isArray(o) ? o.map((v, i) => [i + 1, v]) : Object.entries(o); if (!l.length) yield [pre, '(없음)']; for (const [k, v] of l) yield* lines(v, pre ? `${pre}.${k}` : String(k)); }
function txt({ all, M, dv, changes }) {
  const L = [], h = (t) => L.push('', '='.repeat(70), t, '='.repeat(70)), by = new Map(M.list.map((x) => [x.k, x])), one = (v) => String(v).replace(/[\r\n\t]+/g, ' ');
  L.push('대시픽 · 테슬라 모든 정보', `만든 시각: ${when(M.ts)} (한국 시각)`, `차 상태 기준: ${all.sum ? when(all.sum.ts) : '없음'}`, `비교 기간: 최근 ${M.days}일`, `값 ${M.total}개 · 기간 안에 바뀐 값 ${M.changed}개 · 전에 없던 값 ${M.odd}개`, '', '이 파일에는 차대번호와 위치가 들어 있습니다. 다른 사람에게 보낼 때 주의하세요.');
  h('1. 달라진 값'); const ch = M.list.filter((x) => x.n > 0 && !x.time && x.was != null).sort((a, b) => (b.odd ? 1 : 0) - (a.odd ? 1 : 0) || (a.was === a.v) - (b.was === b.v) || b.ts - a.ts); if (!ch.length) L.push('기간 안에 달라진 값이 없습니다.');
  for (const x of ch) L.push(`${GROUPS[x.g] || x.g} › ${x.name}`, `    ${x.was === x.v ? `${one(x.v)}(비교한 때와 같음)` : `${one(x.was)} → ${one(x.v)}`}${x.diff ? ` (${x.diff > 0 ? '+' : ''}${x.diff})` : ''} · ${x.n}번 바뀜${x.lo ? ` · 범위 ${x.lo} ~ ${x.hi}` : ''} · 마지막 ${when(x.ts)}${x.odd ? ` · ${x.odd}` : ''}`);
  h('2. 가공해서 얻는 값(최근 30일, 괄호는 그 앞 30일)'); for (const x of dv) L.push(`${x.name}: ${x.v ?? '아직 기록이 모자람'}${x.prev ? ` (${x.prev})` : ''}`, `    계산: ${x.how}`, `    쓰는 값: ${x.from}`);
  h('3. 모든 값'); const d = all.data || {};
  for (const g of [...new Set([...Object.keys(GROUPS).filter((k) => !k.startsWith('x_')), ...Object.keys(d)])]) {
    const rows = d[g] && typeof d[g] === 'object' ? [...lines(d[g], g)] : d[g] !== undefined ? [[g, d[g]]] : M.list.filter((x) => x.g === g).map((x) => [x.k, x.v]); if (!rows.length) continue; L.push('', `[${GROUPS[g] || g}]`);
    for (const [k, v] of rows) { const x = by.get(k), t = value(k, v == null ? null : String(v)).t, raw = v == null ? '' : one(v); L.push(`${nameOf(k)} (${k.split('.').slice(1).join('.') || k}): ${one(t)}${raw !== '' && raw !== t && !/^(true|false)$/.test(raw) ? `  [원래 값 ${raw}]` : ''}${x?.prev != null ? `  [직전 ${one(x.prev)}, ${when(x.ts)}에 바뀜]` : ''}`); }
  }
  for (const e of all.extra || []) { L.push('', `[${e.name}]${e.ts ? ` 읽은 시각 ${when(e.ts)}` : ''}`); if (e.data == null) L.push(e.error || '아직 읽지 않음'); else for (const [k, v] of lines(e.data)) L.push(`${k.split('.').map((q) => NAMES[q] || q).join(' › ') || '값'}: ${v == null ? '-' : one(value(k, String(v)).t)}`); }
  h('4. 각 값을 어디에 쓰나'); const seen = new Set(); for (const x of M.list) if (x.use) { const k = leaf(x.k); if (!seen.has(k)) { seen.add(k); L.push(`${NAMES[k] || k} (${k}): ${x.use}`); } }
  h(`5. 바뀐 기록(최근 ${M.days}일, 새 것부터)`); for (const c of changes) L.push(`${when(c.ts)}  ${GROUPS[c.k.split('.')[0]] || c.k.split('.')[0]} › ${nameOf(c.k)}: ${one(value(c.k, c.v).t)}`); if (!changes.length) L.push('기록이 없습니다.');
  return '\uFEFF' + L.join('\r\n') + '\r\n';
}
module.exports = { metrics, derived, txt, value, nameOf, GROUPS, NAMES, TIME };
