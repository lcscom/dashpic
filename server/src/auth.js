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

  // ---------- 가족 계정(4차 9): 역할 video(영상까지) | location(위치만). 관리자는 admin ----------
  const users = () => db.kv.get('users') || [];
  const saveUsers = (l) => db.kv.set('users', l);
  const ROLES = ['video', 'location'];
  function issue(user, role = 'admin') {
    const v = role === 'admin' ? 0 : (users().find((x) => x.user === user)?.v || 0);   // 계정 정지·삭제 시 v를 올려 기존 세션 무효화
    const body = Buffer.from(JSON.stringify({ u: user, r: role, v, exp: Math.floor(Date.now() / 1000) + DAYS * 86400 })).toString('base64url');
    return `${body}.${sign(body)}`;
  }
  function verify(tok) {
    if (!tok || typeof tok !== 'string' || tok.length > 2000 || !tok.includes('.')) return null;
    const [body, mac] = tok.split('.');
    if (!eq(mac, sign(body))) return null;
    let o; try { o = JSON.parse(Buffer.from(body, 'base64url').toString()); } catch { return null; }
    if (!(o.exp > Date.now() / 1000)) return null;
    o.r = o.r || 'admin';
    if (o.r !== 'admin') { const f = users().find((x) => x.user === o.u); if (!f || f.disabled || (f.v || 0) !== (o.v || 0) || f.role !== o.r) return null; }
    else if (o.u !== db.kv.get('admin')?.user) return null;
    return o;
  }
  const dec = (v) => { try { return decodeURIComponent(v); } catch { return v; } };
  const cookies = (req) => Object.fromEntries(String(req.headers.cookie || '').split(';').map((p) => { const i = p.indexOf('='); return i > 0 ? [p.slice(0, i).trim(), dec(p.slice(i + 1).trim())] : null; }).filter(Boolean));
  const ip = (req) => String(req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '');
  const isHttps = (req) => /https/.test(String(req.headers['x-forwarded-proto'] || req.headers['cf-visitor'] || ''));
  const cookieFor = (req, user, role) => `dp_s=${issue(user, role)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${DAYS * 86400}${isHttps(req) ? '; Secure' : ''}`;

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
  const checkFamily = (user, pass) => { const f = users().find((x) => x.user === user && !x.disabled); return f && eq(hash(pass, f.salt), f.hash) ? f : null; };

  return {
    needsSetup: () => !db.kv.get('admin'),
    setupCode: ensureSetupCode,
    /** 폰 인증: 'cur'(현재 토큰) | 'prev'(재발급 유예 중인 이전 토큰) | false */
    agent: (req) => {
      const h = String(req.headers.authorization || ''), t = settings.agentToken(), pv = settings.agentTokenPrev();
      if (t && eq(h, `Bearer ${t}`)) return 'cur';
      if (pv && eq(h, `Bearer ${pv.t}`)) return 'prev';
      return false;
    },
    ip,
    isHttps,
    locked: (req) => !!throttle(req).locked,
    /** 로그인한 사람: {user, role: admin|video|location} 또는 null. Basic 인증은 관리자만 */
    session(req) {
      const o = verify(cookies(req).dp_s);
      if (o) return { user: o.u, role: o.r };
      const h = String(req.headers.authorization || '');
      if (/^Basic .{1,1000}$/.test(h) && checkBasic(req, h)) return { user: db.kv.get('admin')?.user, role: 'admin' };
      return null;
    },
    viewer(req) {
      if (verify(cookies(req).dp_s)) return true;
      const h = String(req.headers.authorization || '');
      if (/^Basic .{1,1000}$/.test(h)) return checkBasic(req, h);
      return false;
    },
    user: () => db.kv.get('admin')?.user || null,
    login(req, user, pass) {
      const t = throttle(req); if (t.locked) return { locked: true };
      if (checkPass(user, pass)) { t.ok(); return { cookie: cookieFor(req, user, 'admin') }; }
      const f = checkFamily(user, pass);
      if (f) { t.ok(); return { cookie: cookieFor(req, user, f.role), role: f.role }; }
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
      return { cookie: cookieFor(req, user, 'admin') };
    },
    // ---------- 가족 계정 관리(관리자) ----------
    invite(role) {
      if (!ROLES.includes(role)) throw new Error('역할: video | location');
      const token = crypto.randomBytes(24).toString('hex');
      const l = (db.kv.get('invites') || []).filter((x) => x.exp > Date.now() / 1000);
      l.push({ token, role, exp: Math.floor(Date.now() / 1000) + 86400 });
      db.kv.set('invites', l.slice(-20));
      return { token, role, exp: l.at(-1).exp };
    },
    inviteInfo(token) { const i = (db.kv.get('invites') || []).find((x) => typeof token === 'string' && x.token === token && x.exp > Date.now() / 1000); return i ? { role: i.role, exp: i.exp } : null; },
    acceptInvite(req, token, user, pass) {
      const t = throttle(req); if (t.locked) return { error: '실패가 많아 10분간 잠겼습니다' };
      const l = db.kv.get('invites') || [];
      const i = l.find((x) => typeof token === 'string' && x.token === token && x.exp > Date.now() / 1000);
      if (!i) { t.fail(); return { error: '초대가 만료되었거나 이미 쓰였습니다' }; }
      if (!/^[\w.@-]{3,32}$/.test(user || '')) return { error: '아이디는 영문·숫자 3~32자' };
      if (String(pass || '').length < 8 || String(pass).length > 200) return { error: '비밀번호는 8~200자' };
      if (user === db.kv.get('admin')?.user || users().some((x) => x.user === user)) return { error: '이미 있는 아이디입니다' };
      const salt = crypto.randomBytes(16).toString('hex');
      saveUsers([...users(), { user, role: i.role, salt, hash: hash(pass, salt), created: Math.floor(Date.now() / 1000), v: 0 }]);
      db.kv.set('invites', l.filter((x) => x !== i));   // 한 번만
      t.ok(); log('가족 계정 생성', user, i.role);
      return { cookie: cookieFor(req, user, i.role), role: i.role };
    },
    users: () => users().map(({ user, role, created, disabled }) => ({ user, role, created, disabled: !!disabled })),
    setUser(user, patch) {
      const l = users(); const f = l.find((x) => x.user === user); if (!f) return false;
      if ('disabled' in patch) f.disabled = !!patch.disabled;
      if (patch.role && ROLES.includes(patch.role)) f.role = patch.role;
      f.v = (f.v || 0) + 1;   // 기존 로그인 끊기
      saveUsers(l); return true;
    },
    removeUser(user) { const l = users(); const n = l.filter((x) => x.user !== user); saveUsers(n); return n.length !== l.length; },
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
