'use strict';
// 테슬라 차 명령(잠금·공조·트렁크·충전·감시·경적…): 새 차는 앱 키로 서명한 명령만 받는다(Vehicle Command Protocol).
//   세션 열기(차 공개 키·시계·횟수 받기) → ECDH(P-256) → SHA-1 앞 16바이트 → HMAC-SHA256 으로 서명 → /signed_command
//   규격: github.com/teslamotors/vehicle-command pkg/protocol/protocol.md (Apache-2.0). 목적지 보내기는 REST 로도 된다.
const crypto = require('crypto');

const VCSEC = 2, INFO = 3;
// ---------- Protobuf 쓰기·읽기 ----------
const vi = (n) => { const o = []; n = BigInt.asUintN(64, BigInt(n)); do { const c = Number(n & 127n); n >>= 7n; o.push(n ? c | 128 : c); } while (n); return Buffer.from(o); };
const u = (no, n) => Buffer.concat([vi(no << 3), vi(n)]);
const b = (no, d) => { d = Buffer.isBuffer(d) ? d : Buffer.from(d); return Buffer.concat([vi((no << 3) | 2), vi(d.length), d]); };
const f32 = (no, n) => { const x = Buffer.alloc(4); x.writeUInt32LE(n >>> 0); return Buffer.concat([vi((no << 3) | 5), x]); };
const fl = (no, n) => { const x = Buffer.alloc(4); x.writeFloatLE(n); return Buffer.concat([vi((no << 3) | 5), x]); };
const db = (no, n) => { const x = Buffer.alloc(8); x.writeDoubleLE(n); return Buffer.concat([vi((no << 3) | 1), x]); };
const E = Buffer.alloc(0);
function parse(d) {
  const o = {}; let p = 0;
  const v = () => { let r = 0n, s = 0n; for (;;) { if (p >= d.length || s > 63n) throw new RangeError('명령 응답 형식'); const c = d[p++]; r |= BigInt(c & 127) << s; if (c < 128) return r; s += 7n; } };
  while (p < d.length) { const k = Number(v()), no = k >>> 3, w = k & 7; let x; if (w === 0) x = Number(v()); else if (w === 2) { const n = Number(v()); if (p + n > d.length) throw new RangeError('명령 응답 길이'); x = d.subarray(p, p + n); p += n; } else if (w === 5) { x = d.readUInt32LE(p); p += 4; } else if (w === 1) { x = d.subarray(p, p + 8); p += 8; } else throw new RangeError('명령 응답 형식'); o[no] = x; }
  return o;
}

// ---------- 명령 목록 ----------
const act = (no, d = E) => ({ dom: INFO, body: b(2, b(no, d)) });   // Action.vehicleAction.<no>
const CMDS = {
  lock: { name: '잠금', make: () => ({ dom: VCSEC, body: u(2, 1) }) },
  unlock: { name: '잠금 해제', risk: true, park: true, make: () => ({ dom: VCSEC, body: u(2, 0) }) },
  trunk: { name: '트렁크', risk: true, park: true, make: () => ({ dom: VCSEC, body: b(4, u(5, 1)) }) },
  frunk: { name: '앞 트렁크 열기', risk: true, park: true, make: () => ({ dom: VCSEC, body: b(4, u(6, 1)) }) },
  climate_on: { name: '공조 켜기', make: () => act(10, u(1, 1)) },
  climate_off: { name: '공조 끄기', make: () => act(10, u(1, 0)) },
  temp: { name: '온도 설정', arg: [15, 28], make: (v) => act(14, Buffer.concat([fl(6, v), fl(7, v)])) },
  port_open: { name: '충전구 열기', park: true, make: () => act(62) },
  port_close: { name: '충전구 닫기', make: () => act(61) },
  charge_start: { name: '충전 시작', make: () => act(6, b(2, E)) },
  charge_stop: { name: '충전 멈춤', make: () => act(6, b(5, E)) },
  charge_limit: { name: '충전 목표', arg: [50, 100], make: (v) => act(5, u(1, Math.round(v))) },
  sentry_on: { name: '감시 모드 켜기', make: () => act(30, u(1, 1)) },
  sentry_off: { name: '감시 모드 끄기', make: () => act(30, u(1, 0)) },
  windows_vent: { name: '창문 조금 열기', risk: true, park: true, make: () => act(34, b(3, E)) },
  windows_close: { name: '창문 닫기', risk: true, make: () => act(34, b(4, E)) },
  honk: { name: '경적', risk: true, make: () => act(27) },
  flash: { name: '라이트 깜빡', make: () => act(26) },
};
const navBody = (lat, lon) => act(53, Buffer.concat([db(1, lat), db(2, lon)]));

const FAULT = { 1: '차가 다른 일을 하는 중입니다. 잠시 뒤 다시 해 주세요', 2: '차가 제때 답하지 않았습니다', 3: '차에 앱 키가 없습니다. 관리 → 테슬라 연동에서 "차에 앱 키 넣기"를 해 주세요', 4: '차에 넣은 앱 키가 꺼져 있습니다', 7: '이 키로는 할 수 없는 명령입니다', 9: '차가 이 명령을 모릅니다(소프트웨어 버전)', 11: '차가 아직 깨어나는 중입니다', 21: '차에서 모바일 접근이 꺼져 있습니다' };
const RETRY = new Set([5, 6, 15, 17, 26]);

// ---------- 서명 ----------
const tag = (t, d) => Buffer.concat([Buffer.from([t, d.length]), d]);
const be = (n) => { const x = Buffer.alloc(4); x.writeUInt32BE(n >>> 0); return x; };
const mac = (k, ...d) => crypto.createHmac('sha256', k).update(Buffer.concat(d)).digest();
/** 메시지 하나 만들기(서명 포함). 시험에서 값을 고정할 수 있게 from·uuid 를 받는다 */
function seal({ dom, body }, s, vin, pub, { from, uuid, expires, counter }) {
  const meta = Buffer.concat([tag(0, Buffer.from([8])), tag(1, Buffer.from([dom])), tag(2, Buffer.from(vin)), tag(3, s.epoch), tag(4, be(expires)), tag(5, be(counter)), Buffer.from([255])]);
  const t = mac(s.cmdKey, meta, body);
  return Buffer.concat([b(6, u(1, dom)), b(7, b(2, from)), b(10, body), b(13, Buffer.concat([b(1, b(1, pub)), b(8, Buffer.concat([b(1, s.epoch), u(2, counter), f32(3, expires), b(4, t)]))])), b(51, uuid)]);
}
/** 차가 준 세션 정보 확인 → {epoch, counter, delta, cmdKey} */
function openSession(msg, ecdh, vin, challenge, nowS) {
  const raw = msg[15]; if (!raw) throw new Error('차가 세션 정보를 주지 않았습니다');
  const i = parse(raw); if (i[5] === 1 || !i[2]) throw Object.assign(new Error(FAULT[3]), { nokey: true });
  const shared = crypto.createHash('sha1').update(ecdh.computeSecret(i[2])).digest().subarray(0, 16);
  const got = msg[13] ? parse(msg[13])[6] : null, t = got ? parse(got)[1] : null;
  const want = mac(mac(shared, Buffer.from('session info')), tag(0, Buffer.from([6])), tag(2, Buffer.from(vin)), tag(6, challenge), Buffer.from([255]), raw);
  if (!t || t.length !== want.length || !crypto.timingSafeEqual(t, want)) throw new Error('차의 응답을 확인하지 못했습니다(서명 불일치)');
  return { epoch: Buffer.from(i[3]), counter: i[1] || 0, delta: nowS - (i[4] || 0), cmdKey: mac(shared, Buffer.from('authenticated command')) };
}

function create({ call, vin, privateKey, log, now = () => Math.floor(Date.now() / 1000), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const ses = new Map();
  let chain = Promise.resolve();
  const keys = () => { const e = crypto.createECDH('prime256v1'); e.setPrivateKey(Buffer.from(crypto.createPrivateKey(privateKey()).export({ format: 'jwk' }).d, 'base64url')); return e; };
  const post = async (m) => parse(Buffer.from((await call(`/api/1/vehicles/${vin()}/signed_command`, { method: 'POST', body: { routable_message: m.toString('base64') }, manual: true, price: 0.001 })).response || '', 'base64'));
  async function session(dom, e, from) {
    const k = vin() + dom; if (ses.has(k)) return ses.get(k);
    const uuid = crypto.randomBytes(16);
    const r = await post(Buffer.concat([b(6, u(1, dom)), b(7, b(2, from)), b(14, b(1, e.getPublicKey())), b(51, uuid)]));
    const flt = r[12] ? parse(r[12])[2] : 0; if (flt && !r[15]) throw new Error(FAULT[flt] || `차가 거절했습니다(${flt})`);
    const s = openSession(r, e, vin(), uuid, now()); ses.set(k, s); return s;
  }
  async function wake() {
    await call(`/api/1/vehicles/${vin()}/wake_up`, { method: 'POST', manual: true, price: 0.02 });
    for (let i = 0; i < 8; i++) { await sleep(4000); const v = (await call(`/api/1/vehicles/${vin()}`, { manual: true })).response || {}; if (v.state === 'online') return true; }
    throw new Error('차가 깨어나지 않습니다. 통신이 약한 곳일 수 있습니다');
  }
  /** 자는 차면 한 번 깨워 다시 */
  async function withWake(f) { try { return await f(); } catch (e) { if (e.status !== 408) throw e; log('테슬라 깨우기'); await wake(); ses.clear(); return f(); } }
  async function signed(m) {
    const e = keys(), from = crypto.randomBytes(16);
    for (let i = 0; ; i++) {
      const s = await session(m.dom, e, from), uuid = crypto.randomBytes(16);
      const r = await post(seal(m, s, vin(), e.getPublicKey(), { from, uuid, expires: now() - s.delta + 10, counter: ++s.counter }));
      const st = r[12] ? parse(r[12]) : {}, flt = st[2] || 0;
      if (flt || st[1] === 2) {
        if (RETRY.has(flt) && i < 1) { ses.delete(vin() + m.dom); continue; }
        if ((flt === 1 || flt === 11) && i < 3) { await sleep(1500); continue; }
        throw new Error(FAULT[flt] || `차가 거절했습니다(${flt})`);
      }
      const d = r[10] ? parse(r[10]) : {};
      if (m.dom === INFO && d[1]) { const a = parse(d[1]); if (a[1]) throw new Error('차가 하지 못했습니다' + (a[2] ? ': ' + String(parse(a[2])[1] || '').slice(0, 120) : '')); }
      if (m.dom === VCSEC && d[4]) { const c = parse(d[4]); if (c[1] === 2) throw new Error('차가 하지 못했습니다'); }
      return true;
    }
  }
  const queue = (f) => (chain = chain.catch(() => {}).then(f));   // 횟수(counter)가 엇갈리지 않게 하나씩
  function run(id, arg) {
    const c = CMDS[id]; if (!c) throw new Error('모르는 명령입니다');
    let v; if (c.arg) { v = +arg; if (!(v >= c.arg[0] && v <= c.arg[1])) throw new Error(`${c.name}: ${c.arg[0]}~${c.arg[1]}`); }
    return queue(() => withWake(() => signed(c.make(v))));
  }
  /** 차 내비로 목적지: REST 로 먼저, 서명이 필요하다고 하면 서명해서 */
  function navigate(lat, lon) {
    return queue(() => withWake(async () => {
      try { const r = (await call(`/api/1/vehicles/${vin()}/command/navigation_gps_request`, { method: 'POST', body: { lat, lon, order: 0 }, manual: true, price: 0.001 })).response || {}; if (r.result !== false) return true; throw Object.assign(new Error(r.reason || '차가 목적지를 받지 않았습니다'), { status: 422 }); }
      catch (e) { if (![403, 422].includes(e.status)) throw e; return signed(navBody(lat, lon)); }
    }));
  }
  return { run, navigate, wake: () => queue(wake) };
}
module.exports = { create, CMDS, seal, openSession, parse, navBody, pb: { u, b, f32, fl, db } };
