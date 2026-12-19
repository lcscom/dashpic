'use strict';
// 지도 타일 중계(API 키 없음): 브라우저 → 이 서버 /tiles/z/x/y.png → OpenStreetMap(또는 설정한 타일 주소)
//   - 테스트에서는 env.TILE_UPSTREAM(예: http://127.0.0.1:9/{z}/{x}/{y}.png)으로 가짜 타일 서버를 쓴다
//   - OSM 타일 정책(https://operations.osmfoundation.org/policies/tiles/)에 맞춤: 앱을 밝히는 User-Agent, Referer,
//     7일 이상 캐시, 만료되면 조건부 요청(If-None-Match/If-Modified-Since), 미리 받기·대량 받기 없음(보는 타일만)
//   - 같은 타일을 여러 사람이 동시에 보면 한 번만 받는다. 캐시는 용량 상한을 넘으면 오래 안 본 것부터 지운다
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

const WEEK = 7 * 86400e3;
function create({ env, cfg, log, version }) {
  const dir = path.join(env.DATA_DIR, 'tilecache');
  const inflight = new Map();
  let lastPrune = 0, fails = 0, lastFailLog = 0;
  const ua = () => `DashPic/${version} (self-hosted dashcam viewer; +https://github.com/lcscom/dashpic)`;
  const fileOf = (z, x, y) => path.join(dir, String(z), String(x), `${y}.png`);
  const metaOf = (f) => f + '.json';

  function upstreamUrl(z, x, y) {
    if (env.TILE_UPSTREAM) return env.TILE_UPSTREAM.replace('{z}', z).replace('{x}', x).replace('{y}', y);
    return `https://tile.openstreetmap.org/${z}/${x}/${y}.png`;   // OSM 공식 주소(정책이 이 HTTPS 주소를 요구)
  }
  function fetchTile(z, x, y, meta) {
    const u = new URL(upstreamUrl(z, x, y));
    const lib = u.protocol === 'http:' ? http : https;
    const headers = { 'user-agent': ua(), accept: 'image/png,image/*;q=0.8' };
    if (cfg().publicUrl) headers.referer = cfg().publicUrl + '/';
    if (meta?.etag) headers['if-none-match'] = meta.etag;
    if (meta?.lastModified) headers['if-modified-since'] = meta.lastModified;
    return new Promise((ok, no) => {
      const r = lib.get(u, { headers, timeout: 15000 }, (res) => {
        const a = []; let n = 0;
        res.on('data', (c) => { n += c.length; if (n > 2e6) { r.destroy(new Error('타일이 너무 큼')); return; } a.push(c); });
        res.on('end', () => ok({ status: res.statusCode, body: Buffer.concat(a), headers: res.headers }));
      });
      r.on('timeout', () => r.destroy(new Error('시간 초과'))); r.on('error', no);
    });
  }
  /** 캐시 정리(10분에 한 번까지): 상한을 넘으면 오래 안 본 타일부터 */
  function prune() {
    if (Date.now() - lastPrune < 600e3) return; lastPrune = Date.now();
    const cap = (cfg().mapCacheMb || 500) * 1e6, all = [];
    const walk = (d) => { let l = []; try { l = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of l) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.png')) { const s = fs.statSync(p); all.push({ p, size: s.size, at: Math.max(s.atimeMs, s.mtimeMs) }); } } };
    walk(dir);
    let used = all.reduce((a, b) => a + b.size, 0);
    for (const t of all.sort((a, b) => a.at - b.at)) { if (used <= cap) break; fs.rmSync(t.p, { force: true }); fs.rmSync(metaOf(t.p), { force: true }); used -= t.size; }
  }
  /** → {buf, cached} 또는 예외 */
  async function get(z, x, y) {
    const f = fileOf(z, x, y);
    let meta = null; try { meta = JSON.parse(fs.readFileSync(metaOf(f), 'utf8')); } catch {}
    const have = fs.existsSync(f);
    const fresh = have && meta && Date.now() < (meta.expires || 0);
    if (fresh) { const t = new Date(); try { fs.utimesSync(f, t, fs.statSync(f).mtime); } catch {} return { buf: fs.readFileSync(f), cached: true }; }
    const key = `${z}/${x}/${y}`;
    if (inflight.has(key)) return inflight.get(key);
    const job = (async () => {
      try {
        const r = await fetchTile(z, x, y, have ? meta : null);
        const cc = String(r.headers['cache-control'] || ''), ma = +(/max-age=(\d+)/.exec(cc) || [])[1] || 0;
        const expires = Date.now() + Math.max(WEEK, ma * 1000);   // 정책: 최소 7일 보관
        if (r.status === 304 && have) { fs.writeFileSync(metaOf(f), JSON.stringify({ ...meta, expires })); return { buf: fs.readFileSync(f), cached: true }; }
        if (r.status !== 200 || !/^image\//.test(String(r.headers['content-type'] || ''))) throw new Error('타일 서버 HTTP ' + r.status);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f + '.part', r.body); fs.renameSync(f + '.part', f);
        fs.writeFileSync(metaOf(f), JSON.stringify({ etag: r.headers.etag || null, lastModified: r.headers['last-modified'] || null, expires }));
        fails = 0; prune();
        return { buf: r.body, cached: false };
      } catch (e) {
        fails++;
        if (Date.now() - lastFailLog > 600e3) { lastFailLog = Date.now(); log('지도 타일 받기 실패', e.message); }
        if (have) return { buf: fs.readFileSync(f), cached: true, stale: true };   // 받지 못하면 예전 타일이라도
        throw e;
      } finally { inflight.delete(key); }
    })();
    inflight.set(key, job);
    return job;
  }
  /** /tiles/z/x/y.png 처리 */
  async function handle(req, res, p) {
    const m = /^\/tiles\/(\d{1,2})\/(\d{1,7})\/(\d{1,7})\.png$/.exec(p);
    if (!m) { res.writeHead(404); return res.end(); }
    const [z, x, y] = m.slice(1).map(Number), n = 2 ** z;
    if (z > 19 || x >= n || y >= n) { res.writeHead(404); return res.end(); }
    try {
      const t = await get(z, x, y);
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': t.buf.length, 'cache-control': 'public, max-age=86400', 'x-tile-cache': t.cached ? (t.stale ? 'stale' : 'hit') : 'miss' });
      return res.end(t.buf);
    } catch (e) { res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('지도 타일을 받지 못했습니다'); }
  }
  return { handle, get, stats: () => ({ fails }) };
}
module.exports = { create };
