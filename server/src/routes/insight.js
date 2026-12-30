'use strict';
// 테슬라 + 대시캠 합친 값. 테슬라 정보가 섞이므로 관리자만
const { NEXT } = require('./next');
function create({ insight, arrive, goer, body, json, dayParam, kstDay, now, db }) {
  return async function route(req, res, p, u, sess) {
    if (!p.startsWith('/api/insight/')) return NEXT;
    if (sess?.role !== 'admin') return json(res, 403, { error: '관리자만 볼 수 있습니다' });
    if (p === '/api/insight/go' && req.method === 'POST') { let b; try { b = JSON.parse(await body(req) || '{}'); } catch { return json(res, 400, { error: '잘못된 요청' }); } if (b.soon != null) goer.soon(b.soon); if (b.share === true) goer.start({ where: b.where }); else if (b.share === false) goer.stop(); return json(res, 200, goer.state()); }
    if (req.method !== 'GET') return json(res, 405, { error: 'GET만' });
    const q = u.searchParams, day = () => dayParam(q.get('day')) || kstDay(now()), k = p.slice(13);
    if (k === 'arrive') return json(res, 200, { ...await arrive.view(), go: goer.state() });
    if (k === 'leave') return json(res, 200, goer.leave(+q.get('key') || 0, +q.get('at') || 0) || { none: true });
    if (k === 'today') return json(res, 200, insight.today());
    if (k === 'trips') return json(res, 200, insight.trips(day()));
    if (k === 'trip') { const r = insight.trip(+q.get('id') || 0); return r ? json(res, 200, r) : json(res, 404, { error: '주행 없음' }); }
    if (k === 'routes') return json(res, 200, insight.routes(90));
    if (k === 'months') return json(res, 200, insight.months(12));
    if (k === 'quality') return json(res, 200, insight.quality(day()));
    if (k === 'overlay') {
      const t = db.prepare('SELECT start_ts, end_ts FROM trips WHERE id = ?').get(+q.get('trip') || 0); if (!t) return json(res, 404, { error: '주행 없음' });
      return json(res, 200, insight.overlay(t.start_ts - 5, (t.end_ts || now()) + 5));
    }
    return NEXT;
  };
}
module.exports = { create };
