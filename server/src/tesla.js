'use strict';
// 테슬라 연동(공식 Fleet API, 읽기 전용): 배터리·주행가능거리·문·잠금·타이어·온도·충전·위치·소프트웨어… 와 정비·보증·충전 이력까지.
//   - 앱 키(Client ID/Secret)와 토큰은 DB(kv 'tesla')에만 두고 화면·로그로 내보내지 않는다. 차 명령(잠금·공조…)은 관리에서 켰을 때만 권한을 요청하고 쓴다(src/tesla-cmd.js).
//   - 요금: 조회 한 번 약 $0.002, 달마다 $10 할인 → 하루 상한(dailyMax)으로 막는다. 5xx 는 세지 않는다.
//   - 자는 차는 깨우지 않는다: 주차 중엔 한 시간에 한 번 '깨어 있는지'만 보고, 깨어 있을 때만 상세를 읽는다.
//   - 돈이 나가지 않게: 조회와 스트리밍을 합친 달 비용이 capUsd(기본 $8, 최대 $10=달 할인)에 닿으면 모두 멈춘다.
//   - 초 단위 스트리밍(Fleet Telemetry)은 src/tesla-stream.js
const crypto = require('crypto');
const { num, now, haversine } = require('./util');
const { flatten } = require('./telehist');

const NA = 'https://fleet-api.prd.na.vn.cloud.tesla.com';   // 북미·아시아태평양(한국 포함)
const SCOPES = ['openid', 'offline_access', 'user_data', 'vehicle_device_data', 'vehicle_location', 'vehicle_charging_cmds'];
const PARTS = ['charge_state', 'climate_state', 'closures_state', 'drive_state', 'gui_settings', 'location_data', 'charge_schedule_data', 'preconditioning_schedule_data', 'vehicle_config', 'vehicle_state'];
const PUBKEY_PATH = '/.well-known/appspecific/com.tesla.3p.public-key.pem';
const H = 3600, D = 86400;
/** 상세 정보: 화면에서 열 때 오래된 것만 새로 읽는다 */
const EXTRA = [
  { id: 'vehicle', name: '차량 기본 정보', ttl: 6 * H, path: (v) => `/api/1/vehicles/${v}` },
  { id: 'alerts', name: '최근 차량 경고', ttl: 6 * H, path: (v) => `/api/1/vehicles/${v}/recent_alerts` },
  { id: 'service', name: '정비 상태', ttl: 6 * H, path: (v) => `/api/1/vehicles/${v}/service_data` },
  { id: 'history', name: '정비 이력', ttl: 7 * D, path: (v) => `/api/1/vehicles/${v}/service_history?per_page=50` },
  { id: 'charging', name: '슈퍼차저 충전 이력', ttl: D, path: (v) => `/api/1/dx/charging/history?vin=${v}` },
  { id: 'nearby', name: '가까운 충전소', ttl: 600, live: true, path: (v) => `/api/1/vehicles/${v}/nearby_charging_sites` },
  { id: 'notes', name: '업데이트 내용(릴리스 노트)', ttl: 7 * D, path: (v) => `/api/1/vehicles/${v}/release_notes` },
  { id: 'warranty', name: '보증', ttl: 7 * D, path: (v) => `/api/1/dx/warranty/details?vin=${v}` },
  { id: 'options', name: '차량 옵션', ttl: 30 * D, path: (v) => `/api/1/dx/vehicles/options?vin=${v}` },
  { id: 'drivers', name: '운전자', ttl: 7 * D, path: (v) => `/api/1/vehicles/${v}/drivers` },
  { id: 'invites', name: '차량 공유 초대', ttl: 7 * D, path: (v) => `/api/1/vehicles/${v}/invitations` },
  { id: 'mobile', name: '모바일 접근 허용', ttl: 7 * D, path: (v) => `/api/1/vehicles/${v}/mobile_enabled` },
  { id: 'fleet', name: '앱 연동 상태(펌웨어·키)', ttl: 7 * D, method: 'POST', path: () => '/api/1/vehicles/fleet_status', body: (v) => ({ vins: [v] }) },
  { id: 'stream', name: '스트리밍 설정', ttl: 30 * D, path: (v) => `/api/1/vehicles/${v}/fleet_telemetry_config` },
  { id: 'me', name: '계정', ttl: 30 * D, path: () => '/api/1/users/me' },
  { id: 'orders', name: '주문', ttl: 7 * D, path: () => '/api/1/users/orders' },
  { id: 'region', name: '지역', ttl: 30 * D, path: () => '/api/1/users/region' },
  { id: 'features', name: '계정 기능', ttl: 30 * D, path: () => '/api/1/users/feature_config' },
  { id: 'products', name: '계정에 등록된 제품', ttl: 7 * D, path: () => '/api/1/products' },
];

class TeslaError extends Error { constructor(msg, status, code) { super(msg); this.status = status || 0; this.code = code || ''; } }
const MI = 1.609344, r1 = (v) => (v == null ? null : Math.round(v * 10) / 10);
const fin = (v) => { const n = num(v); return n !== null && Number.isFinite(n) ? n : null; };
const km = (v) => { const n = fin(v); return n === null ? null : r1(n * MI); };
const sec = (v) => { const n = fin(v); return n === null ? null : Math.floor(n > 1e11 ? n / 1000 : n); };

/** 토큰·공유 링크처럼 열쇠가 되는 값은 저장·표시하지 않는다 */
function scrub(o, depth = 0) {
  if (Array.isArray(o)) return depth > 8 ? [] : o.slice(0, 300).map((x) => scrub(x, depth + 1));
  if (!o || typeof o !== 'object') return typeof o === 'string' && o.length > 20000 ? o.slice(0, 20000) : o;
  if (depth > 8) return {};
  return Object.fromEntries(Object.entries(o).filter(([k]) => !/token|share_link|secret/i.test(k)).map(([k, v]) => [k, scrub(v, depth + 1)]));
}

/** vehicle_data(마일·바·mph) → 화면용 요약(km·psi·km/h). 없는 값은 null */
function summarize(d) {
  const c = d.charge_state || {}, m = d.climate_state || {}, v = d.vehicle_state || {}, g = d.drive_state || {}, l = d.location_data || {}, cl = d.closures_state || {};
  const pick = (k) => (v[k] !== undefined ? v[k] : cl[k]);
  const seen = (ks) => ks.some((k) => pick(k) !== undefined);
  const names = { df: '운전석 문', pf: '조수석 문', dr: '운전석 뒤 문', pr: '조수석 뒤 문', ft: '앞 트렁크', rt: '트렁크' };
  const wins = { fd_window: '운전석 창문', fp_window: '조수석 창문', rd_window: '운전석 뒤 창문', rp_window: '조수석 뒤 창문' };
  const open = seen([...Object.keys(names), ...Object.keys(wins)]) ? [...Object.entries(names), ...Object.entries(wins)].filter(([k]) => +pick(k) > 0).map(([, n]) => n) : null;
  const psi = (k) => { const b = fin(v['tpms_pressure_' + k]); return b === null ? null : r1(b * 14.5038); };
  const W = { fl: '앞 왼쪽', fr: '앞 오른쪽', rl: '뒤 왼쪽', rr: '뒤 오른쪽' };
  const up = v.software_update || {};
  const hasDrive = Object.keys(g).length > 0;
  const ts = [c, m, v, g, cl].map((x) => sec(x.timestamp)).filter(Boolean);
  return {
    ts: ts.length ? Math.max(...ts) : null,
    name: v.vehicle_name || d.display_name || null, model: d.vehicle_config?.car_type || null, trim: d.vehicle_config?.trim_badging || null,
    soc: fin(c.battery_level), usable: fin(c.usable_battery_level), limit: fin(c.charge_limit_soc), rangeKm: km(c.battery_range), estKm: km(c.est_battery_range),
    charging: c.charging_state || null, chargeKw: fin(c.charger_power), chargeV: fin(c.charger_voltage), chargeA: fin(c.charger_actual_current), fast: c.fast_charger_present === true,
    fullMin: fin(c.minutes_to_full_charge), addedKwh: fin(c.charge_energy_added), portOpen: c.charge_port_door_open ?? null, schedCharge: sec(c.scheduled_charging_start_time),
    odoKm: km(v.odometer), shift: hasDrive ? g.shift_state || 'P' : null, kmh: hasDrive ? (km(g.speed) ?? 0) : null, kw: fin(g.power),
    lat: fin(l.latitude ?? g.latitude), lon: fin(l.longitude ?? g.longitude), heading: fin(l.heading ?? g.heading), gpsTs: sec(l.gps_as_of ?? g.gps_as_of),
    dest: g.active_route_destination || null, destKm: km(g.active_route_miles_to_arrival), destMin: r1(fin(g.active_route_minutes_to_arrival)), destSoc: fin(g.active_route_energy_at_arrival), jamMin: r1(fin(g.active_route_traffic_minutes_delay)),
    inC: fin(m.inside_temp), outC: fin(m.outside_temp), setC: fin(m.driver_temp_setting), climate: m.is_climate_on ?? null, keeper: m.climate_keeper_mode && m.climate_keeper_mode !== 'off' ? m.climate_keeper_mode : null, precond: m.is_preconditioning ?? null, defrost: m.is_front_defroster_on ?? null,
    locked: pick('locked') ?? null, open, user: v.is_user_present ?? null, sentry: v.sentry_mode ?? null, valet: v.valet_mode ?? null, dashcam: v.dashcam_state || null,
    tires: ['fl', 'fr', 'rl', 'rr'].some((k) => psi(k) !== null) ? Object.fromEntries(['fl', 'fr', 'rl', 'rr'].map((k) => [k, psi(k)])) : null,
    tireRec: fin(v.tpms_rcp_front_value) === null ? null : [r1(v.tpms_rcp_front_value * 14.5038), r1((fin(v.tpms_rcp_rear_value) ?? v.tpms_rcp_front_value) * 14.5038)],
    tireWarn: Object.keys(W).filter((k) => v['tpms_soft_warning_' + k] || v['tpms_hard_warning_' + k]).map((k) => W[k]),
    sw: v.car_version ? String(v.car_version).split(' ')[0] : null, swNext: up.version && String(up.version).trim() ? String(up.version).trim() : null, swState: up.status || null,
  };
}

/** driving(): 대시픽이 지금 이 차가 달리는 중이라고 보는지(대시캠·폰 위치 기준) */
function create({ db, env, cfg, log, alerts, broadcast, telehist, driving = () => false }) {
  const AUTH = env.TESLA_AUTH || 'https://auth.tesla.com/oauth2/v3', TOKEN = env.TESLA_TOKEN || 'https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token';
  db.exec(`CREATE TABLE IF NOT EXISTS tesla_hist (ts INTEGER PRIMARY KEY, soc REAL, range_km REAL, odo_km REAL, kmh REAL, kw REAL, in_c REAL, out_c REAL, charge_kw REAL, tires TEXT)`);
  try { db.exec('ALTER TABLE tesla_hist ADD COLUMN j TEXT'); } catch {}   // 요약 전체(속도·위치·고도·방향·감시 모드…) — 분석용
  // 테슬라가 준 모든 항목의 이력: 바뀐 값만 (키 = charge_state.battery_level …)
  db.exec('CREATE TABLE IF NOT EXISTS tesla_sig (k TEXT NOT NULL, ts INTEGER NOT NULL, v TEXT, PRIMARY KEY (k, ts)) WITHOUT ROWID');
  const insHist = db.prepare('INSERT OR REPLACE INTO tesla_hist(ts, soc, range_km, odo_km, kmh, kw, in_c, out_c, charge_kw, tires, j) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
  const insSig = db.prepare('INSERT OR REPLACE INTO tesla_sig(k, ts, v) VALUES (?,?,?)');
  const altNear = db.prepare('SELECT alt FROM gps WHERE alt IS NOT NULL AND ts BETWEEN ? AND ? ORDER BY ts DESC LIMIT 1'), altLast = db.prepare('SELECT alt, lat, lon FROM gps WHERE ts BETWEEN ? AND ? AND alt IS NOT NULL AND lat IS NOT NULL ORDER BY ts DESC LIMIT 1');
  /** 테슬라는 고도를 주지 않는다 → 같은 시각의 폰·대시캠 GPS 고도. 주차 중이면 마지막 위치가 150m 안일 때만 */
  function altitude(s) {
    const a = altNear.get(s.ts - 60, s.ts + 5); if (a) return r1(a.alt);
    if (s.shift !== 'P' || s.lat == null) return null;
    const b = altLast.get(s.ts - 3 * D, s.ts); return b && haversine(b, s) <= 150 ? r1(b.alt) : null;
  }
  let sigLast = null;
  function recordFlat(ts, o, pre = 'stream') {
    if (!sigLast) recordAll(ts, {});
    db.tx(() => { for (const [k0, v0] of Object.entries(o)) { const k = pre + '.' + k0, v = v0 == null ? '없음' : String(v0).slice(0, 80); if (sigLast.get(k) !== v) { insSig.run(k, ts, v); sigLast.set(k, v); } } });
  }
  function recordAll(ts, data) {
    if (!sigLast) { sigLast = new Map(); for (const r of db.prepare('SELECT k, v, MAX(ts) FROM tesla_sig GROUP BY k').all()) sigLast.set(r.k, r.v); }
    db.tx(() => { for (const g of PARTS) if (data[g] && typeof data[g] === 'object') for (const [k, v] of flatten(data[g], g, new Map())) if (sigLast.get(k) !== v) { insSig.run(k, ts, v); sigLast.set(k, v); } });
  }
  const wipe = () => { db.kv.set('teslaData', {}); db.exec('DELETE FROM tesla_hist; DELETE FROM tesla_sig;'); sigLast = null; };
  const get = () => db.kv.get('tesla') || {};
  const put = (o) => { const n = { ...get(), ...o }; db.kv.set('tesla', n); return n; };
  const conf = () => ({ on: true, driveSec: 60, dailyMax: 150, alert: true, cmd: false, capUsd: 8, ...(db.kv.get('teslaCfg') || {}) });
  const store = () => db.kv.get('teslaData') || {};
  const save = (o) => db.kv.set('teslaData', { ...store(), ...o });
  let backoff = 0, lastTry = 0, lastMove = 0, pendingStop = false, busy = null, refreshing = null, exBusy = null;

  const pub = () => { try { return new URL(cfg().publicUrl); } catch { return null; } };
  const urls = () => { const u = pub(); return { origin: u ? u.origin : '', domain: u ? u.hostname : '', redirect: u ? cfg().publicUrl.replace(/\/+$/, '') + '/api/tesla/callback' : '', publicKey: u ? u.origin + PUBKEY_PATH : '' }; };

  // ---------- 공개 키(테슬라가 도메인 주인을 확인할 때 읽음) ----------
  function publicKey() {
    let k = db.kv.get('teslaKey');
    if (!k) {
      k = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1', publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'sec1', format: 'pem' } });
      db.kv.set('teslaKey', { publicKey: k.publicKey, privateKey: k.privateKey });
    }
    return k.publicKey;
  }

  // ---------- 사용량 ----------
  const kst = () => new Date((now() + 9 * H) * 1000).toISOString();
  function usage() {
    const t = kst(), day = t.slice(0, 10), month = t.slice(0, 7), u = db.kv.get('teslaUse') || {};
    return { day, month, today: u.day === day ? u.today : 0, total: u.month === month ? u.total : 0, sigToday: u.day === day ? u.sigToday || 0 : 0, sig: u.month === month ? u.sig || 0 : 0, cmdUsd: u.month === month ? u.cmdUsd || 0 : 0 };
  }
  const cost = () => { const u = usage(); return { ...u, usd: Math.round((u.total * 0.002 + u.sig / 150000 + u.cmdUsd) * 1000) / 1000 }; };
  const daysLeft = () => { const d = new Date((now() + 9 * H) * 1000); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate() - d.getUTCDate() + 1; };
  /** 오늘 써도 되는 돈: 남은 무료 한도를 남은 날로 나눔 */
  const dayShare = () => Math.max(0, conf().capUsd - cost().usd + usage().today * 0.002 + usage().sigToday / 150000) / daysLeft();
  const dayMax = () => Math.min(conf().dailyMax, Math.max(60, Math.floor(dayShare() * (stream?.active() ? 0.3 : 1) / 0.002)));
  let sigBuf = 0;
  const addSignals = (n) => { sigBuf += n; if (sigBuf >= 200) flushSig(); };
  const flushSig = () => { if (!sigBuf) return; const u = usage(); u.sig += sigBuf; u.sigToday += sigBuf; sigBuf = 0; db.kv.set('teslaUse', u); };
  const count = () => { const u = usage(); u.today++; u.total++; db.kv.set('teslaUse', u); };

  // ---------- 요청 ----------
  async function post(url, form) {
    let r; try { r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString(), signal: AbortSignal.timeout(20000) }); }
    catch { throw new TeslaError('테슬라 로그인 서버에 닿지 않습니다', 0, 'net'); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new TeslaError(tokenWhy(j, r.status), r.status, String(j.error || ''));
    return j;
  }
  const tokenWhy = (j, st) => {
    const e = String(j.error || '');
    if (/invalid_client|unauthorized_client/.test(e)) return 'Client ID 또는 Client Secret 이 맞지 않습니다';
    if (/redirect/.test(e + (j.error_description || ''))) return 'Redirect URI 가 테슬라 개발자 앱에 등록한 값과 다릅니다';
    if (/login_required|invalid_grant|invalid_auth_code/.test(e)) return '테슬라 로그인이 만료됐습니다. 다시 로그인해 주세요';
    return `테슬라 로그인 오류 (${st}${e ? ' ' + e.slice(0, 60) : ''})`;
  };
  const saveTokens = (j) => put({ access: j.access_token, refresh: j.refresh_token || get().refresh, exp: now() + (fin(j.expires_in) || 28800), needLogin: false });
  function refresh() {   // 새로 고침 토큰은 한 번만 쓸 수 있어 동시에 두 번 부르지 않는다
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const t = get();
      if (!t.refresh) throw new TeslaError('테슬라에 로그인하지 않았습니다', 401, 'login');
      try { return saveTokens(await post(TOKEN, { grant_type: 'refresh_token', client_id: t.clientId, refresh_token: t.refresh })); }
      catch (e) {
        if (/login_required|invalid_grant/.test(e.code)) { put({ needLogin: true }); alerts.raise({ type: 'tesla', level: 'warn', title: '테슬라 다시 로그인 필요', detail: '로그인이 만료되어 차 정보를 읽지 못합니다', key: 'tesla-login', dedupe: 7 * D }); }
        throw e;
      }
    })().finally(() => { refreshing = null; });
    return refreshing;
  }
  /** 개발자 계정의 도메인 등록(지역마다 한 번). 이미 등록된 앱의 공개 키를 덮지 않도록, 테슬라가 '등록 안 됨'이라고 할 때만 부른다 */
  async function register(base) {
    const t = get(), u = urls();
    publicKey();
    const tk = await post(TOKEN, { grant_type: 'client_credentials', client_id: t.clientId, client_secret: t.clientSecret, scope: 'openid vehicle_device_data', audience: base });
    let r; try { r = await fetch(base + '/api/1/partner_accounts', { method: 'POST', headers: { authorization: 'Bearer ' + tk.access_token, 'content-type': 'application/json' }, body: JSON.stringify({ domain: u.domain }), signal: AbortSignal.timeout(30000) }); }
    catch { throw new TeslaError('도메인 등록 중 테슬라 서버에 닿지 않습니다', 0, 'net'); }
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new TeslaError(`도메인 등록 실패 (${r.status}): ${String(j.error_description || j.error || '').slice(0, 160)} — 개발자 앱의 Allowed Origin 이 ${u.origin} 인지 확인하세요`, r.status, 'register'); }
    put({ registered: now(), domain: u.domain }); log('테슬라 도메인 등록', u.domain);
  }
  async function call(path, { method = 'GET', body, manual = false, free = false, price = 0, tried = {} } = {}) {
    let t = get();
    if (!t.refresh && !t.access) throw new TeslaError('테슬라에 로그인하지 않았습니다', 401, 'login');
    if (t.needLogin) throw new TeslaError('테슬라에 다시 로그인해 주세요', 401, 'login');
    if (now() < backoff) throw new TeslaError(`테슬라가 잠시 쉬라고 합니다 — ${Math.ceil((backoff - now()) / 60)}분 뒤 다시`, 429, 'rate');
    const use = usage(), max = dayMax();
    if (!free && cost().usd >= conf().capUsd) throw new TeslaError(`이번 달 무료 상한($${conf().capUsd})에 닿아 멈췄습니다. 다음 달에 저절로 다시 읽습니다`, 0, 'budget');
    if (!free && !price && use.today >= (manual ? max : Math.floor(max * 0.85))) throw new TeslaError(`오늘 조회 한도(${max}번)에 닿았습니다. 내일 이어서 읽습니다`, 0, 'budget');
    if (!t.access || t.exp - now() < 120) t = await refresh();
    const base = t.base || env.TESLA_API || NA;
    let r; try { r = await fetch(base + path, { method, headers: { authorization: 'Bearer ' + t.access, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) }); }
    catch { throw new TeslaError('테슬라 서버에 닿지 않습니다', 0, 'net'); }
    if (r.status < 500) { if (price) { const u = usage(); u.cmdUsd = Math.round((u.cmdUsd + price) * 1e4) / 1e4; db.kv.set('teslaUse', u); } else count(); }
    const text = await r.text(); let j = {}; try { j = JSON.parse(text); } catch {}
    if (r.ok) return j;
    const msg = [j.error, j.error_description].filter((x) => typeof x === 'string').join(' ');
    const again = (k) => call(path, { method, body, manual, free, price, tried: { ...tried, [k]: 1 } });
    if (r.status === 401 && /mobile_access_disabled/.test(msg)) throw new TeslaError('차의 "모바일 접근 허용"이 꺼져 있습니다(차 화면 → 안전)', 401, 'mobile');
    if (r.status === 401 && !tried.auth) { await refresh(); return again('auth'); }
    if (r.status === 412 && /regist/i.test(msg) && !tried.reg) { await register(base); return again('reg'); }
    if (r.status === 421 && !tried.region) {
      const m = /https:\/\/fleet-api\.prd\.(na|eu)\.vn\.cloud\.tesla\.com/.exec(msg);
      const nb = m ? m[0] : base.includes('.na.') ? base.replace('.na.', '.eu.') : null;
      if (nb && nb !== base) { put({ base: nb }); return again('region'); }
    }
    if (r.status === 429) { const w = fin(r.headers.get('retry-after')) || fin(r.headers.get('ratelimit-reset')) || 300; backoff = now() + Math.min(Math.max(w, 30), H); }
    if (r.status === 402) backoff = now() + H;
    const err = new TeslaError(({
      402: '테슬라 개발자 계정의 결제 한도에 막혔습니다. developer.tesla.com 에서 결제 수단과 한도를 확인하세요',
      403: '이 정보는 권한이 없습니다(로그인할 때 허용하지 않았거나 차 주인만 볼 수 있음)',
      404: '이 차·지역에서는 제공되지 않습니다', 408: '차가 자고 있거나 연결이 안 됩니다', 412: '이 차에서는 아직 지원하지 않습니다', 429: '요청이 너무 잦아 테슬라가 막았습니다',
    })[r.status] || `테슬라 오류 (${r.status}${msg ? ' ' + msg.slice(0, 120) : ''})`, r.status, msg.slice(0, 80));
    err.full = text.slice(0, 4000); throw err;
  }

  // ---------- 연결 ----------
  function setApp(id, secret) {
    id = String(id || '').trim(); secret = String(secret || '').trim();
    const t = get(), same = t.clientId === id;
    if (!/^[\w-]{10,100}$/.test(id)) throw new Error('Client ID 형식이 아닙니다');
    if (!secret && same) secret = t.clientSecret;
    if (!/^[\x21-\x7e]{8,200}$/.test(secret || '')) throw new Error('Client Secret 을 넣어 주세요');
    if (same) put({ clientSecret: secret }); else { db.kv.set('tesla', { clientId: id, clientSecret: secret }); wipe(); }
    publicKey();
  }
  function loginUrl(user) {
    const t = get(); if (!t.clientId) throw new Error('먼저 Client ID 와 Secret 을 저장하세요');
    const state = crypto.randomBytes(24).toString('base64url');
    db.kv.set('teslaState', { state, user, exp: now() + 900 });
    return AUTH + '/authorize?' + new URLSearchParams({ response_type: 'code', client_id: t.clientId, redirect_uri: urls().redirect, scope: scopes().join(' '), state, locale: 'ko-KR', prompt: 'login', prompt_missing_scopes: 'true' });
  }
  async function callback(q, user) {
    const s = db.kv.get('teslaState'); db.kv.set('teslaState', null);
    const got = String(q.get('state') || '');
    if (!s || s.exp < now() || s.user !== user || got.length !== s.state.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(s.state))) throw new Error('로그인 요청이 만료됐습니다. 다시 눌러 주세요');
    if (q.get('error')) throw new Error(q.get('error') === 'access_denied' ? '테슬라 화면에서 허용하지 않았습니다' : '테슬라가 로그인을 거절했습니다: ' + String(q.get('error')).slice(0, 80));
    const t = get();
    saveTokens(await post(TOKEN, { grant_type: 'authorization_code', client_id: t.clientId, client_secret: t.clientSecret, code: String(q.get('code') || ''), audience: t.base || env.TESLA_API || NA, redirect_uri: urls().redirect }));
    put({ noLoc: false, err: null, cmdGranted: conf().cmd }); backoff = 0;
    log('테슬라 로그인 완료');
    await pickCar();
  }
  async function pickCar() {
    const l = ((await call('/api/1/vehicles', { manual: true })).response || []).filter((x) => x.vin);
    if (!l.length) throw new TeslaError('이 테슬라 계정에 등록된 차가 없습니다', 0, 'nocar');
    const cars = l.map((x) => ({ vin: x.vin, name: x.display_name || '테슬라', state: x.state })), t = get();
    const vin = cars.some((c) => c.vin === t.vin) ? t.vin : cars[0].vin;
    put({ cars, vin }); save({ state: cars.find((c) => c.vin === vin).state });
    return vin;
  }
  function selectCar(vin) { const t = get(); if (!(t.cars || []).some((c) => c.vin === vin)) throw new Error('없는 차입니다'); if (vin !== t.vin) { put({ vin }); wipe(); lastTry = 0; } }
  async function unlink() { await stream.reset(); const t = get(); db.kv.set('tesla', { clientId: t.clientId, clientSecret: t.clientSecret, registered: t.registered, domain: t.domain }); wipe(); db.kv.set('teslaExtra', null); broadcast({ t: 'tesla' }); }

  // ---------- 차 정보 읽기 ----------
  const car = async () => get().vin || pickCar();
  function keep(raw, src) {
    const data = scrub(raw), old = store(), sum = summarize(data);
    if (!sum.ts) sum.ts = now();
    if (src === 'cached') {   // 마지막 보고값: 위치·변속은 없다 → 전에 읽은 값을 남긴다. 더 오래된 것이면 버린다
      if (old.sum && sum.ts <= old.sum.ts) { save({ state: 'asleep' }); return; }
      for (const [k, v] of Object.entries(old.sum || {})) if (sum[k] == null) sum[k] = v;
      sum.kmh = sum.kmh == null ? null : 0;
      for (const [k, v] of Object.entries(old.data || {})) if (data[k] === undefined) data[k] = v;
    }
    sum.alt = altitude(sum);
    const prev = old.sum;
    save({ data, sum, src, at: now(), state: src === 'cached' ? 'asleep' : 'online', prev });
    insHist.run(sum.ts, sum.soc, sum.rangeKm, sum.odoKm, sum.kmh, sum.kw, sum.inC, sum.outC, sum.chargeKw, sum.tires ? JSON.stringify(sum.tires) : null, JSON.stringify(sum));
    try { recordAll(sum.ts, raw); } catch (e) { log('테슬라 항목 이력 오류', e.message); }
    try { const f = {}; for (const k of ['soc', 'rangeKm', 'odoKm', 'kmh', 'kw', 'inC', 'outC', 'shift', 'charging', 'chargeKw', 'heading', 'climate', 'sentry', 'setC', 'estKm']) if (sum[k] != null) f[k] = sum[k]; telehist.record(sum.ts, 'tesla', f); } catch (e) { log('테슬라 이력 기록 오류', e.message); }
    if (conf().alert) notify(prev, sum);
  }
  function notify(p, s) {
    const at = { lat: s.lat, lon: s.lon, type: 'tesla' };
    if (s.tireWarn.length) alerts.raise({ ...at, level: 'warn', title: '테슬라 타이어 공기압 경고', detail: s.tireWarn.join(' · '), key: 'tesla-tire', dedupe: D });
    if (s.soc != null && s.soc <= 15 && s.charging !== 'Charging' && (p?.soc == null || p.soc > 15)) alerts.raise({ ...at, level: 'warn', title: `테슬라 배터리 ${s.soc}%`, detail: s.rangeKm != null ? `주행가능 ${Math.round(s.rangeKm)}km` : null, key: 'tesla-soc', dedupe: 6 * H });
    if (p?.charging === 'Charging' && s.charging === 'Complete') alerts.raise({ ...at, level: 'info', title: `테슬라 충전 완료 · ${s.soc}%`, detail: s.rangeKm != null ? `주행가능 ${Math.round(s.rangeKm)}km` : null, key: 'tesla-chg', dedupe: H });
    if (p?.charging === 'Charging' && ['Stopped', 'NoPower'].includes(s.charging) && s.soc < (s.limit ?? 100) - 1) alerts.raise({ ...at, level: 'warn', title: `테슬라 충전이 멈춤 · ${s.soc}%`, detail: `목표 ${s.limit ?? '-'}%`, key: 'tesla-chg', dedupe: H });
    // 두 번 이어서(10분 넘게) 아무도 없는데 열려 있을 때만 — 막 내린 순간은 알리지 않는다
    const left = (x) => x && x.shift === 'P' && x.user === false && (x.locked === false || (x.open || []).length > 0);
    if (left(p) && left(s) && s.ts - p.ts >= 600) alerts.raise({ ...at, level: 'warn', title: s.open?.length ? '테슬라가 열려 있음' : '테슬라가 잠기지 않음', detail: s.open?.join(' · ') || '주차 중이고 차 안에 사람이 없습니다', key: 'tesla-open', dedupe: 6 * H });
  }
  async function live(manual) {
    const vin = await car();
    const q = (loc) => `/api/1/vehicles/${vin}/vehicle_data?endpoints=${encodeURIComponent(PARTS.filter((x) => loc || x !== 'location_data').join(';'))}`;
    try {
      let j;
      try { j = await call(q(!get().noLoc), { manual }); }
      catch (e) { if (e.status !== 403 || get().noLoc) throw e; j = await call(q(false), { manual }); put({ noLoc: true }); }   // 위치 권한만 없는 경우
      keep(j.response || {}, 'live');
    } catch (e) {
      if (e.status !== 408) throw e;
      save({ state: 'asleep' });
      const s = store().sum;
      if (manual || !s || now() - s.ts > 6 * H) {
        try { keep((await call(`/api/1/vehicles/${vin}/vehicle_data_cached`, { manual })).response || {}, 'cached'); }
        catch (e2) { if (![404, 412].includes(e2.status)) throw e2; if (!s) throw new TeslaError('차가 자고 있어 아직 읽은 정보가 없습니다. 차를 깨우면(테슬라 앱 열기) 자동으로 읽습니다', 408, 'asleep'); }
      }
    }
  }
  /** 겹쳐 부르면 하나로 합친다. 오류는 이유로 남긴다 */
  function read(manual, checkFirst) {
    if (busy) return busy;
    lastTry = now();
    busy = (async () => {
      try {
        if (checkFirst) { const v = (await call(`/api/1/vehicles/${await car()}`)).response || {}; if (v.state) save({ state: v.state }); if (v.state === 'online') await live(false); }
        else await live(manual);
        if (get().err) put({ err: null });
        return { ok: true };
      } catch (e) {
        if (!(e instanceof TeslaError)) log('테슬라 읽기 오류', e.message);
        if (e.code !== 'budget') put({ err: { at: now(), msg: e instanceof TeslaError ? e.message : '차 정보를 읽는 중 오류가 났습니다' } });
        return { ok: false, error: e instanceof TeslaError ? e.message : '차 정보를 읽는 중 오류가 났습니다' };
      } finally { busy = null; broadcast({ t: 'tesla' }); }
    })();
    return busy;
  }
  // ---------- 차 명령 ----------
  const scopes = () => (conf().cmd ? [...SCOPES, 'vehicle_cmds'] : SCOPES);
  const cmds = require('./tesla-cmd'), cmd = cmds.create({ call, log, vin: () => get().vin, privateKey: () => { publicKey(); return db.kv.get('teslaKey').privateKey; } });
  function mayCommand() { if (!linked()) throw new Error('먼저 테슬라로 로그인하세요'); if (!conf().cmd) throw new Error('관리 → 테슬라 연동에서 "차 명령"을 켜 주세요'); if (!get().cmdGranted) throw new Error('차 명령 권한이 아직 없습니다. 관리 → 테슬라 연동에서 다시 로그인하세요'); }
  async function command(id, arg, confirmed) {
    const c = cmds.CMDS[id]; if (id !== 'wake' && !c) throw new Error('모르는 명령입니다'); mayCommand();
    const s = mem || store().sum; if (c?.park && (driving() || (s && ['D', 'R', 'N'].includes(s.shift) && now() - s.ts < 900))) throw new Error('달리는 중에는 할 수 없습니다');
    if (c?.risk && !confirmed) throw new Error('한 번 더 확인이 필요합니다'); await registerDomain();
    if (id === 'wake') await cmd.wake(); else await cmd.run(id, arg); log('테슬라 명령', id); if (!stream.active()) setTimeout(() => read(true), 4000).unref?.(); return { name: c?.name || '깨우기' };
  }
  async function navigate(lat, lon) { mayCommand(); if (!(lat > 32 && lat < 39.5 && lon > 124 && lon < 132)) throw new Error('목적지 좌표가 올바르지 않습니다'); await registerDomain(); await cmd.navigate(lat, lon); }
  // ---------- 스트리밍에서 온 값 ----------
  let mem = null, memAt = 0, histAt = 0, sentAt = 0;
  const push = (nowait) => { if (!nowait && Date.now() - sentAt < 3000) return; sentAt = Date.now(); broadcast({ t: 'tesla' }); };
  function flushMem() { if (mem) { save({ sum: mem, src: 'stream', at: now(), state: 'online' }); mem = null; } }
  function merge(patch, ts, sigs, late) {
    try { recordFlat(ts, sigs); } catch (e) { log('테슬라 신호 이력 오류', e.message); }
    if (late) return;
    const cur = mem || store().sum || summarize({}), next = { ...cur, ...patch, ts };
    if (next.shift === 'P') { next.kmh = 0; if (next.kw > 0) next.kw = 0; }
    const ev = cur.shift !== next.shift || cur.charging !== next.charging || cur.sentry !== next.sentry || next.tireWarn?.length !== cur.tireWarn?.length;
    mem = next;
    const gap = next.shift && next.shift !== 'P' ? 60 : next.charging === 'Charging' ? 300 : 1800;
    if (next.soc != null && (ev || ts - histAt >= gap)) {
      histAt = ts; next.alt = altitude(next);
      insHist.run(ts, next.soc, next.rangeKm, next.odoKm, next.kmh, next.kw, next.inC, next.outC, next.chargeKw, next.tires ? JSON.stringify(next.tires) : null, JSON.stringify(next));
      try { const f = {}; for (const k of ['soc', 'rangeKm', 'odoKm', 'inC', 'outC', 'shift', 'charging', 'sentry']) if (next[k] != null) f[k] = next[k]; telehist.record(ts, 'tesla', f); } catch {}
      const p = store().prev2 || null; save({ prev2: next }); if (conf().alert) notify(p, next);
    }
    if (ev || Date.now() - memAt > 3000) { memAt = Date.now(); flushMem(); push(ev); }
  }
  const linked = () => { const t = get(); return !!(t.clientId && t.refresh && !t.needLogin); };
  function interval() {
    if (stream.active()) return 6 * H;   // 스트리밍이 오는 동안은 조회로 돈을 쓰지 않는다
    const s = store().sum, c = conf();
    if (now() - lastMove < 180 || (s && ['D', 'R', 'N'].includes(s.shift) && now() - s.ts < 900)) return c.driveSec;
    return s?.charging === 'Charging' && now() - s.ts < 2 * H ? 600 : H;
  }
  async function tick() {
    flushSig(); if (mem && Date.now() - memAt > 3000) flushMem(); if (get().clientId) await stream.tick();
    const c = conf(); if (!c.on || !linked() || busy) return;
    const u = usage(); if (u.today >= Math.floor(dayMax() * 0.85) || cost().usd >= c.capUsd || now() < backoff) return;
    // 신호 대기로 잠깐 선 것은 주행으로 친다. 3분 넘게 서면 '도착' → 도착한 상태를 한 번 읽어 둔다
    if (driving()) { lastMove = now(); pendingStop = true; }
    const stopped = pendingStop && now() - lastMove > 180; if (stopped) pendingStop = false;
    const iv = interval();
    if (!stopped && now() - lastTry < iv) return;
    if (stopped && stream.active()) return;
    await read(false, iv >= H && !stopped);
  }
  /** 스트리밍은 차가 이 도메인의 공개 키를 믿어야 한다 → 등록돼 있는지 보고 없을 때만 등록 */
  async function registerDomain() {
    const t = get(), u = urls(), base = t.base || env.TESLA_API || NA; if (t.streamReg === u.domain) return;
    const tk = await post(TOKEN, { grant_type: 'client_credentials', client_id: t.clientId, client_secret: t.clientSecret, scope: 'openid vehicle_device_data', audience: base });
    let hex = ''; try { const r = await fetch(`${base}/api/1/partner_accounts/public_key?domain=${encodeURIComponent(u.domain)}`, { headers: { authorization: 'Bearer ' + tk.access_token }, signal: AbortSignal.timeout(20000) }); if (r.ok) hex = String((await r.json()).response?.public_key || ''); } catch {}
    const jwk = crypto.createPublicKey(publicKey()).export({ format: 'jwk' }), mine = '04' + Buffer.from(jwk.x, 'base64url').toString('hex') + Buffer.from(jwk.y, 'base64url').toString('hex');
    if (hex.toLowerCase() !== mine) await register(base);
    put({ streamReg: u.domain });
  }
  const stream = require('./tesla-stream').create({ db, env, log, core: { call, registerDomain, linked, merge, addSignals, cost: () => { flushSig(); return cost(); }, dayShare, cap: () => conf().capUsd, today: () => usage().day, push, vin: () => get().vin, domain: () => urls().domain, sum: () => mem || store().sum || {}, state: (s) => { flushMem(); save({ state: s }); }, privateKey: () => { publicKey(); return db.kv.get('teslaKey').privateKey; } } });
  /** 상세 정보: 오래된 것만(force 면 모두) 새로 */
  function extras(force) {
    if (exBusy) return exBusy;
    exBusy = (async () => {
      const ex = db.kv.get('teslaExtra') || {}, vin = await car();
      const cur = ex.vin === vin ? ex : { vin, items: {} };
      const todo = EXTRA.filter((e) => { const x = cur.items[e.id]; return !x || now() - x.ts > (force ? 60 : x.error ? H : e.ttl); }).filter((e) => !e.live || store().state === 'online' || !cur.items[e.id]);
      for (const e of todo) {
        try { cur.items[e.id] = { ts: now(), data: scrub((({ response, ...rest }) => (response !== undefined ? response : rest))(await call(e.path(vin), { method: e.method, body: e.body?.(vin), manual: true }))) }; if (!['nearby', 'notes', 'stream'].includes(e.id)) recordFlat(now(), Object.fromEntries(flatten(cur.items[e.id].data, '', new Map())), 'x_' + e.id); }
        catch (err) {
          if (['login', 'budget', 'rate', 'net'].includes(err.code) || err.status === 402 || err.status === 429) { cur.stop = err.message; break; }
          cur.items[e.id] = { ts: now(), error: err instanceof TeslaError ? err.message : '읽지 못했습니다', data: cur.items[e.id]?.data };
        }
        cur.stop = null;
      }
      db.kv.set('teslaExtra', cur);
      return cur;
    })().finally(() => { exBusy = null; });
    return exBusy;
  }

  // ---------- 화면 ----------
  function view() {
    const t = get(), s = store();
    return { ...urls(), configured: !!t.clientId, clientId: t.clientId || '', linked: linked(), needLogin: !!t.needLogin, cars: t.cars || [], vin: t.vin || null, noLoc: !!t.noLoc, err: t.err || null, registered: t.registered || null,
      sum: mem || s.sum || null, src: s.src || null, state: s.state || null, cfg: conf(), use: { ...usage(), max: dayMax(), usd: cost().usd }, stream: stream.view(), nextSec: linked() && conf().on ? Math.max(0, lastTry + interval() - now()) : null, scopes: scopes(), cmdReady: linked() && conf().cmd && !!t.cmdGranted, cmds: Object.entries(cmds.CMDS).map(([id, c]) => ({ id, name: c.name, risk: !!c.risk, arg: c.arg || null })) };
  }
  async function all(force) {
    let ex = null, error = null;
    try { ex = await extras(force); } catch (e) { error = e instanceof TeslaError ? e.message : '읽지 못했습니다'; }
    const items = ex?.items || {};
    return { ...view(), names: TM.NAMES, data: store().data || null, error: error || ex?.stop || null, extra: EXTRA.map((e) => ({ id: e.id, name: e.name, ...(items[e.id] || {}) })) };
  }
  const hist = (days) => db.prepare('SELECT ts, soc, range_km, odo_km, in_c, out_c, tires FROM tesla_hist WHERE ts >= ? ORDER BY ts LIMIT 20000').all(now() - days * D);
  function setCfg(o) {
    const c = conf(), n = (v, lo, hi, d) => { const x = Math.round(+v); return Number.isFinite(x) && x >= lo && x <= hi ? x : d; };
    db.kv.set('teslaCfg', { on: o.on === undefined ? c.on : !!o.on, alert: o.alert === undefined ? c.alert : !!o.alert, cmd: o.cmd === undefined ? c.cmd : !!o.cmd, driveSec: n(o.driveSec, 60, 1800, c.driveSec), dailyMax: n(o.dailyMax, 20, 2000, c.dailyMax), capUsd: Math.min(10, Math.max(1, Math.round((+o.capUsd || c.capUsd) * 10) / 10)) });
  }
  function prune() { const t = now() - (cfg().retainDaysGps || 730) * D; db.prepare('DELETE FROM tesla_hist WHERE ts < ?').run(t); stream.prune(Math.max(t, now() - 365 * D)); db.prepare('DELETE FROM tesla_sig WHERE ts < ? AND (k, ts) NOT IN (SELECT k, MAX(ts) FROM tesla_sig GROUP BY k)').run(t); }
  const TM = require('./tesla-metrics'); let dvC = null;
  /** 가공 값: 최근 30일과 그 앞 30일 */
  function derived() { const h = db.prepare('SELECT MAX(ts) m FROM tesla_hist').get().m; if (dvC && (dvC.h === h || now() - dvC.at < 120)) return dvC.v; const A = analysis(30), B = analysis(30, now() - 30 * D); dvC = { h, at: now(), v: TM.derived(A.samples ? A : null, B.samples ? B : null) }; return dvC.v; }
  const metrics = async (days) => { await warm(60); return metricsNow(days); }, metricsNow = (days) => ({ ...TM.metrics({ db, now, days }), derived: derived() });
  /** 받은 값 모두 + 변화 + 계산 방법을 글자 파일로 */
  async function text(days) { const a = await all(false); await warm(60); const M = TM.metrics({ db, now, days }), ch = db.prepare('SELECT k, ts, v FROM tesla_sig WHERE ts > ? ORDER BY ts DESC LIMIT 20000').all(now() - days * D).filter((c) => !TM.TIME.test(c.k)); return TM.txt({ all: a, M, dv: derived(), changes: ch }); }
  const AN = require('./tesla-an'), memo = new Map(), gpsQ = db.prepare('SELECT ts, kmh, alt FROM gps WHERE fix = 1 AND ts BETWEEN ? AND ? ORDER BY ts');
  /** 주행별 오르내림·급조작: 끝난 주행은 기억해 둔다(이틀 안의 주행은 늦게 올라오는 GPS가 있어 10분만) */
  function tripMore(t) {
    const k = `${t.id}/${t.start_ts}/${t.end_ts}/${Math.round(t.dist_m)}`, o = memo.get(k), n = now(); if (o && (n - t.end_ts > 2 * D ? o.at - t.end_ts > 2 * D : n - o.at < 600)) return o.v;
    const v = AN.detail(t, (a, b) => gpsQ.all(a, b), (a, b) => stream.range(a, b)); if (memo.size > 4000) memo.clear(); memo.set(k, { at: n, v }); return v;
  }
  const tripsIn = (from, to, max) => db.prepare('SELECT * FROM trips WHERE start_ts >= ? AND start_ts <= ? AND dist_m >= 1000 ORDER BY start_ts DESC LIMIT ?').all(from, to, max).reverse();
  /** 무거운 부분을 조금씩 나눠 미리 계산한다: 그동안 라이브 중계와 다른 요청이 멈추지 않게 */
  async function warm(days, to = now()) { let a = performance.now(); for (const t of tripsIn(to - days * D - 3600, to, 300)) { tripMore(t); if (performance.now() - a > 12) { await new Promise((k) => setImmediate(k)); a = performance.now(); } } }
  /** light: 주행마다 GPS를 다시 읽지 않는 계산(전기·요금·전비만) */
  function analysis(days, to = now(), light = false) {
    const from = to - days * D;
    const S = db.prepare('SELECT j FROM tesla_hist WHERE ts >= ? AND ts <= ? AND j IS NOT NULL ORDER BY ts LIMIT 100000').all(from, to).map((r) => JSON.parse(r.j));
    const homes = db.prepare('SELECT name, lat, lon, radius_m FROM geofences').all().filter((g) => /집|home/i.test(g.name));
    return AN.analyze({ S, now: to, trips: S.length ? tripsIn(Math.max(from, S[0].ts - 3600), to, light ? 6000 : 300) : [], more: light ? () => null : tripMore, price: { fast: cfg().priceFast || 0, slow: cfg().priceSlow || 0, home: cfg().priceHome || 0, isHome: (c) => c.lat != null && homes.some((g) => haversine(g, c) <= g.radius_m) } });
  }
  const signal = (k, days) => db.prepare('SELECT ts, v FROM (SELECT ts, v FROM tesla_sig WHERE k = ? AND ts >= ? ORDER BY ts DESC LIMIT 3000) ORDER BY ts').all(k, now() - days * D).map((r) => [r.ts, r.v]);
  return { publicKey, setApp, loginUrl, callback, selectCar, unlink, read, tick, view, all, hist, setCfg, prune, analysis, metrics, text, warm, tripMore, signal, secRange: (x, y) => stream.range(x, y), stream, command, navigate, call, PUBKEY_PATH };
}

module.exports = { create, summarize, scrub, PUBKEY_PATH };
