'use strict';
// 3D 복원 결과 보기·만들기·올리기
const fs = require('fs'); const { NEXT } = require('./next');
function create({ scan, serveFile, json, readJson, body }) {
  return async function route(req, res, p, u, sess) {
    if (p !== '/api/scans' && !p.startsWith('/api/scans/')) return NEXT;
    const m = req.method, adm = sess?.role === 'admin', q = u.searchParams; let x;
    if (m === 'GET' || m === 'HEAD') {
      if (p === '/api/scans/garages') return json(res, 200, { list: scan.garages.list() });
      if ((x = /^\/api\/scans\/garages\/(\d+)$/.exec(p))) { const g = scan.garages.view(x[1]); return g ? json(res, 200, g) : json(res, 404, { error: '없는 주차장입니다' }); }
      if (p === '/api/scans/cam') return json(res, 200, scan.camInfo());
      if (p === '/api/scans') return json(res, 200, { list: q.get('from') ? scan.near(+q.get('from'), +q.get('to')) : scan.list() });
      if ((x = /^\/api\/scans\/(\d+)$/.exec(p))) { const r = scan.get(x[1]); return r ? json(res, 200, r) : json(res, 404, { error: '없는 분석입니다' }); }
      if ((x = /^\/api\/scans\/(\d+)\.(mp4|jpg)$/.exec(p))) return serveFile(req, res, scan.file(x[1], x[2]), 'private, max-age=3600');
      if ((x = /^\/api\/scans\/(\d+)\.json$/.exec(p))) { const f = scan.file(x[1], 'json.gz'); if (!fs.existsSync(f)) return json(res, 404, { error: '아직 분석이 끝나지 않았습니다' }); res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-encoding': 'gzip', 'content-length': fs.statSync(f).size, 'cache-control': 'private, no-cache' }); if (m === 'HEAD') return res.end(); return fs.createReadStream(f).on('error', () => res.destroy()).pipe(res); }
      return json(res, 404, {});
    }
    if (!adm) return json(res, 403, { error: '관리자만 할 수 있습니다' });
    try {
      if (p === '/api/scans/part' && m === 'POST') { const b = await body(req, 60e6); return json(res, 200, scan.part(q.get('key'), +q.get('off') || 0, b)); }
      const o = m === 'POST' ? await readJson(req, 4096) : {};
      if (p === '/api/scans' && m === 'POST') { const id = scan.add({ a: o.a, b: o.b, side: o.side, parked: !!o.parked }); scan.tick().catch(() => {}); return json(res, 200, { ok: true, id }); }
      if ((x = /^\/api\/scans\/garages\/(\d+)$/.exec(p)) && m === 'POST') { scan.garages.rename(x[1], o.name); return json(res, 200, { ok: true }); }
      if (p === '/api/scans/finish' && m === 'POST') { const id = await scan.finish(o.key, o); scan.tick().catch(() => {}); return json(res, 200, { ok: true, id }); }
      if ((x = /^\/api\/scans\/(\d+)$/.exec(p))) { if (m === 'DELETE') return json(res, 200, { ok: scan.remove(x[1]) }); if (m === 'POST') { scan.edit(+x[1], o); scan.tick().catch(() => {}); return json(res, 200, { ok: true, scan: scan.get(x[1]) }); } }
    } catch (e) { return json(res, 400, { error: e.message }); }
    return json(res, 404, {});
  };
}
module.exports = { create };
