'use strict';
// 3D 지도 자료(API 키 없음): 브라우저 → 이 서버 /api/world/z/x/y.json → OpenFreeMap 벡터 타일(OpenStreetMap 자료)
//   벡터 타일(MVT)을 여기서 풀어 도로·건물(높이)·물·풀밭만 작게 담아 90일 보관한다. 받지 못하면 예전 것이라도 준다.
//   타일 주소는 자료가 새로 나올 때마다 바뀌므로 https://tiles.openfreemap.org/planet 에서 하루 한 번 확인한다.
const fs = require('fs'), path = require('path'), zlib = require('zlib');
const Z = 14, KEEP = 90 * 86400e3;

// ============================== MVT 풀기(필요한 만큼만) ==============================
class Buf {
  constructor(b, a = 0, e = b.length) { this.b = b; this.i = a; this.e = e; }
  v() { let r = 0, m = 1, c; do { if (this.i >= this.e) throw new Error('잘린 타일'); c = this.b[this.i++]; r += (c & 127) * m; m *= 128; } while (c > 127); return r; }
  sub() { const n = this.v(), s = new Buf(this.b, this.i, this.i + n); if (s.e > this.e) throw new Error('잘린 타일'); this.i = s.e; return s; }
  skip(w) { if (w === 0) this.v(); else if (w === 1) this.i += 8; else if (w === 2) this.sub(); else if (w === 5) this.i += 4; else throw new Error('모르는 형식'); }
  str() { return this.b.toString('utf8', this.i, this.e); }
  each(f) { while (this.i < this.e) { const t = this.v(), w = t & 7; if (f(t >>> 3, w) !== true) this.skip(w); } }
}
const zz = (n) => (n % 2 ? -(n + 1) / 2 : n / 2);
function valueOf(s) { let o = null; s.each((f, w) => { if (f === 1) o = s.sub().str(); else if (f === 2) { o = s.b.readFloatLE(s.i); s.i += 4; } else if (f === 3) { o = s.b.readDoubleLE(s.i); s.i += 8; } else if (f === 4 || f === 5) o = s.v(); else if (f === 6) o = zz(s.v()); else if (f === 7) o = !!s.v(); else return false; return true; }); return o; }
/** 도형 → 선·고리들 [[x, y, …]] */
function shapes(s) { const out = []; let x = 0, y = 0, l = null; while (s.i < s.e) { const c = s.v(), id = c & 7, n = c >>> 3; if (id === 7) continue; for (let i = 0; i < n; i++) { x += zz(s.v()); y += zz(s.v()); if (id === 1) out.push(l = [x, y]); else l?.push(x, y); } } return out; }
function decode(buf, want) {
  const out = {}; new Buf(buf).each(function (f, w) { return false; });      // 전체가 온전한지 먼저 훑는다
  const top = new Buf(buf); top.each((f) => {
    if (f !== 3) return false; const L = top.sub(); let name = '', ext = 4096; const keys = [], vals = [], feats = [];
    L.each((g) => { if (g === 1) name = L.sub().str(); else if (g === 2) feats.push(L.sub()); else if (g === 3) keys.push(L.sub().str()); else if (g === 4) vals.push(valueOf(L.sub())); else if (g === 5) ext = L.v(); else return false; return true; });
    if (!want.includes(name)) return true;
    out[name] = { ext, list: feats.map((F) => { const p = {}; let type = 0, geo = null; F.each((g) => { if (g === 2) { const t = F.sub(); while (t.i < t.e) { const k = keys[t.v()]; p[k] = vals[t.v()]; } } else if (g === 3) type = F.v(); else if (g === 4) geo = F.sub(); else return false; return true; }); return { type, p, g: geo ? shapes(geo) : [] }; }) }; return true;
  });
  return out;
}
const area = (r) => { let a = 0; for (let i = 0, n = r.length; i < n; i += 2) a += r[i] * r[(i + 3) % n] - r[(i + 2) % n] * r[i + 1]; return a / 2; };
/** 그리는 데 필요한 것만: 도로 [등급, 일방통행, 0/1다리/2굴, 층, [x, y…]], 이름 [이름, [x, y…]], 건물 [높이, 바닥, [고리]], 물·풀밭 [고리] */
function pack(t) {
  const sc = (l) => { const k = 4096 / l.ext; return (r) => (k === 1 ? r : r.map((v) => Math.round(v * k))); }, o = { v: 1, roads: [], n: [], b: [], water: [], green: [] }, R = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service', 'busway', 'path', 'track', 'pedestrian'];
  if (t.transportation_name) { const q = sc(t.transportation_name); for (const f of t.transportation_name.list) if (f.type === 2) { const n = f.p['name:ko'] || f.p.name || f.p.ref; if (n) for (const g of f.g) if (g.length >= 4) o.n.push([String(n).slice(0, 40), q(g)]); } }
  if (t.transportation) { const q = sc(t.transportation); for (const f of t.transportation.list) { if (f.type !== 2 || !R.includes(f.p.class)) continue; for (const g of f.g) { const r = q(g); if (r.length < 4) continue; o.roads.push([f.p.class, f.p.ramp ? 2 : +f.p.oneway === 1 ? 1 : 0, { bridge: 1, tunnel: 2 }[f.p.brunnel] || 0, +f.p.layer || 0, r]); } } }
  if (t.building) { const q = sc(t.building); for (const f of t.building.list) { if (f.type !== 3 || f.p.hide_3d) continue; const h = +f.p.render_height || 0, m = +f.p.render_min_height || 0; for (const g of f.g) { const r = q(g); if (r.length >= 6 && area(r) > 2) o.b.push([Math.min(600, Math.round((h || 5) * 10) / 10), Math.round(m * 10) / 10, r]); } } }      // 넓이가 음수인 고리는 안쪽 구멍
  for (const [n, k] of [['water', 'water'], ['landcover', 'green'], ['park', 'green']]) if (t[n]) { const q = sc(t[n]); for (const f of t[n].list) if (f.type === 3 && (n !== 'landcover' || ['grass', 'wood'].includes(f.p.class))) for (const g of f.g) { const r = q(g); if (r.length >= 6 && area(r) > 60) o[k].push(r); } }
  return o;
}

function create({ env, log, kv, version }) {
  const dir = path.join(env.DATA_DIR, 'world'); fs.mkdirSync(dir, { recursive: true }); const busy = new Map(); let failAt = 0, logAt = 0, tj = null;
  const INDEX = env.WORLD_INDEX || 'https://tiles.openfreemap.org/planet', get = (u) => fetch(u, { headers: { 'user-agent': `DashPic/${version} (self-hosted dashcam viewer; +https://github.com/lcscom/dashpic)` }, signal: AbortSignal.timeout(20000) });
  async function template() {
    tj ||= kv.get('worldTpl'); if (tj && Date.now() - tj.at < 86400e3) return tj.u;
    try { const r = await get(INDEX); if (!r.ok) throw new Error('HTTP ' + r.status); const u = (await r.json()).tiles?.[0]; if (typeof u !== 'string' || new URL(u).host !== new URL(INDEX).host || !u.includes('{z}')) throw new Error('모르는 답'); kv.set('worldTpl', tj = { u, at: Date.now() }); return u; } catch (e) { if (tj) return tj.u; throw e; }
  }
  /** 타일 하나(gzip 된 JSON) */
  function tile(x, y) {
    const k = `${x}_${y}`, f = path.join(dir, k + '.json.gz'); let st = null; try { st = fs.statSync(f); } catch {} if (st && Date.now() - st.mtimeMs < KEEP) return Promise.resolve(fs.readFileSync(f)); if (busy.has(k)) return busy.get(k);
    const job = (async () => {
      try {
        if (Date.now() - failAt < 20e3) throw new Error('잠시 뒤 다시'); let u = await template(), r = await get(u.replace('{z}', Z).replace('{x}', x).replace('{y}', y)); if (r.status === 404 && tj) { tj.at = 0; u = await template(); r = await get(u.replace('{z}', Z).replace('{x}', x).replace('{y}', y)); }
        if (r.status !== 200 && r.status !== 204) throw new Error('HTTP ' + r.status); let b = Buffer.from(await r.arrayBuffer()); if (b.length > 8e6) throw new Error('타일이 너무 큼'); if (b[0] === 31 && b[1] === 139) b = zlib.gunzipSync(b, { maxOutputLength: 40e6 });
        const z = zlib.gzipSync(JSON.stringify(pack(b.length ? decode(b, ['transportation', 'transportation_name', 'building', 'water', 'landcover', 'park']) : {}))); fs.writeFileSync(f + '~', z); fs.renameSync(f + '~', f); return z;
      } catch (e) { if (e.message !== '잠시 뒤 다시') failAt = Date.now(); if (Date.now() - logAt > 600e3) { logAt = Date.now(); log('3D 지도 자료 받기 실패', e.message); } if (st) return fs.readFileSync(f); throw e; } finally { busy.delete(k); }
    })(); busy.set(k, job); return job;
  }
  function prune() { const l = fs.readdirSync(dir).map((n) => { const s = fs.statSync(path.join(dir, n)); return { n, s: s.size, t: s.mtimeMs }; }).sort((a, b) => b.t - a.t); let u = 0; for (const x of l) if ((u += x.s) > 200e6) fs.rmSync(path.join(dir, x.n), { force: true }); }
  async function handle(req, res, p) {
    const m = /^\/api\/world\/14\/(\d{1,5})\/(\d{1,5})\.json$/.exec(p); if (!m || +m[1] >= 2 ** Z || +m[2] >= 2 ** Z) { res.writeHead(404); return res.end(); }
    try { const b = await tile(+m[1], +m[2]); res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-encoding': 'gzip', 'content-length': b.length, 'cache-control': 'private, max-age=604800' }); return res.end(b); } catch { res.writeHead(502, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); return res.end('{"error":"3D 지도 자료를 받지 못했습니다"}'); }
  }
  return { handle, tile, prune };
}
module.exports = { create, decode, pack };
