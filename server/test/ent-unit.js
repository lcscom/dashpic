// 엔터프라이즈 운영 기능 단위 테스트
const assert = require('assert'), fs = require('fs'), crypto = require('crypto');
const dir = process.argv[2] || '/tmp/entu'; fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
const db = require('../src/db').open(dir);
let T = 1_800_000_000;
const settings = require('../src/settings').create(db, { DATA_DIR: dir });
const cfg = () => settings.get();
let pipe = { stages: [{ key: 'phone', ok: true }, { key: 'cam', ok: false }, { key: 'worker', ok: null }] };
const guard = { pipeline: async () => pipe };
const ent = require('../src/ent').create({ db, cfg, settings, log: () => {}, guard, now: () => T });
(async () => {
  // 1 감사 로그
  assert(ent.shouldAudit('POST', '/api/packages') && ent.shouldAudit('GET', '/api/recs/export') && !ent.shouldAudit('GET', '/api/state') && !ent.shouldAudit('POST', '/internal/vision/done'));
  ent.audit({ user: 'admin', role: 'admin', ip: '1.2.3.4', method: 'PUT', path: '/api/admin/settings?token=abc', status: 200, detail: '=HYPERLINK("x")' });
  ent.audit({ user: 'mom', role: 'video', ip: '5.6.7.8', method: 'GET', path: '/api/recs/export', status: 200 });
  assert.strictEqual(ent.auditList({ user: 'mom' }).length, 1); assert.strictEqual(ent.auditList({ q: '1.2.3' }).length, 1);
  assert(ent.auditList()[1].path.includes('token=***'), '쿼리의 비밀값 가림');
  const csv = ent.auditCsv({}); assert(csv.startsWith('\ufeff시각') && csv.includes(`"'=HYPERLINK(""x"")"`), '엑셀 수식 주입 막음: ' + csv);
  T += 400 * 86400; ent.audit({ user: 'x', path: '/n' }); assert.strictEqual(ent.auditPrune(), 2); T -= 400 * 86400;
  // 2 API 토큰
  const t1 = ent.createToken({ name: 'grafana', scope: 'metrics', days: 30, by: 'admin' });
  assert(/^dp_pat_[0-9a-f]{12}_[A-Za-z0-9_-]{32}$/.test(t1.token));
  assert(!JSON.stringify(db.prepare('SELECT * FROM pat').all()).includes(t1.token.slice(20)) && t1.token.slice(20).length === 32, '원문은 저장 안 함');
  const req = (tok) => ({ headers: { authorization: 'Bearer ' + tok } });
  const s1 = ent.tokenSession(req(t1.token), '9.9.9.9'); assert(s1.token === t1.id && s1.scope === 'metrics');
  assert.strictEqual(ent.tokenSession({ headers: { authorization: 'Bearer abc' } }), null, '토큰 아닌 Bearer(폰 토큰)는 건드리지 않음');
  assert(ent.tokenSession(req(t1.token.slice(0, -2) + 'zz'), '').error);
  assert.strictEqual(ent.tokenDeny('metrics', 'GET', '/metrics'), null); assert(ent.tokenDeny('metrics', 'GET', '/api/state'));
  assert(ent.tokenDeny('read', 'POST', '/api/packages')); assert.strictEqual(ent.tokenDeny('read', 'GET', '/api/trips'), null);
  assert(ent.tokenDeny('write', 'GET', '/api/admin/settings'), '토큰으로 관리 불가'); assert.strictEqual(ent.tokenDeny('write', 'POST', '/api/packages'), null);
  assert(ent.tokens()[0].last === T && ent.tokens()[0].last_ip === '9.9.9.9');
  T += 31 * 86400; assert(/만료/.test(ent.tokenSession(req(t1.token), '').error)); T -= 31 * 86400;
  ent.revokeToken(t1.id); assert(/폐기/.test(ent.tokenSession(req(t1.token), '').error));
  assert.throws(() => ent.createToken({ name: '', scope: 'read' })); assert.throws(() => ent.createToken({ name: 'a', scope: 'root' }));
  // 3 /metrics
  const m = await ent.metrics({ agent: true, camOnline: false, phone: { battery: 81 }, lastSeen: T - 5 });
  assert(m.includes('dashpic_phone_connected 1') && m.includes('dashpic_phone_battery_percent 81') && m.includes('dashpic_stage_ok{stage="cam"} 0') && !m.includes('stage="worker"') && m.includes('# TYPE dashpic_alerts_24h gauge'), m);
  // 4 채팅 알림
  const a = { ts: T, type: 'impact', level: 'critical', title: '충격', detail: '주차 중' };
  assert(ent.chatPayload('slack', a, 'https://x/').text.includes('*충격*') && ent.chatPayload('teams', a, 'https://x/').attachments[0].content.type === 'AdaptiveCard' && ent.chatPayload('discord', a).content.includes('**충격**'));
  let got = null; const realFetch = global.fetch;
  global.fetch = async (url, o) => { got = { url, o }; return { ok: true, status: 200 }; };
  settings.update({ chatHookUrl: 'https://hooks.example.com/x', chatHookKind: 'json', chatHookLevel: 'warn', chatHookSecret: 's3cr3t' });
  assert.deepStrictEqual(await ent.chatSink({ ...a, level: 'info' }), [], '등급 미만은 안 보냄');
  const r = await ent.chatSink(a); assert(r[0].ok);
  const sig = 'sha256=' + crypto.createHmac('sha256', 's3cr3t').update(got.o.headers['x-dashpic-timestamp'] + '.' + got.o.body).digest('hex');
  assert.strictEqual(got.o.headers['x-dashpic-signature'], sig, 'HMAC 서명');
  global.fetch = realFetch;
  assert.throws(() => settings.update({ chatHookUrl: 'http://insecure' }), /https/);
  // 5 IP 허용 목록
  const L = ent.parseList('203.0.113.0/24, 10.1.2.3, 2001:db8::/32');
  assert(ent.ipIn('203.0.113.77', L) && ent.ipIn('::ffff:10.1.2.3', L) && ent.ipIn('2001:db8::5', L) && !ent.ipIn('8.8.8.8', L));
  assert.throws(() => ent.checkSelfLock('203.0.113.0/24', '8.8.8.8'), /지금 접속한 IP/); ent.checkSelfLock('8.8.8.0/24', '8.8.8.8'); ent.checkSelfLock('', '1.1.1.1');
  assert.strictEqual(ent.adminIpDenied('8.8.8.8'), false, '비어 있으면 제한 없음');
  settings.update({ adminIpAllow: '10.0.0.0/8' }); assert(ent.adminIpDenied('8.8.8.8') && !ent.adminIpDenied('10.9.9.9')); settings.update({ adminIpAllow: '' });
  // 7 설정 백업·복원
  const ex = ent.exportSettings(); assert.strictEqual(ex.settings.chatHookSecret, '***'); assert.strictEqual(ent.exportSettings(true).settings.chatHookSecret, 's3cr3t');
  ex.settings.sessIdleMin = 30; const after = ent.importSettings(ex); assert(after.sessIdleMin === 30 && after.chatHookSecret === 's3cr3t', '가린 값은 그대로');
  assert.throws(() => ent.importSettings({ kind: 'other' }), /백업 파일/);
  // 8 가용성
  await ent.availTick(); pipe = { stages: [{ key: 'phone', ok: true }, { key: 'cam', ok: true }] }; await ent.availTick();
  const av = ent.availReport(30); assert(av.comps.hub.pct === 100 && av.comps.cam.pct === 50 && av.comps.phone.minutes === 2 && !av.comps.worker, JSON.stringify(av));
  // 10 공지
  assert.strictEqual(ent.banner(), null); ent.setBanner({ text: '점검', level: 'warn', hours: 2 }); assert.strictEqual(ent.banner().level, 'warn');
  T += 3 * 3600; assert.strictEqual(ent.banner(), null, '시간 지나면 내려감'); ent.setBanner({ text: '' });
  // 알림: 방해 금지 시간(긴급 제외) · 종류별 끄기 — 기록은 남고 바깥 전송만 멈춤
  const pushed = [];
  const alerts = require('../src/alerts').create({ db, broadcast: () => {}, cfg, log: () => {} });
  alerts.addSink(async (a) => { pushed.push(a.title); return []; });
  settings.update({ quietFrom: '23:00', quietTo: '07:00', chatHookUrl: '' });
  const at = (hm) => Date.parse(`2027-01-05T${hm}:00+09:00`) / 1000;
  let row = alerts.raise({ type: 'parkscene', level: 'warn', title: '밤 움직임', ts: at('02:10'), dedupe: 0 }); assert.strictEqual(row.held, '방해 금지 시간');
  row = alerts.raise({ type: 'parkimpact', level: 'critical', title: '밤 충격', ts: at('02:11'), dedupe: 0 }); assert(!row.held, '긴급은 보냄');
  row = alerts.raise({ type: 'parkscene', level: 'warn', title: '낮 움직임', ts: at('12:00'), dedupe: 0 }); assert(!row.held);
  settings.update({ quietFrom: '', quietTo: '' }); alerts.mute('parkscene', 2); row = alerts.raise({ type: 'parkscene', level: 'warn', title: '끈 동안', dedupe: 0 }); assert.strictEqual(row.held, '이 종류 알림 끔');
  assert(alerts.mutes().parkscene > 0);
  alerts.mute('parkscene', 0); assert.deepStrictEqual(alerts.mutes(), {});
  await new Promise((ok) => setTimeout(ok, 50)); assert.deepStrictEqual(pushed.sort(), ['낮 움직임', '밤 충격'].sort(), JSON.stringify(pushed));
  assert.throws(() => settings.update({ quietFrom: '25:00' }), /HH:MM/);
  console.log('ENT UNIT PASS'); process.exit(0);
})().catch((e) => { console.error('ENT UNIT FAIL', e); process.exit(1); });
