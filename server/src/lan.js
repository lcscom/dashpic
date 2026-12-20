'use strict';
// 집 내부망 우선 연결
//  - 내부망 요청 판별: Cloudflare를 거치지 않았고(cf-ray·cf-connecting-ip 없음) 보낸 주소가 사설 IP
//  - 같은 집에서 공개 주소(Cloudflare)로 들어온 사람 판별: 그 사람의 공인 IP == 서버의 공인 IP
//  - 내부 주소: 관리 설정(lanUrl) 또는 에이전트가 알려준 VM 내부망 IP:8080
const net = require('net');

function isPrivate(ip) {
  ip = String(ip || '').replace(/^::ffff:/, '');
  const v = net.isIP(ip);
  if (v === 4) { const [a, b] = ip.split('.').map(Number); return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127); }
  if (v === 6) return ip === '::1' || /^f[cd]/i.test(ip) || /^fe[89ab]/i.test(ip);
  return false;
}
/** Cloudflare 터널을 거친 요청은 언제나 cf-ray가 붙는다(밖에서 위조해도 Cloudflare가 덮어씀) */
const isLanReq = (req) => !req.headers['cf-ray'] && !req.headers['cf-connecting-ip'] && isPrivate(req.socket?.remoteAddress);

function create({ cfg, control, log, fetchImpl = (...a) => fetch(...a), now = () => Date.now() }) {
  let egress = { v4: null, v6: null, at: 0 };
  async function refreshEgress() {
    const get = async (url) => { try { const r = await fetchImpl(url, { signal: AbortSignal.timeout(5000) }); const t = await r.text(); return /^ip=(.+)$/m.exec(t)?.[1]?.trim() || null; } catch { return null; } };
    const [v4, v6] = await Promise.all([get('https://1.1.1.1/cdn-cgi/trace'), get('https://[2606:4700:4700::1111]/cdn-cgi/trace')]);
    if (v4 || v6) egress = { v4: v4 || egress.v4, v6: v6 || egress.v6, at: now() };
    return egress;
  }
  /** 에이전트가 알려준 VM 내부망 IP들 */
  const hostLan = () => { const s = control?.status?.() || {}; return Array.isArray(s.lan) ? s.lan.filter((x) => net.isIP(x) === 4 && isPrivate(x)).slice(0, 4) : []; };
  function lanUrl() {
    const c = cfg();
    if (c.lanUrl) return c.lanUrl.replace(/\/$/, '');
    const ip = hostLan()[0]; return ip ? `http://${ip}:${c.lanPort || 8080}` : null;
  }
  /** 이 사람이 같은 집(같은 공인 IP)에서 공개 주소로 들어왔나 */
  function sameHome(req) {
    const ip = String(req.headers['cf-connecting-ip'] || '');
    if (!ip) return false;
    if (egress.v4 && ip === egress.v4) return true;
    if (egress.v6 && net.isIP(ip) === 6) { const p = (x) => x.split(':').slice(0, 4).join(':'); return p(ip) === p(egress.v6); }   // 같은 /64
    return false;
  }
  function info(req) {
    const lan = isLanReq(req), url = lanUrl();
    return { lan, url, same: !lan && !!url && sameHome(req), prefer: cfg().lanPrefer !== false };
  }
  return { isLanReq, isPrivate, hostLan, lanUrl, sameHome, info, refreshEgress, egress: () => egress };
}
module.exports = { create, isPrivate, isLanReq };
