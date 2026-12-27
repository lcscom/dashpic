// 주행 안내 엔진: 답을 아는 길(정북 직선)에서 단속·구간단속·과태료·말하기·경로·표준데이터 코드 해석
const assert = require('assert'), R = require('../src/road');
const M = 1 / 111195;   // 위도 1m
const P = (m, kmh, ts, o = {}) => ({ ts, lat: 37 + m * M, lon: 127, kmh, bearing: 0, ...o });
const cam = (id, m, o) => ({ id, lat: 37 + m * M, lon: 127.0001, lim: 60, type: 'fixed', len: 0, zone: null, rear: 0, name: id, dir: null, src: '공공데이터', ...o });
function drive(cams, legs, route) { const ix = R.index(cams), said = [], pass = [], secs = []; const e = R.engine({ cams: () => ix, cfg: () => ({ alertDist: 600, margin: 5 }), say: (t) => said.push(t), onPass: (x) => pass.push(x), onSection: (x) => secs.push(x) }); let m = 0, ts = 1e9; const log = []; for (const [to, kmh] of legs) while (m < to) { log.push([m, JSON.parse(JSON.stringify(e.step(P(m, kmh, ts), route)))]); m += kmh / 3.6; ts++; } return { said, pass, secs, log, e }; }
{ // 과속 카메라: 멀리서 한 번, 가까이서 넘고 있으면 한 번 더, 통과 기록과 과태료
  const r = drive([cam('A', 2000)], [[3000, 82]]);
  assert.strictEqual(r.said.length, 3, r.said.join('|')); assert(/제한 60/.test(r.said[0]) && /감속/.test(r.said[1]) && /통과 속도 82/.test(r.said[2]));
  assert.deepStrictEqual([r.pass.length, r.pass[0].kmh, r.pass[0].over, r.pass[0].fine], [1, 82, 22, 70000]);
  const at = r.log.find(([m]) => m > 1500)[1]; assert(Math.abs(at.next.d - 480) < 40 && at.limit === 60, JSON.stringify(at));
}
{ const r = drive([cam('A', 2000, { zone: 'child', lim: 30 }), cam('B', 2500, { type: 'signal', lim: null })], [[3000, 28]]); assert.strictEqual(r.pass.length, 2); assert(r.pass.every((x) => !x.fine) && r.said.some((x) => /어린이보호구역/.test(x)) && r.said.some((x) => /신호/.test(x))); }
{ // 지나온 카메라·옆길은 말하지 않음
  const r = drive([cam('back', -500), cam('side', 1000, { lon: 127.03 })], [[2000, 60]]); assert.deepStrictEqual([r.said, r.pass], [[], []]); }
{ // 구간단속: 앞은 빠르게(108), 뒤는 느리게(72) → 평균과 권장 속도
  const r = drive([cam('S', 1000, { type: 'section_start', len: 6000, lim: 90 }), cam('E', 7000, { type: 'section_end' })], [[4000, 108], [8000, 72]]);
  const mid = r.log.find(([m]) => m > 3950)[1].section; assert(Math.abs(mid.avg - 108) <= 2 && mid.over && mid.target >= 74 && mid.target <= 80, JSON.stringify(mid));   // 남은 3km 를 77km/h 이하로
  assert.strictEqual(r.secs.length, 1); assert(Math.abs(r.secs[0].avg - 86) <= 3 && !r.secs[0].fine, JSON.stringify(r.secs)); assert.strictEqual(r.e.state.section, null);
}
{ // 표준데이터 코드
  const f = (o) => R.fromStd({ latitude: '37.5', longitude: '127', ...o }, 1);
  assert.strictEqual(f({ regltSe: '04' }), null, '주정차 제외'); assert.strictEqual(f({ regltSe: '01+02', lmttVe: '60' }).type, 'signal_speed'); assert.strictEqual(f({ regltSe: '02' }).type, 'signal'); assert.strictEqual(f({ regltSe: '03' }).type, 'lane'); assert.strictEqual(f({ regltSe: '1', lmttVe: '50', prtcareaType: '02' }).zone, 'child');
  assert.deepStrictEqual([f({ regltSe: '01', regltSctnLcSe: '01', ovrspdRegltSctnLt: '7.4', lmttVe: '100' })].map((x) => [x.type, x.len, x.lim]), [['section_start', 7400, 100]]); assert.strictEqual(R.fromStd({ latitude: '0', longitude: '0' }), null);
  const c = R.parseCsv('\uFEFF무인교통단속카메라관리번호,위도,경도,단속구분,제한속도,설치장소\nA1,37.5,127.1,1,60,"강남, 사거리"\n'); assert.strictEqual(R.fromStd(c[0]).name, '강남, 사거리'); assert.throws(() => R.parseCsv('a,b\n1,2')); }
{ // 경로: 단속은 경로 위 것만, 진행·이탈
  const coords = []; for (let m = 0; m <= 5000; m += 50) coords.push([37 + m * M, 127]); const r = R.prepRoute({ coords, steps: [{ lat: 37 + 3000 * M, lon: 127, text: '우회전' }, { lat: 37 + 5000 * M, lon: 127, text: '도착' }] }, R.index([cam('on', 2000), cam('off', 2500, { lon: 127.002 })]));
  assert(Math.abs(r.dist - 5000) < 5 && Math.abs(r.steps[0].at - 3000) < 30); assert.deepStrictEqual(r.cams.map((x) => x.c.id), ['on']);
  R.progress(r, P(1000, 60, 1)); assert(Math.abs(r.along - 1000) < 5 && Math.abs(r.rem - 4000) < 10); for (let i = 0; i < 5; i++) R.progress(r, { ...P(1100, 60, 1), lon: 127.01 }); assert(r.off >= 4); }
{ const o = R.fromOsm([{ type: 'node', id: 1, lat: 37, lon: 127 }, { type: 'node', id: 2, lat: 37.05, lon: 127 }, { type: 'relation', id: 9, tags: { enforcement: 'average_speed', maxspeed: '100' }, members: [{ role: 'from', ref: 1 }, { role: 'to', ref: 2 }] }, { type: 'node', id: 3, lat: 37.1, lon: 127, tags: { amenity: 'charging_station', brand: 'Tesla' } }, { type: 'way', id: 4, center: { lat: 37.2, lon: 127 }, tags: { highway: 'services', name: '안성휴게소' } }]); assert.deepStrictEqual([o.cams.map((x) => x.type), o.poi.map((x) => [x.kind, x.tesla])], [['section_start', 'section_end'], [['charge', 1], ['services', 0]]]); }
console.log('road-unit 통과');
