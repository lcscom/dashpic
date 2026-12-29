'use strict';
// 추가 기능 묶음 2(서버)
//  1 끊긴 구간 메우기: 주행 중인데 서버 녹화가 빈 분(터널·지하·LTE 끊김) → 폰에 그 분의 전방 원본을 720p 경량본으로 달라고 함
//  2 보험 제출용 영상: 전방 + 후방(작은 창) 한 편, 시각·속도·좌표 글자, 다른 차 번호판 가림
//  3 애매한 번호판 자동 재인식: 확신이 낮은 번호판은 그 분의 4K 원본을 받아 다시 읽음(하루 한도)
//  4 블랙박스 자체 점검: 주행 중 녹화 멈춤 · 후방 카메라 빠짐 · 전원 끊김 · 펌웨어 바뀜
//  5 자주 다니는 길: 출발·도착 장소 쌍별 소요 시간·출발 시각별 평균
//  6 위험 구간 지도: 급제동·급가속·과속·앞차 근접·보행자 근접이 몰린 곳(약 200m 칸)
//  7 정기 점검 알림: 주행거리·기간 기준(타이어 위치 교환·와이퍼·에어컨 필터 …)
//  8 월간 리포트: 매월 1일 지난달 요약 알림 + 화면
//  9 새 기기 로그인 알림
// 10 자주 가는 곳 제안: 주차가 자주 끝나는 곳을 장소(지오펜스)로 추천(집·회사 추정)
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { harsh } = require('./telehist');

const FONTS = ['/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf', '/usr/share/fonts/TTF/DejaVuSans-Bold.ttf'];
const MAINT_DEFAULT = [
  { id: 'tire', name: '타이어 위치 교환', km: 10000, days: 365 },
  { id: 'wiper', name: '와이퍼 블레이드', km: 0, days: 365 },
  { id: 'cabin', name: '에어컨(실내) 필터', km: 0, days: 730 },
  { id: 'brake', name: '브레이크액 점검', km: 0, days: 1460 },
];

function create({ db, env, cfg, log, alerts, vision, sendCmd, more, clipFile = () => null, now = () => Math.floor(Date.now() / 1000), ffmpeg = 'ffmpeg' }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gapreq (ts INTEGER PRIMARY KEY, at INTEGER NOT NULL, ok INTEGER, name TEXT, err TEXT);
    CREATE TABLE IF NOT EXISTS rereq (plate_id INTEGER PRIMARY KEY, at INTEGER NOT NULL, ok INTEGER, name TEXT);
    CREATE TABLE IF NOT EXISTS danger (day TEXT NOT NULL, ts INTEGER NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, type TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS danger_day ON danger(day);
  `);
  const kv = (k, d) => db.kv.get(k) ?? d;
  const kst = (ts) => new Date((ts + 9 * 3600) * 1000).toISOString();
  const kstDay = (ts) => kst(ts).slice(0, 10);
  const dayStart = (d) => Date.parse(d + 'T00:00:00+09:00') / 1000;
  const distM = (a, b) => { const R = 6371000, r = Math.PI / 180, dl = (b.lat - a.lat) * r, dn = (b.lon - a.lon) * r; const h = Math.sin(dl / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dn / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(h)); };
  const fences = () => db.prepare('SELECT id, name, lat, lon, radius_m FROM geofences').all();
  const todayCount = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE at >= ?`).get(dayStart(kstDay(now()))).n;

  // ---------- 1 끊긴 구간 메우기 ----------
  /** 최근 6시간에서 '주행 중인데 서버 녹화(전방)도, 올라온 전방 클립도 없는' 분(분 시작 시각) */
  function gaps(hours = 6) {
    const t = now(), from = t - hours * 3600, to = t - 180;   // 대시캠이 그 분 파일을 닫을 시간
    const drive = new Set(db.prepare('SELECT DISTINCT (ts / 60) * 60 AS m FROM gps WHERE fix = 1 AND kmh >= 10 AND ts >= ? AND ts < ?').all(from, to).map((r) => r.m));
    if (!drive.size) return [];
    const covered = new Set();
    for (const r of db.prepare("SELECT ts, dur FROM recs WHERE side = 'front' AND ts < ? AND ts + dur > ?").all(to, from))
      for (let m = Math.floor(r.ts / 60) * 60; m < r.ts + r.dur; m += 60) if (r.ts <= m + 30 && r.ts + r.dur >= m + 30) covered.add(m);
    for (const c of db.prepare("SELECT ts FROM clips WHERE cam = 'F' AND on_server = 1 AND ts >= ? AND ts < ?").all(from - 60, to))
      for (let m = Math.floor(c.ts / 60) * 60; m < c.ts + 60; m += 60) covered.add(m);
    return [...drive].filter((m) => !covered.has(m)).sort((a, b) => b - a);   // 최신부터
  }
  async function gapFill() {
    const c = cfg(); if (!c.liveRec || !c.gapFill || !sendCmd) return { asked: 0 };
    const left = c.gapFillDaily - todayCount('gapreq'); if (left <= 0) return { asked: 0, capped: true };
    const asked = db.prepare('SELECT ts FROM gapreq WHERE ts >= ?').all(now() - 7 * 3600).map((r) => r.ts);
    const todo = gaps().filter((m) => !asked.includes(m)).slice(0, Math.min(3, left));
    let n = 0;
    for (const m of todo) {
      const r = await sendCmd('', {}, 'uploadAt', 60000, { ts: m + 30, rear: false, lite: true }).catch((e) => ({ ok: false, error: e.message }));
      if (!r.ok && /미연결|연결|offline|응답 없음|timeout/i.test(r.error || '')) break;   // 폰·대시캠이 없으면 다음에
      db.prepare('INSERT OR REPLACE INTO gapreq (ts, at, ok, name, err) VALUES (?, ?, ?, ?, ?)').run(m, now(), r.ok ? 1 : 0, r.name || null, r.ok ? null : String(r.error || '').slice(0, 120));
      if (r.ok) { n++; log('끊긴 구간 메우기 요청', kst(m).slice(11, 16), r.name); }
    }
    return { asked: n };
  }
  const gapStatus = () => ({ gaps: gaps().length, today: todayCount('gapreq'), recent: db.prepare('SELECT ts, at, ok, name, err FROM gapreq ORDER BY at DESC LIMIT 20').all() });

  // ---------- 2 보험 제출용 영상 ----------
  const font = () => FONTS.find((f) => fs.existsSync(f)) || null;
  const outDir = path.join(env.DATA_DIR, 'timelapse');
  const building = new Map();
  const run = (args, cwd) => new Promise((ok) => {
    const p = cp.spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'], cwd }); let err = '';
    p.stderr.on('data', (x) => { err = (err + x).slice(-600); });
    p.on('close', (code) => ok(code === 0 ? null : err || 'ffmpeg ' + code));
  });
  function sources(a, b, side) {
    const recs = vision.filesFor(a, b, side);
    if (recs.length) return recs;
    const cam = side === 'front' ? 'F' : 'R';
    return db.prepare('SELECT name, ts FROM clips WHERE cam = ? AND on_server = 1 AND ts < ? AND ts + 60 > ? ORDER BY ts').all(cam, b, a - 60)
      .map((r) => ({ path: clipFile(r.name), ts: r.ts, dur: 60 })).filter((x) => x.path && fs.existsSync(x.path));
  }
  const listFile = (files, a, b) => files.map((r) => `file '${r.path.replace(/'/g, "'\\''")}'` + (a > r.ts ? `\ninpoint ${(a - r.ts).toFixed(2)}` : '') + (b < r.ts + r.dur ? `\noutpoint ${(b - r.ts).toFixed(2)}` : '')).join('\n');
  const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\u2019").replace(/%/g, '\\%');
  /** 필터 그래프 문자열(테스트용으로 밖에서도 부름) */
  function graph({ a, b, rear, rot, blur, fontFile, gps, boxes }) {
    const parts = [];
    let f = '[0:v]scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30';
    if (blur) for (const bx of boxes.slice(0, 600)) {
      const t0 = Math.max(0, bx[0] - a - 0.35), t1 = bx[0] - a + 0.6;
      const x = Math.max(0, bx[3] - 0.01), y = Math.max(0, bx[4] - 0.01), w = Math.min(1 - x, bx[5] - bx[3] + 0.02), h = Math.min(1 - y, bx[6] - bx[4] + 0.02);
      f += `,drawbox=x=${(x * 1280).toFixed(0)}:y=${(y * 720).toFixed(0)}:w=${(w * 1280).toFixed(0)}:h=${(h * 720).toFixed(0)}:color=black@1:t=fill:enable='between(t,${t0.toFixed(2)},${t1.toFixed(2)})'`;
    }
    parts.push(f + '[f]');
    let last = '[f]';
    if (rear) {
      parts.push(`[1:v]scale=400:225,setsar=1,fps=30${rot ? ',hflip,vflip' : ''}[r]`);
      parts.push(`${last}[r]overlay=W-w-16:H-h-64:eof_action=pass[fr]`); last = '[fr]';
    }
    if (fontFile) {
      const ff = fontFile.replace(/:/g, '\\:');
      parts.push(`${last}drawbox=x=0:y=ih-48:w=iw:h=48:color=black@0.55:t=fill,drawtext=fontfile=${ff}:fontsize=26:fontcolor=white:x=16:y=h-38:text='%{pts\\:localtime\\:${a}}'[t0]`);
      last = '[t0]';
      // 1초마다 속도·좌표(같은 값이 이어지면 한 구간으로)
      const segs = [];
      for (let s = a; s < b; s++) {
        const g = gps(s); const txt = g ? `${g.kmh == null ? '-' : Math.round(g.kmh)} km/h   ${g.lat.toFixed(5)}, ${g.lon.toFixed(5)}` : 'GPS -';
        const l = segs.at(-1); if (l && l.txt === txt) l.t1 = s + 1 - a; else segs.push({ t0: s - a, t1: s + 1 - a, txt });
      }
      const dt = segs.slice(0, 900).map((sg) => `drawtext=fontfile=${ff}:fontsize=26:fontcolor=white:x=w-tw-16:y=h-38:text='${esc(sg.txt)}':enable='between(t,${sg.t0},${sg.t1 - 0.001})'`);
      if (dt.length) { parts.push(`${last}${dt.join(',')}[t1]`); last = '[t1]'; }
    }
    parts.push(`${last}format=yuv420p[out]`);
    return parts.join(';\n');
  }
  function gpsAt() {
    const q = db.prepare('SELECT lat, lon, kmh FROM gps WHERE fix = 1 AND ts BETWEEN ? AND ? ORDER BY ABS(ts - ?) LIMIT 1');
    return (s) => q.get(s - 3, s + 3, s) || null;
  }
  /** from~to(최대 10분) → MP4. blur: 다른 차 번호판 가림 */
  function insuranceVideo(from, to, { blur = true } = {}) {
    from = Math.floor(from); to = Math.ceil(to);
    if (!(to > from) || to - from > 600) return Promise.reject(new Error('구간은 10분 이내로'));
    const out = path.join(outDir, `ins-${from}-${to}${blur ? '-b' : ''}.mp4`);
    if (fs.existsSync(out) && fs.statSync(out).size > 1000) return Promise.resolve({ file: out });
    const key = out;
    if (building.has(key)) return building.get(key);
    const pr = (async () => {
      const front = sources(from, to, 'front'); const rear = sources(from, to, 'rear');
      if (!front.length) throw new Error('이 구간에 서버에 있는 전방 영상이 없습니다');
      fs.mkdirSync(outDir, { recursive: true });
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-ins-'));
      try {
        fs.writeFileSync(path.join(tmp, 'f.txt'), listFile(front, from, to));
        const args = ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', 'f.txt'];
        if (rear.length) { fs.writeFileSync(path.join(tmp, 'r.txt'), listFile(rear, Math.max(from, rear[0].ts), to)); if (rear[0].ts > from) args.push('-itsoffset', String(rear[0].ts - from)); args.push('-f', 'concat', '-safe', '0', '-i', 'r.txt'); }
        const boxes = blur ? vision.boxRange(from - 1, to + 1).filter((x) => x[1] === 'front') : [];
        fs.writeFileSync(path.join(tmp, 'g.txt'), graph({ a: from, b: to, rear: rear.length > 0, rot: cfg().rearRotate180, blur, fontFile: font(), gps: gpsAt(), boxes }));
        args.push('-filter_complex_script', 'g.txt', '-map', '[out]', '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-t', String(to - from), '-movflags', '+faststart', path.join(tmp, 'o.mp4'));
        const err = await run(args, tmp);
        if (err) throw new Error('영상 만들기 실패: ' + err.split('\n').filter(Boolean).slice(-2).join(' / '));
        fs.renameSync(path.join(tmp, 'o.mp4'), out);
        log('보험 제출용 영상', kst(from).slice(0, 19), (to - from) + '초', rear.length ? '전·후방' : '전방', blur ? '번호판 가림' : '');
        return { file: out, rear: rear.length > 0 };
      } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    })().finally(() => building.delete(key));
    building.set(key, pr);
    return pr;
  }

  /** 제출용 영상을 기다리지 않고 만들기 시작 → 상태 { ready | building | error } */
  const videoErr = new Map();
  function videoState(from, to, blur = true) {
    from = Math.floor(from); to = Math.ceil(to);
    const out = path.join(outDir, `ins-${from}-${to}${blur ? '-b' : ''}.mp4`);
    if (fs.existsSync(out) && fs.statSync(out).size > 1000) return { ready: true, size: fs.statSync(out).size };
    if (building.has(out)) return { building: true };
    const e = videoErr.get(out); if (e && now() - e.at < 60) return { error: e.msg };
    insuranceVideo(from, to, { blur }).catch((x) => videoErr.set(out, { msg: x.message, at: now() }));
    return building.has(out) ? { building: true } : videoErr.has(out) ? { error: videoErr.get(out).msg } : { building: true };
  }

  // ---------- 3 애매한 번호판 자동 재인식 ----------
  /** 그 시각 4K 원본 ±1.5초만 잘라 받기(새 앱). 옛 앱이면 1분 원본을 받아 통째로 다시 읽음 */
  async function reread(ts, rear) {
    let r = await sendCmd('', {}, 'cutAt', 60000, { ts, rear }).catch((e) => ({ ok: false, error: e.message }));
    if (r.ok) return { ...r, cut: true };
    if (!/허용되지 않은 명령/.test(r.error || '')) return r;
    r = await sendCmd('', {}, 'uploadAt', 60000, { ts, rear }).catch((e) => ({ ok: false, error: e.message }));
    if (r.ok) vision.queueClip(r.name, '다시 읽기');
    return r;
  }
  async function autoReread() {
    const c = cfg(); if (!c.plateAutoReread || !sendCmd || !c.vision) return { asked: 0 };
    const left = c.plateRereadDaily - todayCount('rereq'); if (left <= 0) return { asked: 0, capped: true };
    let rows = [];
    try {
      rows = db.prepare(`SELECT id, ts, side FROM plates p WHERE (ok = 0 OR conf < ?) AND ts BETWEEN ? AND ? AND (src IS NULL OR src = 'live')
        AND NOT EXISTS (SELECT 1 FROM plates o WHERE o.src = 'orig' AND o.side = p.side AND o.ts BETWEEN p.ts - 4 AND p.ts + 4)
        AND id NOT IN (SELECT plate_id FROM rereq) ORDER BY ok ASC, ts DESC LIMIT ?`).all(c.plateRereadBelow / 100, now() - 6 * 3600, now() - 180, Math.min(6, left));
    } catch { return { asked: 0 }; }
    let n = 0; const asked = [];   // 원본 조각은 ±1.5초뿐이라 같은 장면(8초 안)만 한 번으로 친다
    for (const p of rows) {
      if (asked.some((a) => a.side === p.side && Math.abs(a.ts - p.ts) <= 8)) { db.prepare('INSERT OR REPLACE INTO rereq (plate_id, at, ok, name) VALUES (?, ?, 1, NULL)').run(p.id, now()); continue; }
      const r = await reread(p.ts, p.side === 'rear');
      if (!r.ok && /미연결|연결|offline|응답 없음|timeout/i.test(r.error || '')) break;
      db.prepare('INSERT OR REPLACE INTO rereq (plate_id, at, ok, name) VALUES (?, ?, ?, ?)').run(p.id, now(), r.ok ? 1 : 0, r.name || null);
      if (r.ok) { asked.push(p); n++; log('애매한 번호판 원본으로 다시 읽기', r.name, r.cut ? '(±1.5초 조각)' : '(1분 원본)'); }
    }
    return { asked: n };
  }

  // ---------- 4 블랙박스 자체 점검 ----------
  const pick = (data, cmd, k) => { const o = data?.[cmd]; const v = o?.Result?.[k] ?? o?.[k]; return v == null ? null : String(v); };
  let recZero = 0;
  const kmhNow = db.prepare('SELECT kmh FROM gps WHERE fix = 1 AND kmh IS NOT NULL AND ts >= ? ORDER BY ts DESC LIMIT 1');
  function selfCheck(data, kmh = kmhNow.get(now() - 30)?.kmh ?? null) {
    if (!data || typeof data !== 'object' || !alerts) return;
    const c = cfg(); if (!c.selfCheck) return;
    const st = kv('selfCheck', {}), nx = { ...st };
    const rec = pick(data, 'getdvrstate', 'rec');
    if (rec != null) {
      recZero = rec === '0' && kmh != null && kmh >= 10 ? recZero + 1 : 0;
      if (recZero === 2) alerts.raise({ type: 'dvr', level: 'critical', title: '주행 중인데 블랙박스가 녹화하지 않습니다', detail: 'SD 카드·대시캠 상태를 확인하세요(대시캠 앱에서 녹화 상태 확인, 필요하면 SD 카드 포맷).', key: 'dvr-norec', dedupe: 1800 });
      nx.rec = rec;
    }
    const back = pick(data, 'getbacksensor', 'backsensor') ?? pick(data, 'getdvrstate', 'backcam');
    if (back != null) {
      if (st.back === '1' && back === '0') alerts.raise({ type: 'dvr', level: 'warn', title: '후방 카메라 연결이 끊겼습니다', detail: '후방 카메라 케이블(대시캠 뒤쪽 단자·차 뒷유리 쪽)을 확인하세요.', key: 'dvr-back', dedupe: 3600 });
      if (st.back === '0' && back === '1') log('후방 카메라 다시 연결됨');
      nx.back = back;
    }
    const usb = pick(data, 'getusbsupplystate', 'getusbsupplystate') ?? pick(data, 'getusbsupplystate', 'usbsupplystate');
    if (usb != null) {
      if (st.usb === '1' && usb === '0') alerts.raise({ type: 'dvr', level: 'warn', title: '대시캠 전원 공급이 끊겼습니다', detail: '시동을 끈 게 아니라면 전원 케이블·상시 전원 배선을 확인하세요(주차 감시가 멈출 수 있음).', key: 'dvr-usb', dedupe: 3600 });
      nx.usb = usb;
    }
    const fw = pick(data, 'getdeviceattr', 'softversion');
    if (fw) {
      if (st.fw && st.fw !== fw) alerts.raise({ type: 'dvr', level: 'info', title: '대시캠 펌웨어가 바뀌었습니다', detail: `${st.fw} → ${fw}. 설정(주차 감시·ADAS·해상도)이 초기화되지 않았는지 확인하세요.`, key: 'dvr-fw:' + fw, dedupe: 86400 });
      nx.fw = fw;
    }
    const used = Number(pick(data, 'getsdstate', 'sdused')), total = Number(pick(data, 'getsdstate', 'sdtotal'));
    if (used > 0 && total > 0) nx.sdPct = Math.round((used / total) * 100);
    nx.at = now();
    if (JSON.stringify(nx) !== JSON.stringify(st)) db.kv.set('selfCheck', nx);
  }
  const selfStatus = () => kv('selfCheck', {});

  // ---------- 5 자주 다니는 길 ----------
  function placeOf(lat, lon, fs_) {
    if (lat == null || lon == null) return null;
    const g = fs_.find((f) => distM({ lat, lon }, f) <= f.radius_m);
    if (g) return { key: 'g' + g.id, name: g.name, lat: g.lat, lon: g.lon };
    const la = Math.round(lat / 0.004) * 0.004, lo = Math.round(lon / 0.004) * 0.004;
    return { key: `${la.toFixed(3)},${lo.toFixed(3)}`, name: null, lat: la, lon: lo };
  }
  function routes(days = 90) {
    const fs_ = fences();
    const trips = db.prepare('SELECT start_ts, end_ts, dist_m, start_lat, start_lon, end_lat, end_lon FROM trips WHERE start_ts >= ? AND dist_m >= 1000 ORDER BY start_ts').all(now() - days * 86400);
    const groups = new Map();
    for (const t of trips) {
      const a = placeOf(t.start_lat, t.start_lon, fs_), b = placeOf(t.end_lat, t.end_lon, fs_);
      if (!a || !b || a.key === b.key) continue;
      const k = a.key + '>' + b.key; let g = groups.get(k);
      if (!g) groups.set(k, g = { from: a, to: b, trips: [] });
      g.trips.push({ ts: t.start_ts, min: Math.round((t.end_ts - t.start_ts) / 60), km: Math.round(t.dist_m / 100) / 10 });
    }
    return [...groups.values()].filter((g) => g.trips.length >= 3).map((g) => {
      const mins = g.trips.map((x) => x.min).sort((x, y) => x - y);
      const byHour = {};
      for (const x of g.trips) { const h = new Date((x.ts + 9 * 3600) * 1000).getUTCHours(); (byHour[h] ||= []).push(x.min); }
      return { from: g.from, to: g.to, n: g.trips.length, avg: Math.round(mins.reduce((s, x) => s + x, 0) / mins.length), med: mins[mins.length >> 1], min: mins[0], max: mins.at(-1),
        km: g.trips.at(-1).km, recent: g.trips.slice(-20), byHour: Object.fromEntries(Object.entries(byHour).map(([h, l]) => [h, { n: l.length, avg: Math.round(l.reduce((s, x) => s + x, 0) / l.length) }])) };
    }).sort((x, y) => y.n - x.n).slice(0, 12);
  }

  // ---------- 6 위험 구간 ----------
  function dangerDay(d) {
    const a = dayStart(d), b = a + 86400, c = cfg();
    const pts = db.prepare('SELECT ts, lat, lon, kmh FROM gps WHERE fix = 1 AND ts >= ? AND ts < ? ORDER BY ts').all(a, b).map((g) => [g.ts, g.lat, g.lon, g.kmh, null]);
    if (!pts.length) return [];
    const near = (ts) => { let lo = 0, hi = pts.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (pts[m][0] < ts) lo = m + 1; else hi = m; } return pts[lo]; };
    const out = [];
    for (const h of harsh(pts, { speeding: c.replaySpeedKmh || 0 })) { const p = near(h[0]); if (p) out.push([h[0], p[1], p[2], h[1]]); }
    for (const h of vision.hazards(a, b, pts)) { const p = near(h[0]); if (p) out.push([h[0], p[1], p[2], h[1]]); }
    return out;
  }
  function danger(days = 90) {
    const today = kstDay(now()), done = new Set(kv('dangerDays', [])); let computed = 0;
    const ins = db.prepare('INSERT INTO danger (day, ts, lat, lon, type) VALUES (?, ?, ?, ?, ?)');
    for (let i = days - 1; i >= 1; i--) {
      const d = kstDay(now() - i * 86400); if (done.has(d) || computed >= 40) continue;   // 한 번에 40일까지만(첫 계산이 길지 않게)
      db.prepare('DELETE FROM danger WHERE day = ?').run(d);
      for (const r of dangerDay(d)) ins.run(d, ...r);
      done.add(d); computed++;
    }
    if (computed) db.kv.set('dangerDays', [...done].filter((d) => d >= kstDay(now() - 120 * 86400)));
    const from = kstDay(now() - (days - 1) * 86400);
    const rows = [...db.prepare('SELECT ts, lat, lon, type FROM danger WHERE day >= ? AND day < ?').all(from, today).map((r) => [r.ts, r.lat, r.lon, r.type]), ...dangerDay(today)];
    const cells = new Map();
    for (const [ts, lat, lon, type] of rows) {
      const k = `${Math.round(lat / 0.002)},${Math.round(lon / 0.002)}`; let c = cells.get(k);
      if (!c) cells.set(k, c = { lat: 0, lon: 0, n: 0, types: {}, last: 0 });
      c.lat += lat; c.lon += lon; c.n++; c.types[type] = (c.types[type] || 0) + 1; c.last = Math.max(c.last, ts);
    }
    return { days, events: rows.length, pending: days - 1 - [...done].filter((d) => d >= from).length,
      cells: [...cells.values()].map((c) => ({ ...c, lat: +(c.lat / c.n).toFixed(5), lon: +(c.lon / c.n).toFixed(5) })).filter((c) => c.n >= 2).sort((x, y) => y.n - x.n).slice(0, 150) };
  }

  // ---------- 7 정기 점검 ----------
  /** 달린 거리: 테슬라 계기판이 있으면 그 증가분으로(대시캠이 꺼져 있던 주행도 셈), 없으면 기록한 주행 합계. 기준을 이어 붙여 점검 기록이 튀지 않는다 */
  const carOdo = () => { try { return db.prepare('SELECT odo_km k FROM tesla_hist WHERE odo_km IS NOT NULL ORDER BY ts DESC LIMIT 1').get()?.k ?? null; } catch { return null; } };
  const odoKm = () => {
    const own = db.prepare('SELECT COALESCE(SUM(dist_m), 0) AS m FROM trips').get().m / 1000, t = carOdo(); let b = kv('odoBase', null);
    if (t == null) return b ? Math.max(b.last || 0, own) : own;
    if (!b || t < b.t - 1) db.kv.set('odoBase', b = { t, o: b ? b.last : own, last: b ? b.last : own });      // 처음이거나 차가 바뀜
    const k = b.o + Math.max(0, t - b.t); if (k > (b.last || 0) + 1) db.kv.set('odoBase', { ...b, last: k }); return k;
  };
  function maint() {
    const items = kv('maint', null) || MAINT_DEFAULT.map((x) => ({ ...x, lastKm: Math.round(odoKm()), lastTs: now() }));
    const km = odoKm(), t = now();
    return items.map((x) => {
      const kmLeft = x.km ? Math.round(x.lastKm + x.km - km) : null, daysLeft = x.days ? Math.round((x.lastTs + x.days * 86400 - t) / 86400) : null;
      return { ...x, kmLeft, daysLeft, due: (kmLeft != null && kmLeft <= 0) || (daysLeft != null && daysLeft <= 0), soon: (kmLeft != null && kmLeft <= 500) || (daysLeft != null && daysLeft <= 14) };
    });
  }
  function setMaint(list) {
    if (!Array.isArray(list) || list.length > 20) throw new Error('점검 항목은 20개까지');
    const km = Math.round(odoKm());
    const clean = list.map((x, i) => {
      const name = String(x.name || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 30); if (!name) throw new Error('점검 이름이 비었습니다');
      const ikm = Math.max(0, Math.min(200000, Math.round(+x.km || 0))), days = Math.max(0, Math.min(3650, Math.round(+x.days || 0)));
      if (!ikm && !days) throw new Error(`${name}: 주행거리나 기간 중 하나는 정하세요`);
      return { id: typeof x.id === 'string' && /^[\w-]{1,20}$/.test(x.id) ? x.id : 'm' + i + '-' + now(), name, km: ikm, days, lastKm: Number.isFinite(+x.lastKm) ? Math.max(0, Math.round(+x.lastKm)) : km, lastTs: Number.isFinite(+x.lastTs) && +x.lastTs > 0 ? Math.round(+x.lastTs) : now() };
    });
    db.kv.set('maint', clean); return maint();
  }
  function maintDone(id) {
    const items = kv('maint', null) || maint().map(({ kmLeft, daysLeft, due, soon, ...x }) => x);
    const it = items.find((x) => x.id === id); if (!it) throw new Error('점검 항목 없음');
    it.lastKm = Math.round(odoKm()); it.lastTs = now(); db.kv.set('maint', items);
    const sent = kv('maintSent', {}); delete sent[id]; db.kv.set('maintSent', sent);
    return maint();
  }
  function maintCheck() {
    if (!cfg().maintAlert || !alerts) return;
    const sent = kv('maintSent', {}); let ch = false;
    for (const x of maint()) if (x.due && sent[x.id] !== x.lastTs) {
      sent[x.id] = x.lastTs; ch = true;
      alerts.raise({ type: 'maint', level: 'info', title: `점검할 때가 됐습니다: ${x.name}`, detail: [x.km ? `마지막 점검 뒤 ${Math.round(odoKm() - x.lastKm).toLocaleString()}km` : null, `${Math.round((now() - x.lastTs) / 86400)}일 지남`].filter(Boolean).join(' · ') + ' — 점검 뒤 주행 탭에서 "했음"을 누르세요', key: 'maint:' + x.id, dedupe: 86400 });
    }
    if (ch) db.kv.set('maintSent', sent);
  }

  // ---------- 8 월간 리포트 ----------
  function monthly(m) {
    if (!/^\d{4}-\d{2}$/.test(m)) throw new Error('월 형식 YYYY-MM');
    const a = Date.parse(m + '-01T00:00:00+09:00') / 1000;
    const [y, mo] = m.split('-').map(Number); const b = Date.parse(`${mo === 12 ? y + 1 : y}-${String(mo === 12 ? 1 : mo + 1).padStart(2, '0')}-01T00:00:00+09:00`) / 1000;
    const tr = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(dist_m), 0) AS m, COALESCE(SUM(moving_s), 0) AS s, COALESCE(MAX(max_kmh), 0) AS vmax FROM trips WHERE start_ts >= ? AND start_ts < ?').get(a, b);
    const days = []; for (let t = a; t < Math.min(b, now() + 1); t += 86400) days.push(kstDay(t + 3600));
    const sc = more ? days.map((d) => more.score(d)).filter((x) => x.score != null) : [];
    const cnt = (types) => db.prepare(`SELECT COUNT(*) AS n FROM alerts WHERE ts >= ? AND ts < ? AND type IN (${types.map(() => '?').join(',')})`).get(a, b, ...types).n;
    let pl = { n: 0, u: 0 }; try { pl = db.prepare('SELECT COUNT(*) AS n, COUNT(DISTINCT plate) AS u FROM plates WHERE ok = 1 AND ts >= ? AND ts < ?').get(a, b); } catch {}
    const liveGb = days.reduce((s, d) => s + (+db.kv.get('liveBytes:' + d) || 0), 0) / 1e9;
    const driveDays = db.prepare("SELECT COUNT(DISTINCT date(start_ts + 32400, 'unixepoch')) AS n FROM trips WHERE start_ts >= ? AND start_ts < ?").get(a, b).n;
    return { month: m, trips: tr.n, km: Math.round(tr.m / 100) / 10, hours: Math.round(tr.s / 360) / 10, vmax: Math.round(tr.vmax), driveDays,
      score: sc.length ? Math.round(sc.reduce((s, x) => s + x.score, 0) / sc.length) : null, best: sc.length ? sc.reduce((x, y) => (y.score > x.score ? y : x)) : null,
      harsh: sc.reduce((s, x) => ({ brake: s.brake + x.n.brake, accel: s.accel + x.n.accel, speed: s.speed + x.n.speed, tailgate: s.tailgate + x.n.tailgate, pedestrian: s.pedestrian + x.n.pedestrian }), { brake: 0, accel: 0, speed: 0, tailgate: 0, pedestrian: 0 }),
      impacts: cnt(['impact', 'parkimpact']), parkScenes: cnt(['parkscene']), plates: pl.n, cars: pl.u, liveGb: Math.round(liveGb * 10) / 10 };
  }
  function monthlyTick() {
    const c = cfg(); if (!c.monthlyAlert || !alerts) return;
    const t = now(), k = kst(t);
    if (k.slice(8, 10) !== '01' || k.slice(11, 16) < '09:00') return;
    const prev = kstDay(t - 2 * 86400).slice(0, 7);
    if (db.kv.get('monthlyFor') === prev) return;
    db.kv.set('monthlyFor', prev);
    const r = monthly(prev);
    alerts.raise({ type: 'monthly', level: 'info', title: `${+prev.slice(5)}월 리포트 · ${Math.round(r.km).toLocaleString()}km${r.score != null ? ` · 운전 점수 ${r.score}` : ''}`,
      detail: `주행 ${r.trips}회 ${r.hours}시간(${r.driveDays}일) · 급제동 ${r.harsh.brake} · 충격 ${r.impacts} · 주차 중 움직임 ${r.parkScenes} · 번호판 ${r.plates}건 · 라이브 ${r.liveGb}GB`, key: 'monthly:' + prev, dedupe: 3600 });
  }

  // ---------- 9 새 기기 로그인 ----------
  function devFp(ua) {
    ua = String(ua || '');
    const os_ = /Android/i.test(ua) ? 'Android' : /iPhone|iPad|iOS/i.test(ua) ? 'iOS' : /Windows/i.test(ua) ? 'Windows' : /Mac OS X|Macintosh/i.test(ua) ? 'macOS' : /Tesla|QtCarBrowser/i.test(ua) ? 'Tesla' : /Linux/i.test(ua) ? 'Linux' : '기타';
    const br = /Edg\//.test(ua) ? 'Edge' : /SamsungBrowser/.test(ua) ? 'Samsung' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /DashPic|okhttp/i.test(ua) ? '대시픽 앱' : '브라우저';
    const model = (/Android [\d.]+; ([^;)]+)/.exec(ua)?.[1] || '').replace(/Build.*/, '').trim().slice(0, 24);
    return `${br} · ${os_}${model && model !== 'K' ? ' ' + model : ''}`;
  }
  function onLogin({ user, ua, ip, role }) {
    if (!cfg().loginAlert) return false;
    const fp = devFp(ua), known = kv('knownDevices', []);
    if (known.some((d) => d.u === user && d.fp === fp)) return false;
    const first = !known.some((d) => d.u === user);
    known.push({ u: user, fp, first: now() }); db.kv.set('knownDevices', known.slice(-200));
    if (first || !alerts) return false;   // 그 계정의 첫 기기는 알리지 않음
    alerts.raise({ type: 'login', level: 'warn', title: '새 기기에서 로그인했습니다', detail: `${user}${role && role !== 'admin' ? ` (${role})` : ''} · ${fp} · ${String(ip || '').slice(0, 45)} — 본인이 아니면 관리 → 보안에서 그 세션을 끊고 비밀번호를 바꾸세요`, key: 'login:' + user + ':' + fp, dedupe: 3600 });
    return true;
  }

  const devices = () => kv('knownDevices', []);
  function forgetDevice(u, fp) { const l = devices(); const n = l.filter((d) => !(d.u === u && d.fp === fp)); db.kv.set('knownDevices', n); return l.length - n.length; }

  /** 블랙박스 시계: 녹화 화면 글자(OSD) 시각과 서버 시각 차이(최근 30분 중간값)가 크면 알림 — 증거 영상 시각이 틀어짐 */
  function clockCheck() {
    if (!cfg().selfCheck || !alerts) return null;
    let l = []; try { l = db.prepare('SELECT shift FROM recs WHERE shift IS NOT NULL AND ts >= ?').all(now() - 1800).map((r) => r.shift).sort((a, b) => a - b); } catch { return null; }
    if (l.length < 3) return null;
    const med = l[l.length >> 1];
    const st = kv('selfCheck', {}); if (st.clock !== med) db.kv.set('selfCheck', { ...st, clock: med });
    if (Math.abs(med) >= 30) alerts.raise({ type: 'dvr', level: 'warn', title: `블랙박스 시계가 ${Math.abs(med) >= 120 ? Math.round(Math.abs(med) / 60) + '분' : Math.abs(med) + '초'} 어긋나 있습니다`,
      detail: '영상 속 시각이 실제와 달라 증거로 쓸 때 문제가 될 수 있습니다. 대시픽 앱이 대시캠에 붙으면 시계를 맞추도록 기능 → 시계 맞춤을 켜 두세요(서버는 화면 글자로 보정해 기록합니다).', key: 'dvr-clock', dedupe: 86400 });
    return med;
  }

  // ---------- 10 자주 가는 곳 제안 ----------
  function suggestPlaces(days = 90) {
    const fs_ = fences();
    const rows = db.prepare('SELECT t.end_ts, t.end_lat AS lat, t.end_lon AS lon, (SELECT MIN(n.start_ts) FROM trips n WHERE n.start_ts > t.end_ts) AS next FROM trips t WHERE t.end_ts >= ? AND t.end_lat IS NOT NULL').all(now() - days * 86400);
    const cells = new Map();
    for (const r of rows) {
      if (fs_.some((f) => distM(r, f) <= Math.max(f.radius_m, 150) + 100)) continue;
      const k = `${Math.round(r.lat / 0.0015)},${Math.round(r.lon / 0.0015)}`; let c = cells.get(k);
      if (!c) cells.set(k, c = { lat: 0, lon: 0, n: 0, days: new Set(), night: 0, work: 0, stay: [] });
      const d = new Date((r.end_ts + 9 * 3600) * 1000), h = d.getUTCHours(), dow = d.getUTCDay();
      c.lat += r.lat; c.lon += r.lon; c.n++; c.days.add(kstDay(r.end_ts));
      const stay = r.next ? (r.next - r.end_ts) / 3600 : null;
      if (h >= 18 || h < 3) { if (stay == null || stay >= 6) c.night++; }
      if (dow >= 1 && dow <= 5 && h >= 7 && h < 11 && (stay == null || stay >= 4)) c.work++;
      if (stay != null) c.stay.push(stay);
    }
    return [...cells.values()].filter((c) => c.days.size >= 4).map((c) => {
      const st = c.stay.sort((x, y) => x - y); const med = st.length ? st[st.length >> 1] : null;
      return { lat: +(c.lat / c.n).toFixed(5), lon: +(c.lon / c.n).toFixed(5), n: c.n, days: c.days.size, stayH: med == null ? null : Math.round(med * 10) / 10,
        guess: c.night >= c.n * 0.4 ? '집' : c.work >= c.n * 0.4 ? '회사' : '자주 가는 곳' };
    }).sort((x, y) => y.days - x.days).slice(0, 8);
  }

  // ---------- 주기 ----------
  let lastSlow = 0;
  async function tick() {
    try { await gapFill(); } catch (e) { log('끊긴 구간 메우기 오류', e.message); }
    if (now() - lastSlow < 600) return;
    lastSlow = now();
    try { await autoReread(); } catch (e) { log('자동 다시 읽기 오류', e.message); }
    try { maintCheck(); } catch (e) { log('정기 점검 오류', e.message); }
    try { clockCheck(); } catch (e) { log('시계 점검 오류', e.message); }
    try { monthlyTick(); } catch (e) { log('월간 리포트 오류', e.message); }
    const hm = kst(now()).slice(11, 16);
    if (hm >= '01:00' && hm < '05:00' && db.kv.get('dangerFor') !== kstDay(now())) { db.kv.set('dangerFor', kstDay(now())); try { danger(90); } catch (e) { log('위험 구간 계산 오류', e.message); } }
  }

  return { videoState, devices, forgetDevice, clockCheck, reread, gaps, gapFill, gapStatus, insuranceVideo, graph, autoReread, selfCheck, selfStatus, routes, danger, dangerDay, maint, carOdo, setMaint, maintDone, maintCheck, monthly, monthlyTick, devFp, onLogin, suggestPlaces, tick };
}

module.exports = { create, MAINT_DEFAULT };
