// 내부망 우선 연결 단위 테스트
const assert = require('assert');
const L = require('../src/lan');
assert(L.isPrivate('192.168.0.10') && L.isPrivate('::ffff:10.1.2.3') && L.isPrivate('172.20.0.1') && L.isPrivate('fd00::1') && !L.isPrivate('8.8.8.8') && !L.isPrivate('172.32.0.1'));
const rq = (ip, h = {}) => ({ headers: h, socket: { remoteAddress: ip } });
assert(L.isLanReq(rq('192.168.0.23')), '집 기기 직접');
assert(!L.isLanReq(rq('172.18.0.5', { 'cf-ray': 'x', 'cf-connecting-ip': '1.2.3.4' })), '터널(cloudflared는 사설 주소에서 오지만 cf-ray가 붙음)');
assert(!L.isLanReq(rq('203.0.113.9')), '공인 주소 직접');
let st = { lan: ['192.168.0.50', '8.8.8.8'] }, conf = { lanPrefer: true, lanUrl: '', lanPort: 8080 };
const lan = L.create({ cfg: () => conf, control: { status: () => st }, log: () => {}, fetchImpl: async (u) => ({ text: async () => (u.includes('1.1.1.1') ? 'fl=1\nip=211.36.1.2\nts=1' : 'ip=2001:db8:1:2::9') }) });
(async () => {
  assert.deepStrictEqual(lan.hostLan(), ['192.168.0.50'], '사설만');
  assert.strictEqual(lan.lanUrl(), 'http://192.168.0.50:8080');
  await lan.refreshEgress();
  assert(lan.sameHome(rq('172.18.0.5', { 'cf-ray': 'x', 'cf-connecting-ip': '211.36.1.2' })), '같은 공인 IP = 같은 집');
  assert(lan.sameHome(rq('172.18.0.5', { 'cf-ray': 'x', 'cf-connecting-ip': '2001:db8:1:2:abcd::1' })), '같은 IPv6 /64');
  assert(!lan.sameHome(rq('172.18.0.5', { 'cf-ray': 'x', 'cf-connecting-ip': '211.36.1.3' })));
  let i = lan.info(rq('172.18.0.5', { 'cf-ray': 'x', 'cf-connecting-ip': '211.36.1.2' })); assert(i.same && !i.lan && i.url === 'http://192.168.0.50:8080');
  i = lan.info(rq('192.168.0.23')); assert(i.lan && !i.same, '이미 내부망');
  conf.lanUrl = 'http://nas.local:8080'; assert.strictEqual(lan.lanUrl(), 'http://nas.local:8080');
  st = {}; conf.lanUrl = ''; assert.strictEqual(lan.info(rq('1.1.1.1', { 'cf-ray': 'x', 'cf-connecting-ip': '211.36.1.2' })).same, false, '내부 주소 모르면 옮기지 않음');
  console.log('LAN UNIT PASS');
})().catch((e) => { console.error('LAN UNIT FAIL', e); process.exit(1); });
