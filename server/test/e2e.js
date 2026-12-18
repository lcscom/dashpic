// 가짜 대시캠(HTTP 80역할 + RTSP 554역할) + 폰 에이전트(Kotlin Tunnel과 같은 프레임 규약)로 서버를 검증
const http = require('http'), net = require('net'), assert = require('assert');
const WebSocket = require(require('path').resolve(process.argv[2] || '.', 'node_modules/ws'));
const BASE = 'http://127.0.0.1:' + (process.env.PORT || 8099), TOKEN = 'agenttok', AUTH = 'Basic ' + Buffer.from('admin:viewpass').toString('base64');

// 가짜 카메라 RTSP
const rtsp = net.createServer(s => s.on('data', d => {
  const l = d.toString(); if (l.startsWith('DESCRIBE')) s.write(`RTSP/1.0 200 OK\r\nCSeq: 1\r\nContent-Length: 4\r\n\r\nv=0\n`);
})).listen(+(process.env.CAM_PORT || 15554));
const camPorts = { 554: +(process.env.CAM_PORT || 15554) };

// 폰 에이전트
const socks = new Map();
const ws = new WebSocket(BASE.replace('http', 'ws') + '/agent', { headers: { authorization: 'Bearer ' + TOKEN } });
const fr = (t, id, p = Buffer.alloc(0)) => { const b = Buffer.alloc(5 + p.length); b[0] = t; b.writeUInt32BE(id, 1); p.copy(b, 5); return b; };
ws.on('message', (d, bin) => {
  if (!bin) { const o = JSON.parse(d); if (o.t === 'cmd') ws.send(JSON.stringify({ t: 'cmdres', id: o.id, ok: true, body: { ResultCode: '0', echo: o.cgi } })); return; }
  const t = d[0], id = d.readUInt32BE(1), p = d.subarray(5);
  if (t === 1) { const port = camPorts[+p.toString()]; if (!port) return ws.send(fr(5, id));
    const s = net.connect(port, '127.0.0.1', () => { socks.set(id, s); ws.send(fr(4, id)); });
    s.on('data', x => ws.send(fr(2, id, x))); s.on('close', () => { if (socks.delete(id)) ws.send(fr(3, id)); }); }
  else if (t === 2) socks.get(id)?.write(p); else if (t === 3) socks.get(id)?.destroy();
});

const req = (method, path, { body, headers = {} } = {}) => new Promise((ok, no) => {
  const r = http.request(BASE + path, { method, headers }, res => { const c = []; res.on('data', x => c.push(x)); res.on('end', () => ok({ code: res.statusCode, body: Buffer.concat(c).toString() })); });
  r.on('error', no); if (body) r.write(body); r.end();
});

ws.on('open', async () => {
  try {
    // 1) SSE 구독 후 GPS 송신 → 뷰어 수신
    const got = new Promise(ok => http.get(BASE + '/api/stream', { headers: { authorization: AUTH } }, res => res.on('data', d => { if (d.toString().includes('"t":"gps"')) { ok(d.toString()); res.destroy(); } })));
    await new Promise(r => setTimeout(r, 200));
    ws.send(JSON.stringify({ t: 'gps', src: 'cam', ts: 1739607152, fix: true, lat: 37.5, lon: 127.0, kmh: 34.7, clip: 'NO20241218-072400-000100F.MP4' }));
    assert((await got).includes('37.5')); console.log('OK SSE gps 전달');

    // 2) 터널: 서버 18554로 RTSP DESCRIBE → 폰 → 카메라 → 응답
    const line = await new Promise((ok, no) => { const c = net.connect(+(process.env.RTSP_TUNNEL_PORT || 18554), '127.0.0.1', () => c.write('DESCRIBE rtsp://hub:18554/livestream/12 RTSP/1.0\r\nCSeq: 1\r\n\r\n')); c.on('data', d => { ok(d.toString().split('\r\n')[0]); c.destroy(); }); c.on('error', no); setTimeout(() => no(new Error('timeout')), 3000); });
    assert.strictEqual(line, 'RTSP/1.0 200 OK'); console.log('OK 터널 RTSP 왕복:', line);

    // 3) 허용 안 된 포트(18080→80, 카메라 없음) → OPEN_FAIL 후 닫힘
    const closed = await new Promise(ok => { const c = net.connect(+(process.env.HTTP_TUNNEL_PORT || 18080), '127.0.0.1'); c.on('close', () => ok(true)); setTimeout(() => ok(false), 3000); });
    assert(closed); console.log('OK 열 수 없는 포트는 즉시 닫힘');

    // 4) 이어 올리기
    const H = { authorization: 'Bearer ' + TOKEN }, name = 'EV20241218-072401-000101F.MP4';
    const data = Buffer.alloc(10_000_000, 7);
    let r = await req('GET', '/api/upload/status?name=' + name, { headers: H }); assert.strictEqual(JSON.parse(r.body).size, 0);
    r = await req('POST', `/api/upload?name=${name}&offset=0&total=${data.length}`, { headers: H, body: data.subarray(0, 4e6) }); assert.strictEqual(JSON.parse(r.body).size, 4e6);
    r = await req('POST', `/api/upload?name=${name}&offset=0&total=${data.length}`, { headers: H, body: data.subarray(0, 4e6) }); assert.strictEqual(r.code, 409); console.log('OK 잘못된 offset은 409 + 현재 크기', r.body);
    r = await req('POST', `/api/upload?name=${name}&offset=4000000&total=${data.length}`, { headers: H, body: data.subarray(4e6) }); assert.strictEqual(JSON.parse(r.body).size, data.length);
    r = await req('GET', '/api/clips', { headers: { authorization: AUTH } }); assert(JSON.parse(r.body).some(g => g.front && g.front.name === name)); console.log('OK 업로드 완료·목록 반영');
    r = await req('GET', '/clips/' + name, { headers: { authorization: AUTH, range: 'bytes=0-99' } }); assert.strictEqual(r.code, 206); console.log('OK Range 재생');
    r = await req('POST', `/api/upload?name=../../etc/passwd&offset=0`, { headers: H, body: 'x' }); assert.strictEqual(r.code, 400); console.log('OK 경로 조작 차단');
    r = await req('GET', '/api/upload/status?name=' + name, { headers: { authorization: 'Bearer nope' } }); assert.strictEqual(r.code, 401);
    r = await req('GET', '/api/state'); assert.strictEqual(r.code, 401); console.log('OK 인증 없으면 401');

    // 5) 원격 명령 왕복
    r = await req('POST', '/api/cmd', { headers: { authorization: AUTH, 'content-type': 'application/json' }, body: JSON.stringify({ cgi: 'getgpsstatus.cgi' }) });
    assert.strictEqual(JSON.parse(r.body).body.echo, 'getgpsstatus.cgi'); console.log('OK 원격 명령 왕복', r.body);
    console.log('\n모든 테스트 통과'); process.exit(0);
  } catch (e) { console.error('실패', e); process.exit(1); }
});
