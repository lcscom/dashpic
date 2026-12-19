'use strict';
// 안정화: (1) 디스크 비상 정리 (2) 파이프라인 단계별 점검·알림
//  디스크: 남은 공간이 최소치 아래로 내려가면 가장 오래된 1초 사진(시간 단위) → 보관 안 한 서버 녹화 순으로 지운다.
//          충격·주차 클립(증거)과 '보관'한 녹화는 지우지 않는다. 6시간에 한 번 알림.
//  점검: 폰 → 대시캠 → 라이브 → 서버 녹화 → 1초 사진 → 인식 작업자 → 분석 밀림 → 디스크. 폰과 대시캠이 붙어 있는데
//        뒷단계가 2분 넘게 이상하면 알린다(차가 꺼져 있는 건 정상이라 알리지 않음).

function create({ cfg, log, alerts, frames, vision, scene, mediamtx, state, freeBytes, now = () => Math.floor(Date.now() / 1000) }) {
  let lastDiskAlert = 0, cleaned = { at: null, frames: 0, recs: 0, bytes: 0 };

  /** 비상 정리. 반환: 지운 바이트 */
  function disk() {
    const c = cfg(), min = c.diskMinFreeGb * 1e9;
    let free = freeBytes();
    if (free == null || free >= min) return 0;
    const target = min * 1.2;   // 조금 넉넉히 비워 바로 다시 걸리지 않게
    let gone = 0, nf = 0, nr = 0;
    for (let i = 0; i < 5000 && free < target; i++) {
      let b = frames.dropOldestHour();
      if (b > 0) nf++;
      else { b = vision.dropOldestRec(); if (b > 0) nr++; else break; }
      gone += b; free = freeBytes() ?? free + b;
    }
    cleaned = { at: now(), frames: nf, recs: nr, bytes: gone };
    log('디스크 비상 정리', `1초 사진 ${nf}시간분 · 서버 녹화 ${nr}개 · ${(gone / 1e9).toFixed(1)}GB`);
    if (alerts && now() - lastDiskAlert > 6 * 3600) {
      lastDiskAlert = now();
      alerts.raise({ type: 'disk', level: free < min ? 'critical' : 'warn', title: free < min ? '디스크가 꽉 찼습니다' : '디스크 공간이 부족해 오래된 기록을 지웠습니다',
        detail: `남은 공간 ${(free / 1e9).toFixed(1)}GB(최소 ${c.diskMinFreeGb}GB) · 1초 사진 ${nf}시간분·서버 녹화 ${nr}개 지움. 보존 기간·용량 상한을 줄이거나 디스크를 늘리세요.`, key: 'disk-emergency', dedupe: 3600 });
    }
    return gone;
  }

  // ---------- 파이프라인 점검 ----------
  const badSince = new Map(), alerted = new Set();
  async function pipeline() {
    const c = cfg(), t = now();
    const phone = !!state.agent;
    const teleFresh = t - (state.teleAt || 0) < 90 && (state.teleAt || 0) > (state.camOffAt || 0);
    const cam = phone && (state.camOnline === true || teleFresh);
    const recOn = !!mediamtx.recording();
    const mtx = recOn ? await mediamtx.pathInfo('cam') : null;
    const recAge = vision.lastWriteAge();
    const fr = frames.status(), vs = vision.stats(), ss = scene.stats();
    const free = freeBytes();
    const st = [];
    const add = (key, label, ok, detail, relevant = true) => st.push({ key, label, ok: relevant ? ok : null, detail });
    add('phone', '폰 연결', phone, phone ? '연결됨' : '폰이 서버에 연결돼 있지 않음(차가 꺼져 있으면 정상)');
    add('cam', '대시캠', cam, cam ? '붙어 있음' : '폰이 대시캠 Wi-Fi에 없음(대시캠 꺼짐)', phone);
    add('live', '라이브 수신', !!(mtx && mtx.ok && mtx.ready), mtx ? (mtx.ok ? (mtx.ready ? `받는 중 ${(mtx.bytes / 1e6).toFixed(0)}MB` : '대시캠 라이브를 아직 못 받음') : mtx.error) : '녹화 꺼짐', cam && c.liveRec);
    add('rec', '서버 녹화', recAge < 180, Number.isFinite(recAge) ? `마지막 기록 ${Math.round(recAge)}초 전` : '녹화 파일 없음', cam && c.liveRec && recOn);
    add('frames', '1초 사진', fr.lastAgo != null && fr.lastAgo <= 30, fr.lastAgo != null ? `마지막 ${fr.lastAgo}초 전 · 재연결 ${Math.max(0, fr.restarts - 1)} · 멈춤 감지 ${fr.stalls}` : (fr.error || '아직 없음'), cam && c.frameGrab && fr.active);
    add('worker', '인식 작업자', !!vs.workerAlive, vs.workerAlive ? '응답 중' : 'vision 컨테이너 응답 없음', c.vision);
    const lag = Math.max(ss.lagSec || 0, 0), recQ = vs.recs.queued || 0;
    add('backlog', '분석 밀림', lag < 180 && recQ < 30, `장면 ${Math.round(lag)}초 늦음 · 녹화 조각 대기 ${recQ}개`, c.vision && vs.workerAlive);
    add('disk', '디스크', free == null || free >= c.diskMinFreeGb * 1e9, free == null ? '알 수 없음' : `남은 공간 ${(free / 1e9).toFixed(1)}GB${cleaned.at ? ` · 마지막 비상 정리 ${Math.round((t - cleaned.at) / 60)}분 전` : ''}`);
    add('mtxfix', '라이브 설정 복구', true, `${mediamtx.fixes().fixes}번 자동 복구`);
    return { at: t, stages: st, ok: st.every((x) => x.ok !== false) };
  }
  /** 30초마다: 고장 단계가 2분 넘게 이어지면 한 번 알림(같은 단계는 1시간에 한 번), 회복되면 기록 */
  async function watch() {
    const c = cfg(), p = await pipeline(), t = now();
    for (const s of p.stages) {
      if (s.ok === false) {
        if (!badSince.has(s.key)) badSince.set(s.key, t);
        if (c.pipelineAlert && !['phone', 'cam'].includes(s.key) && t - badSince.get(s.key) >= 120 && !alerted.has(s.key) && alerts) {
          alerted.add(s.key);
          alerts.raise({ type: 'pipeline', level: s.key === 'disk' || s.key === 'worker' ? 'critical' : 'warn', title: `점검: ${s.label} 이상`, detail: s.detail, key: 'pipeline:' + s.key, dedupe: 3600 });
        }
      } else if (badSince.has(s.key)) {
        if (alerted.has(s.key)) log('점검 회복', s.label);
        badSince.delete(s.key); alerted.delete(s.key);
      }
    }
    return p;
  }
  return { disk, pipeline, watch, cleaned: () => cleaned };
}

module.exports = { create };
