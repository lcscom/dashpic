'use strict';
// 테슬라 스트리밍(Fleet Telemetry): 차가 이 서버로 직접 붙어 1~2초마다 값을 보낸다. 별도 컨테이너 없이 허브가 받는다.
//   - 차 → 서버는 서로 인증서를 확인하는 TLS 라 Cloudflare 터널을 지날 수 없다 → 공유기에서 포트 하나(기본 8449)를 이 서버로 연결해야 한다.
//   - 차 인증서(테슬라 CA)이고 이름이 내 차 VIN 일 때만 받는다. 서버 인증서는 스스로 만든 CA 로 만들고, 그 CA 를 설정에 넣어 차에 알려 준다.
//   - 요금: 신호 15만 개에 $1. 달 상한(무료 할인 안쪽)에 닿으면 차에 넣은 설정을 지워 멈춘다. 주차 중 쓸데없이 떠는 신호는 저절로 느리게 바꾼다.
const https = require('https'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { execFileSync } = require('child_process');
const { WebSocketServer } = require('ws');
const wire = require('./tesla-wire');
const { now } = require('./util');

// 신호와 최소 간격(초). 값이 바뀔 때만, 이 간격보다 자주 오지 않는다
const FIELDS = {
  VehicleSpeed: 1, LongitudinalAcceleration: 2, LateralAcceleration: 2, PedalPosition: 2, BrakePedalPos: 2,
  PackCurrent: 5, PackVoltage: 10, DiTorqueActualR: 5, DiTorqueActualF: 5, GradeEstimatePercent: 5, CruiseSetSpeed: 5, Location: 10, GpsHeading: 15,
  EnergyRemaining: 30, LifetimeEnergyGainedRegen: 60, LifetimeEnergyUsed: 60, DiStatorTempR: 60, DiStatorTempF: 60, ModuleTempMax: 120, ModuleTempMin: 120, NominalFullPackEnergyKwh: 3600,
  Soc: 60, BatteryLevel: 60, RatedRange: 60, EstBatteryRange: 60, Odometer: 60, InsideTemp: 120, OutsideTemp: 120, HvacPower: 60,
  Gear: 1, DoorState: 1, Locked: 1, DriverSeatOccupied: 5, DriverSeatBelt: 5, FdWindow: 5, FpWindow: 5, RdWindow: 5, RpWindow: 5, SentryMode: 5, LightsTurnSignal: 2,
  DetailedChargeState: 5, ChargeLimitSoc: 60, ACChargingPower: 60, DCChargingPower: 60, TimeToFullCharge: 300,
  TpmsPressureFl: 300, TpmsPressureFr: 300, TpmsPressureRl: 300, TpmsPressureRr: 300, TpmsSoftWarnings: 60, TpmsHardWarnings: 60,
  DestinationName: 30, MilesToArrival: 60, MinutesToArrival: 60, RouteTrafficMinutesDelay: 120, ExpectedEnergyPercentAtTripArrival: 120, MilesSinceReset: 600, SelfDrivingMilesSinceReset: 600, Version: 3600,
};
// 초 단위로 따로 쌓는 것(이름 → 짧은 키)
const SEC = { VehicleSpeed: 'v', LongitudinalAcceleration: 'la', LateralAcceleration: 'lo', PedalPosition: 'p', BrakePedalPos: 'b', DiTorqueActualR: 'tr', DiTorqueActualF: 'tf', GradeEstimatePercent: 'g', PackCurrent: null, PackVoltage: null };
const PRICE = 1 / 150000, D = 86400, MI = 1.609344;
const r1 = (v) => Math.round(v * 10) / 10, r2 = (v) => Math.round(v * 100) / 100;
const numv = (v) => typeof v === 'number' && Number.isFinite(v);

/** 신호 → 요약(sum)에 덮을 값 */
function toSum(v, cur = {}) {
  const o = {}, n = (k, to, f = r1) => { if (numv(v[k])) o[to] = f(v[k]); };
  n('VehicleSpeed', 'kmh', (x) => r1(x * MI)); n('GpsHeading', 'heading'); n('Odometer', 'odoKm', (x) => r1(x * MI)); n('RatedRange', 'rangeKm', (x) => r1(x * MI)); n('EstBatteryRange', 'estKm', (x) => r1(x * MI));
  n('Soc', 'usable'); n('BatteryLevel', 'soc'); n('ChargeLimitSoc', 'limit'); n('InsideTemp', 'inC'); n('OutsideTemp', 'outC');
  n('EnergyRemaining', 'kwhLeft', r2); n('NominalFullPackEnergyKwh', 'packKwh'); n('LifetimeEnergyGainedRegen', 'regenKwh', r2);
  n('MinutesToArrival', 'destMin'); n('MilesToArrival', 'destKm', (x) => r1(x * MI)); n('RouteTrafficMinutesDelay', 'jamMin'); n('ExpectedEnergyPercentAtTripArrival', 'destSoc');
  if (numv(v.TimeToFullCharge)) o.fullMin = Math.round(v.TimeToFullCharge * 60);
  if (v.DestinationName !== undefined) o.dest = v.DestinationName || null;
  if (v.MilesToArrival === null) { o.dest = null; o.destKm = null; o.destMin = null; }
  if (v.Location) { o.lat = v.Location.lat; o.lon = v.Location.lon; }
  if (['P', 'R', 'N', 'D'].includes(v.Gear)) o.shift = v.Gear; else if (v.Gear === null || v.Gear === 'SNA') o.shift = 'P';
  if (typeof v.Locked === 'boolean') o.locked = v.Locked;
  if (typeof v.DriverSeatOccupied === 'boolean') o.user = v.DriverSeatOccupied;
  if (v.SentryMode) o.sentry = ['Armed', 'Aware', 'Panic', 'Quiet'].includes(v.SentryMode);
  if (v.DetailedChargeState && v.DetailedChargeState !== 'Unknown') o.charging = v.DetailedChargeState;
  if (numv(v.ACChargingPower) || numv(v.DCChargingPower)) { o.chargeKw = r1(Math.max(v.ACChargingPower || 0, v.DCChargingPower || 0)); o.fast = (v.DCChargingPower || 0) > (v.ACChargingPower || 0); }
  if (v.HvacPower) o.climate = !/Off/i.test(v.HvacPower);
  if (v.Version) o.sw = String(v.Version).split(' ')[0];
  const W = { TpmsPressureFl: 'fl', TpmsPressureFr: 'fr', TpmsPressureRl: 'rl', TpmsPressureRr: 'rr' };
  if (Object.keys(W).some((k) => numv(v[k]))) { o.tires = { fl: null, fr: null, rl: null, rr: null, ...(cur.tires || {}) }; for (const [k, w] of Object.entries(W)) if (numv(v[k])) o.tires[w] = r1(v[k] * 14.5038); }
  const TN = { fl: '앞 왼쪽', fr: '앞 오른쪽', rl: '뒤 왼쪽', rr: '뒤 오른쪽' };
  if (Array.isArray(v.TpmsSoftWarnings) || Array.isArray(v.TpmsHardWarnings)) o.tireWarn = [...new Set([...(v.TpmsSoftWarnings || []), ...(v.TpmsHardWarnings || [])])].map((k) => TN[k] || k);
  const DN = { DriverFront: '운전석 문', DriverRear: '운전석 뒤 문', PassengerFront: '조수석 문', PassengerRear: '조수석 뒤 문', TrunkFront: '앞 트렁크', TrunkRear: '트렁크' }, WN = { FdWindow: '운전석 창문', FpWindow: '조수석 창문', RdWindow: '운전석 뒤 창문', RpWindow: '조수석 뒤 창문' };
  if (Array.isArray(v.DoorState) || Object.keys(WN).some((k) => v[k])) {
    let l = cur.open || [];
    if (Array.isArray(v.DoorState)) l = l.filter((x) => !Object.values(DN).includes(x)).concat(v.DoorState.map((k) => DN[k] || k));
    for (const [k, nm] of Object.entries(WN)) if (v[k]) { l = l.filter((x) => x !== nm); if (/open/i.test(v[k])) l.push(nm); }
    o.open = l;
  }
  return o;
}

function create({ db, env, log, core }) {
  const PORT = +(env.TESLA_STREAM_PORT || 8449), DIR = path.join(env.DATA_DIR, 'tesla-tls');
  db.exec('CREATE TABLE IF NOT EXISTS tesla_sec (ts INTEGER PRIMARY KEY, j TEXT NOT NULL)');
  const upSec = db.prepare('INSERT INTO tesla_sec(ts, j) VALUES (?, ?) ON CONFLICT(ts) DO UPDATE SET j = json_patch(j, excluded.j)');
  const st = () => db.kv.get('teslaStream') || {};
  const put = (o) => { const n = { ...st(), ...o }; db.kv.set('teslaStream', n); return n; };
  let server = null, wss = null, sockets = 0, last = st().lastMsg || 0, busy = null, buf = new Map(), V = null, A = null, idle = new Map(), idleFrom = 0, gear = null, lastBad = null;

  // ---------- 인증서 ----------
  function certs(host) {
    fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
    const f = (n) => path.join(DIR, n), ssl = (...a) => execFileSync('openssl', a, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000 });
    const key = (n) => { if (!fs.existsSync(f(n))) { const k = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1', privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }); fs.writeFileSync(f(n), k.privateKey, { mode: 0o600 }); } };
    key('ca.key'); key('srv.key');
    const good = (n, days, h) => { try { const c = new crypto.X509Certificate(fs.readFileSync(f(n))); return Date.parse(c.validTo) - Date.now() > days * D * 1000 && (!h || c.checkHost(h) === h); } catch { return false; } };
    if (!good('ca.crt', 400)) { fs.writeFileSync(f('ca.cnf'), '[req]\ndistinguished_name=d\nx509_extensions=e\nprompt=no\n[d]\nCN=DashPic Telemetry CA\n[e]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\n'); ssl('req', '-x509', '-new', '-sha256', '-key', f('ca.key'), '-days', '3650', '-config', f('ca.cnf'), '-out', f('ca.crt')); fs.rmSync(f('srv.crt'), { force: true }); }
    if (!good('srv.crt', 60, host)) {
      fs.writeFileSync(f('srv.cnf'), '[req]\ndistinguished_name=d\nprompt=no\n[d]\nCN=dashpic\n'); fs.writeFileSync(f('srv.ext'), `subjectAltName=DNS:${host}\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nauthorityKeyIdentifier=keyid\n`);
      ssl('req', '-new', '-sha256', '-key', f('srv.key'), '-config', f('srv.cnf'), '-out', f('srv.csr'));
      ssl('x509', '-req', '-sha256', '-in', f('srv.csr'), '-CA', f('ca.crt'), '-CAkey', f('ca.key'), '-set_serial', '0x' + crypto.randomBytes(12).toString('hex'), '-days', '730', '-extfile', f('srv.ext'), '-out', f('srv.crt'));
    }
    return { key: fs.readFileSync(f('srv.key')), cert: fs.readFileSync(f('srv.crt')), ca: fs.readFileSync(f('ca.crt'), 'utf8') };
  }
  const hostOnly = () => String(st().host || '').replace(/:\d+$/, ''), extPort = () => +(/:(\d+)$/.exec(st().host || '') || [])[1] || PORT;

  // ---------- 받기 ----------
  function listen() {
    if (server || !st().on || !st().host) return;
    const c = certs(hostOnly());
    server = https.createServer({ key: c.key, cert: c.cert, ca: fs.readFileSync(env.TESLA_CLIENT_CA || path.join(__dirname, 'tesla-ca.crt')), requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.2', handshakeTimeout: 15000 }, (q, s) => { s.statusCode = 404; s.end(); });
    server.maxConnections = 30; server.headersTimeout = 15000;
    server.on('tlsClientError', (e) => { const t = now(); if (!lastBad || t - lastBad.at > 60) lastBad = { at: t, msg: String(e.code || e.message).slice(0, 80) }; });
    server.on('error', (e) => { log('테슬라 스트리밍 포트 오류', e.code || e.message); server = null; put({ note: '서버 포트를 열지 못했습니다: ' + (e.code || '') }); });
    wss = new WebSocketServer({ server, maxPayload: 2e6, verifyClient: ({ req }) => { const cn = req.socket.getPeerCertificate()?.subject?.CN; const ok = !!cn && cn === core.vin(); if (!ok) log('테슬라 스트리밍: 내 차가 아닌 연결 거절'); return ok; } });
    wss.on('error', () => {});
    wss.on('connection', (ws) => {
      sockets++; core.state('online'); log('테슬라 스트리밍: 차 연결');
      let alive = true; ws.on('pong', () => { alive = true; });
      const ping = setInterval(() => { if (!alive) return ws.terminate(); alive = false; try { ws.ping(); } catch {} }, 60000);
      ws.on('error', () => {});
      ws.on('message', (d, bin) => { alive = true; if (!bin) return; let e; try { e = wire.readEnvelope(d); if (e.topic === 'V' && e.payload) onData(wire.readPayload(e.payload)); } catch (x) { log('테슬라 신호 해석 오류', x.message); } if (e) try { ws.send(wire.writeAck(e.txid, e.topic, e.messageId)); } catch {} });
      ws.on('close', () => { clearInterval(ping); sockets = Math.max(0, sockets - 1); if (!sockets) { flush(); core.state('asleep'); core.push(true); } });
    });
    server.listen(PORT, () => log('테슬라 스트리밍 받는 포트', PORT));
  }
  function close() { flush(); try { for (const w of wss?.clients || []) w.terminate(); server?.close(); } catch {} server = null; wss = null; }

  function onData(p) {
    const t = Math.min(p.ts || Date.now(), Date.now() + 60000), s = Math.floor(t / 1000), v = p.values;
    core.addSignals(p.n); last = now();
    if (numv(v.PackVoltage)) V = v.PackVoltage; if (numv(v.PackCurrent)) A = v.PackCurrent;
    if (v.Gear !== undefined) gear = ['D', 'R', 'N'].includes(v.Gear) ? v.Gear : 'P'; else if (numv(v.VehicleSpeed) && v.VehicleSpeed > 1 && (!gear || gear === 'P')) gear = 'D';
    // 전류의 부호(방전이 +인지)는 문서에 없다 → 가속 페달을 밟을 때의 부호로 알아낸다
    if (numv(v.PedalPosition) && v.PedalPosition > 25 && numv(A) && Math.abs(A) > 20) { const q = st().sign || 0; if (Math.abs(q) < 20) put({ sign: q + Math.sign(A) }); }
    const sign = st().sign || 0, kw = numv(V) && numv(A) && Math.abs(sign) >= 5 ? r1(V * A / 1000 * Math.sign(sign)) : null;
    if (gear && gear !== 'P') {
      const o = buf.get(s) || {};
      for (const [k, short] of Object.entries(SEC)) if (short && numv(v[k])) o[short] = k === 'VehicleSpeed' ? r1(v[k] * MI) : r2(v[k]);
      if (kw !== null && (v.PackCurrent !== undefined || v.PackVoltage !== undefined)) o.kw = kw;
      if (v.Location) { o.lat = +v.Location.lat.toFixed(6); o.lon = +v.Location.lon.toFixed(6); }
      if (Object.keys(o).length) buf.set(s, o);
      idle.clear(); idleFrom = 0;
    } else quiet(v);
    if (buf.size >= 10) flush();
    const patch = toSum(v, core.sum()); if (kw !== null) patch.kw = kw;
    core.merge(patch, s, Object.fromEntries(Object.entries(v).filter(([k]) => !(k in SEC)).map(([k, x]) => [k, Array.isArray(x) ? x.join(',') || '없음' : x && typeof x === 'object' ? `${x.lat},${x.lon}` : x])), p.resend || Date.now() - t > 120000);
  }
  /** 주차 중 한 시간에 120번 넘게 떠는 신호는 5분 간격으로 늦춘다(감시 모드로 깨어 있을 때 무료 할인을 갉아먹지 않게) */
  function quiet(v) {
    if (!idleFrom) idleFrom = now();
    for (const k of Object.keys(v)) idle.set(k, (idle.get(k) || 0) + 1);
    const noisy = [...idle].filter(([, n]) => n > 120).map(([k]) => k);
    if (noisy.length && now() - idleFrom < 3600) { const slow = { ...(st().slow || {}) }; let ch = false; for (const k of noisy) if ((slow[k] || FIELDS[k] || 0) < 300 && !(k in SEC && k !== 'PackCurrent' && k !== 'PackVoltage')) { slow[k] = 300; ch = true; } if (ch) { put({ slow }); log('주차 중 잦은 신호를 늦춤', Object.keys(slow).join(',')); setImmediate(() => sync(false).catch(() => {})); } idle.clear(); }
    else if (now() - idleFrom >= 3600) { idle.clear(); idleFrom = now(); }
  }
  function flush() { if (!buf.size) return; const b = buf; buf = new Map(); try { db.tx(() => { for (const [s, o] of b) upSec.run(s, JSON.stringify(o)); }); } catch (e) { log('테슬라 초 단위 기록 오류', e.message); } }

  // ---------- 차에 설정 넣기 ----------
  function config() {
    const slow = st().slow || {}, drop = new Set(st().drop || []);
    return { hostname: hostOnly(), port: extPort(), ca: certs(hostOnly()).ca, prefer_typed: true, delivery_policy: 'latest', fields: Object.fromEntries(Object.entries(FIELDS).filter(([k]) => !drop.has(k)).map(([k, i]) => [k, { interval_seconds: slow[k] || i }])) };
  }
  const hash = (c) => crypto.createHash('sha256').update(JSON.stringify(c)).digest('hex').slice(0, 24);
  async function remove(why) {
    if (!st().pushed) return;
    await core.call(`/api/1/vehicles/${core.vin()}/fleet_telemetry_config`, { method: 'DELETE', manual: true, free: true });
    put({ pushed: null, hash: null, synced: false }); log('테슬라 스트리밍 설정 지움', why);
  }
  async function push() {
    for (let i = 0; i < 6; i++) {
      const c = config(), exp = now() + 60 * D;
      try {
        const r = (await core.call('/api/1/vehicles/fleet_telemetry_config_jws', { method: 'POST', manual: true, body: { vins: [core.vin()], token: wire.signConfig(core.privateKey(), { ...c, exp }) } })).response || {};
        const sk = Object.entries(r.skipped_vehicles || {}).find(([, l]) => Array.isArray(l) && l.length)?.[0];
        if (sk) { put({ paired: sk === 'missing_key' ? false : st().paired }); throw new Error(({ missing_key: '차에 앱 키가 아직 없습니다', unsupported_firmware: '차 소프트웨어가 오래돼 스트리밍을 지원하지 않습니다', unsupported_hardware: '이 차는 스트리밍을 지원하지 않습니다', max_configs: '이 차에 이미 스트리밍 앱이 가득 찼습니다(다른 앱을 지워야 합니다)' })[sk] || '차가 설정을 받지 않았습니다: ' + sk); }
        put({ pushed: now(), hash: hash(c), exp, synced: false }); log('테슬라 스트리밍 설정 보냄'); return;
      } catch (e) {   // 이 차·지역에서 모르는 신호 이름이면 그것만 빼고 다시
        const bad = [400, 422].includes(e.status) ? Object.keys(FIELDS).filter((k) => new RegExp(`\\b${k}\\b`).test(e.full || '') && !(st().drop || []).includes(k)) : [];
        if (!bad.length || bad.length > 20) throw e;
        put({ drop: [...(st().drop || []), ...bad] });
      }
    }
  }
  /** 켜진 상태에 맞게 맞춘다: 포트 열기 → 도메인 등록 → 차 키 확인 → 설정 → 적용됐는지 */
  function sync(manual) {
    if (busy) return busy;
    busy = (async () => {
      const s = st();
      try {
        if (!s.on) { await remove('끔'); close(); put({ note: null }); return; }
        if (!core.linked()) { put({ note: '먼저 테슬라로 로그인하세요' }); return; }
        const over = core.cost().usd >= core.cap(), pause = s.pauseDay === core.today();
        if (over || pause) { await remove(over ? '이번 달 무료 상한' : '오늘 몫을 다 씀'); put({ note: over ? '이번 달 무료 상한에 닿아 멈췄습니다. 다음 달에 저절로 다시 시작합니다' : '오늘 쓸 몫을 넘어 멈췄습니다. 내일 저절로 다시 시작합니다' }); return; }
        listen(); await core.registerDomain();
        if (st().paired !== true || manual) { const f = (await core.call('/api/1/vehicles/fleet_status', { method: 'POST', manual: true, body: { vins: [core.vin()] } })).response || {}; put({ paired: (f.key_paired_vins || []).includes(core.vin()) }); }
        if (!st().paired) { put({ note: '차에 앱 키를 넣어 주세요(폰에서 아래 버튼)' }); return; }
        if (!st().pushed || st().hash !== hash(config()) || st().exp - now() < 15 * D) await push();
        if (!st().synced || manual) { const g = (await core.call(`/api/1/vehicles/${core.vin()}/fleet_telemetry_config`, { manual: true })).response || {}; put({ synced: !!g.synced }); if (!g.config && manual) put({ pushed: null }); }
        let note = null;
        if (!st().synced) note = '차가 설정을 받는 중입니다. 차가 깨어 있을 때 몇 분 걸립니다';
        else if (!st().ever && now() - st().pushed > 900) {
          const er = (await core.call(`/api/1/vehicles/${core.vin()}/fleet_telemetry_errors`, { manual: true }).catch(() => ({}))).response, l = er?.fleet_telemetry_errors || [];
          note = `차가 아직 ${s.host} 에 붙지 못했습니다. 공유기 포트 연결과 주소를 확인하세요${l[0] ? ` (차가 알려 준 오류: ${String(l[l.length - 1].error || l[l.length - 1].body || '').slice(0, 160)})` : ''}`;
        }
        put({ note });
      } catch (e) { put({ note: e.message.slice(0, 300) }); if (manual) throw e; }
      finally { put({ checked: now() }); busy = null; core.push(true); }
    })();
    return busy;
  }
  async function set({ on, host }) {
    if (host !== undefined) {
      const h = String(host).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
      if (h && !/^(?=.{4,200}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9](:\d{2,5})?$/.test(h)) throw new Error('주소는 car.example.com:8449 처럼 도메인으로 넣어 주세요(숫자 IP는 안 됩니다)');
      if (h !== st().host) { put({ host: h, ever: null }); close(); }
    }
    if (on !== undefined) { if (on && !st().host) throw new Error('먼저 차가 접속할 주소를 넣어 주세요'); put({ on: !!on, pauseDay: null }); }
    if (st().on || st().pushed) await sync(true);
  }
  function tick() {
    flush(); const s = st(); if (last && last !== s.lastMsg && last - (s.lastMsg || 0) > 60) put({ lastMsg: last, ever: s.ever || last, note: null, synced: true });
    if (!s.on) return s.pushed ? sync(false) : null;
    const c = core.cost(), capped = !s.pushed && /멈췄/.test(s.note || '');
    if (s.pushed && (c.usd >= core.cap() || c.sigToday * PRICE > Math.max(0.3, core.dayShare() * 4))) { if (c.usd < core.cap()) put({ pauseDay: core.today() }); return sync(false); }
    if (!server && !capped) try { listen(); } catch (e) { put({ note: '인증서를 만들지 못했습니다: ' + e.message.slice(0, 120) }); }
    const ok = s.pushed && s.synced && s.ever, wait = capped || ok ? 6 * 3600 : 3600;
    if (now() - (s.checked || 0) > wait || (capped && s.pauseDay !== core.today() && c.usd < core.cap())) return sync(false);
  }
  const active = () => !!st().on && !!st().pushed && now() - Math.max(last, st().lastMsg || 0) < 26 * 3600;
  function view() { const s = st(), c = core.cost(); return { on: !!s.on, host: s.host || '', port: PORT, connected: sockets > 0, last: last || s.lastMsg || null, paired: s.paired ?? null, pushed: !!s.pushed, synced: !!s.synced, ever: s.ever || last || null, note: s.note || null, keyUrl: `https://tesla.com/_ak/${core.domain()}`, sig: c.sig, sigToday: c.sigToday, fields: Object.keys(FIELDS).length, slow: Object.keys(s.slow || {}), refused: lastBad }; }
  const range = (a, b) => { flush(); return db.prepare('SELECT ts, j FROM tesla_sec WHERE ts BETWEEN ? AND ? ORDER BY ts LIMIT 40000').all(a, b).map((r) => ({ ts: r.ts, ...JSON.parse(r.j) })); };
  const prune = (t) => db.prepare('DELETE FROM tesla_sec WHERE ts < ?').run(t);
  const reset = async () => { try { await remove('연결 끊음'); } catch {} close(); db.exec('DELETE FROM tesla_sec'); db.kv.set('teslaStream', { host: st().host }); last = 0; gear = V = A = null; };
  return { set, sync, tick, view, range, prune, reset, close, active, onData, connected: () => sockets > 0 };
}
module.exports = { create, toSum, FIELDS, PRICE };
