'use strict';
// 알림: DB 기록 + 뷰어 실시간(SSE) + 선택적 외부 푸시(ntfy / 일반 웹훅)
//   관리 UI에서 ntfy 주소(폰 ntfy 앱 푸시) 또는 웹훅(JSON POST)을 설정
const { now } = require('./util');

function create({ db, broadcast, cfg, log }) {
  const sinks = [];   // 추가 전송처(웹 푸시 등): async (row) => [{target, ok, detail}]
  const ins = db.prepare('INSERT INTO alerts(ts, type, level, title, detail, lat, lon, clip) VALUES(?,?,?,?,?,?,?,?)');
  const recent = new Map(); // dedupe key -> ts

  async function push(a) {
    const env = cfg();
    const base = env.publicUrl || '';
    const link = a.clip ? `${base}/#clip=${encodeURIComponent(a.clip)}` : a.link ? `${base}/#${a.link}` : base;
    const image = a.image && base ? base + a.image : null;   // 서명된 사진 주소(로그인 없이 그 한 장만, 3일)
    const tasks = [];
    if (env.ntfyUrl) {
      tasks.push(fetch(env.ntfyUrl, {
        method: 'POST', signal: AbortSignal.timeout(10000), body: a.detail ? `${a.title}\n${a.detail}` : a.title,
        headers: {
          Title: encodeURIComponent('대시픽'), Priority: a.level === 'critical' ? '5' : a.level === 'warn' ? '4' : '3',
          Tags: a.level === 'critical' ? 'rotating_light' : a.level === 'warn' ? 'warning' : 'car', Click: link, ...(image ? { Attach: image, Filename: 'dashpic.jpg' } : {}),
          ...(env.ntfyToken ? { Authorization: `Bearer ${env.ntfyToken}` } : {}),
        },
      }));
    }
    if (env.webhookUrl) {
      tasks.push(fetch(env.webhookUrl, { method: 'POST', signal: AbortSignal.timeout(10000), headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...a, image, text: `[대시픽] ${a.title}${a.detail ? ' — ' + a.detail : ''}`, link }) }));
    }
    const names = [env.ntfyUrl && 'ntfy', env.webhookUrl && '웹훅'].filter(Boolean);
    const extra = (await Promise.allSettled(sinks.map((f) => f(a)))).flatMap((r) => (r.status === 'fulfilled' ? r.value || [] : []));
    const res = await Promise.allSettled(tasks);
    return [...extra, ...res.map((r, i) => {
      const ok = r.status === 'fulfilled' && r.value.ok;
      if (!ok) log('알림 전송 실패', names[i], r.reason?.message || r.value?.status);
      return { target: names[i], ok, detail: r.status === 'fulfilled' ? `HTTP ${r.value.status}` : r.reason?.message };
    })];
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
    if (recent.size > 500) for (const [k, t] of recent) if (ts - t > 86400) recent.delete(k);
    if (recent.size > 5000) recent.clear();   // 상한(메모리 보호)
    const level = ['info', 'warn', 'critical'].includes(a.level) ? a.level : 'info';
    const title = String(a.title || '').slice(0, 200), detail = a.detail ? String(a.detail).slice(0, 1000) : null;
    const fin = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const r = ins.run(ts, String(a.type), level, title, detail, fin(a.lat), fin(a.lon), a.clip ? String(a.clip).slice(0, 64) : null);
    const row = { id: Number(r.lastInsertRowid), ts, type: String(a.type), level, title, detail, lat: fin(a.lat), lon: fin(a.lon), clip: a.clip ? String(a.clip).slice(0, 64) : null };
    broadcast({ t: 'alert', ...row });
    log('알림', row.level, row.title, row.detail || '');
    const why = a.silent ? null : held(row);
    if (why) row.held = why;
    else if (!a.silent) push(row).catch(() => {});
    return row;
  }
  /** 바깥으로 보내지 않을 이유: 방해 금지 시간(긴급은 예외) · 이 종류 잠시 끔 — 기록·화면 알림은 그대로 */
  function held(row) {
    const c = cfg(), t = row.ts;
    const mute = db.kv.get('alertMute') || {}, m = mute[row.type];
    if (m && (m === -1 || m > t)) return '이 종류 알림 끔';
    if (row.level !== 'critical' && c.quietFrom && c.quietTo) {
      const hm = new Date((t + 9 * 3600) * 1000).toISOString().slice(11, 16);
      const inQ = c.quietFrom <= c.quietTo ? hm >= c.quietFrom && hm < c.quietTo : hm >= c.quietFrom || hm < c.quietTo;
      if (inQ) return '방해 금지 시간';
    }
    return null;
  }
  /** 종류별 알림 끄기: hours>0 그 시간만, -1 계속, 0 다시 켬 */
  function mute(type, hours) {
    type = String(type || '').slice(0, 40); if (!type) throw new Error('알림 종류가 필요합니다');
    const m = db.kv.get('alertMute') || {};
    if (!hours) delete m[type]; else m[type] = hours === -1 ? -1 : now() + Math.min(24 * 365, Math.max(1, +hours)) * 3600;
    db.kv.set('alertMute', m); return mutes();
  }
  const mutes = () => { const t = now(); return Object.fromEntries(Object.entries(db.kv.get('alertMute') || {}).filter(([, v]) => v === -1 || v > t)); };

  return { raise, held, mute, mutes, addSink: (f) => sinks.push(f), test: (row) => push({ id: 0, ts: Math.floor(Date.now() / 1000), type: 'test', level: 'warn', title: '대시픽 테스트 알림', detail: '알림 설정이 정상입니다', ...row }) };
}

module.exports = { create };
