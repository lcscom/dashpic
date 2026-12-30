'use strict';
// 테슬라 연동 API(관리자 전용): 앱 키 저장·로그인·요약·전체 정보·이력. 처리하지 않은 요청이면 NEXT.
const { NEXT } = require('./next');

function create({ tesla, json, readJson, log }) {
  return async function route(req, res, p, u, sess) {
    if (p !== '/api/tesla' && !p.startsWith('/api/tesla/')) return NEXT;
    if (sess?.role !== 'admin') return json(res, 403, { error: '관리자만 볼 수 있습니다' });
    const go = (hash) => { res.writeHead(303, { location: '/' + hash, 'cache-control': 'no-store' }); res.end(); };
    const m = req.method;
    if (p === '/api/tesla' && m === 'GET') return json(res, 200, tesla.view());
    if (p === '/api/tesla/all' && m === 'GET') return json(res, 200, await tesla.all(u.searchParams.get('fresh') === '1'));
    if (p === '/api/tesla/hist' && m === 'GET') return json(res, 200, tesla.hist(Math.min(730, Math.max(1, +u.searchParams.get('days') || 7))));
    if (p === '/api/tesla/analysis' && m === 'GET') { const d = Math.min(730, Math.max(1, +u.searchParams.get('days') || 30)); await tesla.warm(d); return json(res, 200, tesla.analysis(d)); }
    const days = Math.min(365, Math.max(1, +u.searchParams.get('days') || 7));
    if (p === '/api/tesla/metrics' && m === 'GET') return json(res, 200, await tesla.metrics(days));
    if (p === '/api/tesla/all.txt' && m === 'GET') {
      const b = Buffer.from(await tesla.text(days)), d = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace(/[-:]/g, '').replace('T', '_'); log('테슬라 모든 정보 txt 내려받음');
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-length': b.length, 'content-disposition': `attachment; filename="tesla_${d}.txt"; filename*=UTF-8''${encodeURIComponent('테슬라_모든정보_' + d)}.txt`, 'cache-control': 'no-store' }); return res.end(b);
    }
    if (p === '/api/tesla/signal' && m === 'GET') return json(res, 200, tesla.signal(String(u.searchParams.get('k') || '').slice(0, 200), 90));
    if (p === '/api/tesla/sec' && m === 'GET') { const a = +u.searchParams.get('from') || 0, b = +u.searchParams.get('to') || 0; return json(res, 200, b > a && b - a <= 86400 ? tesla.stream.range(a, b) : []); }
    if (p === '/api/tesla/login' && m === 'GET') {
      let url; try { url = tesla.loginUrl(sess.user); } catch { return go('#tesla-setup'); }
      res.writeHead(303, { location: url, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }); return res.end();
    }
    if (p === '/api/tesla/callback' && m === 'GET') {
      try { await tesla.callback(u.searchParams, sess.user); tesla.read(true); return go('#tesla'); }
      catch (e) { log('테슬라 로그인 실패', e.message); return go('#tesla-fail=' + encodeURIComponent(e.message.slice(0, 300))); }
    }
    if (m !== 'POST') return json(res, 405, {});
    const o = await readJson(req, 4096);
    try {
      if (p === '/api/tesla/app') tesla.setApp(o.clientId, o.clientSecret);
      else if (p === '/api/tesla/cfg') tesla.setCfg(o);
      else if (p === '/api/tesla/car') { tesla.selectCar(String(o.vin || '')); await tesla.read(true); }
      else if (p === '/api/tesla/unlink') await tesla.unlink();
      else if (p === '/api/tesla/stream') await tesla.stream.set(o);
      else if (p === '/api/tesla/stream/check') await tesla.stream.sync(true);
      else if (p === '/api/tesla/refresh') { const r = await tesla.read(true); return json(res, 200, { ...tesla.view(), ...r }); }
      else return json(res, 404, { error: 'not found' });
    } catch (e) { return json(res, 400, { ...tesla.view(), error: e.message }); }
    return json(res, 200, { ok: true, ...tesla.view() });
  };
}
module.exports = { create };
