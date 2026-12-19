// 안정화 단위 테스트: 디스크 비상 정리(1초 사진 → 녹화 순, 알림) · 파이프라인 점검(차 꺼짐은 정상, 2분 넘게 고장이면 한 번 알림, 회복)
const assert = require('assert');
let T = 2000000000, free = 50e9;
const C = { diskMinFreeGb: 10, pipelineAlert: true, liveRec: true, frameGrab: true, vision: true };
const raised = [], logs = [];
let hours = 5, recs = 3;
const frames = { dropOldestHour: () => (hours > 0 ? (hours--, free += 2e9, 2e9) : 0), status: () => fst };
const vision = { dropOldestRec: () => (recs > 0 ? (recs--, free += 1e9, 1e9) : 0), lastWriteAge: () => recAge, stats: () => ({ workerAlive: worker, recs: { queued: 0 } }) };
let fst = { active: true, lastAgo: 2, restarts: 1, stalls: 0 }, recAge = 30, worker = true;
const scene = { stats: () => ({ lagSec: 5 }) };
let mtxInfo = { ok: true, ready: true, bytes: 5e6 };
const mediamtx = { recording: () => true, pathInfo: async () => mtxInfo, fixes: () => ({ fixes: 0 }) };
const state = { agent: null, camOnline: null, teleAt: 0 };
const g = require('../src/guard').create({ cfg: () => C, log: (...a) => logs.push(a.join(' ')), alerts: { raise: (a) => raised.push(a) }, frames, vision, scene, mediamtx, state, freeBytes: () => free, now: () => T });
(async () => {
  // 1 디스크: 여유 있으면 아무것도 안 함
  assert.strictEqual(g.disk(), 0);
  // 3GB 남음 → 최소 10GB의 1.2배(12GB)까지: 1초 사진 5시간분(10GB) 다 지우고 녹화 조각 1개 더
  free = 1e9; const gone = g.disk();
  assert.strictEqual(hours, 0); assert.strictEqual(recs, 2); assert.strictEqual(gone, 11e9); assert(free >= 12e9);
  assert(raised.some((a) => a.type === 'disk' && a.level === 'warn' && a.detail.includes('1초 사진 5시간분')), JSON.stringify(raised));
  free = 1e9; recs = 0; g.disk(); assert.strictEqual(raised.filter((a) => a.type === 'disk').length, 1, '6시간에 한 번 알림');
  free = 50e9;
  // 2 점검: 폰 없음(차 꺼짐) → 뒷단계는 해당 없음, 알림 없음
  let p = await g.pipeline();
  assert.strictEqual(p.stages.find((s) => s.key === 'phone').ok, false); assert.strictEqual(p.stages.find((s) => s.key === 'live').ok, null);
  T += 600; await g.watch(); assert(!raised.some((a) => a.type === 'pipeline'), '폰·대시캠 꺼짐은 알리지 않음');
  // 폰·대시캠 붙음 + 1초 사진 멈춤 → 2분 지나야 한 번 알림 → 회복
  state.agent = {}; state.teleAt = T; fst = { active: true, lastAgo: 90, restarts: 4, stalls: 2, error: '30초 동안 사진 없음' };
  await g.watch(); assert(!raised.some((a) => a.type === 'pipeline'), '바로는 안 알림');
  T += 130; state.teleAt = T; await g.watch(); await g.watch();
  const pa = raised.filter((a) => a.type === 'pipeline'); assert.strictEqual(pa.length, 1); assert(pa[0].title.includes('1초 사진') && pa[0].detail.includes('멈춤 감지 2'), JSON.stringify(pa[0]));
  fst = { active: true, lastAgo: 1, restarts: 5, stalls: 2 }; T += 30; state.teleAt = T; await g.watch();
  assert(logs.some((l) => l.includes('점검 회복')));
  // 인식 작업자 죽음 → 긴급
  worker = false; await g.watch(); T += 150; state.teleAt = T; await g.watch();
  assert(raised.some((a) => a.type === 'pipeline' && a.title.includes('인식 작업자') && a.level === 'critical'));
  p = await g.pipeline(); assert.strictEqual(p.ok, false);
  console.log('GUARD UNIT PASS');
})().catch((e) => { console.error('GUARD UNIT FAIL', e); process.exit(1); });
