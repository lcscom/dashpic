'use strict';
// 알림: DB 기록 + 뷰어 실시간(SSE) + 선택적 외부 푸시(ntfy / 일반 웹훅)
//   NTFY_URL=https://ntfy.sh/<비밀토픽>  → 폰 ntfy 앱으로 푸시
//   WEBHOOK_URL=https://...              → JSON POST (Slack·Discord·자체 봇 등)
const { now } = require('./util');

function create({ db, broadcast, env, log }) {
  const ins = db.prepare('INSERT INTO alerts(ts, type, level, title, detail, lat, lon, clip) VALUES(?,?,?,?,?,?,?,?)');
  const recent = new Map(); // dedupe key -> ts

  async function push(a) {
    const base = env.PUBLIC_URL || '';
    const link = a.clip ? `${base}/#clip=${encodeURIComponent(a.clip)}` : base;
    const tasks = [];
    if (env.NTFY_URL) {
      tasks.push(fetch(env.NTFY_URL, {
        method: 'POST', body: a.detail ? `${a.title}\n${a.detail}` : a.title,
        headers: {
          Title: encodeURIComponent('대시픽'), Priority: a.level === 'critical' ? '5' : a.level === 'warn' ? '4' : '3',
          Tags: a.level === 'critical' ? 'rotating_light' : a.level === 'warn' ? 'warning' : 'car', Click: link,
          ...(env.NTFY_TOKEN ? { Authorization: `Bearer ${env.NTFY_TOKEN}` } : {}),
        },
      }));
    }
    if (env.WEBHOOK_URL) {
      tasks.push(fetch(env.WEBHOOK_URL, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...a, text: `[대시픽] ${a.title}${a.detail ? ' — ' + a.detail : ''}`, link }) }));
    }
    for (const r of await Promise.allSettled(tasks)) if (r.status === 'rejected') log('알림 전송 실패', r.reason?.message);
  }

  /**
   * @param a {type, level: info|warn|critical, title, detail?, lat?, lon?, clip?, ts?, dedupe?: 초, key?}
   */
  function raise(a) {
    const ts = a.ts || now();
    const key = a.key || `${a.type}:${a.title}`;
    const win = a.dedupe ?? 60;
    if (win > 0 && recent.has(key) && ts - recent.get(key) < win) return null;
    recent.set(key, ts);
    if (recent.size > 500) for (const [k, t] of recent) if (ts - t > 3600) recent.delete(k);
    const r = ins.run(ts, a.type, a.level || 'info', a.title, a.detail || null, a.lat ?? null, a.lon ?? null, a.clip || null);
    const row = { id: Number(r.lastInsertRowid), ts, type: a.type, level: a.level || 'info', title: a.title, detail: a.detail || null, lat: a.lat ?? null, lon: a.lon ?? null, clip: a.clip || null };
    broadcast({ t: 'alert', ...row });
    log('알림', row.level, row.title, row.detail || '');
    if (!a.silent) push(row).catch(() => {});
    return row;
  }

  return { raise };
}

module.exports = { create };
