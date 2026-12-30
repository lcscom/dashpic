// 대시픽 중계 서버 — https://dashpic.withpic.app
//  폰(에이전트) ─WS /agent─▶ hub ─▶ SQLite(위치·주행·클립·알림·설정), SSE(/api/stream) ─▶ 웹
//  MediaMTX ─rtsp://hub:18554─▶ (폰 터널) ─▶ 대시캠 RTSP
//  모든 운영 설정은 관리 UI(DB)에서. 호스트 에이전트(deploy/agent.sh)가 자동 업데이트·터널을 맡는다.
'use strict';
const http = require('http');
// 해외 서버(왕복 0.25초 이상)에 붙을 때 node 기본값(주소마다 0.25초)이면 연결도 되기 전에 포기한다 → 3초로
require('net').setDefaultAutoSelectFamilyAttemptTimeout(3000);
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream');
const { pipeline: pipeP } = require('stream/promises');
const { WebSocketServer } = require('ws');
const { parseClip, kstDay, dayRange, num, now } = require('./src/util');
const PKG = require('./package.json');

// 실행 환경(설정 아님): 포트·경로·내부 주소만. 운영 설정은 DB.
const env = {
  PORT: 8080, DATA_DIR: path.join(__dirname, 'data'), MEDIAMTX_HLS: 'http://mediamtx:8888',
  RTSP_TUNNEL_PORT: 18554, HTTP_TUNNEL_PORT: 18080, TUNNEL_BIND: '0.0.0.0',
  ...Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== '')),
};
fs.mkdirSync(env.DATA_DIR, { recursive: true });

const logs = require('./src/logring');
const log = logs.log;   // 콘솔 + 최근 400줄(관리 → 서버 상태)
const logErr = (where, e) => console.error(new Date().toISOString(), '오류', where, e && e.stack ? e.stack : String(e));

// 24시간 운영: 예상 못 한 예외로 프로세스가 죽지 않게 기록만 하고 계속. 1분에 20번 넘게 터지면 깨끗이 재시작(도커가 다시 띄움).
let crashTimes = [];
process.on('uncaughtException', (e) => {
  logErr('uncaughtException', e);
  crashTimes = crashTimes.filter((t) => Date.now() - t < 60000); crashTimes.push(Date.now());
  if (crashTimes.length > 20) { log('예외가 너무 잦아 재시작합니다'); process.exit(1); }
});
process.on('unhandledRejection', (e) => logErr('unhandledRejection', e));

const db = require('./src/db').open(env.DATA_DIR);
const settings = require('./src/settings').create(db, env);
try { const c0 = settings.get(); if (c0.plateRereadDaily === 5 && c0.plateRereadBelow === 55) settings.update({ plateRereadDaily: 40, plateRereadBelow: 70 }); } catch {}   // 원본 조각 방식(수십 MB)이라 기준·한도를 올림
const cfg = () => settings.get();
// 실시간 스트림(SSE). 느린 클라이언트가 메모리를 잡아먹지 않도록 밀린 양이 1MB를 넘으면 끊는다(브라우저가 자동 재연결).
const sse = new Set();
const SSE_MAX_CLIENTS = 100, SSE_MAX_BUF = 1 << 20;
function sseWrite(r, s) {
  if (r.destroyed || r.writableEnded) { sse.delete(r); return; }
  if (r.writableLength > SSE_MAX_BUF) { sse.delete(r); r.destroy(); return; }
  r.write(s);
}
const broadcast = (o) => { const s = `data: ${JSON.stringify(o)}\n\n`; for (const r of sse) sseWrite(r, s); };
const alerts = require('./src/alerts').create({ db, broadcast, cfg, log });
const wpush = require('./src/webpush').create({ db, cfg, log });
alerts.addSink((a) => wpush.send(a));
const tracker = require('./src/tracker').create({ db, alerts, broadcast });
const media = require('./src/media').create({ db, env, cfg, log, broadcast });
const auth = require('./src/auth').create({ db, settings, env, log });
const control = require('./src/control').create({ env, log });
// 5차 8 관문(첫 차 허브만). 차 허브(BASE_PATH 있음)는 다른 차를 묶지 않는다
const telehist = require('./src/telehist').create({ db });
// 테슬라 연동(공식 Fleet API, 읽기 전용). '달리는 중' = 대시캠이 켜져 있고 최근 2분 안에 움직임
const tesla = require('./src/tesla').create({ db, env, cfg, log, alerts, broadcast, telehist, driving: () => { const c = db.kv.get('car'); return !!(state.camOnline && c && c.moving && now() - c.ts < 120); } });
const world = require('./src/world').create({ env, log, kv: db.kv, version: PKG.version });
const tiles = require('./src/tiles').create({ env, cfg, log, version: PKG.version });
const garage = env.BASE_PATH ? null : require('./src/garage').create({ db, env, cfg, control, log });
const mediamtx = require('./src/mediamtx').create({ env, log });
const frames = require('./src/frames').create({ env, cfg, log });
// 외부 앱 연동(내부망 전용 — RTSP·HLS·MJPEG·JPEG). snapshot 은 아래에서 정의되는 함수라 늦게 부름
const extApi = require('./src/ext').create({ cfg, env, log, frames, snapshot: () => snapshot() });
const scene = require('./src/scene').create({ db, env, cfg, log, frames, alerts, broadcast, imageUrl: (ts) => (ts ? frames.signedPath(ts) : null) });
const guard = { pending: true };
const ent = require('./src/ent').create({ db, cfg, settings, log, alerts, guard });   // 감사 로그·API 토큰·지표·채팅 알림·IP 허용·가용성·법적 보존·공지
alerts.addSink((a) => ent.chatSink(a));
auth.idleSec = () => (cfg().sessIdleMin || 0) * 60;
const vision = require('./src/vision').create({ frameJobs: scene, db, env, cfg, log, alerts, broadcast,
  clipFile: (n) => { if (n.includes('~')) { const f = vision.cutPath(n); return f && fs.existsSync(f) ? f : null; } const c = db.prepare('SELECT on_server FROM clips WHERE name = ?').get(n); const f = c?.on_server ? media.fileOf(n) : null; return f && fs.existsSync(f) ? f : null; } });
setTimeout(() => { try { vision.purgeOsd(cfg().plateOsdBand / 100); } catch (e) { log('OSD 번호판 정리 오류', e.message); } }, 5000);   // 화면 아래 글자로 잘못 읽은 기존 번호판
setTimeout(() => { try { if (!db.kv.get('migPlateMerge1')) { vision.mergeSimilar(0); db.kv.set('migPlateMerge1', 1); } } catch (e) { log('번호판 합치기 오류', e.message); } }, 8000);   // 예전에 같은 차를 여러 번호로 저장한 기록을 한 번 정리
setTimeout(() => { try { if (!db.kv.get('migReread4')) { vision.startReread(0); db.kv.set('migReread4', 1); } } catch (e) { log('번호판 다시 읽기 시작 오류', e.message); } }, 12000);   // 확인된 번호만 남기는 방식으로 번호판이 있던 조각을 한 번 다시 읽음(한가할 때, 최신 것부터)
const snaps = require('./src/snaps').create({ db, env, log });
const evidence = require('./src/evidence').create({ db, cfg, alerts, log });
media.setProtect(evidence.protectedRanges);
const journal = require('./src/journal').create({ db, alerts, broadcast, log });
const ops = require('./src/ops').create({ db, env, cfg, alerts, media, logs, log });
const tier = require('./src/tier').create({ db, env, cfg, media, log, alerts });
media.setTier(tier);
const extras = require('./src/extras').create({ db, env, cfg, alerts, media, snaps, evidence, journal, broadcast, log, ops });
ops.resume();
journal.hooks.end = (sess) => extras.highlight(sess);

const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };
const syncHost = (s) => control.writeConfig({ autoUpdate: s.autoUpdate, branch: s.updateBranch, hostname: hostOf(s.publicUrl) });
syncHost(cfg());
mediamtx.apply(cfg());
const webrtcHosts = (s) => String(s.webrtcHosts || '').split(',').map((x) => x.trim()).filter(Boolean);
mediamtx.setWebrtcHosts(webrtcHosts(cfg()));
settings.onChange((s, prev) => {
  syncHost(s);
  if (s.webrtcHosts !== prev.webrtcHosts) mediamtx.setWebrtcHosts(webrtcHosts(s));
  if (s.livePath !== prev.livePath || s.livePath2 !== prev.livePath2) mediamtx.apply(s);
  if (s.plateOsdBand !== prev.plateOsdBand) try { vision.purgeOsd(s.plateOsdBand / 100); } catch {}
  if (s.liveRec !== prev.liveRec || s.liveRecSide !== prev.liveRecSide || s.frameGrab !== prev.frameGrab) { state.recSideSent = null; syncRec(); }
  if (JSON.stringify(s.phone) !== JSON.stringify(prev.phone) || s.liveRec !== prev.liveRec || s.liveRecSide !== prev.liveRecSide || s.liveRecOtherLite !== prev.liveRecOtherLite || ['watchNtfyUrl', 'watchNtfyToken', 'watchAfterMin', 'ntfyUrl', 'ntfyToken'].some((k) => s[k] !== prev[k])) sendConfig();
});
const resetTimer = control.watchResetAdmin(() => { const code = auth.resetAdmin(); log('관리자 초기화 — 새 설정 코드 발급', code); });

// ---------- 실시간 상태 ----------
let scan;   // 3D 복원
let drive;   // 아래에서 만든다(주행 안내)
const state = {
  agent: null, hello: null, phone: null, telemetry: null, lastSeen: 0,
  gps: { cam: null, phone: null }, camOnline: null, offlineTimer: null, offlineAlerted: false,
  phoneLogs: [],   // 폰이 5초마다 보내는 로그(최근 1000줄)
  feat: null,      // 폰 기능 상태(주차·ADAS 프로필·조용한 모드·시계·TPMS·SD·감지 모델)
};
const tunnel = require('./src/tunnel').create({
  getAgent: () => state.agent, bind: env.TUNNEL_BIND, log,
  mappings: { [env.RTSP_TUNNEL_PORT]: 554, [env.HTTP_TUNNEL_PORT]: 80 },
});

function snapshot() {
  return {
    online: !!state.agent, lastSeen: state.lastSeen, hello: state.hello, phone: state.phone,
    camOnline: state.camOnline, gps: state.gps, telemetry: state.telemetry, feat: state.feat,
    parkSpot: journal.spot(), parkTimer: journal.timer(), parkCur: journal.current(), liveMode: cfg().liveMode,
    car: db.kv.get('car'), tripId: tracker.currentTripId(),
    tunnel: { active: tunnel.active(), ...tunnel.stats },
  };
}

/** 폰으로 보내기. 연결이 열려 있지 않거나 송신 버퍼가 비정상적으로 밀렸으면(죽은 연결) 끊는다. */
function agentSend(o) {
  const a = state.agent;
  if (!a || a.readyState !== 1) return false;
  if (a.bufferedAmount > 64 << 20) { log('폰 송신 버퍼 초과 — 연결 정리'); a.terminate(); return false; }
  a.send(typeof o === 'string' ? o : JSON.stringify(o));
  return true;
}

/** 폰에 동작 설정을 내려보낸다(연결 시·설정 변경 시) */
// ---------- 서버 상시 녹화: 폰이 대시캠에 붙어 있으면 MediaMTX가 라이브를 계속 당겨 녹화 ----------
// A810의 라이브는 한 번에 한 화면(전방 또는 후방)만 나온다 → 설정한 쪽으로 맞춰 두고 녹화한다.
//  누군가 웹에서 반대쪽 라이브를 보면 그동안은 그 화면이 녹화된다(조각마다 어느 쪽인지 기록).
let more = null;   // 추가 기능(프라이버시·데이터 예산 등) — 아래에서 만든다
let more2 = null;  // 추가 기능 2(끊긴 구간·보험 영상·자체 점검 등)
function syncRec() {
  const s = cfg();
  // 대시캠 상태(10초마다, 대시캠에 붙어 있을 때만 옴)가 최근에 왔으면 붙어 있는 것 — '연결' 알림을 놓친 경우(서버 재시작)
  const teleFresh = now() - (state.teleAt || 0) < 90 && (state.teleAt || 0) > (state.camOffAt || 0);
  const camUp = state.camOnline === true || teleFresh;
  const priv = more ? more.privacy() : { on: false }, over = !!more && more.overBudget();
  const on = s.liveRec && !!state.agent && camUp && !priv.on && !over;
  state.recWhy = !s.liveRec ? '관리에서 서버 상시 녹화가 꺼져 있음' : !state.agent ? '폰이 서버에 연결돼 있지 않음' : !camUp ? '폰이 대시캠 Wi-Fi에 붙어 있지 않음(대시캠 상태가 90초 넘게 안 옴)'
    : priv.on ? priv.why : over ? '라이브 데이터 월 예산 도달' : '';
  state.privacy = priv;
  // 웹에서 누가 다른 화면을 보고 있으면 그 화면, 아니면 녹화 기본 화면
  const side = state.viewSide && now() < (state.viewUntil || 0) ? state.viewSide : s.liveRecSide;
  if (on && state.recSideSent !== side) switchSide(side === 'rear').catch(() => {});
  if (!on) { state.recSideSent = null; state.recSince = null; } else state.recSince = state.recSince || now();
  mediamtx.setRecording(on, s).catch(() => {});
  frames.setActive(on && s.frameGrab);   // 1초 사진: 서버 녹화와 같은 조건(폰이 대시캠에 붙어 라이브가 올 때)
  // 폰 앱 홈의 '서버 녹화' 카드: 중계한 라이브가 실제로 녹화·캡처되는지
  if (state.agent) { const a = vision.lastWriteAge(), f = on && s.frameGrab ? frames.lastAgo() : null; agentSend({ t: 'srvrec', on, rear: side === 'rear', rec: Number.isFinite(a) ? Math.round(a) : -1, shot: f == null ? -1 : f, why: state.recWhy }); }
  // 녹화 끊김: 녹화 중인데 3분 넘게 새 조각이 안 써지면(폰 LTE 끊김·대시캠 라이브 꺼짐 등) 알림
  if (on && s.recGapAlert && now() - state.recSince > 240) {
    const age = vision.lastWriteAge();
    if (age > 180 && !state.recGapSent) { state.recGapSent = true; alerts.raise({ type: 'recgap-srv', level: 'warn', title: '서버 녹화가 끊겼습니다', detail: `${Number.isFinite(age) ? Math.round(age / 60) + '분째' : '아직'} 새 녹화가 없습니다. 폰 LTE·대시캠 라이브를 확인하세요.`, key: 'recgap-srv', dedupe: 1800 }); }
    if (age < 120 && state.recGapSent) { state.recGapSent = false; log('서버 녹화 다시 이어짐'); }
  }
}
/** 대시캠이 내보낼 화면을 바꾸고, 이미 열린 스트림은 끊어 새 화면으로 다시 붙게 한다(붙어 있는 동안은 예전 화면이 계속 올 수 있음) */
let switching = Promise.resolve();
function switchSide(rear) {
  const side = rear ? 'rear' : 'front';
  state.recSideSent = side;
  return (switching = switching.catch(() => {}).then(async () => {
    const changed = !!state.liveRear !== rear;
    const r = await sendCmd('', {}, 'live', 20000, { rear });
    if (!r.ok) { if (state.recSideSent === side) state.recSideSent = null; log('라이브 화면 바꾸기 실패', r.error || ''); return r; }
    state.liveRear = rear;
    if (changed) { tunnel.closeAll(); log('라이브 화면', rear ? '후방' : '전방'); }
    return { ok: true, changed };
  }));
}
async function liveView(rear, keep) {
  const side = rear ? 'rear' : 'front';
  if (keep) { if (state.viewSide === side) state.viewUntil = now() + 45; return { ok: true }; }
  state.viewSide = side; state.viewUntil = now() + 45;
  if (!state.agent) return { ok: false, error: '폰이 서버에 연결돼 있지 않습니다' };
  if (!!state.liveRear === rear && state.recSideSent === side) return { ok: true, changed: false };
  return switchSide(rear);
}
/** 라이브가 안 나올 때 이유를 말해 주기 위한 상태 */
async function liveInfo() {
  const m = await mediamtx.pathInfo('cam');
  const tele = now() - (state.teleAt || 0);
  const cam = state.camOnline === true || (tele < 90 && (state.teleAt || 0) > (state.camOffAt || 0));
  const why = !state.agent ? '폰이 서버에 연결돼 있지 않습니다' : !cam ? '폰이 대시캠 Wi-Fi에 붙어 있지 않습니다' : !m.ok ? m.error
    : !m.ready ? '대시캠이 라이브 영상을 보내지 않고 있습니다. 대시캠 전원이 켜져 있는지, 다른 앱(70mai)이 라이브를 열고 있지 않은지 확인하세요' : '';
  return { ready: !!m.ready, bytes: m.bytes || 0, readers: m.readers || 0, phone: !!state.agent, cam, rear: !!state.liveRear, recording: mediamtx.recording(), why };
}
vision.setSideHint(() => (state.liveRear ? 'rear' : 'front'));

function sendConfig() {
  const s = cfg();
  const f = s.phone.features;
  const zones = f.quietFences ? db.prepare('SELECT lat, lon, radius_m FROM geofences').all().map((g) => `${g.lat},${g.lon},${g.radius_m}`).join(';') : '';
  // 6 장소별 프로필: 지오펜스마다 {lat, lon, r, name, profile}
  const profiles = db.prepare('SELECT name, lat, lon, radius_m, profile FROM geofences WHERE profile IS NOT NULL').all()
    .map((g) => { let pr = null; try { pr = JSON.parse(g.profile); } catch {} return pr && { name: g.name, lat: g.lat, lon: g.lon, r: g.radius_m, profile: pr }; }).filter(Boolean);
  const homes = db.prepare('SELECT name, lat, lon, radius_m FROM geofences').all().filter((g) => /집|home/i.test(g.name)).map((g) => `${g.lat},${g.lon},${g.radius_m}`).join(';');
  // 서버 상시 녹화 중이면 폰은 녹화 파일을 올리지 않는다(원본이 필요하면 웹의 '폰에서 가져오기'로 그때만)
  // A810 라이브는 한 화면만 → 녹화하지 않는 반대쪽(보통 후방)은 폰이 대시캠 원본을 720p 경량본으로 줄여 최신부터 올림
  const other = s.liveRecOtherLite, rearOther = s.liveRecSide !== 'rear';
  const recMode = s.liveRec ? { uploadPolicy: 'none', syncLatest: other, syncOriginal: false, syncRear: other && rearOther, syncFront: other && !rearOther, serverRec: true } : { serverRec: false, syncFront: true };
  agentSend({ t: 'config', ...s.phone, ...recMode, lanKey: s.phone.lanShare ? s.extKey : '', // 차 안 내부망 공유 키(관리 → 외부 앱 연동)
    // 5차 3 서버 장애 감시: 서버가 닿지 않으면 폰이 직접 알릴 곳(관리 → 알림의 ntfy와 같거나 따로)
    watchNtfy: s.watchNtfyUrl || s.ntfyUrl || '', watchNtfyToken: s.watchNtfyUrl ? s.watchNtfyToken : s.ntfyToken, watchAfterMin: s.watchAfterMin,
    features: { ...f, quietZones: zones, profiles: JSON.stringify(profiles), homeZones: homes }, livePath: s.livePath, livePath2: s.livePath2, publicUrl: s.publicUrl });
}

// ---------- 원격 명령 ----------
const pending = new Map();   // id -> {done, timer}
function sendCmd(cgi, params, op = null, timeoutMs = 20000, extra = {}) {
  return new Promise((resolve) => {
    if (!state.agent) return resolve({ ok: false, error: '폰 오프라인' });
    if (pending.size >= 200) return resolve({ ok: false, error: '대기 중인 명령이 너무 많습니다' });
    const id = crypto.randomUUID();
    const timer = setTimeout(() => { pending.delete(id); resolve({ ok: false, error: '시간 초과' }); }, timeoutMs);
    pending.set(id, { timer, done: (r) => { clearTimeout(timer); pending.delete(id); resolve(r); } });
    if (!agentSend({ t: 'cmd', id, cgi: cgi || '', params: params || {}, ...(op ? { op } : {}), ...extra })) pending.get(id).done({ ok: false, error: '폰 오프라인' });
  });
}
/** 폰 연결이 끊기거나 바뀌면 기다리던 명령은 바로 실패로 끝낸다(시간 초과까지 기다리지 않게) */
function failPending(why) { for (const p of [...pending.values()]) p.done({ ok: false, error: why }); }

// ---------- 에이전트 메시지 ----------
let lastSd = null;
const str = (v, n) => (v == null ? '' : String(v)).slice(0, n);
function onAgent(o, replay = false) {
  if (!o || typeof o !== 'object' || Array.isArray(o) || typeof o.t !== 'string') return;
  state.lastSeen = Date.now();
  switch (o.t) {
    case 'batch': {  // 오프라인 동안 쌓인 메시지(중첩 batch는 무시), 한 트랜잭션으로 빠르게 저장
      if (replay || !Array.isArray(o.items)) return;
      const items = o.items.slice(0, 50000);
      db.tx(() => { for (const it of items) { try { onAgent(it, true); } catch (e) { log('버퍼 항목 오류', it?.t, e.message); } } });
      return;
    }
    case 'hello': state.hello = { ...o, at: now() }; break;
    case 'camVerify': {   // 5차 1 대시캠 명령 검증표(폰이 set 뒤 다시 읽어 판정)
      if (!Array.isArray(o.items)) return;
      const V = ['VERIFIED', 'UNCONFIRMED', 'MISMATCH', 'REJECTED'];
      const items = o.items.slice(0, 200).filter((x) => x && typeof x.cgi === 'string' && /^[A-Za-z]{1,40}\.cgi$/.test(x.cgi) && /^[A-Za-z_]{1,40}$/.test(String(x.key)) && V.includes(x.verdict))
        .map((x) => ({ cgi: x.cgi, key: String(x.key), value: str(x.value, 16), verdict: x.verdict, ok: +x.ok || 0, fail: +x.fail || 0, unk: +x.unk || 0, streak: +x.streak || 0, ts: +x.ts || 0, blocked: !!x.blocked }));
      const prev = db.kv.get('camVerify')?.items || [];
      const newly = items.filter((x) => x.blocked && !prev.some((y) => y.cgi === x.cgi && y.key === x.key && y.blocked));
      db.kv.set('camVerify', { ts: now(), items });
      broadcast({ t: 'camVerify' });
      if (!replay) for (const x of newly) log('대시캠 명령 자동 중지', x.cgi, x.key);
      return;
    }
    case 'tokenAck': {   // 폰이 새 토큰을 저장함 → 이전 토큰 즉시 폐기, 새 토큰으로 다시 붙으라고 끊는다
      if (replay || o.token !== settings.agentToken()) return;
      settings.dropPrevAgentToken();
      log('폰 토큰 교체 완료 — 이전 토큰 폐기');
      alerts.raise({ type: 'phone', level: 'info', title: '폰 토큰 교체 완료', silent: true });
      if (state.agent?.tokenKind === 'prev') try { state.agent.close(4002, 'token switched'); } catch {}
      return;
    }
    case 'gps': {
      const p = tracker.ingest(o, replay);
      if (!p || replay) return;
      if (p.fix && (p.src === 'cam' || p.ts - (state.gps.cam?.fix ? state.gps.cam.ts : 0) >= 10)) { try { drive.step(p); } catch (e) { log('주행 안내 오류', e.message); } }
      // 뷰어에는 검증된 값으로(문자열 좌표 등이 지도 코드를 깨지 않게)
      o = { ...o, ts: p.ts, src: p.src, fix: !!p.fix, lat: p.lat, lon: p.lon, kmh: p.kmh, clip: p.clip };
      state.gps[p.src] = o;
      break;
    }
    case 'telemetry': {
      state.telemetry = o; state.teleAt = now();
      // 대시캠 상태가 오면 대시캠은 붙어 있는 것: 서버가 재시작돼 '대시캠 연결' 알림(변할 때만 옴)을 놓쳐도 녹화가 시작되게
      if (!replay && !mediamtx.recording() && cfg().liveRec) setImmediate(syncRec);
      if (o.data && typeof o.data === 'object') { try { telehist.record(num(o.ts) || now(), '', o.data); } catch (e) { log('텔레메트리 기록 오류', e.message); } try { more2?.selfCheck(o.data); } catch (e) { log('블랙박스 점검 오류', e.message); } }
      const sd = o.data?.getsdstate?.Result?.sdstate ?? null;
      if (sd !== null && lastSd !== null && sd !== lastSd) alerts.raise({ type: 'sd', level: 'warn', title: 'SD 카드 상태 변경', detail: `${lastSd} → ${sd}` });
      lastSd = sd ?? lastSd;
      break;
    }
    case 'ble': {      // 블루투스로 대시캠 Wi-Fi 켜기 상태(폰 BleWake)
      const s = (v, n) => String(v ?? '').slice(0, n);
      state.ble = { status: s(o.status, 120), addr: s(o.addr, 20), learned: !!o.learned, perm: o.perm !== false, ts: num(o.ts) || now(), at: now(),
        gatt: Array.isArray(o.gatt) ? o.gatt.slice(0, 80).map((x) => s(x, 160)) : [], notes: Array.isArray(o.notes) ? o.notes.slice(-20).map((x) => s(x, 200)) : [] };
      break;
    }
    case 'cam': {      // 대시캠 Wi-Fi 연결 상태(= 대시캠 전원)
      const was = state.camOnline; state.camOnline = !!o.online; if (!o.online) state.camOffAt = now();
      if (!replay) setImmediate(syncRec);
      if (was === state.camOnline || replay || (was === null && !o.online)) break;
      if (!o.online) {
        const car = tracker.markParked('cam-off');
        journal.parkStart(now(), 'cam-off');
        alerts.raise({ type: 'park', level: 'info', title: '대시캠 꺼짐 · 주차 위치 저장', lat: car?.lat, lon: car?.lon, silent: !cfg().alertCamPower });
      } else {
        tracker.markDriving();
        journal.parkEnd(now());
        alerts.raise({ type: 'drive', level: 'info', title: '대시캠 연결됨', silent: !cfg().alertCamPower });
      }
      break;
    }
    case 'status': {   // 폰 상태: 배터리·충전·데이터 사용량
      state.phone = { ...o, at: now() };
      try {   // 시뮬레이터 그래프용 이력(바뀐 값만 저장)
        const n = (v) => (Number.isFinite(+v) ? +v : null);
        telehist.record(num(o.ts) || now(), 'phone', { battery: n(o.battery), charging: o.charging ? 1 : 0, upMb: o.upBytesToday != null ? Math.round(+o.upBytesToday / 1e5) / 10 : null, tunMb: o.tunnelBytesToday != null ? Math.round(+o.tunnelBytesToday / 1e5) / 10 : null, upQueue: n(o.upQueue), buffered: n(o.buffered) });
      } catch (e) { log('폰 상태 이력 오류', e.message); }
      extras.noteData(o.upBytesToday);
      if (num(o.monthBytes) !== null) {   // 5차 2 월 데이터 사용량(폰 집계) — 날짜별 누적 최대값
        const m = { month: kstDay(now()).slice(0, 7), bytes: +o.monthBytes, up: +o.monthUp || 0, tun: +o.monthTun || 0, os: +o.monthOs || 0,
          budgetMb: +o.monthBudgetMb || 0, stage: ['normal', 'events', 'lite'].includes(o.dataStage) ? o.dataStage : 'normal', ts: now() };
        db.kv.set('dataMonth', m);
        const d = db.kv.get('dataMonthDays') || {}, day = kstDay(now());
        d[day] = Math.max(d[day] || 0, m.bytes);
        const ks = Object.keys(d).sort(); for (const k of ks.slice(0, Math.max(0, ks.length - 400))) delete d[k];
        db.kv.set('dataMonthDays', d);
      }
      if (num(o.battery) !== null) {   // 단계(기준·10%·5%)마다 한 번만. 기준보다 5% 넘게 다시 차면 처음부터(예전엔 1% 줄 때마다 울렸음)
        const b = +o.battery, top = cfg().batteryAlertPct, step = b > top ? 0 : b <= 5 ? 3 : b <= 10 ? 2 : 1, was = db.kv.get('battStep') || 0;
        if (b > top + 5 && was) db.kv.set('battStep', 0);
        else if (step > was && !o.charging) { db.kv.set('battStep', step); alerts.raise({ type: 'battery', level: step === 3 ? 'critical' : 'warn', title: `폰 배터리 ${b}%`, detail: '충전기 연결을 확인하세요', dedupe: 60 }); }
      }
      if (o.capReached) alerts.raise({ type: 'data', level: 'info', title: '오늘 LTE 업로드 한도 도달', detail: '이벤트 클립만 계속 올립니다', dedupe: 43200 });
      break;
    }
    case 'inventory': {   // 폰 보유 클립 전체 목록(연결 시마다) → '폰에만 있음' 표시와 폰 공간 정리 반영
      if (!Array.isArray(o.clips)) return;
      const n = media.syncInventory(o.clips.slice(0, 20000));
      if (n) broadcast({ t: 'clips' });
      return;
    }
    case 'clip': {
      if (typeof o.name !== 'string') return;
      if (o.status === 'phone_deleted') { media.setPhone(o.name, 0); break; }
      const c = media.register(o.name, { size: Math.max(0, Math.floor(num(o.size) || 0)), onPhone: o.status === 'phone' ? 1 : 0 });
      if (!c || replay) break;
      if (o.status === 'phone' && c.kind !== 'NO' && c.cam === 'F') {
        const car = db.kv.get('car');
        tracker.countEvent();
        alerts.raise({
          type: c.kind === 'EV' ? 'impact' : 'parking', level: c.kind === 'EV' ? 'critical' : 'warn',
          title: c.kind === 'EV' ? '충격 이벤트 녹화' : '주차 중 이벤트 녹화',
          detail: new Date((c.ts + 9 * 3600) * 1000).toISOString().slice(11, 19) + ' (KST)',
          lat: car?.lat, lon: car?.lon, clip: c.front, key: `clip:${c.counter}`, dedupe: 86400,
        });
        // 서버 상시 녹화 중엔 폰이 파일을 안 올리므로: 충격(·주차) 원본(4K, 전방+후방)은 바로 받아 오고, 앞뒤 서버 녹화는 보관
        const sc = cfg();
        if (sc.liveRec && (sc.liveRecFetch === 'events' || (sc.liveRecFetch === 'impact' && c.kind === 'EV'))) {
          const names = [c.front, c.front.replace(/F\.MP4$/, 'R.MP4')];
          sendCmd('', {}, 'upload', 15000, { names }).then((r) => log('이벤트 원본 자동 요청', c.front, r.ok ? '성공' : r.error || '실패'));
          if (sc.vision) for (const n of names) vision.queueClip(n, c.kind === 'EV' ? '충격' : '주차');   // 올라오면 4K 원본으로 번호판 다시 읽기
        }
        if (sc.liveRec && sc.liveRecKeepImpactS > 0) vision.setKeep(c.ts - sc.liveRecKeepImpactS, c.ts + sc.liveRecKeepImpactS, true);
        if (c.kind === 'EV') { const pk = evidence.makePackage({ kind: 'impact', ts: c.ts, title: '충격 ' + new Date((c.ts + 9 * 3600) * 1000).toISOString().slice(5, 16).replace('T', ' '), source: '충격 감지' }); broadcast({ t: 'package', pkg: pk }); }
      }
      break;
    }
    case 'logs': {     // 폰 로그(관리 UI 실시간 표시)
      if (!Array.isArray(o.lines)) return;
      const lines = o.lines.slice(-500).map((l) => str(l, 2000));
      state.phoneLogs.push(...lines);
      if (state.phoneLogs.length > 1000) state.phoneLogs.splice(0, state.phoneLogs.length - 1000);
      broadcast({ t: 'phonelogs', lines });
      return;
    }
    case 'diag': {     // 폰 진단 결과 → 보관, 영상 있는 경로를 찾았으면 라이브 기본 경로에 자동 적용
      const items = (Array.isArray(o.items) ? o.items : []).slice(0, 60).filter((x) => x && typeof x === 'object')
        .map((x) => ({ ok: x.ok === true ? true : x.ok === false ? false : null, title: str(x.title, 200), detail: str(x.detail, 4000) }));
      const d = { ts: num(o.ts) || now(), source: str(o.source, 40), paired: !!o.paired, livePath: typeof o.livePath === 'string' ? o.livePath.slice(0, 200) : null, items };
      db.kv.set('phoneDiag', d);
      d.livePath2 = typeof o.livePath2 === 'string' ? o.livePath2.slice(0, 200) : null;
      const upd = {};
      if (d.livePath && d.livePath !== cfg().livePath) upd.livePath = d.livePath;
      if (d.livePath2 && d.livePath2 !== cfg().livePath2) upd.livePath2 = d.livePath2;
      if (Object.keys(upd).length && cfg().liveAutoFromPhone) {
        try { settings.update(upd); alerts.raise({ type: 'live', level: 'info', title: '라이브 경로 자동 적용', detail: Object.values(upd).join(' · '), silent: true }); } catch {}
      }
      broadcast({ t: 'phonediag', diag: d });
      return;
    }
    case 'crash': {    // 폰 앱 오류 보고
      const c = { ts: num(o.ts) || now(), text: str(o.text, 8000) };
      const list = [c, ...(db.kv.get('phoneCrashes') || [])].slice(0, 20);
      db.kv.set('phoneCrashes', list);
      alerts.raise({ type: 'crash', level: 'warn', title: '폰 앱 오류 보고', detail: c.text.split('\n').slice(0, 2).join(' · ').slice(0, 200), dedupe: 600 });
      return;
    }
    case 'cmdres': { const f = typeof o.id === 'string' && pending.get(o.id); if (f) f.done(o); return; }
    case 'snap': {     // 스냅샷·사람 감지 장면(JPEG base64) → data/snaps에 저장
      if (replay) return;
      const s = snaps.save(o);
      if (!s) return;
      const car0 = db.kv.get('car');
      if (s.source === '주차 위치') { journal.setSpotPhoto(s.file, s.ts); broadcast({ t: 'snap', snap: s }); return; }
      if (s.source === '주차 충격') alerts.raise({ type: 'parkimpact', level: 'critical', title: '주차 중 충격 · 순간 사진', detail: s.note + (s.persons ? ` · 사람 ${s.persons}` : '') + (s.vehicles ? ` · 차량 ${s.vehicles}` : ''), lat: car0?.lat, lon: car0?.lon, key: 'parkimpact:' + s.file, dedupe: 60 });
      else if (s.loiter) alerts.raise({ type: 'person', level: 'critical', title: `배회 감지 · ${s.loiter}초째 같은 자리`, detail: `${s.source} · ${s.note}`, lat: car0?.lat, lon: car0?.lon, key: 'loiter', dedupe: 300 });
      else if (s.source === '모션' && !s.persons && !s.vehicles) alerts.raise({ type: 'motion', level: 'info', title: `모션 감지 · 화면 ${s.motion}% 변화`, detail: s.note, lat: car0?.lat, lon: car0?.lon, key: 'motion', dedupe: 120, silent: true });
      if ((s.persons > 0 || s.vehicles > 0) && s.source !== '주차 충격' && !s.loiter) {
        const car = db.kv.get('car');
        const what = [s.persons ? `사람 ${s.persons}명` : '', s.vehicles ? `차량·이륜차 ${s.vehicles}대` : ''].filter(Boolean).join(' · ');
        alerts.raise({ type: s.persons ? 'person' : 'vehicle', level: s.repeat || s.source === '주차 감시' ? 'critical' : 'warn',
          title: (s.repeat ? '반복 접근 · ' : '') + what + ' 감지',
          detail: `${s.source} · ${s.note} · 확신도 ${s.score}%`, lat: car?.lat, lon: car?.lon, clip: s.clip || undefined,
          key: `person:${s.clip || s.file}`, dedupe: 120, silent: !cfg().phone.features.personAlert });
      }
      broadcast({ t: 'snap', snap: s });
      return;
    }
    case 'feature': {  // 폰 기능 동작 기록(시계 맞춤·ADAS 전환·조용한 모드·TPMS 경보 등)
      const lv = ['info', 'warn', 'critical'].includes(o.level) ? o.level : 'info';
      alerts.raise({ type: 'feat-' + str(o.kind, 20), level: lv, title: str(o.title, 120), detail: str(o.detail, 600) || null,
        silent: o.silent !== false, dedupe: lv === 'info' ? 5 : 1800 });
      return;
    }
    case 'motion': {   // 확인된 모션(사람·차량 또는 2연속) → 앞뒤 영상 묶음
      if (replay) return;
      const ts = num(o.ts) || now();
      const pk = evidence.makePackage({ kind: 'motion', ts, title: '모션 ' + new Date((ts + 9 * 3600) * 1000).toISOString().slice(5, 16).replace('T', ' '), source: '모션 감지', before: 60, after: 60 });
      broadcast({ t: 'package', pkg: pk });
      return;
    }
    case 'sos': { if (!replay) extras.sos(o).catch((e) => log('SOS 처리 오류', e.message)); return; }
    case 'boxes': {    // 5 가림본: 폰이 클립에서 찾은 사람 상자
      if (replay || typeof o.name !== 'string' || !parseClip(o.name)) return;
      extras.renderBlur(o.name, o.boxes);
      return;
    }
    case 'recindex': { if (!replay) evidence.ingestRecIndex(o); return; }   // 대시캠 주행 녹화 시작 시각 목록 → 녹화 공백
    case 'camcfg': {   // 대시캠 설정 읽은 값 → 이력·변경 감지
      const e = evidence.ingestCamCfg(o);
      if (e) broadcast({ t: 'camcfg', ts: e.ts, diff: e.diff.length });
      return;
    }
    case 'preserve': {   // '지금 보존' → 증거 패키지
      const ts = num(o.ts) || now();
      const pk = evidence.makePackage({ kind: 'manual', ts, title: '지금 보존 ' + new Date((ts + 9 * 3600) * 1000).toISOString().slice(5, 16).replace('T', ' '), source: str(o.source, 20), before: 120, after: 60 });
      const car = db.kv.get('car');
      alerts.raise({ type: 'preserve', level: 'warn', title: '지금 보존 요청', detail: `${str(o.source, 20)} · 앞뒤 영상을 받는 중`, lat: car?.lat, lon: car?.lon, dedupe: 30 });
      broadcast({ t: 'package', pkg: pk });
      return;
    }
    case 'featstate': {  // 기능 현재 상태(바뀔 때만 옴)
      const { t, ...rest } = o;
      if (!replay) { if (o.parked && !state.feat?.parked) journal.parkStart(now(), 'phone'); else if (!o.parked && state.feat?.parked) journal.parkEnd(now()); }
      state.feat = { ...rest, at: now() };
      try { telehist.record(now(), 'phone', rest); } catch {}
      broadcast({ t: 'featstate', feat: state.feat });
      return;
    }
    default: return;
  }
  broadcast(o);
}

function agentGone() {
  clearTimeout(state.offlineTimer);
  if (!state.camOnline) return;  // 대시캠도 꺼져 있으면(주차 후 하차) 정상 상황
  state.offlineTimer = setTimeout(() => {
    if (state.agent) return;
    state.offlineAlerted = true;
    const car = db.kv.get('car');
    alerts.raise({ type: 'phone', level: 'warn', title: '폰 연결 끊김', detail: '대시캠은 켜져 있었는데 폰이 응답하지 않습니다', lat: car?.lat, lon: car?.lon, dedupe: 1800 });
  }, cfg().phoneOfflineAlertS * 1000);
}

// ---------- HTTP 도우미 ----------
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const json = (res, code, o) => {
  if (res.headersSent) { res.end(); return; }
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(o));
};
const body = (req, max = 64 << 10) => new Promise((ok, no) => {
  const len = +req.headers['content-length'];
  if (len > max) { req.resume(); return no(new HttpError(413, '요청 본문이 너무 큽니다')); }
  const c = []; let n = 0, over = false;
  req.on('data', (d) => { if (over) return; n += d.length; if (n > max) { over = true; c.length = 0; } else c.push(d); });
  req.on('end', () => (over ? no(new HttpError(413, '요청 본문이 너무 큽니다')) : ok(Buffer.concat(c))));
  req.on('error', no);
});
/** JSON 본문(객체만). 형식이 틀리면 400 */
async function readJson(req, max) {
  const t = (await body(req, max)).toString();
  if (!t.trim()) return {};
  let o; try { o = JSON.parse(t); } catch { throw new HttpError(400, 'JSON 형식 오류'); }
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new HttpError(400, 'JSON 객체가 아닙니다');
  return o;
}
const decode = (v) => { try { return decodeURIComponent(v); } catch { throw new HttpError(400, '잘못된 주소'); } };
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const dayParam = (v) => { if (v == null || v === '') return null; if (!DAY_RE.test(v)) throw new HttpError(400, '날짜 형식(YYYY-MM-DD)'); return v; };

const STATIC = { '/': 'index.html', '/index.html': 'index.html', '/login': 'login.html', '/setup': 'setup.html', '/app': 'app.html', '/teslacam': 'teslacam.html', '/scan': 'scan.html', '/drive3d': 'drive3d.html', '/map3d.js': 'map3d.js', '/manifest.webmanifest': 'manifest.webmanifest', '/icon.svg': 'icon.svg', '/sw.js': 'sw.js' };
// 외부 CDN 없이 서버가 직접 제공(차량 브라우저·사내망에서도 동작)
const VENDOR = {
  'leaflet.js': require.resolve('leaflet/dist/leaflet.js'),
  'leaflet.css': require.resolve('leaflet/dist/leaflet.css'),
  'hls.min.js': require.resolve('hls.js/dist/hls.min.js'),
};
const LEAFLET_IMG = path.join(path.dirname(require.resolve('leaflet/dist/leaflet.js')), 'images');
const MIME = { '.apk': 'application/vnd.android.package-archive', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.html': 'text/html; charset=utf-8', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.mp4': 'video/mp4' };

// ---------- 보안 헤더 ----------
// HTML의 인라인 <script>는 해시로만 허용(외부 스크립트·주입된 스크립트 차단). 인라인 style은 UI가 많이 써서 허용.
const garageMod = require('./src/garage');
const cspCache = new Map();   // file -> {mtime, csp}
function cspFor(file) {
  let st; try { st = fs.statSync(file); } catch { return null; }
  const c = cspCache.get(file);
  if (c && c.mtime === st.mtimeMs) return c.csp;
  const html = garageMod.rewriteHtml(fs.readFileSync(file, 'utf8'), env.BASE_PATH);   // 차 허브면 경로를 /car/<id>/ 아래로
  const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => `'sha256-${crypto.createHash('sha256').update(m[1]).digest('base64')}'`);
  const csp = [
    "default-src 'self'", `script-src 'self' ${hashes.join(' ')}`.trim(), "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:", "media-src 'self' blob:", "worker-src 'self' blob:",
    "connect-src 'self'", "font-src 'self' data:", "object-src 'none'", "base-uri 'none'", "form-action 'self'",
    "frame-ancestors 'none'", "manifest-src 'self'",
  ].join('; ');
  cspCache.set(file, { mtime: st.mtimeMs, csp });
  return csp;
}
function secHeaders(req, res) {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('referrer-policy', 'same-origin');
  res.setHeader('cross-origin-resource-policy', 'same-origin');
  res.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  if (auth.isHttps(req)) res.setHeader('strict-transport-security', 'max-age=15552000');
}
/**
 * CSRF 방어: 상태를 바꾸는 요청(POST/PUT/DELETE…)은 같은 사이트에서 온 것만 받는다.
 * 브라우저는 이런 요청에 Origin·Sec-Fetch-Site를 붙이므로 다른 사이트면 거절. (쿠키도 SameSite=Lax)
 * 헤더가 없는 요청(curl·스크립트)은 쿠키를 자동으로 싣지 않으므로 허용.
 */
function sameOrigin(req) {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  let h; try { h = new URL(origin).host; } catch { return false; }
  return [req.headers.host, req.headers['x-forwarded-host'], hostOf(cfg().publicUrl)].filter(Boolean).includes(h);
}

function serveFile(req, res, file, cache = 'no-cache') {
  fs.stat(file, (e, st) => {
    if (e || !st.isFile()) return json(res, 404, { error: 'not found' });
    const ext = path.extname(file).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').split(',')[0].trim());
    const h = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': cache, 'last-modified': st.mtime.toUTCString() };
    if (ext === '.html') { const csp = cspFor(file); if (csp) h['content-security-policy'] = csp; }
    if (ext === '.html' && env.BASE_PATH) {   // 5차 8 차 허브: 관문 아래 경로로 바꿔서
      const buf = Buffer.from(garageMod.rewriteHtml(fs.readFileSync(file, 'utf8'), env.BASE_PATH));
      res.writeHead(200, { ...h, 'content-length': buf.length });
      return res.end(req.method === 'HEAD' ? undefined : buf);
    }
    if (ext === '.apk') h['content-disposition'] = 'attachment; filename="dashpic.apk"';
    const send = (opts) => pipeline(fs.createReadStream(file, opts), res, () => {});
    if (m && (m[1] || m[2])) {
      const start = m[1] ? +m[1] : Math.max(0, st.size - +m[2]);
      const end = m[1] && m[2] ? Math.min(+m[2], st.size - 1) : st.size - 1;
      if (start > end || start >= st.size) { res.writeHead(416, { 'content-range': `bytes */${st.size}` }); return res.end(); }
      res.writeHead(206, { ...h, 'content-range': `bytes ${start}-${end}/${st.size}`, 'content-length': end - start + 1 });
      if (req.method === 'HEAD') return res.end();
      return send({ start, end });
    }
    res.writeHead(200, { ...h, 'content-length': st.size });
    if (req.method === 'HEAD') return res.end();
    send();
  });
}

// ---------- 클립 업로드(이어 올리기) ----------
//  GET  /api/upload/status?name=  → {size}  지금까지 받은 크기(.part) 또는 {size, done}
//  POST /api/upload?name=&offset=&total=  본문 = 이어 붙일 조각. offset이 서버 크기와 다르면 409 {size}
const MAX_CLIP = +env.MAX_CLIP_BYTES || 4e9;          // 클립 하나 최대
const MAX_CHUNK = +env.MAX_CHUNK_BYTES || 32 << 20;   // 조각 하나 최대(폰은 4MB씩)
const MIN_FREE = +env.MIN_FREE_BYTES || 300e6;        // 남은 공간이 이보다 적으면 받지 않음(507)
const uploading = new Set();
const statOr = (f) => { try { return fs.statSync(f); } catch { return null; } };
async function handleUpload(req, res, u, p) {
  if (!auth.agent(req)) { req.resume(); return json(res, 401, { error: 'unauthorized' }); }
  const name = u.searchParams.get('name') || '';
  const kind = u.searchParams.get('kind') || '';   // '' 원본 | lite 720p 경량본 | tl 타임랩스 | cut | photo 대시캠 원본 사진(지금 찍기)
  const file = kind === 'lite' ? media.liteOf(name) : kind === 'tl' ? extras.tlFile(name) : kind === 'cut' ? vision.cutPath(name) : kind === 'photo' ? snaps.origOf(name) : kind === '' ? media.fileOf(name) : null;
  if (!file) { req.resume(); return json(res, 400, { error: 'bad name' }); }
  if (kind === '' && db.prepare('SELECT tier FROM clips WHERE name = ?').get(name)?.tier) { req.resume(); return json(res, 200, { size: 0, done: true, tiered: true }); }   // 이미 옮겨 둔 원본
  if (kind === 'lite' && statOr(media.fileOf(name))) { req.resume(); return json(res, 200, { size: 0, done: true, original: true }); }   // 원본이 이미 있으면 경량본 불필요
  const part = file + '.part';
  const done = statOr(file);
  if (done) { req.resume(); return json(res, 200, { size: done.size, done: true }); }
  const have = statOr(part)?.size || 0;
  if (p === '/api/upload/status') return json(res, 200, { size: have, ...(uploading.has(kind + ':' + name) ? { busy: true } : {}) });
  if (req.method !== 'POST') return json(res, 405, { error: 'POST만 가능' });
  const off = Number(u.searchParams.get('offset') || 0), total = Number(u.searchParams.get('total') || 0);
  const len = req.headers['content-length'] != null ? Number(req.headers['content-length']) : null;
  // 거절할 때도 본문은 끝까지 받아 버린 뒤 응답(중간에 끊으면 폰은 응답 대신 연결 오류를 본다). 너무 크면 그냥 끊음.
  const reject = (code, o) => new Promise((ok) => {
    if (req.complete) { json(res, code, o); return ok(); }
    let n = 0;
    req.on('data', (d) => { n += d.length; if (n > 64 << 20) { req.destroy(); ok(); } });
    req.on('end', () => { json(res, code, o); ok(); });
    req.on('error', () => ok());
    req.resume();
  });
  if (!Number.isSafeInteger(off) || off < 0 || !Number.isSafeInteger(total) || total < 0) return reject(400, { error: 'offset/total 형식 오류', size: have });
  if (total > MAX_CLIP) return reject(413, { error: '클립이 너무 큽니다', size: have });
  if (len != null && (!Number.isSafeInteger(len) || len > MAX_CHUNK)) return reject(413, { error: '조각이 너무 큽니다', size: have });
  if (total && have > total) {   // 이전에 다른 크기로 올리던 조각 → 버리고 처음부터
    try { fs.rmSync(part, { force: true }); } catch {}
    return reject(409, { size: 0, error: '크기 불일치 — 처음부터' });
  }
  const ukey = kind + ':' + name;
  if (uploading.has(ukey)) return reject(409, { size: have, busy: true });
  if (off !== have) return reject(409, { size: have });
  if (total && len != null && off + len > total) return reject(400, { error: 'total보다 큰 조각', size: have });
  const free = media.freeBytes();
  if (free != null && free < MIN_FREE + (len ?? MAX_CHUNK)) { log('업로드 거절: 디스크 공간 부족', Math.round(free / 1e6), 'MB'); return reject(507, { error: '서버 저장 공간 부족', size: have }); }

  uploading.add(ukey);
  let n = 0;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const limit = Math.min(MAX_CHUNK, total ? total - off : MAX_CHUNK);
    let over = false;
    await pipeP(req, async function* (src) {
      for await (const c of src) {
        n += c.length;
        if (n > limit) {   // 상한을 넘으면 더 쓰지 않고 본문만 받아 버린 뒤 오류 응답(너무 길면 끊음)
          over = true;
          if (n > limit + (64 << 20)) throw new HttpError(413, '조각이 너무 큽니다');
          continue;
        }
        yield c;
      }
    }, fs.createWriteStream(part, { flags: 'a' }));
    if (over) throw n > MAX_CHUNK ? new HttpError(413, '조각이 너무 큽니다') : new HttpError(400, 'total보다 큰 조각');
  } catch (e) {
    // 실패한 조각은 통째로 되돌려 '받은 크기'가 항상 정확하게
    try { if (statOr(part)) fs.truncateSync(part, have); } catch {}
    if (e.code === 'ENOSPC') { log('업로드 실패: 디스크 가득', name); return json(res, 507, { error: '서버 저장 공간 부족', size: have }); }
    if (e instanceof HttpError) return json(res, e.status, { error: e.message, size: have });
    if (!res.destroyed) log('업로드 중단', name, e.code || e.message);
    return json(res, 400, { error: '업로드 중단', size: have });
  } finally { uploading.delete(ukey); }
  const size = have + n;
  if (total && size >= total) {
    fs.renameSync(part, file);
    if (kind === 'tl') { extras.addTimelapse(name, size); return json(res, 200, { size, done: true }); }
    if (kind === 'photo') { log('대시캠 원본 사진 받음', name, Math.round(size / 1e5) / 10 + 'MB'); broadcast({ t: 'snapOrig', orig: name, size }); vision.queuePhoto(name); return json(res, 200, { size, done: true }); }
    if (kind === 'cut') { vision.queueCut(name); log('번호판 다시 읽기용 원본 조각', name, size); return json(res, 200, { size, done: true }); }   // 4K 원본 ±1.5초
    if (kind === 'lite') {
      media.registerLite(name, size); media.makePoster(name);
      log('경량본 완료', name, size);
      broadcast({ t: 'clip', name, status: 'server', size, uploaded: true, lite: true });
      return json(res, 200, { size, done: true });
    }
    media.register(name, { size, onServer: 1 });
    for (const f of [media.liteOf(name)]) if (f) fs.rmSync(f, { force: true });   // 원본이 오면 경량본은 지움
    media.makePoster(name);
    log('업로드 완료', name, size);
    broadcast({ t: 'clip', name, status: 'server', size, uploaded: true });
    return json(res, 200, { size, done: true });
  }
  return json(res, 200, { size });
}

/** 대표 궤적: 카메라 측위점 + 카메라가 10초 이상 비는 구간의 폰 점. 최대 n점으로 솎는다. */
function track(from, to, n = 4000) {
  const rows = db.prepare('SELECT ts, src, lat, lon, kmh FROM gps WHERE fix = 1 AND ts >= ? AND ts < ? ORDER BY ts').all(from, to);
  const cam = rows.filter((r) => r.src === 'cam');
  const camTs = cam.map((r) => r.ts);
  const near = (ts) => { let lo = 0, hi = camTs.length - 1; while (lo <= hi) { const mid = (lo + hi) >> 1; if (Math.abs(camTs[mid] - ts) < 10) return true; if (camTs[mid] < ts) lo = mid + 1; else hi = mid - 1; } return false; };
  const pts = rows.filter((r) => r.src === 'cam' || !near(r.ts));
  const step = Math.max(1, Math.ceil(pts.length / n));
  return pts.filter((_, i) => i % step === 0 || i === pts.length - 1).map((r) => [r.ts, +r.lat.toFixed(6), +r.lon.toFixed(6), r.kmh == null ? null : +r.kmh.toFixed(1), r.src === 'cam' ? 0 : 1]);
}

function clipGroups(where, args) {
  const rows = db.prepare(`SELECT * FROM clips WHERE ${where} ORDER BY ts DESC, cam LIMIT 800`).all(...args);
  const hasGps = db.prepare('SELECT 1 FROM gps WHERE clip = ? LIMIT 1');
  const g = new Map();
  for (const r of rows) {
    const k = r.counter;
    if (!g.has(k)) g.set(k, { counter: k, kind: r.kind, ts: r.ts, day: r.day, front: null, rear: null, gps: false });
    const it = g.get(k);
    it[r.cam === 'F' ? 'front' : 'rear'] = { name: r.name, size: r.size, server: !!r.on_server || !!r.lite, lite: !!r.lite && !r.on_server, phone: !!r.on_phone, poster: !!r.poster };
    if (r.cam === 'F') it.gps = !!hasGps.get(r.name);
  }
  return [...g.values()];
}

// 증거 패키지를 만들면 구간의 서버 녹화는 '보관', 1초 사진은 따로 복사(보존 기간·비상 정리에도 남게)
evidence.onCreate((pk) => {
  const a = pk.from - 10, b = pk.to + 10;
  const k = vision.setKeep(a, b, true);
  const n = frames.keepRange(pk.id, a, b);
  if (k || n) log('증거 보존', pk.id, `서버 녹화 ${k}조각 · 1초 사진 ${n}장`);
  // 사진이 아직 들어오는 중(충격 직후)이면 끝 시각이 지난 뒤 한 번 더
  if (b > now()) setTimeout(() => { try { vision.setKeep(a, b, true); frames.keepRange(pk.id, a, b); } catch {} }, (b - now() + 15) * 1000).unref?.();
});
evidence.onRemove((id) => frames.dropKept(id));

/** 증거 패키지 내용: 구간의 클립(충격·주행 전·후방)·궤적·감지 장면·알림·서버 녹화·1초 사진·번호판·주차 장면. 공유용이면 알림·공유 정보는 뺀다 */
function pkgDetail(pk, forShare) {
  let clips = clipGroups('ts >= ? AND ts <= ?', [pk.from - 60, pk.to]).filter((c) => (c.front?.server || c.rear?.server) || !forShare);
  if (forShare && pk.share?.blur) clips = clips.map((c) => ({ ...c, front: c.front && { ...c.front, blurReady: fs.existsSync(media.blurOf(c.front.name)) }, rear: c.rear && { ...c.rear, blurReady: fs.existsSync(media.blurOf(c.rear.name)) } }));
  const { share, ...pub } = pk;
  return {
    pkg: forShare ? { id: pub.id, kind: pub.kind, title: pub.title, center: pub.center, from: pub.from, to: pub.to, expires: share?.expires, blur: !!share?.blur } : pk,
    clips, track: track(pk.from - 30, pk.to + 30), snaps: snaps.between(pk.from - 30, pk.to + 120),
    // 서버 녹화·1초 사진은 가림본이 없으므로 '가림 공유'에선 빼고, 번호판(다른 사람 정보)도 가림 공유에선 뺀다
    recs: forShare && pk.share?.blur ? [] : vision.list(pk.from - 10, pk.to + 10).map((r) => ({ ...r, url: forShare ? `/share/${pk.share.token}/rec/${encodeURIComponent(r.url.slice(5))}` : r.url })),
    frames: forShare && pk.share?.blur ? [] : (frames.keptList(pk.id).length ? frames.keptList(pk.id) : frames.list(pk.from - 10, pk.to + 10)),
    plates: forShare && pk.share?.blur ? [] : vision.plateList({ from: pk.from - 10, to: pk.to + 10, limit: 200 }).map((x) => ({ ts: x.ts, plate: x.plate, conf: x.conf, side: x.side, id: forShare ? undefined : x.id })),
    scenes: scene.events(pk.from - 10, pk.to + 10).map((e) => ({ start: e.start, end: e.end, objects: e.objects, caption: e.caption, risk: e.risk })),
    drive: scene.driveLog(pk.from - 600, pk.to + 600).map((x) => ({ ts: x.ts, caption: x.caption, weather: x.weather, road: x.road, traffic: x.traffic })),
    hazards: vision.hazards(pk.from - 30, pk.to + 30, track(pk.from - 60, pk.to + 60).map((t) => [t[0], t[1], t[2], t[3]])),
    alerts: forShare ? [] : db.prepare("SELECT * FROM alerts WHERE ts >= ? AND ts <= ? AND type NOT IN ('drive','park','phone','battery','data') ORDER BY ts").all(pk.from - 30, pk.to + 600),
  };
}

/** 가족 계정 권한: null = 허용, 'family' = 위치 전용 화면, 그 밖 = 403 */
function familyDeny(role, method, p) {
  if (role === 'location') {
    if (p === '/' || p === '/index.html' || p === '/family') return 'family';
    if (method === 'GET' && (p === '/api/car' || p === '/api/parks')) return null;
    if (method === 'GET' && p.startsWith('/snaps/') && db.kv.get('parkSpot')?.photo === decodeURIComponent(path.basename(p))) return null;
    if (method === 'GET' && p.startsWith('/frames/') && db.kv.get('parkSpot')?.photo === 'frame:' + path.basename(p, '.jpg')) return null;   // 주차 사진이 1초 사진일 때
    return 'deny';
  }
  if (p === '/api/tesla' || p.startsWith('/api/tesla/') || p.startsWith('/api/insight/')) return 'deny';   // 차 위치·계정 정보 — 관리자만
  if (p.startsWith('/api/push/') || p === '/sw.js') return null;   // 내 브라우저 알림 구독은 누구나
  if (role === 'video') {
    if (p.startsWith('/webrtc/')) return null;   // 라이브 보기(WebRTC 신호)는 POST라도 허용
    if (p.startsWith('/api/admin') || p === '/api/cmd' || p === '/api/feature' || p === '/api/camcfg') return 'deny';
    if (method !== 'GET' && method !== 'HEAD') return 'deny';
    return null;
  }
  return 'deny';
}
/** 가족 계정이 본 영상·사진 기록(같은 경로는 1분에 한 번) */
const accessSeen = new Map();
function accessLog(user, p) {
  const k = user + p, t = now();
  if (accessSeen.has(k) && t - accessSeen.get(k) < 60) return;
  accessSeen.set(k, t); if (accessSeen.size > 2000) accessSeen.clear();
  db.kv.set('accessLog', [{ ts: t, user, path: p.slice(0, 160) }, ...(db.kv.get('accessLog') || [])].slice(0, 500));
}

// ---------- 라우터 ----------
const { NEXT } = require('./src/routes/next');
let insight = null;
const roadFill = require('./src/roadfill').create({ world, log });
const drive3d = require('./src/path3d').create({ db, track, tesla, scan: () => scan, frames, now, fill: roadFill.fill });
const arrive = require('./src/arrive').create({ db, track, now, log, name: (a, b) => journal.placeAt(a, b) });
const goer = require('./src/go').create({ db, now, alerts, arrive, routes: (d) => more2.routes(d) });
const routeCtx = () => ({ arrive, goer, insight: (insight ||= require('./src/insight').create({ db, tesla, more2, journal, cfg, now, haversine: require('./src/util').haversine, kstDay, dayRange: require('./src/util').dayRange })), scan, tesla, drive, liveView, liveInfo, ent, syncRec, more, more2, highlight, guard, scene, frames, vision, telehist, track, tier, garage, PKG, accessLog, alerts, auth, body, cfg, clipGroups, control, dayParam, db, decode, env, evidence, extras, fs, handoffToken, hostOf, http, journal, json, kstDay, log, logs, media, mediamtx, now, num, ops, parseClip, path, pending, pipeline, pkgDetail, readJson, sendCmd, sendConfig, serveFile, settings, snaps, snapshot, sse, state, tunnel, uploading, wpush });
let routes = [];
const STATE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const server = http.createServer(async (req, res) => {
  let p = '?';
  try {
    secHeaders(req, res);
    let u; try { u = new URL(req.url, 'http://x'); } catch { throw new HttpError(400, '잘못된 주소'); }
    p = u.pathname;
    if (p === '/healthz') { const h = health(); return json(res, h.ok ? 200 : 503, h); }   // DB가 안 되면 503(도커 헬스체크가 재시작)

    // 지도 타일(API 키 없음, OSM을 서버가 중계·캐시) — 공유 링크 화면도 쓰므로 로그인 없이
    if (p.startsWith('/tiles/') && req.method === 'GET') return await tiles.handle(req, res, p);
    if (p.startsWith('/fimg/') && req.method === 'GET') { const f = frames.verifySigned(p); return f ? serveFile(req, res, f, 'private, max-age=3600') : json(res, 404, {}); }
    // 테슬라가 도메인 주인을 확인할 때 읽는 공개 키(공개 정보)
    if (p === tesla.PUBKEY_PATH && req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/x-pem-file', 'cache-control': 'public, max-age=300' }); return res.end(tesla.publicKey()); }
    // 외부 앱 연동: 내부망 + 공유 키 (로그인 없이 — 다른 앱·NVR 이 그대로 씀)
    if (p === '/ext' || p.startsWith('/ext/')) { if (await extApi.handle(req, res, p, u, { json, http, pipeline })) return; }
    // mediamtx 의 RTSP 인증 질문 — 서버 안의 컨테이너에서만
    if (p === '/internal/mtx-auth' && req.method === 'POST') {
      if (!extApi.internalIp(req.socket.remoteAddress)) return json(res, 403, {});
      const o = await body(req, 8192).then((b) => JSON.parse(b)).catch(() => ({}));
      res.writeHead(extApi.mtxAuth(o) ? 200 : 401); return res.end();
    }
    // 인식 작업자(vision 컨테이너) 전용: 세션 대신 데이터 폴더의 비밀 값
    if (p.startsWith('/internal/vision/')) {
      if (!vision.checkToken(req.headers['x-vision-token'])) return json(res, 401, { error: 'token' });
      if (p === '/internal/vision/progress' && req.method === 'POST') return json(res, 200, scan.progress(await body(req, 4096).then(JSON.parse).catch(() => ({}))));
      if (p === '/internal/vision/next' && req.method === 'GET') { const j = u.searchParams.get('kind') === 'scan' ? await scan.roads(scan.next()) : vision.next(); if (!j) { res.writeHead(204); return res.end(); } return json(res, 200, j); }
      if (p === '/internal/vision/done' && req.method === 'POST') { const o = await body(req, 40e6).then(JSON.parse).catch(() => null); if (!o) return json(res, 400, { error: 'json' }); return json(res, 200, String(o.id || '').startsWith('scan:') ? scan.done(o) : vision.done(o)); }
      return json(res, 404, {});
    }

    // 5차 8 다른 차의 폰(업로드) → 그 차 허브로
    const gm = garage && garage.match(p);
    if (gm && garage.isPhonePath(gm[1])) return garage.proxy(req, res, gm[0], gm[1], u.search, null);

    // 업로드(폰 전용, Bearer)
    if (p === '/api/upload' || p === '/api/upload/status') return await handleUpload(req, res, u, p);

    // 이하 브라우저용: 상태를 바꾸는 요청은 같은 사이트에서 온 것만
    if (STATE_METHODS.has(req.method) && !sameOrigin(req)) {
      req.resume(); log('CSRF 거절', req.method, p, req.headers.origin || req.headers['sec-fetch-site']);
      return json(res, 403, { error: '다른 사이트에서 온 요청은 받지 않습니다' });
    }

    // 첫 실행 설정(관리자 계정 생성)
    if (p === '/setup') {
      if (!auth.needsSetup()) { res.writeHead(303, { location: '/' }); return res.end(); }
      if (req.method === 'POST') {
        const f = new URLSearchParams((await body(req, 4096)).toString());
        const r = auth.setup(req, f.get('code') || '', (f.get('user') || '').trim(), f.get('pass') || '');
        if (r.cookie) { res.writeHead(303, { 'set-cookie': r.cookie, location: '/#admin' }); return res.end(); }
        res.writeHead(303, { location: '/setup?e=' + encodeURIComponent(r.error) }); return res.end();
      }
      return serveFile(req, res, path.join(__dirname, 'public', 'setup.html'));
    }
    const gwSess = garageMod.trusted(req, env);   // 차 허브: 관문이 확인한 로그인
    if (!gwSess && auth.needsSetup() && (p === '/' || p === '/login' || p === '/index.html')) { res.writeHead(303, { location: '/setup' }); return res.end(); }

    // 앱 배포: /app (설치 안내), /app/dashpic.apk, /api/app/latest (폰 앱 자동 업데이트 확인)
    if (p === '/app/dashpic.apk') return serveFile(req, res, path.join(env.DATA_DIR, 'app', 'dashpic.apk'), 'no-cache');
    if (p === '/api/app/latest') {
      try { return json(res, 200, { ...JSON.parse(fs.readFileSync(path.join(env.DATA_DIR, 'app', 'version.json'), 'utf8')), url: '/app/dashpic.apk' }); }
      catch { return json(res, 404, { error: '아직 받은 APK가 없습니다(업데이트 에이전트 확인)' }); }
    }

    // 로그인
    if (p === '/login' && req.method === 'POST') {
      const f = new URLSearchParams((await body(req, 4096)).toString());
      if (f.has('otp')) {   // 2단계: 인증 앱 코드(또는 복구 코드)
        const r = auth.loginOtp(req, f.get('otp'));
        ent.audit({ user: '', ip: auth.ip(req), method: 'POST', path: '/login', status: r.cookie ? 200 : 401, detail: r.cookie ? '2단계 인증 로그인' : '2단계 인증 실패' });
        if (r.cookie) { res.writeHead(303, { 'set-cookie': [r.cookie, auth.clearPending], location: '/' }); return res.end(); }
        res.writeHead(303, { location: r.locked ? '/login?e=locked' : r.expired ? '/login?e=expired' : '/login?step=otp&e=otp' }); return res.end();
      }
      const r = auth.login(req, f.get('user') || '', f.get('pass') || '');
      ent.audit({ user: f.get('user') || '', ip: auth.ip(req), method: 'POST', path: '/login', status: r.cookie ? 200 : r.pending ? 202 : 401, detail: r.cookie ? '로그인' : r.pending ? '비밀번호 맞음 → 2단계 인증' : r.locked ? '로그인 잠김' : '로그인 실패' });
      if (r.cookie) { res.writeHead(303, { 'set-cookie': r.cookie, location: '/' }); return res.end(); }
      if (r.pending) { res.writeHead(303, { 'set-cookie': r.pending, location: '/login?step=otp' }); return res.end(); }
      res.writeHead(303, { location: r.locked ? '/login?e=locked' : '/login?e=1' }); return res.end();
    }
    if (p === '/logout') { const s0 = auth.session(req); if (s0) ent.audit({ user: s0.user, role: s0.role, ip: auth.ip(req), method: 'GET', path: '/logout', status: 303, detail: '로그아웃' }); auth.logout(req); res.writeHead(303, { 'set-cookie': auth.logoutCookie, location: '/login' }); return res.end(); }
    if (p === '/login' || p === '/app' || p === '/manifest.webmanifest' || p === '/icon.svg' || p === '/sw.js') return serveFile(req, res, path.join(__dirname, 'public', STATIC[p]));
    if (p.startsWith('/vendor/')) {
      const f = p.slice(8);
      if (VENDOR[f]) return serveFile(req, res, VENDOR[f], 'public, max-age=604800');
      if (/^images\/[\w-]+\.png$/.test(f)) return serveFile(req, res, path.join(LEAFLET_IMG, path.basename(f)), 'public, max-age=604800');
      return json(res, 404, {});
    }

    // 가는 중 링크(로그인 없이 도착 시각만, 도착하면 닫힘)
    if (p.startsWith('/go/') && req.method === 'GET') return serveFile(req, res, path.join(__dirname, 'public', 'go.html'));
    if (p.startsWith('/api/go/')) { const s = req.method === 'GET' && goer.byToken(p.slice(8)), r = s && await goer.open(s); return r ? json(res, 200, r) : json(res, 404, { error: '끝난 링크입니다' }); }
    // 증거 패키지 공유 링크(로그인 없이 그 패키지만, 기한까지)
    if (p.startsWith('/p/')) return evidence.byToken(p.slice(3)) ? serveFile(req, res, path.join(__dirname, 'public', 'share.html')) : json(res, 404, { error: '링크가 만료되었거나 취소되었습니다' });
    if (p.startsWith('/api/share/')) {
      const pk = evidence.byToken(p.slice(11));
      if (!pk) return json(res, 404, { error: '링크가 만료되었거나 취소되었습니다' });
      evidence.countView(pk.id);
      return json(res, 200, pkgDetail(pk, true));
    }
    if (p.startsWith('/share/')) {   // /share/<토큰>/c/<클립> | /s/<스냅샷> | /poster/<클립>
      const [tok, kind, name0] = p.slice(7).split('/');
      const pk = evidence.byToken(tok);
      if (!pk || !name0) return json(res, 404, {});
      const name = decode(name0), d = pkgDetail(pk, true);
      const names = new Set(d.clips.flatMap((c) => [c.front?.name, c.rear?.name]).filter(Boolean));
      if (kind === 'c' && names.has(name)) {
        const f = pk.share.blur ? media.blurOf(name) : await media.ensureLocal(name);   // 가림 공유면 가림본만
        return f && fs.existsSync(f) ? serveFile(req, res, f, 'private, max-age=3600') : json(res, 404, { error: pk.share.blur ? '가림 처리 중' : '없음' });
      }
      if (kind === 'poster' && names.has(name) && !pk.share.blur) return serveFile(req, res, media.posterOf(name), 'private, max-age=3600');
      if (kind === 's' && d.snaps.some((x) => x.file === name)) { const f = snaps.fileOf(name); return f ? serveFile(req, res, f, 'private, max-age=3600') : json(res, 404, {}); }
      if (kind === 'rec' && d.recs.some((r) => r.url.endsWith('/rec/' + encodeURIComponent(name)))) { const f = vision.recPath(name); return f ? serveFile(req, res, f, 'private, max-age=3600') : json(res, 404, {}); }
      if (kind === 'video' && name === 'report.mp4') {   // 보험 제출용 영상: 번호판 늘 가림, 10분까지
        try { const r = await more2.insuranceVideo(pk.from, Math.min(pk.to, pk.from + 600), { blur: true }); return serveFile(req, res, r.file, 'private, max-age=3600'); }
        catch (e) { return json(res, 404, { error: e.message }); }
      }
      if (kind === 'f' && /^\d{10}$/.test(name) && d.frames.includes(+name)) { const f = frames.keptFile(pk.id, +name); return f ? serveFile(req, res, f, 'private, max-age=3600') : json(res, 404, {}); }
      return json(res, 404, {});
    }

    // 가족 초대(로그인 전): 초대 링크로 아이디·비밀번호를 정해 계정 생성
    if (p.startsWith('/invite/')) {
      const tok = p.slice(8);
      if (req.method === 'POST') {
        const f = new URLSearchParams((await body(req, 4096)).toString());
        const r = auth.acceptInvite(req, tok, (f.get('user') || '').trim(), f.get('pass') || '');
        if (r.cookie) { res.writeHead(303, { 'set-cookie': r.cookie, location: '/' }); return res.end(); }
        res.writeHead(303, { location: `/invite/${tok}?e=${encodeURIComponent(r.error)}` }); return res.end();
      }
      if (p.startsWith('/invite/') && u.searchParams.get('info') === '1') return json(res, auth.inviteInfo(tok) ? 200 : 404, auth.inviteInfo(tok) || { error: '만료' });
      return serveFile(req, res, path.join(__dirname, 'public', 'invite.html'));
    }

    // 이하 뷰어 인증(관리자 + 가족 계정 + API 토큰)
    const tok = ent.tokenSession(req, auth.ip(req));
    if (tok?.error) { ent.audit({ user: 'token', ip: auth.ip(req), method: req.method, path: p, status: 401, detail: tok.error }); return json(res, 401, { error: tok.error }); }
    const sess = gwSess || tok || auth.session(req);
    if (sess?.token) { const why = ent.tokenDeny(sess.scope, req.method, p); if (why) return json(res, 403, { error: why }); }
    if (sess && sess.role === 'admin' && ent.adminIpDenied(auth.ip(req))) {   // 관리자 IP 허용 목록
      ent.audit({ user: sess.user, role: sess.role, ip: auth.ip(req), method: req.method, path: p, status: 403, detail: '허용되지 않은 IP' });
      return json(res, 403, { error: '이 IP에서는 관리자로 접속할 수 없습니다(관리 → 보안 → 관리자 IP 허용 목록)' });
    }
    if (sess && ent.shouldAudit(req.method, p)) { const ip0 = auth.ip(req); res.on('finish', () => ent.audit({ user: sess.user, role: sess.role, ip: ip0, method: req.method, path: p + (u.search && /export|csv|report/.test(p) ? u.search : ''), status: res.statusCode, detail: req.auditDetail || '' })); }
    if (p === '/metrics' && sess) { if (sess.role !== 'admin') return json(res, 403, {}); res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' }); return res.end(await ent.metrics(state)); }
    if (!sess) {
      if (p === '/' || p === '/index.html' || p === '/car') { res.writeHead(303, { location: '/login' }); return res.end(); }
      return json(res, 401, { error: 'login required' });
    }
    if (p === '/api/me') return json(res, 200, { ...sess, car: env.CAR_ID || 'main', banner: ent.banner() });
    // 5차 8 차 목록·다른 차로 중계(역할 제한은 그 차 허브가 같은 규칙으로)
    if (p === '/garage/cars') return json(res, 200, { cars: garage ? garage.list() : [], current: env.CAR_ID || 'main' });
    if (gm) return garage.proxy(req, res, gm[0], gm[1], u.search, sess);
    if (sess.role !== 'admin') {
      const deny = familyDeny(sess.role, req.method, p);
      if (deny === 'family') return serveFile(req, res, path.join(__dirname, 'public', 'family.html'));
      if (deny) return json(res, 403, { error: '권한이 없습니다' });
      if (/^\/(clips|snaps|hls|highlights|timelapse)\//.test(p)) accessLog(sess.user, p);
    }
    if (p === '/car') return serveFile(req, res, path.join(__dirname, 'public', 'car.html'));
    if (STATIC[p]) return serveFile(req, res, path.join(__dirname, 'public', STATIC[p]));

    if (p === '/api/push/key') return json(res, 200, { key: wpush.publicKey() });
    if (p === '/api/push/subscribe' && req.method === 'POST') {
      const o = await readJson(req, 4096);
      try { return json(res, 200, { ok: true, n: wpush.subscribe(o.sub, sess.user, o.level) }); } catch (e) { return json(res, 400, { error: e.message }); }
    }
    if (p === '/api/push/unsubscribe' && req.method === 'POST') { const o = await readJson(req, 4096); return json(res, 200, { ok: wpush.unsubscribe(String(o.endpoint || '')) > 0 }); }
    if (p === '/api/push/test' && req.method === 'POST') {
      const o = await readJson(req, 4096);
      const r = await wpush.send({ ts: Math.floor(Date.now() / 1000), type: 'test', level: 'critical', title: '대시픽 테스트 알림', detail: '이 브라우저로 알림이 옵니다' }).catch((e) => [{ ok: false, detail: e.message }]);
      return json(res, 200, { results: r, mine: !!o.endpoint });
    }
    if (p === '/api/state') return json(res, 200, snapshot());
    if (p === '/api/stream') {
      if (sse.size >= SSE_MAX_CLIENTS || stopping) return json(res, 503, { error: '실시간 연결이 너무 많습니다' });
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no', connection: 'keep-alive' });
      res.write('retry: 3000\n\n');
      res.write(`data: ${JSON.stringify({ t: 'state', ...snapshot() })}\n\n`);
      sse.add(res);
      req.socket.setTimeout(0);
      const k = setInterval(() => sseWrite(res, ': k\n\n'), 15000);
      res.on('close', () => { sse.delete(res); clearInterval(k); });
      return;
    }
    if (p === '/api/days') {
      const rows = db.prepare(`SELECT day, SUM(n) n, SUM(dist) dist, SUM(clips) clips FROM (
          SELECT date(start_ts + 32400, 'unixepoch') day, COUNT(*) n, SUM(dist_m) dist, 0 clips FROM trips GROUP BY day
          UNION ALL SELECT day, 0, 0, COUNT(*) FROM clips GROUP BY day)
        GROUP BY day ORDER BY day DESC LIMIT 90`).all();
      return json(res, 200, rows);
    }
    if (p === '/api/trips') {
      const [a, b] = dayRange(dayParam(u.searchParams.get('day')) || kstDay(now()));
      const list = journal.decorate(db.prepare('SELECT * FROM trips WHERE start_ts >= ? AND start_ts < ? ORDER BY start_ts DESC').all(a, b));
      // 목록 카드용 작은 경로(최대 40점) — 지도 없이도 어느 길이었는지 보이게
      const q = db.prepare("SELECT lat, lon FROM gps WHERE fix = 1 AND src = 'cam' AND ts >= ? AND ts <= ? ORDER BY ts");
      for (const t of list.slice(0, 60)) { const pts = q.all(t.start_ts, t.end_ts || now()); const st = Math.max(1, Math.ceil(pts.length / 40)); t.thumb = pts.filter((_, i) => i % st === 0 || i === pts.length - 1).map((g) => [+g.lat.toFixed(5), +g.lon.toFixed(5)]); }
      return json(res, 200, list);
    }
    if (p === '/api/trips/near') {   // 시뮬레이터에서 이전·다음 주행으로
      const ts = num(u.searchParams.get('ts')) || now();
      const prev = db.prepare('SELECT id, start_ts, end_ts FROM trips WHERE start_ts < ? ORDER BY start_ts DESC LIMIT 1').get(ts - 60);
      const next = db.prepare('SELECT id, start_ts, end_ts FROM trips WHERE start_ts > ? ORDER BY start_ts ASC LIMIT 1').get(ts + 60);
      return json(res, 200, { prev: prev || null, next: next || null });
    }
    if (p === '/api/alerts/mute') {
      if (req.method === 'GET') return json(res, 200, { mutes: alerts.mutes(), quiet: { from: cfg().quietFrom, to: cfg().quietTo } });
      if (req.method === 'POST' && sess.role === 'admin') { const o = await readJson(req, 512); try { return json(res, 200, { mutes: alerts.mute(o.type, +o.hours || 0) }); } catch (e) { return json(res, 400, { error: e.message }); } }
    }
    if (p.startsWith('/api/world/') && req.method === 'GET') return await world.handle(req, res, p);
    if (p === '/api/drive3d/same') return json(res, 200, drive3d.same(num(u.searchParams.get('trip')) || 0));
    if (p === '/api/drive3d') { const g = (k) => num(u.searchParams.get(k)), r = await drive3d.drive({ live: g('live') === 1, trip: g('trip'), from: g('from'), to: g('to'), admin: sess?.role === 'admin' }); return r ? json(res, r.error ? 422 : 200, r) : json(res, 404, { error: '이 주행을 찾지 못했습니다' }); }
    if (p === '/api/track') {
      let from = num(u.searchParams.get('from')), to = num(u.searchParams.get('to'));
      const tripId = num(u.searchParams.get('trip'));
      if (tripId) { const t = db.prepare('SELECT * FROM trips WHERE id=?').get(tripId); if (!t) return json(res, 404, {}); from = t.start_ts - 5; to = t.end_ts + 5; }
      if (!from || !to) [from, to] = dayRange(dayParam(u.searchParams.get('day')) || kstDay(now()));
      if (to - from > 31 * 86400) to = from + 31 * 86400;   // 한 번에 최대 31일(메모리 보호)
      return json(res, 200, track(from, to));
    }
    if (p === '/api/clips') {
      const day = dayParam(u.searchParams.get('day')), kind = u.searchParams.get('kind');
      if (kind && !['NO', 'PA', 'EV'].includes(kind)) return json(res, 400, { error: 'kind' });
      const w = [], a = [];
      if (day) { w.push('day = ?'); a.push(day); }
      if (kind) { w.push('kind = ?'); a.push(kind); }
      return json(res, 200, clipGroups(w.join(' AND ') || '1=1', a));
    }
    if (p.startsWith('/api/clipgps/')) {
      const c = parseClip(decode(p.slice(13)));
      if (!c) return json(res, 400, {});
      const pts = db.prepare("SELECT ts, lat, lon, kmh FROM gps WHERE clip = ? AND fix = 1 AND src = 'cam' ORDER BY ts").all(c.front);
      if (pts.length) return json(res, 200, { clip: c.front, start: pts[0].ts, by: 'clip', points: pts.map((r) => [r.ts, r.lat, r.lon, r.kmh]) });
      // 충격·주차 클립은 GPS 로그에 이름이 안 남을 수 있음 → 녹화 시각부터 90초 구간의 대표 궤적으로 대체
      const t = track(c.ts - 2, c.ts + 90);
      return json(res, 200, { clip: c.front, start: c.ts, by: 'time', points: t.map((r) => [r[0], r[1], r[2], r[3]]) });
    }
    if (p.startsWith('/clips/')) {
      const file = await media.ensureLocal(decode(path.basename(p)));   // 옮긴 클립이면 받아 옴(첫 재생만 느림)
      return file ? serveFile(req, res, file, 'private, max-age=86400') : json(res, 404, {});
    }
    if (p.startsWith('/posters/')) {
      const name = decode(path.basename(p)).replace(/\.jpg$/, '.MP4');
      return parseClip(name) ? serveFile(req, res, media.posterOf(name), 'private, max-age=86400') : json(res, 404, {});
    }
    if (p === '/api/alerts') {
      const lim = Math.max(1, Math.min(500, Math.floor(num(u.searchParams.get('limit')) || 100)));
      return json(res, 200, db.prepare('SELECT * FROM alerts ORDER BY id DESC LIMIT ?').all(lim));
    }
    if (p === '/api/car') return json(res, 200, db.kv.get('car') || {});
    if (p === '/api/setup-qr') {   // 폰 앱 설정용 QR: 폰 카메라로 찍으면 앱이 서버 주소·토큰을 자동 저장
      const link = u.searchParams.get('kind') === 'app' ? `${cfg().publicUrl}/app`
        : `dashpic://setup?s=${encodeURIComponent(cfg().publicUrl)}&t=${encodeURIComponent(settings.agentToken())}`;
      const svg = await require('qrcode').toString(link, { type: 'svg', margin: 2, errorCorrectionLevel: 'M', color: { dark: '#0e1116', light: '#ffffff' } });
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' });
      return res.end(svg);
    }
    if (p === '/api/geofences') {
      if (req.method === 'GET') return json(res, 200, db.prepare('SELECT * FROM geofences ORDER BY id').all());
      if (req.method === 'POST') {
        const o = await readJson(req, 4096);
        const lat = num(o.lat), lon = num(o.lon), r = num(o.radius_m);
        if (!o.name || lat === null || lon === null || !r || r < 30 || r > 50000) return json(res, 400, { error: '이름·좌표·반경(30m~50km)을 확인하세요' });
        const x = db.prepare('INSERT INTO geofences(name, lat, lon, radius_m, on_enter, on_exit) VALUES(?,?,?,?,?,?)')
          .run(String(o.name).slice(0, 40), lat, lon, r, o.on_enter === false ? 0 : 1, o.on_exit === false ? 0 : 1);
        sendConfig();   // 조용한 모드가 지오펜스를 쓰므로 폰에 다시 보냄
        return json(res, 200, { id: Number(x.lastInsertRowid) });
      }
      if (req.method === 'DELETE') { db.prepare('DELETE FROM geofences WHERE id = ?').run(num(u.searchParams.get('id'))); sendConfig(); return json(res, 200, { ok: true }); }
      return json(res, 405, {});
    }
    if (p === '/api/stats') {
      const [a, b] = dayRange(kstDay(now()));
      const today = db.prepare('SELECT COUNT(*) n, COALESCE(SUM(dist_m),0) dist, COALESCE(MAX(max_kmh),0) vmax, COALESCE(SUM(moving_s),0) mv FROM trips WHERE start_ts >= ? AND start_ts < ?').get(a, b);
      const week = db.prepare('SELECT COALESCE(SUM(dist_m),0) dist FROM trips WHERE start_ts >= ?').get(now() - 7 * 86400);
      const clips = db.prepare("SELECT kind, COUNT(*) n, COALESCE(SUM(size),0) bytes FROM clips WHERE on_server = 1 GROUP BY kind").all();
      return json(res, 200, { today, week, clips, disk: media.diskInfo(), phone: state.phone });
    }
    // 분리된 라우트(src/routes/*): 관리자 → 기능 → 라이브
    for (const r of routes) if (await r(req, res, p, u, sess) !== NEXT) return;
    json(res, 404, { error: 'not found' });
  } catch (e) {
    if (e instanceof HttpError) return json(res, e.status, { error: e.message });
    logErr(`${req.method} ${p}`, e);
    json(res, 500, { error: '서버 오류' });
  }
});
server.headersTimeout = 30000;          // 헤더를 느리게 보내는 연결(slowloris) 차단
server.requestTimeout = 15 * 60e3;      // LTE에서 큰 조각 업로드 여유
server.keepAliveTimeout = 65000;        // cloudflared 연결 재사용보다 길게
server.on('clientError', (e, sock) => { if (sock.writable) sock.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); else sock.destroy(); });

// ---------- 폰 WebSocket ----------
/** 이전(유예) 토큰으로 붙어 있는 폰에 새 토큰을 넘긴다 → 폰이 저장하고 tokenAck */
function handoffToken(ws) {
  if (!ws || ws.tokenKind !== 'prev' || ws.readyState !== 1) return false;
  try { ws.send(JSON.stringify({ t: 'token', token: settings.agentToken() })); return true; } catch { return false; }
}
const BIG_TYPES = new Set(['batch', 'inventory', 'logs', 'diag', 'crash']);
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 << 20 });
const reply = (sock, code, text) => { try { sock.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch {} };
server.on('upgrade', (req, sock, head) => {
  sock.on('error', () => {});
  let p = '', q = ''; try { const uu = new URL(req.url, 'http://x'); p = uu.pathname; q = uu.search; } catch {}
  const gm = garage && garage.match(p);
  if (gm && gm[1] === '/agent' && !stopping) return garage.upgrade(req, sock, head, gm[0], gm[1], q);   // 5차 8 다른 차의 폰
  if (p !== '/agent' || stopping) return reply(sock, 404, 'Not Found');
  const which = auth.agent(req);
  if (!which) { log('폰 인증 실패', auth.ip(req)); return reply(sock, 401, 'Unauthorized'); }
  wss.handleUpgrade(req, sock, head, (ws) => {
    ws.tokenKind = which;
    // 같은 토큰으로 새 연결이 오면 이전 연결은 정리(폰 재연결·앱 재시작). 이전 연결의 터널·대기 명령도 함께 정리.
    const old = state.agent;
    state.agent = ws; state.lastSeen = Date.now(); setTimeout(syncRec, 2000);
    if (old) {
      tunnel.closeAll(); failPending('폰 연결 교체');
      try { old.close(4000, 'replaced'); } catch {}
      setTimeout(() => { try { old.terminate(); } catch {} }, 5000).unref();
      log('이전 폰 연결 교체');
    }
    clearTimeout(state.offlineTimer);
    if (state.offlineAlerted) { state.offlineAlerted = false; alerts.raise({ type: 'phone', level: 'info', title: '폰 다시 연결됨', silent: true }); }
    log('폰 연결', auth.ip(req));
    broadcast({ t: 'online', online: true });
    sendConfig();
    handoffToken(ws);
    ws.on('error', (e) => log('폰 연결 오류', e.code || e.message));
    ws.on('message', (d, isBin) => {
      if (state.agent !== ws) return;   // 교체된 이전 연결의 늦은 메시지는 무시
      if (isBin) { try { tunnel.onFrame(d); } catch (e) { log('터널 프레임 오류', e.message); } return; }
      let o; try { o = JSON.parse(d); } catch { log('폰 메시지 JSON 오류', d.length, 'B'); return; }
      if (!o || typeof o !== 'object') return;
      if (d.length > 256 << 10 && !BIG_TYPES.has(o.t)) { log('폰 메시지 너무 큼 — 무시', o.t, d.length); return; }
      try { onAgent(o); } catch (e) { log('메시지 처리 오류', o.t, e.message); }
    });
    let alive = true;
    ws.on('pong', () => { alive = true; });
    const ping = setInterval(() => {
      if (ws.readyState !== 1) return clearInterval(ping);
      if (!alive) { log('폰 응답 없음 — 연결 정리'); ws.terminate(); return clearInterval(ping); }
      alive = false; try { ws.ping(); } catch {}
    }, 20000);
    ws.on('close', (code) => {
      clearInterval(ping);
      if (state.agent !== ws) return;
      state.agent = null; setImmediate(syncRec);
      tunnel.closeAll();
      failPending('폰 연결 끊김');
      log('폰 연결 끊김', code);
      broadcast({ t: 'online', online: false });
      agentGone();
    });
  });
});

// ---------- 상태 확인 ----------
function health() {
  const dbOk = db.ping();
  const free = media.freeBytes();
  return {
    ok: dbOk, version: PKG.version, uptimeS: Math.round(process.uptime()),
    db: dbOk, agent: !!state.agent, agentSeenS: state.lastSeen ? Math.round((Date.now() - state.lastSeen) / 1000) : null,
    diskFreeBytes: free, diskLow: free != null && free < MIN_FREE,
    sse: sse.size, uploads: uploading.size, tunnels: tunnel.active(),
    memMb: Math.round(process.memoryUsage().rss / 1e6),
  };
}

const highlight = require('./src/highlight').create({ db, env, cfg, log, vision, scene, frames });
more = require('./src/more').create({ db, cfg, log, alerts, frames, vision, scene, highlight, mediamtx, journal });
more2 = require('./src/more2').create({ db, env, cfg, log, alerts, vision, sendCmd, more,
  clipFile: (n) => { const c = db.prepare('SELECT on_server FROM clips WHERE name = ?').get(n); const f = c?.on_server ? media.fileOf(n) : null; return f && fs.existsSync(f) ? f : null; } });
auth.onLogin = (d) => more2.onLogin(d);
scene.setHealthHook((ts, h) => more.onHealth(ts, h));
Object.assign(guard, require('./src/guard').create({ cfg, log, alerts, frames, vision, scene, mediamtx, state, freeBytes: () => media.freeBytes() }));
// 3D 복원(주차·주행 영상 분석)
scan = require('./src/scan').create({ fill: roadFill.fill, db, env, cfg, log, vision, media, track, broadcast, teslaSec: (a, b) => tesla.secRange(a, b), notify: (s) => alerts.raise({ ts: Math.round(s.ts), type: 'scan', level: 'info', title: s.event ? '충격 순간을 3D로 복원했습니다' : `주차 자리 복원${s.sub ? ': ' + s.sub : ''}`, detail: s.event ? `최고 ${s.vmax}km/h · 상황 보고서를 볼 수 있습니다` : `세워 둔 차 ${s.cars}대 · 지나온 길 약 ${Math.round(s.m)}m`, silent: !s.event && !s.sub }) });
// 주행 안내·목적지·비서(테슬라픽 기능)
drive = require('./src/drive').create({ db, env, cfg, log, broadcast, agentSend, track, tesla, chat: (...a) => scene.chat(...a), aiReady: () => !!(cfg().aiBaseUrl && cfg().aiModel) });
// ---------- 주기 작업 ----------
const safe = (name, f) => () => { try { f(); } catch (e) { log(`${name} 오류`, e.message); } };
const timers = [
  setInterval(safe('주행 점검', () => tracker.tick()), 30000),
  setInterval(safe('정리', () => media.retention()), 3600e3),
  setInterval(safe('도착 예상', () => { goer.tick().catch((e) => log('도착 예상 오류', e.message)); }), 30e3),
  setInterval(safe('주차 타이머', () => journal.tick()), 30e3),
  setInterval(safe('주간 리포트', () => extras.tick()), 600e3),
  setInterval(safe('백업·디스크', () => ops.tick()), 600e3),
  setInterval(safe('클립 계층화', () => { tier.run().catch((e) => log('계층화 오류', e.message)); }), 3600e3),
  setInterval(safe('DB 정비', () => db.maintain()), 24 * 3600e3),
  setInterval(safe('서버 녹화 목록', () => vision.scan()), 20e3),
  setInterval(safe('서버 녹화 정리', () => vision.retention()), 3600e3),
  setInterval(safe('1초 사진 정리', () => { frames.retention(); scene.retention(); }), 3600e3),
  setInterval(safe('장면 분석 대기열', () => scene.enqueue()), 5e3),
  setInterval(safe('라이브 설정 맞추기', () => { mediamtx.reconcile().catch(() => {}); }), +(process.env.RECONCILE_MS || 30e3)),
  setInterval(safe('디스크 비상 정리', () => guard.disk()), 60e3),
  setInterval(safe('파이프라인 점검', () => { guard.watch().catch((e) => log('점검 오류', e.message)); }), 30e3),
  setInterval(safe('하루 요약', () => { scene.tick().catch((e) => log('하루 요약 오류', e.message)); }), 300e3),
  setInterval(safe('추가 기능(휴식·주차 사진·데이터·밤 작업)', () => { more.tick().catch((e) => log('추가 기능 오류', e.message)); }), 60e3),
  setInterval(safe('추가 기능 2(끊긴 구간·재인식·점검·월간)', () => { more2.tick().catch((e) => log('추가 기능 2 오류', e.message)); }), 300e3),
  setInterval(safe('AI 주행 일지', () => { scene.driveTick().catch((e) => log('주행 일지 오류', e.message)); }), 60e3),
  setInterval(safe('서버 녹화 상태', () => syncRec()), 30e3),
  setInterval(safe('가용성 기록', () => { ent.availTick().catch(() => {}); }), 60e3),
  setInterval(safe('테슬라', () => { tesla.tick().catch((e) => log('테슬라 오류', e.message)); }), +(process.env.TESLA_TICK_MS || 30e3)),
  setInterval(safe('3D 복원', () => { scan.tick().catch((e) => log('3D 복원 오류', e.message)); }), +(process.env.SCAN_TICK_MS || 60e3)),
  setInterval(safe('3D 복원 정리', () => { scan.retention(); world.prune(); }), 3600e3),
  setInterval(safe('주행 안내', () => { drive.tick().catch((e) => log('주행 안내 오류', e.message)); }), +(process.env.ROAD_TICK_MS || 30e3)),
  setInterval(safe('테슬라 이력 정리', () => tesla.prune()), 24 * 3600e3),
  setInterval(safe('감사 로그 정리', () => ent.auditPrune()), 6 * 3600e3),
  setTimeout(safe('정리', () => { media.retention(); db.maintain(); }), 10000),
  resetTimer,
];

// ---------- 종료(SIGTERM: docker stop / 업데이트) ----------
let stopping = false;
function shutdown(sig) {
  try { frames.stop(); } catch {}
  try { extApi.close(); } catch {}
  try { tesla.stream.close(); } catch {}
  if (stopping) return;
  stopping = true;
  log('종료 신호', sig, '— 연결 정리 후 종료');
  for (const t of timers) { clearInterval(t); clearTimeout(t); }
  mediamtx.stop();
  server.close();
  for (const r of sse) { try { r.end(); } catch {} } sse.clear();
  failPending('서버 재시작');
  if (state.agent) { try { state.agent.close(1012, 'server restart'); } catch {} }
  tunnel.shutdown();
  let finished = false;
  const fin = () => {
    if (finished) return; finished = true;
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close(); } catch (e) { log('DB 닫기 오류', e.message); }
    log('종료');
    process.exit(0);
  };
  // 진행 중인 요청이 끝나길 잠깐 기다리되, 최대 5초
  const t = setTimeout(() => { server.closeAllConnections?.(); fin(); }, 5000);
  server.on('close', () => { clearTimeout(t); fin(); });
  server.closeIdleConnections?.();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.on('error', (e) => { logErr('listen', e); process.exit(1); });
routes = ['insight', 'scan', 'road', 'tesla', 'admin', 'features', 'live'].map((n) => require('./src/routes/' + n).create(routeCtx()));
server.listen(+env.PORT, () => {
  log(`대시픽 서버 v${PKG.version} :${env.PORT} (${cfg().publicUrl})`);
  if (auth.needsSetup()) log(`첫 실행: 웹에서 관리자 계정을 만드세요. 설정 코드 ${auth.setupCode()}`);
});
module.exports = { server, db };
