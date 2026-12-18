'use strict';
// 허브(컨테이너) ↔ 호스트 에이전트(deploy/agent.sh, systemd) 사이의 파일 기반 제어 채널.
//  data/control/requests/*.json  허브가 쓰고 에이전트가 실행 후 지운다 (터널 연결, 지금 업데이트, 재시작)
//  data/control/status.json      에이전트가 쓴다 (현재 커밋, 마지막 확인·업데이트, 터널 상태, 로그인 링크, APK 버전)
//  data/control/config.json      허브가 쓴다 (자동 업데이트 여부, 브랜치, 터널 호스트명) → 에이전트가 읽는다
//  data/control/reset-admin      호스트에서 'dashpic reset-admin'이 만든다 → 허브가 관리자 초기화
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function create({ env, log }) {
  const dir = path.join(env.DATA_DIR, 'control');
  const reqDir = path.join(dir, 'requests');
  fs.mkdirSync(reqDir, { recursive: true });

  function request(action, args = {}) {
    if (!['tunnel_login', 'tunnel_token', 'tunnel_remove', 'update_now', 'restart', 'cars_apply'].includes(action)) throw new Error('알 수 없는 요청');
    const id = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const f = path.join(reqDir, `${id}.json`);
    fs.writeFileSync(f + '.tmp', JSON.stringify({ id, action, args, ts: Math.floor(Date.now() / 1000) }), { mode: 0o600 });
    fs.renameSync(f + '.tmp', f);   // 에이전트가 반쯤 쓴 파일을 읽지 않도록
    log('관리 요청', action);
    return id;
  }

  function status() {
    try { return JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8')); } catch { return null; }
  }
  function pending() {
    let list = []; try { list = fs.readdirSync(reqDir).filter((f) => f.endsWith('.json')); } catch { return []; }
    return list.map((f) => { try { return JSON.parse(fs.readFileSync(path.join(reqDir, f), 'utf8')); } catch { return null; } }).filter(Boolean);
  }
  function writeConfig(cfg) {
    const f = path.join(dir, 'config.json');
    try { fs.writeFileSync(f + '.tmp', JSON.stringify(cfg, null, 1)); fs.renameSync(f + '.tmp', f); }
    catch (e) { log('에이전트 설정 파일 쓰기 실패', e.code || e.message); }
  }
  function watchResetAdmin(fn) {
    const f = path.join(dir, 'reset-admin');
    return setInterval(() => { try { if (fs.existsSync(f)) { fs.rmSync(f, { force: true }); fn(); } } catch (e) { log('관리자 초기화 오류', e.message); } }, 3000);
  }
  return { request, status, pending, writeConfig, watchResetAdmin, dir };
}

module.exports = { create };
