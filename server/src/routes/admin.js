'use strict';
// 관리자 API: 서버 운영(상태·백업·작업), 사용자, 설정, 토큰, 시스템·업데이트, 폰 진단, 알림 테스트
//   server.js 라우터에서 분리. 처리하지 않은 요청이면 NEXT를 돌려준다(다음 라우트로).
const { NEXT } = require('./next');

function create(ctx) {
  const { PKG, tier, garage, alerts, auth, cfg, control, db, decode, env, fs, handoffToken, hostOf, json, log, media, ops, parseClip, path, pipeline, readJson, sendCmd, settings, sse, state, tunnel, uploading, wpush } = ctx;
  return async function route(req, res, p, u, sess) {
    // ---------- 관리 API ----------
    // ---------- 서버 운영(관리자) ----------
    if (p === '/api/admin/push') return json(res, 200, { subs: wpush.list() });
    // ---------- 5차 8 차량 여러 대(관문 허브에서만) ----------
    if (p === '/api/admin/cars') {
      if (!garage) return json(res, 400, { error: '이 허브는 차 한 대를 맡은 차 허브입니다. 차 추가는 첫 화면(관문)에서 하세요' });
      if (req.method === 'GET') return json(res, 200, { cars: garage.list() });
      const o = req.method === 'DELETE' ? {} : await readJson(req, 1024);
      try {
        if (req.method === 'POST') return json(res, 200, { car: garage.add(o.id, o.name) });
        if (req.method === 'PUT') return json(res, 200, { ok: garage.rename(String(o.id || ''), o.name) });
        if (req.method === 'DELETE') return json(res, 200, { ok: garage.remove(String(u.searchParams.get('id') || '')) });
      } catch (e) { return json(res, 400, { error: e.message }); }
      return json(res, 405, {});
    }
    // ---------- 5차 4 2단계 인증·로그인 기기 ----------
    if (p === '/api/admin/2fa' && req.method === 'GET') return json(res, 200, auth.twoFactor());
    if (p === '/api/admin/2fa/setup' && req.method === 'POST') {
      if (auth.twoFactor().enabled) return json(res, 400, { error: '이미 켜져 있습니다' });
      const r = auth.setup2fa();
      const svg = await require('qrcode').toString(r.uri, { type: 'svg', margin: 2, errorCorrectionLevel: 'M', color: { dark: '#0e1116', light: '#ffffff' } });
      return json(res, 200, { secret: r.secret, uri: r.uri, svg });
    }
    if (p === '/api/admin/2fa/enable' && req.method === 'POST') { const o = await readJson(req, 512); const r = auth.enable2fa(String(o.code || '')); return json(res, r.error ? 400 : 200, r); }
    if (p === '/api/admin/2fa/disable' && req.method === 'POST') { const o = await readJson(req, 1024); const r = auth.disable2fa(req, String(o.pass || ''), String(o.code || '')); return json(res, r.error ? 400 : 200, r); }
    // ---- 엔터프라이즈 운영 ----
    const E = ctx.ent;
    if (p === '/api/admin/audit' && req.method === 'GET') {
      const o = { q: String(u.searchParams.get('q') || '').slice(0, 80), user: String(u.searchParams.get('user') || '').slice(0, 60), from: +u.searchParams.get('from') || 0, to: +u.searchParams.get('to') || 0, limit: +u.searchParams.get('limit') || 300 };
      if (u.searchParams.get('csv') === '1') { res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="dashpic-audit.csv"', 'cache-control': 'no-store' }); return res.end(E.auditCsv(o)); }
      return json(res, 200, { rows: E.auditList(o) });
    }
    if (p === '/api/admin/tokens') {
      if (req.method === 'GET') return json(res, 200, { tokens: E.tokens(), scopes: E.SCOPES });
      if (req.method === 'POST') { const o = await readJson(req, 2048); try { const t = E.createToken({ ...o, by: ctx.auth.session(req)?.user }); req.auditDetail = `토큰 만듦: ${t.name}(${t.scope})`; return json(res, 200, t); } catch (e) { return json(res, 400, { error: e.message }); } }
      if (req.method === 'DELETE') { req.auditDetail = '토큰 폐기: ' + u.searchParams.get('id'); return json(res, 200, { revoked: E.revokeToken(u.searchParams.get('id') || '') }); }
    }
    if (p === '/api/admin/settings/export' && req.method === 'GET') {
      const secrets = u.searchParams.get('secrets') === '1';
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-disposition': `attachment; filename="dashpic-settings${secrets ? '-with-secrets' : ''}.json"`, 'cache-control': 'no-store' });
      return res.end(JSON.stringify(E.exportSettings(secrets), null, 2));
    }
    if (p === '/api/admin/settings/import' && req.method === 'POST') {
      const o = await readJson(req, 262144);
      try { if (o?.settings && 'adminIpAllow' in o.settings && o.settings.adminIpAllow !== '***') E.checkSelfLock(o.settings.adminIpAllow, ctx.auth.ip(req)); req.auditDetail = '설정 복원'; return json(res, 200, { settings: E.importSettings(o) }); } catch (e) { return json(res, 400, { error: e.message }); }
    }
    if (p === '/api/admin/avail' && req.method === 'GET') return json(res, 200, E.availReport(Math.max(1, Math.min(90, +u.searchParams.get('days') || 30))));
    if (p === '/api/admin/banner') {
      if (req.method === 'GET') return json(res, 200, { banner: E.banner() });
      if (req.method === 'PUT') { const o = await readJson(req, 2048); req.auditDetail = '공지: ' + String(o?.text || '(내림)').slice(0, 80); return json(res, 200, { banner: E.setBanner(o) }); }
    }
    if (p === '/api/admin/chat/test' && req.method === 'POST') {
      if (!cfg().chatHookUrl) return json(res, 400, { error: '채팅 알림 주소를 먼저 저장하세요' });
      return json(res, 200, { results: await E.chatSink({ ts: Math.floor(Date.now() / 1000), type: 'test', level: 'warn', title: '대시픽 테스트 알림', detail: '채팅 알림 연동이 정상입니다' }, true) });
    }
    if (p === '/api/admin/devices') {   // 새 기기 로그인 알림이 기억하는 기기
      if (req.method === 'GET') return json(res, 200, { devices: ctx.more2.devices() });
      if (req.method === 'DELETE') return json(res, 200, { removed: ctx.more2.forgetDevice(u.searchParams.get('u') || '', u.searchParams.get('fp') || '') });
    }
    if (p === '/api/admin/sessions') {
      if (req.method === 'GET') return json(res, 200, { sessions: auth.sessions(sess?.sid) });
      if (req.method === 'DELETE') { const id = String(u.searchParams.get('id') || ''); if (!/^(others|[\w-]{8,40})$/.test(id)) return json(res, 400, {}); return json(res, 200, { removed: auth.revoke(id, sess?.sid) }); }
      return json(res, 405, {});
    }
    if (p === '/api/admin/status') return json(res, 200, ops.status({ agent: !!state.agent, phoneSeenS: state.lastSeen ? Math.round((Date.now() - state.lastSeen) / 1000) : null, uploads: [...uploading], sse: sse.size, dataMonth: db.kv.get('dataMonth'), dataDays: db.kv.get('dataMonthDays') || {}, tier: tier.stats() }));
    if (p === '/api/admin/backups') {
      if (req.method === 'POST') return json(res, 200, ops.backup('manual'));
      return json(res, 200, { dir: ops.bkDir(), files: ops.list() });
    }
    if (p.startsWith('/api/admin/backups/')) {
      const f = ops.backupFile(decode(path.basename(p)));
      if (!f || !fs.existsSync(f)) return json(res, 404, {});
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${path.basename(f)}"`, 'content-length': fs.statSync(f).size, 'cache-control': 'no-store' });
      return pipeline(fs.createReadStream(f), res, () => {});
    }
    if (p === '/api/admin/tier/run' && req.method === 'POST') return json(res, 200, await tier.run(50));
    if (p === '/api/admin/restore-check' && req.method === 'POST') return json(res, 200, await ops.restoreCheck('manual'));
    if (p === '/api/admin/jobs/retry' && req.method === 'POST') { const o = await readJson(req, 256); return json(res, 200, { ok: ops.retry(String(o.id || '')) }); }
    if (p === '/api/admin/users') {
      if (req.method === 'GET') return json(res, 200, { users: auth.users(), access: (db.kv.get('accessLog') || []).slice(0, 100) });
      if (req.method === 'POST') { const o = await readJson(req, 1024); try { const i = auth.invite(o.role); return json(res, 200, { ...i, url: `${cfg().publicUrl}/invite/${i.token}` }); } catch (e) { return json(res, 400, { error: e.message }); } }
      if (req.method === 'PUT') { const o = await readJson(req, 1024); return json(res, 200, { ok: auth.setUser(String(o.user || ''), o) }); }
      if (req.method === 'DELETE') { const who = String(u.searchParams.get('user') || ''); wpush.dropUser(who); return json(res, 200, { ok: auth.removeUser(who) }); }
      return json(res, 405, {});
    }
    // 블루투스로 대시캠 Wi-Fi 켜기: 폰 상태 + 켜는 명령 학습(btsnoop_hci.log 또는 버그 리포트 zip)
    if (p === '/api/admin/ble' && req.method === 'GET') { const s = cfg().phone; return json(res, 200, { phone: state.ble || null, on: s.bleWake, steps: s.bleWakeSteps, name: s.bleName, learned: db.kv.get('bleLearned') || null }); }
    if (p === '/api/admin/ble/learn' && req.method === 'POST') {
      const buf = await ctx.body(req, 300 << 20);
      let r; try { r = require('../btsnoop').learn(buf); } catch (e) { return json(res, 400, { error: e.message }); }
      if (u.searchParams.get('apply') === '1') {
        if (!r.best) return json(res, 400, { error: '대시캠에 보낸 쓰기·읽기를 찾지 못했습니다 — 공식 앱으로 대시캠에 연결하는 동안 기록했는지 확인', ...r });
        try { settings.update({ phone: { bleWakeSteps: r.steps } }); } catch (e) { return json(res, 400, { error: e.message, ...r }); }
        db.kv.set('bleLearned', { at: Math.floor(Date.now() / 1000), addr: r.best.addr, name: r.best.name, n: r.best.steps.length });
        log('블루투스 켜는 명령 학습', r.best.name || r.best.addr, r.best.steps.length + '단계');
      }
      return json(res, 200, { ok: true, ...r });
    }
    if (p === '/api/admin/settings') {
      if (req.method === 'GET') return json(res, 200, { settings: cfg(), user: auth.user() });
      if (req.method === 'PUT') {
        const patch = await readJson(req, 65536);
        req.auditDetail = '설정 변경: ' + Object.keys(patch || {}).map((k) => (k === 'phone' && patch.phone && typeof patch.phone === 'object' ? 'phone.' + Object.keys(patch.phone).join('·phone.') : k)).join(', ').slice(0, 280);
        // 외부 앱 연동을 처음 켜면 키를 저절로 만듦
        if (patch && (patch.extApi || patch.phone?.lanShare) && !cfg().extKey && !patch.extKey) patch.extKey = require('crypto').randomBytes(24).toString('base64url');
        try { if ('adminIpAllow' in (patch || {})) ctx.ent.checkSelfLock(patch.adminIpAllow, ctx.auth.ip(req)); return json(res, 200, { settings: settings.update(patch) }); }
        catch (e) { return json(res, 400, { error: e.message }); }
      }
      return json(res, 405, {});
    }
    if (p === '/api/admin/ext/key' && req.method === 'POST') { // 외부 앱 공유 키 새로 (예전 키는 바로 무효)
      req.auditDetail = '외부 앱 키 새로 만듦';
      return json(res, 200, { settings: settings.update({ extKey: require('crypto').randomBytes(24).toString('base64url') }) });
    }
    if (p === '/api/admin/token' && req.method === 'POST') {
      // handoff(기본): 새 토큰을 연결된 폰에 넘기고 이전 토큰은 폰이 받았다고 알리거나 유예 시간이 지나면 폐기(QR 다시 안 찍어도 됨)
      // revoke: 즉시 폐기 → 폰 연결 끊김, QR 다시 찍기(토큰이 샜을 때)
      const o = await readJson(req, 256).catch(() => ({}));
      const revoke = o.mode === 'revoke';
      const graceS = revoke ? 0 : Math.min(7 * 86400, Math.max(600, +o.graceS || 86400));
      settings.rotateAgentToken(graceS);
      if (revoke) { if (state.agent) state.agent.close(4001, 'token rotated'); log('폰 토큰 즉시 폐기·재발급'); return json(res, 200, { ok: true, mode: 'revoke' }); }
      if (state.agent) state.agent.tokenKind = 'prev';
      const sent = handoffToken(state.agent);
      log('폰 토큰 재발급(넘겨주기)', sent ? '연결된 폰에 전송' : `폰 미연결 — ${Math.round(graceS / 3600)}시간 안에 다시 붙으면 전달`);
      return json(res, 200, { ok: true, mode: 'handoff', sent, graceS });
    }
    if (p === '/api/admin/password' && req.method === 'POST') {
      const o = await readJson(req, 4096);
      const r = auth.changePassword(req, o.old || '', o.new || '');
      if (r.error) return json(res, 400, r);
      res.writeHead(200, { 'set-cookie': r.cookie, 'content-type': 'application/json' }); return res.end('{"ok":true}');
    }
    if (p === '/api/admin/system') {
      let appInfo = null; try { appInfo = JSON.parse(fs.readFileSync(path.join(env.DATA_DIR, 'app', 'version.json'), 'utf8')); } catch {}
      return json(res, 200, {
        version: PKG.version, uptime: Math.round(process.uptime()), node: process.version,
        host: control.status(), pending: control.pending(), disk: media.diskInfo(), app: appInfo,
        phone: { online: !!state.agent, status: state.phone, hello: state.hello }, tunnel: { active: tunnel.active(), ...tunnel.stats },
      });
    }
    if (p === '/api/admin/control' && req.method === 'POST') {
      const o = await readJson(req, 8192);
      const args = {};
      if (o.action === 'tunnel_token') {
        if (!/^[A-Za-z0-9._=-]{40,}$/.test(String(o.token || '').trim())) return json(res, 400, { error: '터널 토큰 형식이 아닙니다' });
        args.token = String(o.token).trim();
      }
      if (o.action === 'tunnel_login' || o.action === 'tunnel_token') args.hostname = hostOf(cfg().publicUrl);
      try { return json(res, 200, { id: control.request(o.action, args) }); } catch (e) { return json(res, 400, { error: e.message }); }
    }
    if (p === '/api/admin/phone') {
      return json(res, 200, { online: !!state.agent, logs: state.phoneLogs.slice(-500), diag: db.kv.get('phoneDiag'), crashes: db.kv.get('phoneCrashes') || [] });
    }
    if (p === '/api/admin/phone/diag' && req.method === 'POST') {   // 폰에 진단 실행 요청(결과는 'diag' 메시지로 따로 도착)
      return json(res, 200, await sendCmd('', {}, 'diag', 90000));
    }
    if (p === '/api/admin/phone/crashes' && req.method === 'DELETE') { db.kv.set('phoneCrashes', []); return json(res, 200, { ok: true }); }
    if (p === '/api/admin/test-alert' && req.method === 'POST') {
      const s = cfg();
      if (!s.ntfyUrl && !s.webhookUrl) return json(res, 400, { error: 'ntfy 또는 웹훅 주소를 먼저 저장하세요' });
      return json(res, 200, { results: await alerts.test() });
    }

    if (p === '/api/clips/fetch' && req.method === 'POST') {   // 폰에만 있는 클립을 서버로 올리라고 요청
      const o = await readJson(req, 65536);
      const names = (Array.isArray(o.names) ? o.names : []).filter((n) => parseClip(n)).slice(0, 50);
      if (!names.length) return json(res, 400, { ok: false, error: '클립 이름 없음' });
      return json(res, 200, await sendCmd('', {}, 'upload', 15000, { names }));
    }
    return NEXT;
  };
}
module.exports = { create };
