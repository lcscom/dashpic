'use strict';
// 외부 사본(.db.enc) 풀기: node src/tools/decrypt-backup.js <입력.db.enc> <출력.db>
//   암호는 환경 변수 DASHPIC_BACKUP_PASS(없으면 표준 입력 한 줄). 풀린 파일은 무결성 검사까지 한다.
//   VM에서는 sudo dashpic decrypt <파일> 이 이 도구를 허브 컨테이너 안에서 돌린다.
const fs = require('fs');
const { decryptFile } = require('../offsite');

(async () => {
  const [inp, out] = process.argv.slice(2);
  if (!inp || !out) { console.error('사용: decrypt-backup.js <입력.db.enc> <출력.db>'); process.exit(2); }
  if (!fs.existsSync(inp)) { console.error('파일 없음: ' + inp); process.exit(2); }
  if (fs.existsSync(out)) { console.error('출력 파일이 이미 있습니다: ' + out); process.exit(2); }
  let pass = process.env.DASHPIC_BACKUP_PASS || '';
  if (!pass) pass = fs.readFileSync(0, 'utf8').split('\n')[0];
  if (!pass) { console.error('암호가 없습니다(DASHPIC_BACKUP_PASS 또는 표준 입력)'); process.exit(2); }
  try { await decryptFile(inp, out, pass); } catch (e) { console.error('풀기 실패: ' + e.message); process.exit(1); }
  const { DatabaseSync } = require('node:sqlite');
  const d = new DatabaseSync(out, { readOnly: true });
  const ic = Object.values(d.prepare('PRAGMA integrity_check').get())[0];
  const admin = !!d.prepare("SELECT 1 FROM kv WHERE k = 'admin'").get();
  d.close();
  if (ic !== 'ok' || !admin) { console.error(`풀었지만 DB가 이상합니다(무결성 ${ic}, 관리자 계정 ${admin ? '있음' : '없음'})`); process.exit(1); }
  console.log(`풀기 완료: ${out} (무결성 ok)`);
})();
