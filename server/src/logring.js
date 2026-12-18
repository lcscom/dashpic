'use strict';
// 서버 로그: 콘솔(도커 로그) + 최근 400줄을 메모리에(관리 → 서버 상태에서 보기). 오류로 보이는 줄은 표시
const ring = [];
const ERR = /실패|오류|error|거부|timeout|시간 초과|EACCES|ENOSPC/i;
function log(...a) {
  const ts = new Date().toISOString();
  const line = a.map((x) => (typeof x === 'string' ? x : x instanceof Error ? x.message : JSON.stringify(x))).join(' ');
  console.log(ts, line);
  ring.push({ ts: Math.floor(Date.now() / 1000), line: line.slice(0, 500), err: ERR.test(line) });
  if (ring.length > 400) ring.splice(0, ring.length - 400);
}
const recent = (n = 200, errOnly = false) => (errOnly ? ring.filter((r) => r.err) : ring).slice(-n);
const errorsSince = (ts) => ring.filter((r) => r.err && r.ts >= ts).length;
module.exports = { log, recent, errorsSince };
