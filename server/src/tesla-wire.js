'use strict';
// 테슬라 스트리밍(Fleet Telemetry) 규격: FlatBuffers 봉투 + Protobuf 값 읽기, 받음 확인(ack) 쓰기, 설정 서명(Tesla.SS256 JWS).
//   규격 출처: github.com/teslamotors/fleet-telemetry · vehicle-command (Apache-2.0). tesla-proto.json·tesla-ca.crt 도 그 저장소의 것.
const crypto = require('crypto');
const PROTO = require('./tesla-proto.json');
const FIELD_ID = new Map(Object.entries(PROTO.fields).map(([k, v]) => [v, +k]));

// ---------- FlatBuffers ----------
/** 표의 slot 번째 칸 위치(없으면 0). 범위를 벗어나면 Buffer 가 오류를 던진다 */
const slot = (b, t, i) => { const vt = t - b.readInt32LE(t); const o = 4 + i * 2; return o < b.readUInt16LE(vt) ? (b.readUInt16LE(vt + o) || 0) && t + b.readUInt16LE(vt + o) : 0; };
const ref = (b, p) => p + b.readUInt32LE(p);
const bytes = (b, t, i) => { const p = slot(b, t, i); if (!p) return Buffer.alloc(0); const v = ref(b, p), n = b.readUInt32LE(v); if (v + 4 + n > b.length) throw new RangeError('길이 오류'); return b.subarray(v + 4, v + 4 + n); };
function readEnvelope(b) {
  const e = ref(b, 0), tp = slot(b, e, 2), mp = slot(b, e, 3);
  const o = { txid: Buffer.from(bytes(b, e, 0)), topic: bytes(b, e, 1).toString(), type: tp ? b[tp] : 0, messageId: Buffer.from(bytes(b, e, 4)) };
  if (o.type !== 4 || !mp) return o;
  const m = ref(b, mp), c = slot(b, m, 0);
  return { ...o, createdAt: c ? b.readUInt32LE(c) : 0, senderId: bytes(b, m, 1).toString(), payload: bytes(b, m, 2), deviceId: bytes(b, m, 4).toString() };
}
/** 봉투 만들기. type 5 = 받음 확인(내용은 빈 벡터) */
function writeAck(txid, topic, messageId = Buffer.alloc(0)) {
  const vec = (d) => { const n = d.length, pad = 4 - (n % 4); const b = Buffer.alloc(4 + n + pad); b.writeUInt32LE(n, 0); d.copy(b, 4); return b; };
  const head = Buffer.alloc(44);   // 0 root, 4 vtable(14바이트)+여백 2, 20 표(24바이트)
  head.writeUInt32LE(20, 0);
  head.writeUInt16LE(14, 4); head.writeUInt16LE(24, 6);
  [4, 8, 20, 12, 16].forEach((o, i) => head.writeUInt16LE(o, 8 + i * 2));
  head.writeInt32LE(16, 20);
  const parts = [head]; let at = 44;
  for (const [o, d] of [[4, txid], [8, Buffer.from(topic)], [12, Buffer.alloc(0)], [16, messageId]]) { head.writeUInt32LE(at - (20 + o), 20 + o); const v = vec(d); parts.push(v); at += v.length; }
  head[40] = 5;
  return Buffer.concat(parts);
}

// ---------- Protobuf ----------
function* fieldsOf(b) {
  let p = 0;
  const varint = () => { let r = 0n, s = 0n; for (;;) { if (p >= b.length || s > 63n) throw new RangeError('varint'); const c = b[p++]; r |= BigInt(c & 127) << s; if (c < 128) return r; s += 7n; } };
  while (p < b.length) {
    const k = Number(varint()), no = k >>> 3, w = k & 7;
    if (w === 0) yield [no, varint()];
    else if (w === 1) { yield [no, b.subarray(p, p + 8)]; p += 8; }
    else if (w === 2) { const n = Number(varint()); if (p + n > b.length) throw new RangeError('길이'); yield [no, b.subarray(p, p + n)]; p += n; }
    else if (w === 5) { yield [no, b.subarray(p, p + 4)]; p += 4; }
    else throw new RangeError('형식 ' + w);
  }
}
const int = (v) => Number(BigInt.asIntN(64, v));
const DOORS = ['DriverFront', 'DriverRear', 'PassengerFront', 'PassengerRear', 'TrunkFront', 'TrunkRear'], TIRES = ['fl', 'fr', 'rl', 'rr'];
function value(b) {
  let out = null;
  for (const [no, v] of fieldsOf(b)) {
    const t = PROTO.value[no];
    if (no === 10) return undefined;   // 값 없음(invalid)
    if (t === 'string') { const s = v.toString(); out = s !== '' && /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(s) ? +s : s === 'true' ? true : s === 'false' ? false : s; }
    else if (t === 'int32' || t === 'int64') out = int(v);
    else if (t === 'float') out = +v.readFloatLE(0).toFixed(5);
    else if (t === 'double') out = v.readDoubleLE(0);
    else if (t === 'bool') out = v !== 0n;
    else if (t === 'LocationValue') { out = { lat: 0, lon: 0 }; for (const [n, x] of fieldsOf(v)) out[n === 1 ? 'lat' : 'lon'] = x.readDoubleLE(0); }
    else if (t === 'Doors' || t === 'TireLocation') { out = []; for (const [n, x] of fieldsOf(v)) if (x) out.push((t === 'Doors' ? DOORS : TIRES)[n - 1] || String(n)); }
    else if (t === 'Time') { const h = {}; for (const [n, x] of fieldsOf(v)) h[n] = int(x); out = [h[1] || 0, h[2] || 0].map((x) => String(x).padStart(2, '0')).join(':'); }
    else if (PROTO.enums[t]) out = PROTO.enums[t][int(v)] ?? int(v);
  }
  return out;
}
/** V(차량 데이터) → {ts(ms), values, n(신호 수), resend} */
function readPayload(b) {
  const o = { ts: null, values: {}, n: 0, resend: false };
  for (const [no, v] of fieldsOf(b)) {
    if (no === 1) { let k = 0, val; for (const [n, x] of fieldsOf(v)) if (n === 1) k = int(x); else if (n === 2) val = value(x); o.n++; const name = PROTO.fields[k]; if (name) o.values[name] = val === undefined ? null : val; }
    else if (no === 2) { let s = 0, ns = 0; for (const [n, x] of fieldsOf(v)) if (n === 1) s = int(x); else if (n === 2) ns = int(x); o.ts = s * 1000 + Math.floor(ns / 1e6); }
    else if (no === 4) o.resend = v !== 0n;
  }
  return o;
}

// ---------- 서명: Schnorr / P-256 / SHA-256 (RFC 8235, 난수는 RFC 6979) ----------
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const G = Buffer.from('046b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c2964fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5', 'hex');
const big = (b) => BigInt('0x' + b.toString('hex')), b32 = (n) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
const point = (k) => { const e = crypto.createECDH('prime256v1'); e.setPrivateKey(k); return e.getPublicKey(); };
const mac = (k, ...d) => crypto.createHmac('sha256', k).update(Buffer.concat(d)).digest();
function schnorr(key, msg) {
  const h = b32(big(crypto.createHash('sha256').update(msg).digest()) % N);
  let K = Buffer.alloc(32, 0), V = Buffer.alloc(32, 1);
  for (const x of [0, 1]) { K = mac(K, V, Buffer.from([x]), key, h); V = mac(K, V); }
  for (;;) { V = mac(K, V); const n = big(V); if (n > 0n && n < N) break; K = mac(K, V, Buffer.from([0])); V = mac(K, V); }
  const R = point(V), hs = crypto.createHash('sha256');
  for (const p of [G, R, point(key), msg]) { const l = Buffer.alloc(4); l.writeUInt32BE(p.length); hs.update(l).update(p); }
  const r = (((big(V) - big(key) * big(hs.digest())) % N) + N) % N;
  return Buffer.concat([R.subarray(1), b32(r)]);
}
const sorted = (o) => (Array.isArray(o) ? o.map(sorted) : o && typeof o === 'object' ? Object.fromEntries(Object.keys(o).sort().map((k) => [k, sorted(o[k])])) : o);
function signConfig(pem, config) {
  const key = Buffer.from(crypto.createPrivateKey(pem).export({ format: 'jwk' }).d, 'base64url');
  const j = (o) => Buffer.from(JSON.stringify(sorted(o))).toString('base64url');
  const input = j({ alg: 'Tesla.SS256', typ: 'JWT' }) + '.' + j({ ...config, iss: point(key).toString('base64'), aud: 'com.tesla.fleet.TelemetryClient' });
  return input + '.' + schnorr(key, Buffer.from(input)).toString('base64url');
}
module.exports = { readEnvelope, writeAck, readPayload, schnorr, signConfig, FIELD_ID };
