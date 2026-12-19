'use strict';
// 브라우저 웹 푸시(Web Push, VAPID) — ntfy 앱 없이 휴대폰·PC 브라우저로 바로 알림
//   VAPID 키는 처음 실행 때 만들어 DB(kv)에 둔다. 구독은 로그인한 사용자별로 저장, 만료(404·410)되면 지운다.
const webpush = require('web-push');
const { now } = require('./util');

function create({ db, cfg, log }) {
  let keys = db.kv.get('vapid');
  if (!keys?.publicKey) { keys = webpush.generateVAPIDKeys(); db.kv.set('vapid', keys); }
  const subs = () => db.kv.get('pushSubs') || [];
  const save = (l) => db.kv.set('pushSubs', l.slice(-50));
  const valid = (s) => s && typeof s.endpoint === 'string' && /^https:\/\/[\w.-]+(:\d+)?\//.test(s.endpoint) && s.endpoint.length < 1000
    && typeof s.keys?.p256dh === 'string' && typeof s.keys?.auth === 'string' && s.keys.p256dh.length < 200 && s.keys.auth.length < 100;

  function subscribe(sub, user, level = 'warn') {
    if (!valid(sub)) throw new Error('구독 정보가 올바르지 않습니다');
    const l = subs().filter((x) => x.endpoint !== sub.endpoint);
    l.push({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, user: String(user || '').slice(0, 64), level: ['info', 'warn', 'critical'].includes(level) ? level : 'warn', ts: now() });
    save(l);
    return l.length;
  }
  function unsubscribe(endpoint) { const l = subs(); const n = l.filter((x) => x.endpoint !== endpoint); save(n); return l.length - n.length; }
  /** 사용자 계정이 지워지면 그 사람의 구독도 */
  function dropUser(user) { save(subs().filter((x) => x.user !== user)); }

  const RANK = { info: 0, warn: 1, critical: 2 };
  async function send(a) {
    const list = subs().filter((s) => RANK[a.level] >= RANK[s.level || 'warn']);
    if (!list.length) return [];
    const base = cfg().publicUrl || '';
    const payload = JSON.stringify({ title: a.level === 'critical' ? `🚨 ${a.title}` : a.title, body: a.detail || '', tag: a.type, url: a.clip ? `${base}/#clip=${encodeURIComponent(a.clip)}` : a.link ? `${base}/#${a.link}` : base || '/', image: a.image || undefined, ts: a.ts });
    const opts = { vapidDetails: { subject: base.startsWith('https://') ? base : 'mailto:admin@dashpic.local', publicKey: keys.publicKey, privateKey: keys.privateKey },
      TTL: a.level === 'critical' ? 86400 : 3600, urgency: a.level === 'critical' ? 'high' : 'normal', timeout: 10000 };
    const gone = new Set();
    const res = await Promise.allSettled(list.map((s) => webpush.sendNotification(s, payload, opts)));
    res.forEach((r, i) => { if (r.status === 'rejected') { const c = r.reason?.statusCode; if (c === 404 || c === 410) gone.add(list[i].endpoint); else log('웹 푸시 실패', c || r.reason?.message); } });
    if (gone.size) save(subs().filter((x) => !gone.has(x.endpoint)));
    return res.map((r) => ({ target: '웹 푸시', ok: r.status === 'fulfilled', detail: r.status === 'fulfilled' ? `HTTP ${r.value.statusCode}` : String(r.reason?.statusCode || r.reason?.message) }));
  }
  const list = () => subs().map((s) => ({ user: s.user, level: s.level, ts: s.ts, host: (() => { try { return new URL(s.endpoint).host; } catch { return ''; } })(), id: s.endpoint.slice(-12) }));
  return { publicKey: () => keys.publicKey, subscribe, unsubscribe, dropUser, send, list };
}
module.exports = { create };
