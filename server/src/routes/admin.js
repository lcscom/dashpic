'use strict';
// 관리자 API: 서버 운영(상태·백업·작업), 사용자, 설정, 토큰, 시스템·업데이트, 폰 진단, 알림 테스트
//   server.js 라우터에서 분리. 처리하지 않은 요청이면 NEXT를 돌려준다(다음 라우트로).
const { NEXT } = require('./next');

function create(ctx) {
  const { PKG, alerts, auth, cfg, control, db, decode, env, fs, handoffToken, hostOf, json, log, media, ops, parseClip, path, pipeline, readJson, sendCmd, settings, sse, state, tunnel, uploading, wpush } = ctx;
  return async function route(req, res, p, u, sess) {
    // ---------- 관리 API ----------
    // ---------- 서버 운영(관리자) ----------
    if (p === '/api/admin/push') return json(res, 200, { subs: wpush.list() });
    if (p === '/api/admin/status') return json(res, 200, ops.status({ agent: !!state.agent, phoneSeenS: state.lastSeen ? Math.round((Date.now() - state.lastSeen) / 1000) : null, uploads: [...uploading], sse: sse.size }));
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
    if (p === '/api/admin/jobs/retry' && req.method === 'POST') { const o = await readJson(req, 256); return json(res, 200, { ok: ops.retry(String(o.id || '')) }); }
    if (p === '/api/admin/users') {
      if (req.method === 'GET') return json(res, 200, { users: auth.users(), access: (db.kv.get('accessLog') || []).slice(0, 100) });
      if (req.method === 'POST') { const o = await readJson(req, 1024); try { const i = auth.invite(o.role); return json(res, 200, { ...i, url: `${cfg().publicUrl}/invite/${i.token}` }); } catch (e) { return json(res, 400, { error: e.message }); } }
      if (req.method === 'PUT') { const o = await readJson(req, 1024); return json(res, 200, { ok: auth.setUser(String(o.user || ''), o) }); }
      if (req.method === 'DELETE') { const who = String(u.searchParams.get('user') || ''); wpush.dropUser(who); return json(res, 200, { ok: auth.removeUser(who) }); }
      return json(res, 405, {});
    }
    if (p === '/api/admin/settings') {
      if (req.method === 'GET') return json(res, 200, { settings: cfg(), user: auth.user() });
      if (req.method === 'PUT') {
        const patch = await readJson(req, 65536);
        try { return json(res, 200, { settings: settings.update(patch) }); }
        catch (e) { return json(res, 400, { error: e.message }); }
      }
      return json(res, 405, {});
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
