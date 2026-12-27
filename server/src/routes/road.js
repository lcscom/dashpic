'use strict';
// 주행 안내·목적지·AI 비서·테슬라 명령 API. 바꾸는 요청은 관리자만(가족 영상 계정은 보기만 — server.js familyDeny)
const { NEXT } = require('./next');
function create({ drive, tesla, json, readJson, body, ent }) {
  return async function route(req, res, p, u, sess) {
    const m = req.method, adm = sess?.role === 'admin', bad = (e) => json(res, 400, { error: e.message });
    if (p === '/api/tesla/cmd' && m === 'POST') { if (!adm) return json(res, 403, { error: '관리자만 할 수 있습니다' }); const o = await readJson(req, 1024); try { const r = await tesla.command(String(o.cmd || ''), o.arg, !!o.confirm); ent.audit({ user: sess.user, role: sess.role, method: m, path: p, status: 200, detail: '차 명령: ' + r.name }); return json(res, 200, { ok: true, name: r.name }); } catch (e) { return bad(e); } }
    if (p === '/api/assist' || p === '/api/assist/buttons') {
      if (!adm) return json(res, 403, { error: '관리자만 할 수 있습니다' });
      if (m === 'GET') return json(res, 200, { buttons: drive.buttons(), sources: drive.sources }); if (m !== 'POST') return json(res, 405, {});
      const o = await readJson(req, 16384); try { return json(res, 200, p === '/api/assist' ? await drive.ask(o) : { buttons: drive.setButtons(o.reset ? null : o.buttons) }); } catch (e) { return bad(e); }
    }
    if (p !== '/api/road' && !p.startsWith('/api/road/')) return NEXT;
    if (m === 'GET') {
      if (p === '/api/road') { if (!drive.view().wx) await drive.weather(null).catch(() => {}); return json(res, 200, drive.view(true)); }
      if (p === '/api/road/passes') return json(res, 200, drive.passView(Math.min(90, Math.max(1, +u.searchParams.get('days') || 30))));
      if (p === '/api/road/search') { if (!adm) return json(res, 403, { error: '관리자만 할 수 있습니다' }); try { return json(res, 200, { list: u.searchParams.get('q') ? await drive.search(u.searchParams.get('q')) : drive.recent(), recent: !u.searchParams.get('q') }); } catch (e) { return bad(e); } }
      if (p === '/api/road/charge') return json(res, 200, { list: drive.chargeStops() });
      return json(res, 404, {});
    }
    if (m !== 'POST') return json(res, 405, {}); if (!adm) return json(res, 403, { error: '관리자만 할 수 있습니다' });
    try {
      if (p === '/api/road/import') return json(res, 200, { ok: true, n: drive.importCsv(await body(req, 60e6)), info: drive.info() });
      const o = await readJson(req, 4096);
      if (p === '/api/road/go') return json(res, 200, { ok: true, nav: await drive.go(o) });
      if (p === '/api/road/send') { await tesla.navigate(+o.lat, +o.lon); return json(res, 200, { ok: true }); }
      if (p === '/api/road/cancel') { drive.cancel(); return json(res, 200, { ok: true }); }
      if (p === '/api/road/refresh') return json(res, 200, { ok: true, info: await drive.refresh() });
      if (p === '/api/road/spot') { drive.addSpot(o); return json(res, 200, { ok: true, info: drive.info() }); }
      if (p === '/api/road/hide') { if (o.reset) drive.unhide(); else drive.hide(o.id); return json(res, 200, { ok: true, info: drive.info() }); }
      if (p === '/api/road/say') { drive.say(String(o.text || '주행 안내 소리 시험입니다.').slice(0, 200), false); return json(res, 200, { ok: true }); }
    } catch (e) { return bad(e); }
    return json(res, 404, {});
  };
}
module.exports = { create };
