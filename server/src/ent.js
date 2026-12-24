'use strict';
// 엔터프라이즈 운영 기능
//  1 감사 로그: 누가·언제·어디서·무엇을(바꾸는 요청 전부 + 로그인 성공/실패 + 내보내기) — 검색·CSV
//  2 API 토큰: 스크립트·외부 연동용 개인 토큰(읽기 / 쓰기 / 지표만), 만료·마지막 사용·폐기, 해시로만 저장
//  3 /metrics: Prometheus 형식 운영 지표(폰·대시캠·녹화·분석 대기·디스크·알림)
//  4 Slack·Teams·Discord·서명 웹훅 알림(등급 거르기)
//  5 관리자 IP 허용 목록(CIDR) — 자기 잠금 방지
//  6 세션 유휴 만료
//  7 설정 백업·복원(JSON, 비밀값 가림 선택)
//  8 가용성 리포트: 구성 요소별 하루 가동률(1분 표본)
//  9 법적 보존(Legal hold): 증거 패키지 삭제 막기
// 10 운영 공지 배너(점검 안내 등) — 모든 화면 위에
const crypto = require('crypto');
const net = require('net');

const SECRET_KEYS = /(token|secret|key|pass|apiKey|webhook|ntfy)/i;

function create({ db, cfg, settings, log, alerts, guard, now = () => Math.floor(Date.now() / 1000) }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, user TEXT, role TEXT, ip TEXT, method TEXT, path TEXT, status INTEGER, detail TEXT);
    CREATE INDEX IF NOT EXISTS audit_ts ON audit(ts);
    CREATE TABLE IF NOT EXISTS pat (id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL, scope TEXT NOT NULL, created INTEGER NOT NULL, exp INTEGER, last INTEGER, last_ip TEXT, revoked INTEGER NOT NULL DEFAULT 0, by TEXT);
    CREATE TABLE IF NOT EXISTS avail (day TEXT NOT NULL, comp TEXT NOT NULL, ok INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, comp));
  `);
  const kstDay = (t) => new Date((t + 9 * 3600) * 1000).toISOString().slice(0, 10);
  const clip = (s, n) => String(s ?? '').replace(/[\u0000-\u001f]/g, ' ').slice(0, n);

  // ---------- 1 감사 로그 ----------
  const insA = db.prepare('INSERT INTO audit (ts, user, role, ip, method, path, status, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  function audit({ user, role, ip, method, path, status, detail }) {
    try { insA.run(now(), clip(user, 60), clip(role, 20), clip(ip, 64), clip(method, 8), clip(String(path || '').replace(/([?&](token|key|pass|secret)=)[^&]*/gi, '$1***'), 200), status | 0, clip(detail, 300)); } catch (e) { log('감사 로그 기록 오류', e.message); }
  }
  /** 이 요청을 감사 로그에 남길지: 바꾸는 요청 전부 + 내보내기·다운로드 같은 민감한 읽기 */
  const SENSITIVE_GET = /^\/api\/(report-video|recs\/export|frames\/export|admin\/settings\/export|admin\/audit|journal\/.*csv|logbook)/;
  const shouldAudit = (method, p) => (method !== 'GET' && method !== 'HEAD' && !/^\/(internal|webrtc|api\/stream)\//.test(p) && p !== '/api/push/subscribe') || (method === 'GET' && SENSITIVE_GET.test(p));
  function auditList({ q = '', user = '', from = 0, to = 0, limit = 200 } = {}) {
    const w = [], a = [];
    if (from) { w.push('ts >= ?'); a.push(from); }
    if (to) { w.push('ts < ?'); a.push(to); }
    if (user) { w.push('user = ?'); a.push(user); }
    if (q) { w.push('(path LIKE ? OR detail LIKE ? OR ip LIKE ?)'); a.push(`%${q}%`, `%${q}%`, `%${q}%`); }
    return db.prepare(`SELECT * FROM audit ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY ts DESC, id DESC LIMIT ?`).all(...a, Math.min(5000, Math.max(1, limit)));
  }
  const csvCell = (v) => { const s = String(v ?? ''); return /[",\n]|^[=+\-@]/.test(s) ? `"${(/^[=+\-@]/.test(s) ? "'" : '') + s.replace(/"/g, '""')}"` : s; };   // 엑셀 수식 주입 막기
  function auditCsv(o) {
    const rows = auditList({ ...o, limit: 5000 });
    return '\ufeff' + ['시각(KST),사용자,역할,IP,방식,경로,결과,내용', ...rows.map((r) => [new Date((r.ts + 9 * 3600) * 1000).toISOString().slice(0, 19).replace('T', ' '), r.user, r.role, r.ip, r.method, r.path, r.status, r.detail].map(csvCell).join(','))].join('\r\n');
  }
  const auditPrune = () => db.prepare('DELETE FROM audit WHERE ts < ?').run(now() - Math.max(30, cfg().auditDays) * 86400).changes;

  // ---------- 2 API 토큰 ----------
  const SCOPES = { read: '읽기(GET)', write: '읽기·쓰기(관리 제외)', metrics: '/metrics만' };
  const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
  function createToken({ name, scope = 'read', days = 90, by = '' }) {
    name = clip(name, 40).trim(); if (!name) throw new Error('토큰 이름이 필요합니다');
    if (!SCOPES[scope]) throw new Error('범위는 read·write·metrics 중 하나');
    days = Math.round(+days); if (!(days >= 0 && days <= 3650)) throw new Error('만료는 0(없음)~3650일');
    if (db.prepare('SELECT COUNT(*) n FROM pat WHERE revoked = 0').get().n >= 50) throw new Error('토큰은 50개까지');
    const id = crypto.randomBytes(6).toString('hex'), secret = crypto.randomBytes(24).toString('base64url');
    const token = `dp_pat_${id}_${secret}`;
    db.prepare('INSERT INTO pat (id, name, hash, scope, created, exp, by) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, name, sha(token), scope, now(), days ? now() + days * 86400 : null, clip(by, 60));
    return { id, token, name, scope, exp: days ? now() + days * 86400 : null };
  }
  const tokens = () => db.prepare('SELECT id, name, scope, created, exp, last, last_ip, revoked, by FROM pat ORDER BY created DESC').all();
  const revokeToken = (id) => db.prepare('UPDATE pat SET revoked = 1 WHERE id = ?').run(String(id)).changes;
  /** Authorization: Bearer dp_pat_… → 세션 비슷한 것 / { error } / null(토큰 아님) */
  function tokenSession(req, ip) {
    const m = /^Bearer (dp_pat_([0-9a-f]{12})_[A-Za-z0-9_-]{20,60})$/.exec(String(req.headers.authorization || ''));
    if (!m) return null;
    const r = db.prepare('SELECT * FROM pat WHERE id = ?').get(m[2]);
    if (!r || r.revoked || !crypto.timingSafeEqual(Buffer.from(r.hash), Buffer.from(sha(m[1])))) return { error: '토큰이 맞지 않거나 폐기됨' };
    if (r.exp && r.exp < now()) return { error: '토큰 만료' };
    if (!r.last || now() - r.last > 60) db.prepare('UPDATE pat SET last = ?, last_ip = ? WHERE id = ?').run(now(), clip(ip, 64), r.id);
    return { user: 'token:' + r.name, role: 'admin', token: r.id, scope: r.scope };
  }
  /** 토큰 범위로 이 요청을 막을지(막으면 이유) */
  function tokenDeny(scope, method, p) {
    if (scope === 'metrics') return p === '/metrics' ? null : '이 토큰은 /metrics만';
    if (p.startsWith('/api/admin') || p === '/api/me/password' || p.startsWith('/garage')) return '토큰으로는 관리 기능을 쓸 수 없습니다';
    if (scope === 'read' && method !== 'GET' && method !== 'HEAD') return '읽기 토큰입니다';
    return null;
  }

  // ---------- 3 /metrics ----------
  async function metrics(state) {
    const L = [];
    const g = (name, help, v, labels = '') => { if (v == null || !Number.isFinite(+v)) return; if (!L.some((x) => x.startsWith('# HELP ' + name + ' '))) L.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`); L.push(`${name}${labels} ${+v}`); };
    const t = now();
    g('dashpic_phone_connected', '폰 연결(1/0)', state.agent ? 1 : 0);
    g('dashpic_cam_online', '대시캠 Wi-Fi 연결(1/0)', state.camOnline ? 1 : 0);
    g('dashpic_phone_battery_percent', '폰 배터리(%)', state.phone?.battery);
    g('dashpic_phone_last_seen_seconds', '폰 마지막 수신 뒤 초', state.lastSeen ? t - state.lastSeen : null);
    try {
      const pl = guard ? await guard.pipeline() : null;
      for (const s of pl?.stages || []) if (s.ok != null) g('dashpic_stage_ok', '구성 요소 정상(1/0)', s.ok ? 1 : 0, `{stage="${String(s.key).replace(/[^\w-]/g, '')}"}`);
    } catch {}
    const q = (sql, ...a) => { try { return db.prepare(sql).get(...a); } catch { return null; } };
    g('dashpic_vision_queue', '분석 대기 녹화 조각', q('SELECT COUNT(*) n FROM recs WHERE state = 0 AND dur > 0')?.n);
    g('dashpic_vision_clip_queue', '원본 다시 읽기 대기', q('SELECT COUNT(*) n FROM cjobs WHERE state IN (0, 2)')?.n);
    g('dashpic_plates_24h', '24시간 번호판 판독', q('SELECT COUNT(*) n FROM plates WHERE ok = 1 AND ts >= ?', t - 86400)?.n);
    for (const lv of ['info', 'warn', 'critical']) g('dashpic_alerts_24h', '24시간 알림 수', q('SELECT COUNT(*) n FROM alerts WHERE ts >= ? AND level = ?', t - 86400, lv)?.n, `{level="${lv}"}`);
    g('dashpic_clips_on_server', '서버에 있는 클립', q('SELECT COUNT(*) n FROM clips WHERE on_server = 1')?.n);
    g('dashpic_trips_24h_km', '24시간 주행(km)', (q('SELECT COALESCE(SUM(dist_m), 0) m FROM trips WHERE start_ts >= ?', t - 86400)?.m || 0) / 1000);
    g('dashpic_audit_24h', '24시간 감사 로그', q('SELECT COUNT(*) n FROM audit WHERE ts >= ?', t - 86400)?.n);
    g('dashpic_process_resident_bytes', '허브 메모리(RSS)', process.memoryUsage().rss);
    g('dashpic_process_uptime_seconds', '허브 가동 시간', Math.round(process.uptime()));
    return L.join('\n') + '\n';
  }

  // ---------- 4 채팅 알림(Slack·Teams·Discord·서명 웹훅) ----------
  const LV = { info: 0, warn: 1, critical: 2 };
  function chatPayload(kind, a, link) {
    const icon = a.level === 'critical' ? '🚨' : a.level === 'warn' ? '⚠️' : '🚗';
    const text = `${icon} *${a.title}*${a.detail ? '\n' + a.detail : ''}${link ? `\n<${link}|대시픽에서 보기>` : ''}`;
    if (kind === 'slack') return { text, blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }] };
    if (kind === 'discord') return { content: `${icon} **${a.title}**${a.detail ? '\n' + a.detail : ''}${link ? '\n' + link : ''}`.slice(0, 1900) };
    if (kind === 'teams') return { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: { type: 'AdaptiveCard', version: '1.4', body: [{ type: 'TextBlock', text: `${icon} ${a.title}`, weight: 'Bolder', wrap: true }, ...(a.detail ? [{ type: 'TextBlock', text: a.detail, wrap: true }] : [])], actions: link ? [{ type: 'Action.OpenUrl', title: '대시픽에서 보기', url: link }] : [] } }] };
    return { event: 'alert', ts: a.ts, type: a.type, level: a.level, title: a.title, detail: a.detail || '', link };
  }
  async function chatSink(a, force = false) {
    const c = cfg(); if (!c.chatHookUrl) return [];
    if (!force && (LV[a.level] ?? 0) < (LV[c.chatHookLevel] ?? 1)) return [];
    const link = c.publicUrl ? c.publicUrl + (a.clip ? `/#clip=${encodeURIComponent(a.clip)}` : a.link ? `/#${a.link}` : '/') : null;
    const body = JSON.stringify(chatPayload(c.chatHookKind, a, link));
    const headers = { 'content-type': 'application/json' };
    if (c.chatHookKind === 'json' && c.chatHookSecret) { const ts = String(now()); headers['x-dashpic-timestamp'] = ts; headers['x-dashpic-signature'] = 'sha256=' + crypto.createHmac('sha256', c.chatHookSecret).update(ts + '.' + body).digest('hex'); }
    try {
      const r = await fetch(c.chatHookUrl, { method: 'POST', headers, body, signal: AbortSignal.timeout(10000) });
      return [{ target: '채팅(' + c.chatHookKind + ')', ok: r.ok, detail: 'HTTP ' + r.status }];
    } catch (e) { log('채팅 알림 실패', e.message); return [{ target: '채팅(' + c.chatHookKind + ')', ok: false, detail: e.message }]; }
  }

  // ---------- 5 관리자 IP 허용 목록 ----------
  function parseList(s) {
    const out = [];
    for (const raw of String(s || '').split(/[\s,]+/).filter(Boolean)) {
      const [ip, bits] = raw.split('/');
      const v = net.isIP(ip); if (!v) throw new Error('IP 형식 오류: ' + raw);
      const max = v === 4 ? 32 : 128, b = bits == null ? max : +bits;
      if (!Number.isInteger(b) || b < 0 || b > max) throw new Error('CIDR 길이 오류: ' + raw);
      out.push({ ip, bits: b, v });
    }
    return out;
  }
  const norm = (ip) => String(ip || '').replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/, '$1');
  function ipIn(ipStr, list) {
    const ip = norm(ipStr), v = net.isIP(ip); if (!v) return false;
    for (const r of list) {
      if (r.v !== v) continue;
      const bl = new net.BlockList();
      try { bl.addSubnet(r.ip, r.bits, v === 4 ? 'ipv4' : 'ipv6'); if (bl.check(ip, v === 4 ? 'ipv4' : 'ipv6')) return true; } catch {}
    }
    return false;
  }
  /** 관리자 요청을 막을지 */
  function adminIpDenied(ip) { const s = cfg().adminIpAllow; if (!s) return false; try { return !ipIn(ip, parseList(s)); } catch { return false; } }
  /** 새 목록이 지금 접속한 IP를 막으면 저장 거부(자기 잠금 방지) */
  function checkSelfLock(newList, ip) {
    if (newList == null || !String(newList).trim()) return;
    const l = parseList(newList);
    if (!ipIn(ip, l)) throw new Error(`지금 접속한 IP(${norm(ip)})가 목록에 없습니다 — 저장하면 관리 화면에 들어올 수 없게 되어 막았습니다`);
  }

  // ---------- 7 설정 백업·복원 ----------
  function exportSettings(withSecrets = false) {
    const s = { ...cfg() };
    if (!withSecrets) for (const k of Object.keys(s)) if (SECRET_KEYS.test(k) && typeof s[k] === 'string' && s[k]) s[k] = '***';
    if (s.phone && !withSecrets) s.phone = { ...s.phone };
    return { kind: 'dashpic-settings', version: 1, exported: now(), settings: s };
  }
  function importSettings(o) {
    if (!o || o.kind !== 'dashpic-settings' || typeof o.settings !== 'object') throw new Error('대시픽 설정 백업 파일이 아닙니다');
    const patch = {};
    for (const [k, v] of Object.entries(o.settings)) if (v !== '***') patch[k] = v;   // 가려진 비밀값은 지금 값 유지
    return settings.update(patch);
  }

  // ---------- 8 가용성 ----------
  const upA = db.prepare('INSERT INTO avail (day, comp, ok, total) VALUES (?, ?, ?, 1) ON CONFLICT(day, comp) DO UPDATE SET ok = ok + excluded.ok, total = total + 1');
  async function availTick() {
    if (!guard) return;
    let pl; try { pl = await guard.pipeline(); } catch { return; }
    const d = kstDay(now());
    db.exec('BEGIN');
    try {
      upA.run(d, 'hub', 1);
      for (const s of pl?.stages || []) { const id = String(s.key || '').slice(0, 20); if (id && s.ok != null) upA.run(d, id, s.ok ? 1 : 0); }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); log('가용성 기록 오류', e.message); }
  }
  function availReport(days = 30) {
    const from = kstDay(now() - (days - 1) * 86400);
    const rows = db.prepare('SELECT day, comp, ok, total FROM avail WHERE day >= ? ORDER BY day').all(from);
    const comps = {};
    for (const r of rows) { const c = (comps[r.comp] ||= { ok: 0, total: 0, days: {} }); c.ok += r.ok; c.total += r.total; c.days[r.day] = Math.round((r.ok / r.total) * 1000) / 10; }
    return { from, days, comps: Object.fromEntries(Object.entries(comps).map(([k, c]) => [k, { pct: c.total ? Math.round((c.ok / c.total) * 1000) / 10 : null, minutes: c.total, days: c.days }])) };
  }

  // ---------- 10 공지 배너 ----------
  const banner = () => { const b = db.kv.get('banner'); return b && (!b.until || b.until > now()) ? b : null; };
  function setBanner(o) {
    if (!o || !String(o.text || '').trim()) { db.kv.set('banner', null); return null; }
    const b = { text: clip(o.text, 200).trim(), level: ['info', 'warn', 'critical'].includes(o.level) ? o.level : 'info', until: o.hours > 0 ? now() + Math.min(24 * 30, +o.hours) * 3600 : null, at: now() };
    db.kv.set('banner', b); return b;
  }

  return { audit, shouldAudit, auditList, auditCsv, auditPrune, createToken, tokens, revokeToken, tokenSession, tokenDeny, SCOPES, metrics, chatPayload, chatSink,
    parseList, ipIn, adminIpDenied, checkSelfLock, exportSettings, importSettings, availTick, availReport, banner, setBanner };
}

module.exports = { create };
