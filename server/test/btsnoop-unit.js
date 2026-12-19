// 블루투스 켜는 명령 학습기 단위 테스트: 가짜 btsnoop(H4) — 광고 이름 · LE 연결 · 서비스/특성/설명자 탐색 · 쪼개진 ACL 재조립
//  · 알림 켜기(CCCD) · 쓰기 요청/명령 · 긴 쓰기(prepare/execute) · 다른 기기(워치) 섞임 · GATT 캐시(핸들만) · zip 안의 기록 · 단계 검사
const assert = require('assert'), zlib = require('zlib');
const B = require('../src/btsnoop');

let T = 1_000_000n;
const recs = [];
const rec = (type, bytes, rx, dt = 10) => { T += BigInt(dt) * 1000n; recs.push({ d: Buffer.from([type, ...bytes]), rx, t: T }); };
const le16 = (v) => [v & 0xff, v >> 8];
const addr = (s) => s.split(':').reverse().map((x) => parseInt(x, 16));
const u128 = (u) => [...Buffer.from(u.replace(/-/g, ''), 'hex')].reverse();
const evt = (code, params) => rec(4, [code, params.length, ...params], true);
const acl = (h, pb, payload, rx, dt) => rec(2, [...le16(h | (pb << 12)), ...le16(payload.length), ...payload], rx, dt);
const att = (h, a, rx, dt) => { const l2 = [...le16(a.length), ...le16(4), ...a]; acl(h, rx ? 2 : 0, l2, rx, dt); };
const advName = (a, name) => { const nm = [...Buffer.from(name)]; const data = [nm.length + 1, 0x09, ...nm]; evt(0x3e, [0x02, 1, 0x00, 0x00, ...addr(a), data.length, ...data, 0xc0]); };
const conn = (h, a) => evt(0x3e, [0x01, 0x00, ...le16(h), 0x00, 0x00, ...addr(a), 0x18, 0, 0, 0, 0x2a, 0, 0]);
const NUS = '6e400001-b5a3-f393-e0a9-e50e24dcca9e', RX = '6e400002-b5a3-f393-e0a9-e50e24dcca9e', TX = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';

// 1) 워치(다른 기기): 연결·쓰기 몇 개 — 후보에서 밀려야 함
advName('11:22:33:44:55:66', 'Galaxy Watch6'); conn(0x41, '11:22:33:44:55:66');
att(0x41, [0x12, ...le16(0x10), 0x01], false); att(0x41, [0x12, ...le16(0x11), 0x02], false);
// 2) 대시캠
advName('AA:BB:CC:DD:EE:01', '70mai_A810_ab12'); conn(0x40, 'AA:BB:CC:DD:EE:01');
att(0x40, [0x11, 6, ...le16(1), ...le16(5), ...le16(0x1800), 6, 0, 0, 0]  .slice(0, 8), true);   // GAP 1~5
att(0x40, [0x11, 20, ...le16(0x20), ...le16(0x30), ...u128(NUS)], true);                      // 맞춤 서비스 0x20~0x30
att(0x40, [0x08, ...le16(0x20), ...le16(0x30), ...le16(0x2803)], false);
// 특성 선언 응답(21바이트 항목 2개)을 두 ACL 조각으로 쪼개 보냄
const rsp = [0x09, 21, ...le16(0x21), 0x0c, ...le16(0x22), ...u128(RX), ...le16(0x23), 0x10, ...le16(0x24), ...u128(TX)];
const l2 = [...le16(rsp.length), ...le16(4), ...rsp];
acl(0x40, 2, l2.slice(0, 27), true); acl(0x40, 1, l2.slice(27), true);
att(0x40, [0x05, 1, ...le16(0x25), ...le16(0x2902)], true);                                    // CCCD = 0x25
att(0x40, [0x12, ...le16(0x03), 0x41], false);                                                  // GAP 쓰기(무시돼야 함)
att(0x40, [0x12, ...le16(0x25), 0x01, 0x00], false, 20);                                        // 알림 켜기
att(0x40, [0x52, ...le16(0x22), 0xa5, 0x01, 0x02], false, 30);                                  // 쓰기 명령
att(0x40, [0x16, ...le16(0x22), ...le16(0), 0xb0, 0xb1], false, 900);                           // 긴 쓰기 (0.9초 뒤 → d:)
att(0x40, [0x16, ...le16(0x22), ...le16(2), 0xb2], false, 5); att(0x40, [0x18, 1], false, 5);
att(0x40, [0x1b, ...le16(0x24), 0x07], true);
att(0x40, [0x12, ...le16(0x25), 0x01, 0x00], false);                                            // 같은 알림 켜기 반복(한 번만)
evt(0x05, [0x00, ...le16(0x40), 0x13]);                                                         // 끊김
// 3) 같은 핸들 재사용 — GATT 캐시(탐색 없이 핸들로만 씀)
conn(0x40, 'AA:BB:CC:DD:EE:01');
att(0x40, [0x12, ...le16(0x2a), 0x09, 0x09], false);

const file = (link = 1002) => {
  const h = Buffer.alloc(16); h.write('btsnoop\0', 0, 'latin1'); h.writeUInt32BE(1, 8); h.writeUInt32BE(link, 12);
  return Buffer.concat([h, ...recs.map((r) => { const x = Buffer.alloc(24); x.writeUInt32BE(r.d.length, 0); x.writeUInt32BE(r.d.length, 4); x.writeUInt32BE(r.rx ? 1 : 0, 8); x.writeBigUInt64BE(r.t, 16); return Buffer.concat([x, r.d]); })]);
};
const r = B.learn(file());
assert.strictEqual(r.best.name, '70mai_A810_ab12', JSON.stringify(r.candidates.map((c) => c.name)));
assert.deepStrictEqual(r.best.steps, [
  `n:${NUS}/${TX}`,
  `c:${NUS}/${RX}:a50102`,
  'd:900',
  `w:${NUS}/${RX}:b0b1b2`,
], JSON.stringify(r.best.steps));
const cache = r.candidates.find((c) => !c.gattKnown && c.addr === 'AA:BB:CC:DD:EE:01');
assert(cache && cache.steps[0] === 'w:#42:0909', '캐시 연결은 핸들로: ' + JSON.stringify(cache));
assert.strictEqual(r.candidates[r.candidates.length - 1].name, 'Galaxy Watch6');
assert.strictEqual(B.validateSteps(r.steps), r.steps, '학습 결과는 검사 통과');

// zip(버그 리포트) 안의 기록
const raw = file(), comp = zlib.deflateRawSync(raw), name = Buffer.from('FS/data/misc/bluetooth/logs/btsnoop_hci.log');
const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(name.length, 26);
const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(8, 10); cd.writeUInt32LE(comp.length, 20); cd.writeUInt32LE(raw.length, 24); cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(0, 42);
const cdOff = 30 + name.length + comp.length;
const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(46 + name.length, 12); eocd.writeUInt32LE(cdOff, 16);
const zip = Buffer.concat([lh, name, comp, cd, name, eocd]);
assert.deepStrictEqual(B.learn(zip).best.steps, r.best.steps, 'zip 안 기록');

// 오류·검사
assert.throws(() => B.learn(Buffer.from('hello world, not a log')), /btsnoop/);
assert.throws(() => B.validateSteps('w:fff1'), /hex/);
assert.throws(() => B.validateSteps('x:fff1'), /동작/);
assert.throws(() => B.validateSteps('w:zz/fff1:01'), /서비스/);
assert.strictEqual(B.validateSteps(' n:fff2 ;\n w:#0x2a:01 02\n// 메모\nd:300 '), 'n:fff2; w:#0x2a:01 02; d:300');
assert.strictEqual(B.validateSteps(''), '');
const settings = require('../src/settings');
assert.throws(() => settings.validate({ ...settings.DEFAULTS, phone: { ...settings.DEFAULTS.phone, bleWakeSteps: 'w:fff1' } }), /hex/);
assert.throws(() => settings.validate({ ...settings.DEFAULTS, phone: { ...settings.DEFAULTS.phone, bleName: '(bad' } }), /정규식/);
console.log('BTSNOOP UNIT PASS');
