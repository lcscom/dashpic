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

  for (const [listenPort, camPort] of Object.entries(mappings)) {
    net.createServer((sock) => {
      const ws = getAgent();
      if (!ws) { sock.destroy(); return; }
      seq = (seq + 1) >>> 0 || 1;
      const id = seq;
      conns.set(id, sock);
      stats.opened++;
      sock.pause();
      sock.setNoDelay(true);
      const openTimer = setTimeout(() => { if (sock.isPaused()) { conns.delete(id); sock.destroy(); } }, 10000);
      sock.once('resume', () => clearTimeout(openTimer));
      ws.send(frame(1, id, Buffer.from(String(camPort))));
      sock.on('data', (d) => {
        const a = getAgent(); if (!a) return sock.destroy();
        stats.bytesDown += d.length;
        a.send(frame(2, id, d));
        if (a.bufferedAmount > 4 << 20) {
          sock.pause();
          const t = setInterval(() => { const g = getAgent(); if (!g || g.bufferedAmount < 1 << 20) { clearInterval(t); sock.resume(); } }, 20);
        }
      });
      const end = () => { clearTimeout(openTimer); if (conns.delete(id)) { const a = getAgent(); if (a) a.send(frame(3, id)); } };
      sock.on('close', end);
      sock.on('error', end);
    }).listen(+listenPort, bind, () => log(`터널 :${listenPort} → 카메라:${camPort}`));
  }

  function onFrame(buf) {
    if (buf.length < 5) return;
    const type = buf[0], id = buf.readUInt32BE(1), sock = conns.get(id);
    if (!sock) return;
    if (type === 2) { stats.bytesUp += buf.length - 5; sock.write(buf.subarray(5)); }
    else if (type === 4) sock.resume();
    else if (type === 3 || type === 5) { conns.delete(id); sock.destroy(); }
  }

  function closeAll() { for (const s of conns.values()) s.destroy(); conns.clear(); }

  return { onFrame, closeAll, stats, active: () => conns.size };
}

module.exports = { create };
