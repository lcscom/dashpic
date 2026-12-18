'use strict';
// 폰 경유 TCP 터널. 서버의 로컬 포트로 들어온 연결을 WebSocket 바이너리 프레임으로 폰에 넘기고,
// 폰이 카메라 Wi-Fi에서 같은 포트로 연결해 바이트를 중계한다.
// 프레임: [type:1][id:4 BE][payload]  1=OPEN(payload=카메라 포트) 2=DATA 3=CLOSE 4=OPEN_OK 5=OPEN_FAIL
const net = require('net');

function create({ getAgent, mappings, bind, log }) {
  let seq = 0;
  const conns = new Map();
  const stats = { opened: 0, bytesUp: 0, bytesDown: 0 };

  const frame = (type, id, payload) => {
    const p = payload || Buffer.alloc(0);
    const b = Buffer.allocUnsafe(5 + p.length);
    b[0] = type; b.writeUInt32BE(id, 1); p.copy(b, 5);
    return b;
  };

  const servers = [];
  const MAX_CONNS = 64;                 // 터널 동시 연결 상한(MediaMTX 재시도 폭주 대비)
  const MAX_SOCK_BUF = 16 << 20;        // 폰→서버 방향은 흐름 제어가 없으므로, 받는 쪽이 이만큼 밀리면 끊는다
  const send = (a, b) => { try { if (a && a.readyState === 1) a.send(b); } catch {} };

  for (const [listenPort, camPort] of Object.entries(mappings)) {
    const srv = net.createServer((sock) => {
      sock.on('error', () => {});
      const ws = getAgent();
      if (!ws || ws.readyState !== 1 || conns.size >= MAX_CONNS) { sock.destroy(); return; }
      seq = (seq + 1) >>> 0 || 1;
      const id = seq;
      conns.set(id, sock);
      stats.opened++;
      sock.pause();
      sock.setNoDelay(true);
      const openTimer = setTimeout(() => { if (sock.isPaused()) { conns.delete(id); sock.destroy(); } }, 10000);
      sock.once('resume', () => clearTimeout(openTimer));
      send(ws, frame(1, id, Buffer.from(String(camPort))));
      let waiting = null;
      sock.on('data', (d) => {
        const a = getAgent(); if (!a || a.readyState !== 1) return sock.destroy();
        stats.bytesDown += d.length;
        send(a, frame(2, id, d));
        if (a.bufferedAmount > 4 << 20 && !waiting) {   // 폰 쪽 송신 버퍼가 차면 잠시 멈춤
          sock.pause();
          waiting = setInterval(() => {
            const g = getAgent();
            if (!g || sock.destroyed) { clearInterval(waiting); waiting = null; return sock.destroy(); }
            if (g.bufferedAmount < 1 << 20) { clearInterval(waiting); waiting = null; sock.resume(); }
          }, 20);
        }
      });
      const end = () => {
        clearTimeout(openTimer); if (waiting) { clearInterval(waiting); waiting = null; }
        if (conns.delete(id)) send(getAgent(), frame(3, id));
      };
      sock.on('close', end);
      sock.on('error', end);
    });
    srv.on('error', (e) => log(`터널 :${listenPort} 오류`, e.code || e.message));
    srv.listen(+listenPort, bind, () => log(`터널 :${listenPort} → 카메라:${camPort}`));
    servers.push(srv);
  }

  function onFrame(buf) {
    if (buf.length < 5) return;
    const type = buf[0], id = buf.readUInt32BE(1), sock = conns.get(id);
    if (!sock) return;
    if (type === 2) {
      stats.bytesUp += buf.length - 5;
      if (sock.writableLength > MAX_SOCK_BUF) { conns.delete(id); sock.destroy(); send(getAgent(), frame(3, id)); return; }
      sock.write(buf.subarray(5));
    }
    else if (type === 4) sock.resume();
    else if (type === 3 || type === 5) { conns.delete(id); sock.destroy(); }
  }

  function closeAll() { for (const s of conns.values()) s.destroy(); conns.clear(); }
  function shutdown() { closeAll(); for (const s of servers) s.close(); }

  return { onFrame, closeAll, shutdown, stats, active: () => conns.size };
}

module.exports = { create };
