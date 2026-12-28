'use strict';
// 5차 8 차량 여러 대: 차마다 따로 도는 허브(hub-<id> + mediamtx-<id>, 데이터 폴더도 따로)를 이 허브가 관문으로 묶는다.
//   - 웹: /car/<id>/... → 로그인 확인 뒤 그 차의 허브로 중계(사용자·역할은 공유 비밀 헤더로 전달) → 차마다 라이브·명령·기능 전부 그대로
//   - 폰: /car/<id>/agent(웹소켓), /car/<id>/api/upload → 그 차 허브가 자기 폰 토큰으로 확인
//   - 컨테이너는 호스트 에이전트가 만든다(control/cars.json → cars.compose.yml → docker compose up)
//   - 첫 차(이 허브 자신)는 그대로 '/'. 차 목록은 /garage/cars
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream');

const ID_RE = /^[a-z][a-z0-9]{1,15}$/;
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer']);

function create({ db, env, cfg, control, log }) {
  const cars = () => db.kv.get('cars') || [];
  const secret = () => {
    if (env.GATEWAY_SECRET) return env.GATEWAY_SECRET;
    let s = db.kv.get('gatewaySecret');
    if (!s) { s = crypto.randomBytes(32).toString('hex'); db.kv.set('gatewaySecret', s); }
    return s;
  };
  /** 차 허브 주소: 테스트·특수 배치는 CAR_HUBS='{"c2":"http://127.0.0.1:8299"}' */
  const override = (() => { try { return JSON.parse(env.CAR_HUBS || '{}'); } catch { return {}; } })();
  const hubUrl = (id) => new URL(override[id] || `http://hub-${id}:8080`);

  function writeControl() {
    const file = path.join(env.DATA_DIR, 'control', 'cars.json');
    const pub = cfg().publicUrl || '';
    fs.writeFileSync(file + '.tmp', JSON.stringify({ secret: secret(), cars: cars().map((c) => ({ id: c.id, n: c.n, name: c.name, publicUrl: pub ? `${pub}/car/${c.id}` : '' })) }), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
  }
  function apply() { writeControl(); try { control.request('cars_apply'); } catch (e) { log('차 적용 요청 실패', e.message); } }

  function add(id, name) {
    id = String(id || '').trim().toLowerCase(); name = String(name || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 30);
    if (!ID_RE.test(id)) throw new Error('차 ID: 영문 소문자로 시작, 영문·숫자 2~16자');
    if (id === 'main') throw new Error('main은 첫 차의 이름입니다');
    if (!name) throw new Error('차 이름이 필요합니다');
    const l = cars();
    if (l.some((c) => c.id === id)) throw new Error('이미 있는 차 ID');
    if (l.length >= 8) throw new Error('차는 9대(이 서버 포함)까지');
    const used = new Set(l.map((c) => c.n)); let n = 1; while (used.has(n)) n++;
    l.push({ id, name, n, created: Math.floor(Date.now() / 1000) });
    db.kv.set('cars', l); apply(); log('차 추가', id, name);
    return l.at(-1);
  }
  function rename(id, name) { const l = cars(); const c = l.find((x) => x.id === id); if (!c) return false; c.name = String(name || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 30) || c.name; db.kv.set('cars', l); writeControl(); return true; }
  function remove(id) { const l = cars(); const n = l.filter((x) => x.id !== id); if (n.length === l.length) return false; db.kv.set('cars', n); apply(); log('차 삭제(데이터 폴더는 남김)', id); return true; }
  const list = () => [{ id: 'main', name: cfg().carName || '내 차', path: '/' }, ...cars().map((c) => ({ id: c.id, name: c.name, path: `/car/${c.id}/`, webrtcPort: 8189 + c.n }))];

  /** /car/<id>/<나머지> → [id, 나머지] */
  function match(p) {
    const m = /^\/car\/([a-z][a-z0-9]{1,15})(\/.*)?$/.exec(p);
    if (!m || !cars().some((c) => c.id === m[1])) return null;
    return [m[1], m[2] || '/'];
  }
  const isPhonePath = (rest) => rest === '/agent' || rest === '/api/upload' || rest === '/api/upload/status';

  /** HTTP 중계. sess = 관문에서 확인한 로그인(폰 경로는 null) */
  function proxy(req, res, id, rest, search, sess) {
    const u = hubUrl(id), base = `/car/${id}`;
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k) && k !== 'cookie' && !k.startsWith('x-dashpic-')) headers[k] = v;
    if (!isPhonePath(rest)) delete headers.authorization;   // 관문 로그인으로 대신
    headers['x-dashpic-gw'] = secret();
    if (sess) { headers['x-dashpic-user'] = encodeURIComponent(sess.user || ''); headers['x-dashpic-role'] = sess.role || ''; }
    headers['x-forwarded-for'] = String(req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '');
    const up = http.request({ hostname: u.hostname, port: u.port || 80, method: req.method, path: rest + (search || ''), headers, timeout: 15 * 60e3 }, (r) => {
      const h = {};
      for (const [k, v] of Object.entries(r.headers)) if (!HOP.has(k) && k !== 'set-cookie') h[k] = v;
      if (typeof h.location === 'string' && h.location.startsWith('/') && !h.location.startsWith('//')) h.location = /^\/(login|logout|setup)\b/.test(h.location) ? h.location : base + h.location;
      res.writeHead(r.statusCode, h);
      pipeline(r, res, () => {});
    });
    up.on('timeout', () => up.destroy(new Error('timeout')));
    up.on('error', (e) => { if (!res.headersSent) { res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ error: `차 서버(${id})에 닿지 않습니다 — 아직 만드는 중이거나 멈춤`, detail: e.code || e.message })); } else res.destroy(); });
    req.on('aborted', () => up.destroy());
    pipeline(req, up, () => {});
  }

  /** 웹소켓(폰 /agent) 중계: 요청 줄·헤더를 다시 써서 그대로 잇는다 */
  function upgrade(req, sock, head, id, rest, search) {
    const u = hubUrl(id);
    const up = net.connect(+u.port || 80, u.hostname, () => {
      const lines = [`GET ${rest}${search || ''} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) { const k = req.rawHeaders[i]; if (!/^x-dashpic-/i.test(k)) lines.push(`${k}: ${req.rawHeaders[i + 1]}`); }
      lines.push(`x-dashpic-gw: ${secret()}`);
      up.write(lines.join('\r\n') + '\r\n\r\n');
      if (head && head.length) up.write(head);
      sock.pipe(up); up.pipe(sock);
    });
    const end = () => { sock.destroy(); up.destroy(); };
    up.on('error', end); sock.on('error', end); up.on('close', end); sock.on('close', end);
  }

  return { add, rename, remove, list, match, isPhonePath, proxy, upgrade, secret, writeControl, ID_RE };
}

/** 차 허브 쪽: 관문이 보낸 요청인지(공유 비밀) → {user, role} */
function trusted(req, env) {
  const s = env.GATEWAY_SECRET; if (!s) return null;
  const h = String(req.headers['x-dashpic-gw'] || '');
  if (h.length !== s.length || !crypto.timingSafeEqual(Buffer.from(h), Buffer.from(s))) return null;
  const role = String(req.headers['x-dashpic-role'] || '');
  if (!['admin', 'video', 'location'].includes(role)) return null;
  let user = ''; try { user = decodeURIComponent(String(req.headers['x-dashpic-user'] || '')); } catch {}
  return { user: user.slice(0, 64), role, sid: null, gw: true };
}

/** 차 허브 쪽: HTML 안 절대 경로를 /car/<id>/ 아래로(관문 아래에서 열리므로) */
const PREFIXES = 'api|clips|posters|hls|webrtc|snaps|highlights|timelapse|share|p|car|app|invite|family|vendor|icon\\.svg|teslacam|scan';
function rewriteHtml(html, base) {
  if (!base) return html;
  // '/' 하나짜리는 데이터로도 쓰이므로(split('/') 등) 건드리지 않는다
  return html.replace(new RegExp(`(["'\`(])/(${PREFIXES})(?=[/?"'\`#)]|$)`, 'g'), `$1${base}/$2`);
}

module.exports = { create, trusted, rewriteHtml, ID_RE };
