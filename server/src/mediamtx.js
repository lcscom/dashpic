'use strict';
// MediaMTX(라이브 변환기)의 경로를 API로 바로 바꾼다 → 관리 UI에서 라이브 경로를 고치면 재시작 없이 적용.
// cam  = rtsp://hub:<터널포트><livePath>,  cam2 = ...<livePath2>
function create({ env, log }) {
  const api = env.MEDIAMTX_API || 'http://mediamtx:9997';
  const tunnelHost = env.TUNNEL_HOST || 'hub';
  let pendingTimer = null;
  let rec = false, last = null;   // 서버 상시 녹화 중인지(cam 경로를 늘 당기며 1분 조각으로 녹화)

  async function setPath(name, source) {
    const recHere = rec && name === 'cam';
    const body = JSON.stringify({ source, rtspTransport: 'tcp', sourceOnDemand: !recHere, sourceOnDemandStartTimeout: '20s', sourceOnDemandCloseAfter: '15s',
      record: recHere, recordPath: '/recordings/%path/%Y-%m-%d_%H-%M-%S-%f', recordFormat: 'fmp4', recordPartDuration: '1s', recordSegmentDuration: '60s', recordDeleteAfter: '0s' });
    let r = await fetch(`${api}/v3/config/paths/patch/${name}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(5000) });
    if (r.status === 404 || r.status === 400) r = await fetch(`${api}/v3/config/paths/add/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error(`${name}: HTTP ${r.status} ${await r.text().catch(() => '')}`);
  }

  /** 설정을 적용. MediaMTX가 아직 안 떠 있으면 10초마다 재시도 */
  async function apply(s) {
    clearTimeout(pendingTimer); last = s;
    const base = `rtsp://${tunnelHost}:${env.RTSP_TUNNEL_PORT}`;
    try {
      await setPath('cam', base + s.livePath);
      await setPath('cam2', base + s.livePath2);
      log('라이브 경로 적용', s.livePath, s.livePath2);
      return true;
    } catch (e) {
      pendingTimer = setTimeout(() => apply(s), 10000);
      return false;
    }
  }
  /** WebRTC 후보 주소(호스트 내부망·공인 IP/이름) — 컨테이너 IP로는 밖에서 닿지 않으므로 */
  let hostTimer = null;
  async function setWebrtcHosts(hosts) {
    clearTimeout(hostTimer);
    try {
      const r = await fetch(`${api}/v3/config/global/patch`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ webrtcAdditionalHosts: hosts }), signal: AbortSignal.timeout(5000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      if (hosts.length) log('WebRTC 주소 적용', hosts.join(', '));
    } catch { hostTimer = setTimeout(() => setWebrtcHosts(hosts), 15000); }
  }
  /** 서버 녹화 켜고 끄기: 켜면 시청자가 없어도 폰 터널로 계속 당겨 녹화한다 */
  async function setRecording(on, s) {
    if (on === rec && s === last) return false;
    rec = !!on; await apply(s || last);
    log(rec ? '서버 녹화 시작(라이브를 그대로 1분 조각으로 저장)' : '서버 녹화 멈춤');
    return true;
  }
  return { apply, setRecording, recording: () => rec, setWebrtcHosts, stop: () => { clearTimeout(pendingTimer); clearTimeout(hostTimer); } };
}
module.exports = { create };
