'use strict';
// 하이라이트 영상: 하루의 중요한 순간(충격·주차 중 접촉·앞차 근접·보행자 근접·주차 중 움직임·따라오는 차)을 앞뒤 몇 초씩 모아 한 편으로.
//  순간마다 같은 형식(720p·30fps·H.264)의 짧은 조각을 만든 뒤(서버 녹화가 있으면 그 영상, 없으면 1초 사진) 이어 붙인다.
const fs = require('fs'), path = require('path'), cp = require('child_process'), os = require('os');

function create({ db, env, cfg, log, vision, scene, frames, now = () => Math.floor(Date.now() / 1000), ffmpeg = 'ffmpeg' }) {
  const dir = path.join(env.DATA_DIR, 'timelapse'); fs.mkdirSync(dir, { recursive: true });
  const building = new Map();
  const dayRange = (d) => { const t0 = Date.parse(d + 'T00:00:00+09:00') / 1000; return [t0, t0 + 86400]; };
  const kstDay = (ts) => new Date((ts + 9 * 3600) * 1000).toISOString().slice(0, 10);

  /** 하루의 중요한 순간 목록(시각순, 15초 안은 하나로, 최대 40개) */
  function moments(d) {
    const [a, b] = dayRange(d), out = [];
    for (const r of db.prepare("SELECT ts, type, title FROM alerts WHERE ts >= ? AND ts < ? AND type IN ('impact', 'parkimpact', 'parkscene', 'follow') ORDER BY ts").all(a, b))
      out.push({ ts: r.ts, why: r.title, w: r.type === 'impact' || r.type === 'parkimpact' ? 3 : 2 });
    const gps = db.prepare('SELECT ts, lat, lon, kmh FROM gps WHERE fix = 1 AND ts >= ? AND ts < ? ORDER BY ts').all(a, b).map((g) => [g.ts, g.lat, g.lon, g.kmh]);
    for (const [ts, , title] of vision.hazards(a, b, gps)) out.push({ ts, why: title, w: 2 });
    for (const e of scene.events(a, b)) if (Object.keys(e.objects).length) out.push({ ts: e.start, why: '주차 중 ' + (e.caption || Object.keys(e.objects).join('·')), w: 1 });
    out.sort((x, y) => x.ts - y.ts);
    const merged = [];
    for (const m of out) { const l = merged.at(-1); if (l && m.ts - l.ts <= 15) { if (m.w > l.w) Object.assign(l, m); } else merged.push({ ...m }); }
    // 너무 많으면 중요한 것부터 40개
    return merged.length > 40 ? merged.slice().sort((x, y) => y.w - x.w).slice(0, 40).sort((x, y) => x.ts - y.ts) : merged;
  }

  const run = (args) => new Promise((ok) => {
    const p = cp.spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] }); let err = '';
    p.stderr.on('data', (x) => { err = (err + x).slice(-300); });
    p.on('close', (c) => ok(c === 0 ? null : err || 'ffmpeg ' + c));
  });
  const OUT = ['-an', '-vf', 'scale=-2:720,fps=30,format=yuv420p', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-r', '30'];

  /** 순간 하나 → 조각 MP4(서버 녹화 우선, 없으면 1초 사진). 반환: 파일 또는 null */
  async function part(m, i, tmp) {
    const a = m.ts - 5, b = m.ts + 7, f = path.join(tmp, `p${String(i).padStart(3, '0')}.mp4`), list = path.join(tmp, `l${i}.txt`);
    const recs = vision.filesFor(a, b, 'front').length ? vision.filesFor(a, b, 'front') : vision.filesFor(a, b, 'rear');
    if (recs.length) {
      fs.writeFileSync(list, recs.map((r) => `file '${r.path}'` + (a > r.ts ? `\ninpoint ${(a - r.ts).toFixed(2)}` : '') + (b < r.ts + r.dur ? `\noutpoint ${(b - r.ts).toFixed(2)}` : '')).join('\n'));
      if (!(await run(['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, ...OUT, f]))) return f;
    }
    const ts = frames.list(a, b);
    if (!ts.length) return null;
    fs.writeFileSync(list, ts.map((t, k) => `file '${frames.fileOf(t)}'\nduration ${Math.min(3, (ts[k + 1] || t + 1) - t)}`).join('\n') + `\nfile '${frames.fileOf(ts.at(-1))}'\n`);
    return (await run(['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, ...OUT, f])) ? null : f;
  }

  /** 하루 하이라이트 MP4. 지난 날은 한 번 만들면 그대로, 오늘은 10분마다 새로 */
  function build(d) {
    const out = path.join(dir, `hl-${d}.mp4`);
    if (fs.existsSync(out) && (d < kstDay(now()) || now() - fs.statSync(out).mtimeMs / 1000 < 600)) return Promise.resolve({ file: out, moments: moments(d) });
    if (building.has(d)) return building.get(d);
    const pr = (async () => {
      const ms = moments(d);
      if (!ms.length) return { file: null, moments: [] };
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-hl-'));
      try {
        const parts = [];
        for (let i = 0; i < ms.length; i++) { const f = await part(ms[i], i, tmp); if (f) parts.push(f); }
        if (!parts.length) return { file: null, moments: ms };
        const list = path.join(tmp, 'all.txt'); fs.writeFileSync(list, parts.map((f) => `file '${f}'`).join('\n'));
        const err = await run(['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', out + '.part.mp4']);
        if (err) { log('하이라이트 실패', err.slice(-200)); return { file: null, moments: ms }; }
        fs.renameSync(out + '.part.mp4', out);
        log('하이라이트 생성', d, `${parts.length}/${ms.length}개 순간`);
        return { file: out, moments: ms };
      } finally { fs.rmSync(tmp, { recursive: true, force: true }); building.delete(d); }
    })();
    building.set(d, pr);
    return pr;
  }
  return { moments, build };
}

module.exports = { create };
