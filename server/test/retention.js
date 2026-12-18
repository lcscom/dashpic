// 보존 정리 단위 테스트: 증거 패키지 구간의 클립은 보존 기간이 지나도 남는다
const assert = require('assert'), path = require('path');
const dir = process.argv[2] || '/tmp/rt';
const db = require('../src/db').open(dir);
const { now } = require('../src/util');
const cfg = () => ({ retainDaysNormal: 1, retainDaysEvent: 1, retainDaysGps: 30, maxClipsGb: 0 });
const media = require('../src/media').create({ db, env: { DATA_DIR: dir }, cfg, log: () => {}, broadcast: () => {} });
const t = now() - 3 * 86400;
const ins = db.prepare('INSERT INTO clips(name, counter, kind, cam, ts, day, size, on_server) VALUES(?,?,?,?,?,?,?,1)');
ins.run('NOa', 1, 'NO', 'F', t, '2026-01-01', 10); ins.run('NOb', 2, 'NO', 'F', t - 3600, '2026-01-01', 10);
media.setProtect(() => [[t - 60, t + 60]]);
media.retention();
const left = db.prepare('SELECT name FROM clips').all().map((r) => r.name);
assert.deepStrictEqual(left, ['NOa']);
console.log('OK 보존 정리: 패키지 구간 클립만 남음');

// 주차 타이머 만료 → 알림 1번, 타이머 비움
const raised = [];
const journal = require('../src/journal').create({ db, alerts: { raise: (a) => raised.push(a) }, broadcast: () => {}, log: () => {} });
journal.setTimer(30);
db.kv.set('parkTimer', { ...db.kv.get('parkTimer'), due: now() - 1 });
journal.tick(); journal.tick();
assert.strictEqual(raised.filter((a) => a.type === 'parktimer').length, 1);
assert.strictEqual(journal.timer(), null);
assert.throws(() => journal.setTimer(2));
console.log('OK 주차 타이머 만료 알림 1번');
