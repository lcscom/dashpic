'use strict';
// 관리자 계정(DB 저장, scrypt 해시) + 서명 쿠키 세션 + 첫 실행 설정 코드.
//  - 첫 실행: 관리자 계정이 없으면 /setup 에서 설정 코드(설치 화면·'dashpic setup-code'로 확인)로 계정 생성
//  - 폰: Bearer 폰 토큰(관리 UI에서 QR로 전달·재발급)
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function create({ db, settings, env, log }) {
  const tries = new Map();          // ip -> {n, until, at}
  const global = { n: 0, since: Date.now() };   // 전체 실패 수(IP를 바꿔 가며 시도하는 경우 대비)
  const GLOBAL_MAX = +env.LOGIN_GLOBAL_MAX || 200, IP_MAX = +env.LOGIN_IP_MAX || 10, LOCK_MS = 600e3;
  // 길이까지 숨기도록 해시끼리 비교
  const eq = (a, b) => { const h = (v) => crypto.createHash('sha256').update(String(v)).digest(); return crypto.timingSafeEqual(h(a), h(b)) && String(a).length === String(b).length; };
  const hash = (pass, salt) => crypto.scryptSync(String(pass), salt, 32).toString('hex');
  const secret = () => crypto.createHash('sha256').update(settings.sessionSecret()).digest();
  const sign = (s) => crypto.createHmac('sha256', secret()).update(s).digest('base64url');
  const DAYS = 30;

  // 이전 .env(VIEW_USER/VIEW_PASS) 방식에서 옮겨 오기
  if (!db.kv.get('admin') && env.VIEW_PASS) {
    const salt = crypto.randomBytes(16).toString('hex');
    db.kv.set('admin', { user: env.VIEW_USER || 'admin', salt, hash: hash(env.VIEW_PASS, salt) });
  }
  // 첫 실행 설정 코드: 관리자 계정이 없을 때만 의미가 있다. 호스트에서 읽을 수 있게 파일로도 남긴다.
  const codeFile = path.join(env.DATA_DIR, 'control', 'setup-code.txt');
  function ensureSetupCode() {
    if (db.kv.get('admin')) { try { fs.rmSync(codeFile, { force: true }); } catch {} return null; }
    let code = db.kv.get('setupCode');
    if (!code) { code = String(crypto.randomInt(100000, 999999)); db.kv.set('setupCode', code); }
    fs.mkdirSync(path.dirname(codeFile), { recursive: true });
    fs.writeFileSync(codeFile, code + '\n', { mode: 0o600 });
    return code;
  }
  ensureSetupCode();

  function issue(user) {
    const body = Buffer.from(JSON.stringify({ u: user, exp: Math.floor(Date.now() / 1000) + DAYS * 86400 })).toString('base64url');
    return `${body}.${sign(body)}`;
  }
  function verify(tok) {
    if (!tok || typeof tok !== 'string' || tok.length > 2000 || !tok.includes('.')) return null;
    const [body, mac] = tok.split('.');
    if (!eq(mac, sign(body))) return null;
    try { const o = JSON.parse(Buffer.from(body, 'base64url').toString()); return o.exp > Date.now() / 1000 ? o : null; } catch { return null; }
  }
  const dec = (v) => { try { return decodeURIComponent(v); } catch { return v; } };
  const cookies = (req) => Object.fromEntries(String(req.headers.cookie || '').split(';').map((p) => { const i = p.indexOf('='); return i > 0 ? [p.slice(0, i).trim(), dec(p.slice(i + 1).trim())] : null; }).filter(Boolean));
  const ip = (req) => String(req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '');
  const isHttps = (req) => /https/.test(String(req.headers['x-forwarded-proto'] || req.headers['cf-visitor'] || ''));
  const cookieFor = (req, user) => `dp_s=${issue(user)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${DAYS * 86400}${isHttps(req) ? '; Secure' : ''}`;

  function throttle(req) {
    const nowMs = Date.now();
    if (nowMs - global.since > LOCK_MS) { global.n = 0; global.since = nowMs; }
    if (tries.size > 5000) for (const [k, v] of tries) if (v.until < nowMs && nowMs - v.at > LOCK_MS) tries.delete(k);
    const k = ip(req), t = tries.get(k) || { n: 0, until: 0, at: nowMs };
    if (t.until > nowMs || global.n >= GLOBAL_MAX) return { locked: true };
    return {
      fail() {
        global.n++; t.at = Date.now();
        t.n++; if (t.n >= IP_MAX) { t.until = Date.now() + LOCK_MS; t.n = 0; log('로그인 잠금', k); }
        tries.set(k, t);
      },
      ok() { tries.delete(k); },
    };
  }
  // Basic 인증(스크립트·테스트용)은 요청마다 scrypt를 돌리지 않도록 성공한 헤더를 잠깐 기억
  const basicOk = new Map();   // sha256(헤더+관리자 해시) -> 만료 시각
  function checkBasic(req, header) {
    const a = db.kv.get('admin'); if (!a) return false;
    const key = crypto.createHash('sha256').update(header + '|' + a.hash).digest('hex');
    const hit = basicOk.get(key);
    if (hit && hit > Date.now()) return true;
    const t = throttle(req); if (t.locked) return false;
    const [u, ...p] = Buffer.from(header.slice(6), 'base64').toString().split(':');
    if (!checkPass(u, p.join(':'))) { t.fail(); return false; }
    if (basicOk.size > 100) basicOk.clear();
    basicOk.set(key, Date.now() + 60e3);
    return true;
  }
  const checkPass = (user, pass) => { const a = db.kv.get('admin'); return !!a && eq(user, a.user) && eq(hash(pass, a.salt), a.hash); };

  return {
    needsSetup: () => !db.kv.get('admin'),
    setupCode: ensureSetupCode,
    agent: (req) => { const t = settings.agentToken(); return !!t && eq(req.headers.authorization || '', `Bearer ${t}`); },
    ip,
    isHttps,
    locked: (req) => !!throttle(req).locked,
    viewer(req) {
      if (verify(cookies(req).dp_s)) return true;
      const h = String(req.headers.authorization || '');
      if (/^Basic .{1,1000}$/.test(h)) return checkBasic(req, h);
      return false;
    },
    user: () => db.kv.get('admin')?.user || null,
    login(req, user, pass) {
      const t = throttle(req); if (t.locked) return { locked: true };
      if (checkPass(user, pass)) { t.ok(); return { cookie: cookieFor(req, user) }; }
      t.fail(); return { fail: true };
    },
    /** 첫 실행: 설정 코드가 맞으면 관리자 계정 생성 */
    setup(req, code, user, pass) {
      const t = throttle(req); if (t.locked) return { error: '실패가 많아 10분간 잠겼습니다' };
      if (!this.needsSetup()) return { error: '이미 설정되었습니다' };
      if (!eq(String(code).trim(), db.kv.get('setupCode') || '')) { t.fail(); return { error: '설정 코드가 맞지 않습니다' }; }
      if (!/^[\w.@-]{3,32}$/.test(user || '')) return { error: '아이디는 영문·숫자 3~32자' };
      if (String(pass || '').length < 8) return { error: '비밀번호는 8자 이상' };
      if (String(pass).length > 200) return { error: '비밀번호가 너무 깁니다' };
      const salt = crypto.randomBytes(16).toString('hex');
      db.kv.set('admin', { user, salt, hash: hash(pass, salt) });
      db.kv.set('setupCode', null); ensureSetupCode();
      t.ok(); log('관리자 계정 생성', user);
      return { cookie: cookieFor(req, user) };
    },
    /** 비밀번호 변경: 다른 기기의 로그인은 모두 만료 */
    changePassword(req, oldPass, newPass) {
      const t = throttle(req); if (t.locked) return { error: '실패가 많아 10분간 잠겼습니다' };
      const a = db.kv.get('admin');
      if (!a || !eq(hash(oldPass, a.salt), a.hash)) { t.fail(); return { error: '현재 비밀번호가 맞지 않습니다' }; }
      if (String(newPass || '').length > 200) return { error: '새 비밀번호가 너무 깁니다' };
      if (String(newPass || '').length < 8) return { error: '새 비밀번호는 8자 이상' };
      const salt = crypto.randomBytes(16).toString('hex');
      db.kv.set('admin', { ...a, salt, hash: hash(newPass, salt) });
      settings.rotateSessionSecret();
      return { cookie: cookieFor(req, a.user) };
    },
    /** 호스트에서 'dashpic reset-admin' 실행 시: 계정을 지우고 새 설정 코드를 만든다 */
    resetAdmin() { db.kv.set('admin', null); db.kv.set('setupCode', null); settings.rotateSessionSecret(); return ensureSetupCode(); },
    logoutCookie: 'dp_s=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
  };
}

module.exports = { create };
