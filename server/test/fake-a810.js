// 가짜 70mai A810(테스트용): 앱이 쓰는 CGI와 SD 카드 파일 받기를 흉내 낸다. 서명은 확인하지 않는다.
//  - BindByBanya.cgi → 토큰을 바로 줌(새 펌웨어 방식), client.cgi 등록, 그 밖의 *.cgi → ResultCode 0 + 설정 값
//  - getfilelist.cgi: 충격(Event) 클립 1쌍(전·후방, 2분 전), 일반 클립 1개
//  - //mnt/sd/... 파일: HEAD·Range 지원(sample.mp4 내용)
//  - set*.cgi로 바꾼 값은 get*.cgi·getAllMenu.cgi에 반영(명령 검증표가 '확인'으로 나오게)
//  사용: node test/fake-a810.js <포트>    → 요청 기록은 표준 출력
const http = require('http'), fs = require('fs'), path = require('path');
const PORT = +(process.argv[2] || 18081);
const SAMPLE = fs.readFileSync(path.join(__dirname, 'sample.mp4'));
const kst = (ts) => new Date((ts + 9 * 3600) * 1000).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
const t0 = Math.floor(Date.now() / 1000) - 120;
const EV = `EV${kst(t0)}-000101`, NO = `NO${kst(t0 - 60)}-000100`;
const files = {
  Event: [{ name: EV + 'F.MP4', path: '//mnt/sd/Event/Front', type: '1', rs: '0' }, { name: EV + 'R.MP4', path: '//mnt/sd/Event/Rear', type: '1', rs: '1' }],
  Normal: [{ name: NO + 'F.MP4', path: '//mnt/sd/Normal/Front', type: '4', rs: '0' }],
  Parking: [],
};
const settings = { volume_level: '3', volum_mute_enable: '0', speedUnit: '0', collision_detection_enable: '1', collision_detection_sens: '2', voltage_threshold: '12.0',
  adas_fcw: '1', adas_ldw: '0', edog_on: '1' };
const seen = new Map();
const j = (o) => JSON.stringify({ ResultCode: '0', ...o });

http.createServer((q, s) => {
  const u = new URL(q.url.replace(/^\/+/, '/'), 'http://x');
  seen.set(u.pathname, (seen.get(u.pathname) || 0) + 1);
  if (u.pathname === '/__seen') { s.setHeader('content-type', 'application/json'); return s.end(JSON.stringify(Object.fromEntries(seen))); }
  const m = /^\/cgi-bin\/([A-Za-z]+\.cgi)$/.exec(u.pathname);
  s.setHeader('content-type', 'application/json');
  if (m) {
    const cgi = m[1], p = Object.fromEntries([...u.searchParams].map(([k, v]) => [k.replace(/^-/, ''), v]));
    process.stdout.write(`${new Date().toISOString()} ${cgi} ${JSON.stringify(p).slice(0, 120)}\n`);
    if (cgi === 'BindByBanya.cgi') return s.end(j({ Token: 'faketoken123' }));
    if (cgi === 'getfilelist.cgi') {
      const t = { 1: 'Event', 4: 'Normal', 2: 'Parking', Event: 'Event', Normal: 'Normal', Parking: 'Parking' }[p.type] || 'Normal';
      const list = (files[t] || []).map((f) => ({ ...f, size: String(SAMPLE.length), time: kst(t0).replace('-', '') }));
      return s.end(j({ Result: +(p.start || 0) === 0 ? list : [] }));
    }
    if (cgi === 'getfilecount.cgi') return s.end(j({ Result: { 1: '2', 4: '1', 2: '0', 8: '0', 6: '0' } }));
    if (cgi === 'getsystime.cgi') return s.end(j({ time: kst(Math.floor(Date.now() / 1000)).replace('-', '') }));
    if (cgi.startsWith('set')) { for (const [k, v] of Object.entries(p)) if (k in settings) settings[k] = v; return s.end(j({})); }
    if (cgi === 'getAllMenu.cgi' || cgi === 'getparkingattr.cgi' || cgi === 'getadasattr.cgi' || cgi === 'getedogattr.cgi') return s.end(j(settings));
    if (cgi === 'getgpsstatus.cgi') return s.end(j({ status: '1', lat: '37.5', lon: '127.0', speed: '0' }));
    return s.end(j({}));
  }
  const all = Object.values(files).flat();
  const raw = q.url.split('?')[0];   // '//mnt/…'는 URL로 풀면 호스트로 읽히므로 원래 문자열로
  const f = all.find((x) => raw.replace(/^\/+/, '/') === (x.path.replace(/^\/+/, '/') + '/' + x.name));
  if (f) {
    s.setHeader('content-type', 'video/mp4'); s.setHeader('accept-ranges', 'bytes');
    const r = /^bytes=(\d+)-(\d*)$/.exec(q.headers.range || '');
    if (r) {
      const a = +r[1], b = r[2] ? Math.min(+r[2], SAMPLE.length - 1) : SAMPLE.length - 1;
      s.writeHead(206, { 'content-range': `bytes ${a}-${b}/${SAMPLE.length}`, 'content-length': b - a + 1 });
      return s.end(q.method === 'HEAD' ? undefined : SAMPLE.subarray(a, b + 1));
    }
    s.writeHead(200, { 'content-length': SAMPLE.length });
    return s.end(q.method === 'HEAD' ? undefined : SAMPLE);
  }
  if (/\.THM$/.test(u.pathname)) { s.setHeader('content-type', 'image/jpeg'); return s.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9])); }
  s.statusCode = 404; s.end(j({ ResultCode: '-1' }));
}).listen(PORT, '0.0.0.0', () => console.log(`가짜 A810 :${PORT} (${EV}, ${NO})`));
