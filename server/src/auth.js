'use strict';
// 뷰어 로그인: 서명 쿠키 세션(테슬라 브라우저·모바일에서 Basic 팝업 없이 쓰기 위함). 스크립트용 Basic 인증도 허용.
const crypto = require('crypto');

function create(env) {
  const secret = crypto.createHash('sha256').update(env.SESSION_SECRET || `${env.AGENT_TOKEN}|${env.VIEW_PASS}`).digest();
  const DAYS = +(env.SESSION_DAYS || 30);
  const tries = new Map(); // ip -> {n, until}

  const eq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
  const sign = (s) => crypto.createHmac('sha256', secret).update(s).digest('base64url');

  function issue(user) {
    const body = Buffer.from(JSON.stringify({ u: user, exp: Math.floor(Date.now() / 1000) + DAYS * 86400 })).toString('base64url');
    return `${body}.${sign(body)}`;
  }
  function verify(tok) {
    if (!tok || !tok.includes('.')) return null;
    const [body, mac] = tok.split('.');
    if (!eq(mac, sign(body))) return null;
    try { const o = JSON.parse(Buffer.from(body, 'base64url').toString()); return o.exp > Date.now() / 1000 ? o : null; } catch { return null; }
  }
  function cookies(req) {
    const out = {};
    for (const p of (req.headers.cookie || '').split(';')) { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); }
    return out;
  }
  const ip = (req) => (req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '').toString();

  return {
    agent(req) { return eq(req.headers.authorization || '', `Bearer ${env.AGENT_TOKEN}`); },
    viewer(req) {
      if (verify(cookies(req).dp_s)) return true;
      const basic = 'Basic ' + Buffer.from(`${env.VIEW_USER}:${env.VIEW_PASS}`).toString('base64');
      return eq(req.headers.authorization || '', basic);
    },
    /** 로그인 시도. 성공 시 Set-Cookie 값, 실패 시 null. 같은 IP 10회 실패 → 10분 잠금 */
    login(req, user, pass) {
      const k = ip(req), t = tries.get(k) || { n: 0, until: 0 };
      if (t.until > Date.now()) return { locked: true };
      if (eq(user, env.VIEW_USER) && eq(pass, env.VIEW_PASS)) {
        tries.delete(k);
        const secure = (req.headers['x-forwarded-proto'] || req.headers['cf-visitor'] || '').includes('https') ? '; Secure' : '';
        return { cookie: `dp_s=${issue(user)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${DAYS * 86400}${secure}` };
      }
      t.n++; if (t.n >= 10) { t.until = Date.now() + 600e3; t.n = 0; }
      tries.set(k, t);
      return { fail: true };
    },
    logoutCookie: 'dp_s=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
  };
}

module.exports = { create };
