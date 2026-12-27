'use strict';
// 라이브·원격 명령: /api/cmd, WebRTC(WHEP)·HLS 중계
//   server.js 라우터에서 분리. 처리하지 않은 요청이면 NEXT를 돌려준다(다음 라우트로).
const path = require('path');
const { NEXT } = require('./next');

/**
 * MediaMTX 1.18부터 재생 목록(index.m3u8)을 열면 먼저 302 + 쿠키로 세션을 만든다. 중계에서는 쿠키가 오가지 않아 영상이 시작되지 않았다.
 * cookieCheck=1 을 쿠키 없이 붙이면 세션을 조각 주소(?session=…)에 넣어 준다. 옛 버전은 이 값을 무시한다.
 */
function hlsQuery(file, search) {
  if (file !== 'index.m3u8') return search || '';
  return (search ? search + '&' : '?') + 'cookieCheck=1';
}

function create(ctx) {
  const { body, env, http, json, pipeline, readJson, sendCmd, liveView, liveInfo } = ctx;
  return async function route(req, res, p, u, sess) {
    if (p === '/api/cmd' && req.method === 'POST') {
      const o = await readJson(req, 8192);
      if (typeof o.cgi !== 'string' || !/^[A-Za-z]{1,40}\.cgi$/.test(o.cgi)) return json(res, 400, { error: 'cgi 형식 오류' });
      const params = o.params == null ? {} : o.params;
      if (typeof params !== 'object' || Array.isArray(params) || Object.values(params).some((v) => v !== null && typeof v === 'object'))
        return json(res, 400, { error: 'params는 키-값 객체여야 합니다' });
      return json(res, 200, await sendCmd(o.cgi, params));
    }
    // 라이브 화면 고르기: 대시캠은 한 번에 한 화면만 내보낸다. keep=true 는 '계속 보는 중' 신호(끊기면 녹화 기본 화면으로 되돌림)
    if (p === '/api/live/view' && req.method === 'POST') { const o = await readJson(req, 512); return json(res, 200, await liveView(!!o.rear, !!o.keep)); }
    if (p === '/api/live/status' && req.method === 'GET') return json(res, 200, await liveInfo());
    if (p.startsWith('/webrtc/')) {   // MediaMTX WebRTC 신호(WHEP) 중계: POST /webrtc/cam/whep, PATCH·DELETE /webrtc/cam/whep/<세션>
      if (!/^\/webrtc\/cam2?\/whep(\/[\w-]{1,80})?$/.test(p) || !['POST', 'PATCH', 'DELETE'].includes(req.method)) return json(res, 404, {});
      const inBody = req.method === 'DELETE' ? Buffer.alloc(0) : await body(req, 64 * 1024);
      const up = http.request((env.MEDIAMTX_WEBRTC || 'http://mediamtx:8889') + p.slice(7), { method: req.method, timeout: 10000,
        headers: { 'content-type': req.headers['content-type'] || 'application/sdp', 'content-length': inBody.length, ...(req.headers['if-match'] ? { 'if-match': req.headers['if-match'] } : {}) } }, (r) => {
        const h = { 'cache-control': 'no-store' };
        for (const k of ['content-type', 'etag', 'accept-patch', 'link']) if (r.headers[k]) h[k] = r.headers[k];
        if (r.headers.location) h.location = '/webrtc' + (r.headers.location.startsWith('/') ? '' : '/') + r.headers.location.replace(/^https?:\/\/[^/]+/, '');
        res.writeHead(r.statusCode, h);
        pipeline(r, res, () => {});
      });
      up.on('timeout', () => up.destroy(new Error('timeout')));
      up.on('error', () => { if (!res.headersSent) json(res, 502, { error: 'WebRTC 서버 연결 실패' }); });
      return up.end(inBody);
    }
    if (p.startsWith('/hls/')) {   // MediaMTX HLS 중계(cam·cam2 경로만)
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, {});
      if (!/^\/hls\/cam2?\/[\w.-]+$/.test(p)) return json(res, 404, {});
      const up = http.request(env.MEDIAMTX_HLS + p.slice(4) + hlsQuery(path.basename(p), u.search), { method: req.method, timeout: 25000, headers: req.headers.range ? { range: req.headers.range } : {} }, (r) => {
        const h = { 'content-type': r.headers['content-type'] || 'application/octet-stream', 'cache-control': 'no-cache' };
        for (const k of ['content-length', 'content-range', 'accept-ranges']) if (r.headers[k]) h[k] = r.headers[k];
        res.writeHead(r.statusCode, h);
        pipeline(r, res, () => {});
      });
      up.on('timeout', () => up.destroy(new Error('timeout')));
      up.on('error', () => json(res, 502, { error: '라이브 서버(mediamtx) 연결 실패' }));
      res.on('close', () => up.destroy());
      return up.end();
    }
    return NEXT;
  };
}
module.exports = { create, hlsQuery };
