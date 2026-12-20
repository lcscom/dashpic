'use strict';
// 관리자 계정(DB 저장, scrypt 해시) + 서명 쿠키 세션 + 첫 실행 설정 코드.
//  - 첫 실행: 관리자 계정이 없으면 /setup 에서 설정 코드(설치 화면·'dashpic setup-code'로 확인)로 계정 생성
//  - 폰: Bearer 폰 토큰(관리 UI에서 QR로 전달·재발급)
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const totp = require('./totp');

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
  // ---------- 5차 4 로그인 기기(세션) 목록: 서버에 기록해 두고 원격 로그아웃 ----------
  let sessCache = null;
  const sessList = () => (sessCache ??= (db.kv.get('sessions') || []).filter((x) => x.exp > Date.now() / 1000));
  const saveSess = (l) => { sessCache = l.slice(-200); db.kv.set('sessions', sessCache); };
  const uaShort = (req) => String(req?.headers?.['user-agent'] || '').replace(/[^\x20-\x7e]/g, '').slice(0, 160);
  function issue(user, role = 'admin', req = null) {
    const v = role === 'admin' ? 0 : (users().find((x) => x.user === user)?.v || 0);   // 계정 정지·삭제 시 v를 올려 기존 세션 무효화
    const t = Math.floor(Date.now() / 1000), exp = t + DAYS * 86400, sid = crypto.randomBytes(12).toString('base64url');
    saveSess([...sessList(), { id: sid, u: user, r: role, ua: uaShort(req), ip: req ? ip(req) : '', created: t, last: t, exp }]);
    if (req && api.onLogin) try { api.onLogin({ user, role, ua: req.headers['user-agent'] || '', ip: ip(req) }); } catch {}   // 새 기기 로그인 알림
    const body = Buffer.from(JSON.stringify({ u: user, r: role, v, sid, exp })).toString('base64url');
    return `${body}.${sign(body)}`;
  }
  function touchSess(sid, req) {
    const l = sessList(), x = l.find((y) => y.id === sid); if (!x) return false;
    const t = Math.floor(Date.now() / 1000);
    const idle = typeof api?.idleSec === 'function' ? api.idleSec() : 0;
    if (idle > 0 && t - x.last > idle + 300) { dropSess((y) => y.id === sid); return 'idle'; }   // 유휴 만료(기록이 5분 단위라 5분 여유)
    if (t - x.last > 300) { x.last = t; x.ip = ip(req); saveSess(l); }   // 5분에 한 번만 기록
    return true;
  }
  const dropSess = (pred) => { const l = sessList(); const n = l.filter((x) => !pred(x)); saveSess(n); return l.length - n.length; };
  function verify(tok) {
    if (!tok || typeof tok !== 'string' || tok.length > 2000 || !tok.includes('.')) return null;
    const [body, mac] = tok.split('.');
    if (!eq(mac, sign(body))) return null;
    let o; try { o = JSON.parse(Buffer.from(body, 'base64url').toString()); } catch { return null; }
    if (!(o.exp > Date.now() / 1000)) return null;
    if (!o.sid || !sessList().some((x) => x.id === o.sid)) return null;   // 원격 로그아웃·만료된 기기
    o.r = o.r || 'admin';
    if (o.r !== 'admin') { const f = users().find((x) => x.user === o.u); if (!f || f.disabled || (f.v || 0) !== (o.v || 0) || f.role !== o.r) return null; }
    else if (o.u !== db.kv.get('admin')?.user) return null;
    return o;
  }
  const dec = (v) => { try { return decodeURIComponent(v); } catch { return v; } };
  const cookies = (req) => Object.fromEntries(String(req.headers.cookie || '').split(';').map((p) => { const i = p.indexOf('='); return i > 0 ? [p.slice(0, i).trim(), dec(p.slice(i + 1).trim())] : null; }).filter(Boolean));
  const ip = (req) => String(req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '');
  const isHttps = (req) => /https/.test(String(req.headers['x-forwarded-proto'] || req.headers['cf-visitor'] || ''));
  const cookieFor = (req, user, role) => `dp_s=${issue(user, role, req)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${DAYS * 86400}${isHttps(req) ? '; Secure' : ''}`;
  // 2단계 인증 대기(비밀번호까지 맞음): 5분짜리 서명 쿠키
  const pendingCookie = (req, user) => { const body = Buffer.from(JSON.stringify({ p: user, exp: Math.floor(Date.now() / 1000) + 300 })).toString('base64url');
    return `dp_p=${body}.${sign('p:' + body)}; Path=/login; HttpOnly; SameSite=Strict; Max-Age=300${isHttps(req) ? '; Secure' : ''}`; };
  const pendingOf = (req) => { const t = cookies(req).dp_p; if (!t || t.length > 500 || !t.includes('.')) return null; const [b, m] = t.split('.');
    if (!eq(m, sign('p:' + b))) return null; try { const o = JSON.parse(Buffer.from(b, 'base64url').toString()); return o.exp > Date.now() / 1000 ? o.p : null; } catch { return null; } };
  const clearPending = 'dp_p=; Path=/login; HttpOnly; SameSite=Strict; Max-Age=0';

  // ---------- 5차 4 관리자 2단계 인증(TOTP + 복구 코드) ----------
  const tf = () => db.kv.get('admin2fa') || { enabled: false };
  const rhash = (c) => crypto.createHash('sha256').update('dp-rc:' + String(c).replace(/[\s-]/g, '').toLowerCase()).digest('hex');
  /** 코드 확인(인증 앱 6자리 또는 복구 코드 한 번) */
  function check2fa(code) {
    const f = tf(); if (!f.enabled) return true;
    const k = totp.check(f.secret, code, Date.now(), f.last ?? -1);
    if (k >= 0) { db.kv.set('admin2fa', { ...f, last: k }); return true; }
    const h = rhash(code), i = (f.recovery || []).indexOf(h);
    if (String(code || '').replace(/[\s-]/g, '').length >= 10 && i >= 0) { f.recovery.splice(i, 1); db.kv.set('admin2fa', f); log('복구 코드로 로그인(남은 ' + f.recovery.length + '개)'); return true; }
    return false;
  }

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

  const api = {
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
      if (o) { if (touchSess(o.sid, req) === 'idle') return null; return { user: o.u, role: o.r, sid: o.sid }; }
      const h = String(req.headers.authorization || '');
      // Basic 인증(스크립트용)은 2단계 인증을 건너뛰므로, 2단계 인증을 켜면 쓰지 않는다
      if (/^Basic .{1,1000}$/.test(h) && !tf().enabled && checkBasic(req, h)) return { user: db.kv.get('admin')?.user, role: 'admin' };
      return null;
    },
    viewer(req) {
      if (verify(cookies(req).dp_s)) return true;
      const h = String(req.headers.authorization || '');
      if (/^Basic .{1,1000}$/.test(h) && !tf().enabled) return checkBasic(req, h);
      return false;
    },
    user: () => db.kv.get('admin')?.user || null,
    login(req, user, pass) {
      const t = throttle(req); if (t.locked) return { locked: true };
      if (checkPass(user, pass)) {
        t.ok();
        if (tf().enabled) return { pending: pendingCookie(req, user) };   // 다음: 인증 코드
        return { cookie: cookieFor(req, user, 'admin') };
      }
      const f = checkFamily(user, pass);
      if (f) { t.ok(); return { cookie: cookieFor(req, user, f.role), role: f.role }; }
      t.fail(); return { fail: true };
    },
    /** 2단계: 비밀번호를 맞힌 뒤 5분 안에 인증 코드 */
    loginOtp(req, code) {
      const t = throttle(req); if (t.locked) return { locked: true };
      const user = pendingOf(req);
      if (!user || user !== db.kv.get('admin')?.user) return { expired: true };
      if (!check2fa(code)) { t.fail(); return { fail: true }; }
      t.ok(); return { cookie: cookieFor(req, user, 'admin') };
    },
    clearPending,
    twoFactor: () => { const f = tf(); return { enabled: !!f.enabled, recoveryLeft: (f.recovery || []).length, since: f.since || null }; },
    /** 설정 시작: 새 비밀값(아직 켜지 않음) */
    setup2fa() {
      const secret = totp.newSecret();
      db.kv.set('admin2faPending', { secret, exp: Math.floor(Date.now() / 1000) + 900 });
      return { secret, uri: totp.uri(secret, db.kv.get('admin')?.user || 'admin') };
    },
    /** 인증 앱이 만든 코드로 확인되면 켠다 → 복구 코드 10개(한 번만 보여 줌) */
    enable2fa(code) {
      const p = db.kv.get('admin2faPending');
      if (!p || p.exp < Date.now() / 1000) return { error: '설정 시간이 지났습니다. 다시 시작하세요' };
      const k = totp.check(p.secret, code);
      if (k < 0) return { error: '인증 코드가 맞지 않습니다(폰 시간이 맞는지 확인)' };
      const rec = Array.from({ length: 10 }, () => { const h = crypto.randomBytes(6).toString('hex'); return h.slice(0, 4) + '-' + h.slice(4, 8) + '-' + h.slice(8); });
      db.kv.set('admin2fa', { enabled: true, secret: p.secret, last: k, recovery: rec.map(rhash), since: Math.floor(Date.now() / 1000) });
      db.kv.set('admin2faPending', null);
      log('관리자 2단계 인증 켬');
      return { recovery: rec };
    },
    /** 끄기: 비밀번호 + 지금 코드(또는 복구 코드) */
    disable2fa(req, pass, code) {
      const t = throttle(req); if (t.locked) return { error: '실패가 많아 10분간 잠겼습니다' };
      const a = db.kv.get('admin');
      if (!a || !eq(hash(pass, a.salt), a.hash) || !check2fa(code)) { t.fail(); return { error: '비밀번호 또는 인증 코드가 맞지 않습니다' }; }
      db.kv.set('admin2fa', { enabled: false }); log('관리자 2단계 인증 끔');
      return { ok: true };
    },
    // ---------- 로그인 기기 ----------
    sessions: (cur) => sessList().map((x) => ({ id: x.id, user: x.u, role: x.r, ua: x.ua, ip: x.ip, created: x.created, last: x.last, current: x.id === cur })).sort((a, b) => b.last - a.last),
    revoke(id, cur) {
      if (id === 'others') return dropSess((x) => x.id !== cur);
      return dropSess((x) => x.id === id);
    },
    logout(req) { const o = verify(cookies(req).dp_s); if (o?.sid) dropSess((x) => x.id === o.sid); },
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
      saveUsers(l); dropSess((x) => x.u === user && x.r !== 'admin'); return true;
    },
    removeUser(user) { const l = users(); const n = l.filter((x) => x.user !== user); saveUsers(n); dropSess((x) => x.u === user && x.r !== 'admin'); return n.length !== l.length; },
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
      saveSess([]);
      return { cookie: cookieFor(req, a.user) };
    },
    /** 호스트에서 'dashpic reset-admin' 실행 시: 계정을 지우고 새 설정 코드를 만든다 */
    resetAdmin() { db.kv.set('admin', null); db.kv.set('admin2fa', { enabled: false }); db.kv.set('setupCode', null); settings.rotateSessionSecret(); saveSess([]); return ensureSetupCode(); },
    logoutCookie: 'dp_s=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
  };
  return api;
}

module.exports = { create };
