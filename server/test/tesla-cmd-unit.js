// 테슬라 차 명령: 공개 파이썬 라이브러리가 만든 값과 바이트 대조 + 답을 확인하는 가짜 차(서명·횟수·시계·재시도·깨우기)
const assert = require('assert'), crypto = require('crypto'), C = require('../src/tesla-cmd'), v = require('./tesla-cmd-vectors.json');
const { u, b, f32 } = C.pb, VIN = 'LRWYGCEK0RC000001';
{ const e = crypto.createECDH('prime256v1'); e.setPrivateKey(Buffer.from(v.app, 'hex'));
  const s = C.openSession(C.parse(Buffer.from(v.si, 'hex')), e, VIN, Buffer.alloc(16, 7), 2000); assert.deepStrictEqual([s.counter, s.delta], [5, 1000]);
  assert.throws(() => C.openSession(C.parse(Buffer.from(v.si, 'hex')), e, VIN, Buffer.alloc(16, 9), 2000), /서명/, '다른 질문에 대한 답은 거절');
  const canon = (m) => { const o = C.parse(m), sd = C.parse(o[13]); return [o[6], o[7], o[10], sd[1], C.parse(sd[8])[4], o[51]].map((x) => x.toString('hex')).join(); };
  const DIFF = new Set(['climate_off', 'sentry_off', 'port_open', 'port_close']);   // 끄기는 false 를 적느냐 차이, 충전구는 공식 Go 코드(액션 61·62)를 따름
  for (const [k, h] of Object.entries(v.cmds)) { const m = k === 'nav' ? C.navBody(37.5, 127) : C.CMDS[k].make({ temp: 21.5, charge_limit: 80 }[k]); const x = C.seal(m, s, VIN, e.getPublicKey(), { from: Buffer.alloc(16, 8), uuid: Buffer.alloc(16, 9), expires: 1010, counter: 6 }); if (!DIFF.has(k)) assert.strictEqual(canon(x), canon(Buffer.from(h, 'hex')), k); } }
(async () => {
  const app = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }), pem = app.privateKey.export({ type: 'pkcs8', format: 'pem' });
  const car = crypto.createECDH('prime256v1'); car.generateKeys(); const H = (k, ...d) => crypto.createHmac('sha256', k).update(Buffer.concat(d)).digest();
  const st = { epoch: crypto.randomBytes(16), n: 5, clock: 5000, last: {}, asleep: false, got: [], nokey: false, once: 0, fail: null, prices: 0, rest: 200 };
  const info = (ch, key, dom) => { const raw = Buffer.concat([u(1, Math.max(st.n, st.last[dom] || 0)), b(2, car.getPublicKey()), b(3, st.epoch), f32(4, st.clock), ...(st.nokey ? [u(5, 1)] : [])]), t = H(H(key, Buffer.from('session info')), Buffer.from([0, 1, 6]), Buffer.from([2, VIN.length]), Buffer.from(VIN), Buffer.from([6, ch.length]), ch, Buffer.from([255]), raw); return [b(15, raw), b(13, b(6, b(1, t)))]; };
  const call = async (p, o) => {
    st.prices += o.price || 0; if (/wake_up$/.test(p)) { st.asleep = false; return { response: {} }; } if (/vehicles\/[^/]+$/.test(p)) return { response: { state: 'online' } };
    if (st.asleep) throw Object.assign(new Error('자는 차'), { status: 408 });
    if (/navigation_gps/.test(p)) { if (st.rest !== 200) throw Object.assign(new Error('서명 필요'), { status: st.rest }); st.got.push('nav-rest'); return { response: { result: true } }; }
    const m = C.parse(Buffer.from(o.body.routable_message, 'base64')), dom = C.parse(m[6])[1], out = (...x) => ({ response: Buffer.concat(x).toString('base64') });
    const shared = (pk) => crypto.createHash('sha1').update(car.computeSecret(pk)).digest().subarray(0, 16);
    if (m[14]) return out(...info(m[51], shared(C.parse(m[14])[1]), dom));
    const sd = C.parse(m[13]), g = C.parse(sd[8]), pk = C.parse(sd[1])[1], key = H(shared(pk), Buffer.from('authenticated command')), be = (n) => { const x = Buffer.alloc(4); x.writeUInt32BE(n); return x; };
    const t = H(key, Buffer.from([0, 1, 8, 1, 1, dom, 2, VIN.length]), Buffer.from(VIN), Buffer.from([3, 16]), g[1], Buffer.from([4, 4]), be(g[3]), Buffer.from([5, 4]), be(g[2]), Buffer.from([255]), m[10]);
    if (!t.equals(g[4])) return out(b(12, Buffer.concat([u(1, 2), u(2, 5)])));
    if (!g[1].equals(st.epoch) || g[3] < st.clock || g[2] <= (st.last[dom] || 0)) return out(b(12, Buffer.concat([u(1, 2), u(2, 15)])));   // 차가 재시작했거나 같은 횟수
    st.last[dom] = g[2]; if (st.once) { st.once--; return out(b(12, Buffer.concat([u(1, 2), u(2, 1)]))); }
    if (st.fail) return out(b(10, b(1, Buffer.concat([u(1, 1), b(2, b(1, Buffer.from(st.fail)))])))); st.got.push(dom + ':' + m[10].toString('hex')); return out(b(12, u(1, 0)));
  };
  let now = 90000; const c = C.create({ call, vin: () => VIN, privateKey: () => pem, log() {}, now: () => now, sleep: async () => {} });
  await c.run('lock'); await c.run('honk'); assert.strictEqual(st.got.length, 2); assert(st.got[0].startsWith('2:') && st.got[1].startsWith('3:'));
  await Promise.all([c.run('flash'), c.run('flash'), c.run('temp', 22)]); assert.strictEqual(st.got.length, 5, '한꺼번에 눌러도 횟수가 엇갈리지 않음');
  st.epoch = crypto.randomBytes(16); st.last = {}; await c.run('lock'); assert.strictEqual(st.got.length, 6, '차가 재시작하면 세션을 다시 열어 한 번 더');
  st.once = 2; await c.run('flash'); assert.strictEqual(st.got.length, 7, '바쁘면 잠시 뒤 다시');
  st.asleep = true; const p0 = st.prices; await c.run('climate_on'); assert.strictEqual(st.got.length, 8); assert(st.prices - p0 >= 0.02, '깨우기 값도 셈');
  st.fail = 'cabin busy'; await assert.rejects(async () => c.run('climate_on'), /cabin busy/); st.fail = null;
  await c.navigate(37.5, 127); assert.strictEqual(st.got.at(-1), 'nav-rest'); st.rest = 403; await c.navigate(37.5, 127); assert(st.got.at(-1).startsWith('3:'), '서명이 필요하면 서명해서');
  assert.throws(() => c.run('temp', 60), /15~28/); assert.throws(() => c.run('nope'), /모르는/);
  st.nokey = true; const c2 = C.create({ call, vin: () => VIN, privateKey: () => pem, log() {}, now: () => now, sleep: async () => {} }); await assert.rejects(async () => c2.run('lock'), /앱 키/);
  console.log('tesla-cmd-unit 통과');
})().catch((e) => { console.error(e); process.exit(1); });
