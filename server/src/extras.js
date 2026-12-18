'use strict';
// 4차 기능(서버 쪽)
//  4 사고 후 안전 확인(SOS) 알림 전송   5 공유 영상 가림본(ffmpeg)   7 주간 리포트   8 주차 하이라이트 영상(ffmpeg)
//  타임랩스 보관
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { now, kstDay } = require('./util');

const KST = 9 * 3600;
const TL_RE = /^TL\d{8}-\d{6}\.mp4$/;
const HL_RE = /^HL\d{10}\.mp4$/;

function create({ db, env, cfg, alerts, media, snaps, evidence, journal, broadcast, log, ops }) {
  const kv = (k, d) => db.kv.get(k) ?? d;
  const hlDir = path.join(env.DATA_DIR, 'highlights');
  const tlDir = path.join(env.DATA_DIR, 'timelapse');
  for (const d of [hlDir, tlDir]) fs.mkdirSync(d, { recursive: true });
  const FF = env.FFMPEG || 'ffmpeg';

  /** ffmpeg 한 번 실행(최대 limitS초). 성공 여부 */
  function ff(args, limitS = 900) {
    return new Promise((ok) => {
      let err = '';
      const p = spawn(FF, ['-v', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
      const t = setTimeout(() => { p.kill('SIGKILL'); err += ' 시간 초과'; }, limitS * 1000);
      p.stderr.on('data', (d) => { if (err.length < 2000) err += d; });
      p.on('error', (e) => { clearTimeout(t); log('ffmpeg 실행 실패', e.code || e.message); ok(false); });
      p.on('close', (code) => { clearTimeout(t); if (code !== 0) log('ffmpeg 오류', code, err.slice(0, 300)); ok(code === 0); });
    });
  }

  // ---------------- 5 가림본 ----------------
  /**
   * 폰이 보낸 사람 상자(초, x, y, w, h — 0~1 비율)로 720p 가림본을 만든다. 상자가 없으면 그냥 720p.
   * 소리는 뺀다(차 안 대화 보호). 원본이 없으면 경량본에서.
   */
  const renderBlur = (name, boxes) => ops.add('blur', { name, boxes }, 'blur:' + name);
  async function doBlur({ name, boxes }) {
    {
      const src = [media.fileOf(name), media.liteOf(name)].find((f) => f && fs.existsSync(f));
      const out = media.blurOf(name);
      if (!src || !out) throw new Error('원본·경량본 없음 ' + name);
      const bs = (Array.isArray(boxes) ? boxes : []).filter((b) => Array.isArray(b) && b.length === 5 && b.every(Number.isFinite)).slice(0, 40);
      const W = 1280, H = 720;
      const parts = [`[0:v]scale=${W}:${H},setsar=1,split=${bs.length + 1}[base]${bs.map((_, i) => `[c${i}]`).join('')}`];
      let last = 'base';
      bs.forEach(([t, x, y, w, h], i) => {
        const cw = Math.max(16, Math.round(w * W)) & ~1, ch = Math.max(16, Math.round(h * H)) & ~1;
        const cx = Math.min(W - cw, Math.max(0, Math.round(x * W))), cy = Math.min(H - ch, Math.max(0, Math.round(y * H)));
        parts.push(`[c${i}]crop=${cw}:${ch}:${cx}:${cy},boxblur=24:3[b${i}]`);
        parts.push(`[${last}][b${i}]overlay=${cx}:${cy}:enable='between(t,${Math.max(0, t - 0.7).toFixed(2)},${(t + 1.2).toFixed(2)})'[v${i}]`);
        last = `v${i}`;
      });
      const okay = await ff(['-i', src, '-filter_complex', parts.join(';'), '-map', `[${last}]`, '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-movflags', '+faststart', out + '.tmp.mp4']);
      if (okay) { fs.renameSync(out + '.tmp.mp4', out); log('가림본 완료', name, `상자 ${bs.length}`); broadcast({ t: 'blur', name }); return true; }
      fs.rmSync(out + '.tmp.mp4', { force: true });
      throw new Error('ffmpeg 가림 처리 실패 ' + name);
    }
  }

  // ---------------- 8 주차 하이라이트 ----------------
  /** 주차 세션의 사건(충격·사람·차량·모션) 장면을 모아 720p 하나로: 클립이 있으면 사건 앞뒤 3초, 없으면 감지 사진 2초 */
  function highlight(sess) {
    if (!sess || sess.total < 2) return null;
    return ops.add('highlight', { sess }, 'hl:' + sess.from);
  }
  async function doHighlight({ sess }) {
    {
      const evs = db.prepare("SELECT ts, type, title FROM alerts WHERE ts >= ? AND ts <= ? AND type IN ('parkimpact','person','vehicle','motion','parking','impact') ORDER BY ts").all(sess.from, sess.to).slice(0, 10);
      const shots = snaps.between(sess.from, sess.to).filter((s) => s.persons || s.vehicles || s.motion);
      const tmp = fs.mkdtempSync(path.join(env.DATA_DIR, 'hl-'));
      const segs = [];
      try {
        for (const [i, e] of evs.entries()) {
          const clip = db.prepare("SELECT name, ts FROM clips WHERE cam = 'F' AND ts <= ? AND ts > ? AND (on_server = 1 OR lite = 1) ORDER BY ts DESC LIMIT 1").get(e.ts, e.ts - 62);
          const src = clip && [media.fileOf(clip.name), media.liteOf(clip.name)].find((f) => f && fs.existsSync(f));
          const out = path.join(tmp, `s${i}.mp4`);
          let ok = false;
          if (src) ok = await ff(['-ss', String(Math.max(0, e.ts - clip.ts - 3)), '-t', '6', '-i', src, '-vf', 'scale=1280:720,setsar=1,fps=30', '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '27', out], 300);
          if (!ok) {
            const s = shots.reduce((a, x) => (!a || Math.abs(x.ts - e.ts) < Math.abs(a.ts - e.ts) ? x : a), null);
            const img = s && Math.abs(s.ts - e.ts) <= 120 && snaps.fileOf(s.file);
            if (img) ok = await ff(['-loop', '1', '-t', '2', '-i', img, '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '27', '-pix_fmt', 'yuv420p', out], 120);
          }
          if (ok) segs.push(out);
        }
        if (segs.length < 1) { log('하이라이트: 쓸 장면 없음'); return true; }
        const list = path.join(tmp, 'list.txt');
        fs.writeFileSync(list, segs.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'));
        const name = `HL${sess.from}.mp4`, out = path.join(hlDir, name);
        if (await ff(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', out])) {
          const hl = [{ file: name, from: sess.from, to: sess.to, scenes: segs.length, ts: now() }, ...kv('highlights', [])].slice(0, 100);
          for (const old of hl.splice(60)) fs.rmSync(path.join(hlDir, old.file), { force: true });
          db.kv.set('highlights', hl);
          alerts.raise({ type: 'highlight', level: 'info', title: `주차 하이라이트 ${segs.length}장면`, detail: `${new Date((sess.from + KST) * 1000).toISOString().slice(11, 16)}~${new Date((sess.to + KST) * 1000).toISOString().slice(11, 16)} · 눌러서 보기`, dedupe: 60 });
          broadcast({ t: 'highlight', file: name });
          return true;
        }
        throw new Error('ffmpeg 합치기 실패');
      } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    }
  }
  ops.register('blur', doBlur, '공유 가림본');
  ops.register('highlight', doHighlight, '주차 하이라이트');
  const highlights = () => kv('highlights', []);
  const highlightFile = (n) => (HL_RE.test(n) ? path.join(hlDir, n) : null);

  // ---------------- 타임랩스 ----------------
  const tlFile = (n) => (TL_RE.test(n) ? path.join(tlDir, n) : null);
  function addTimelapse(name, size, meta = {}) {
    const l = [{ file: name, size, day: `${name.slice(2, 6)}-${name.slice(6, 8)}-${name.slice(8, 10)}`, ts: now(), ...meta }, ...kv('timelapses', []).filter((x) => x.file !== name)].slice(0, 200);
    for (const old of l.splice(120)) fs.rmSync(path.join(tlDir, old.file), { force: true });
    db.kv.set('timelapses', l);
    alerts.raise({ type: 'timelapse', level: 'info', title: `타임랩스 완성 ${l[0].day}`, detail: `${Math.round(size / 1e6)}MB`, dedupe: 10, silent: true });
    broadcast({ t: 'timelapse', file: name });
  }
  const timelapses = () => kv('timelapses', []);
  function removeTimelapse(n) { const f = tlFile(n); if (!f) return false; fs.rmSync(f, { force: true }); db.kv.set('timelapses', timelapses().filter((x) => x.file !== n)); return true; }

  // ---------------- 4 사고 후 안전 확인 ----------------
  async function pushTo(url, token, title, body, click) {
    if (!url) return null;
    try {
      const r = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(10000), body,
        headers: { Title: encodeURIComponent(title), Priority: '5', Tags: 'rotating_light,sos', ...(click ? { Click: click } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
      return r.ok;
    } catch (e) { log('SOS 전송 실패', e.message); return false; }
  }
  /** 폰의 안전 확인 단계: check(60초 확인 시작) | cancel(괜찮아요) | alert(응답 없음 → 연락처) | false(잘못 보냄) */
  async function sos(o) {
    const s = cfg();
    const lat = Number.isFinite(+o.lat) ? +o.lat : null, lon = Number.isFinite(+o.lon) ? +o.lon : null;
    const map = lat != null ? `https://map.kakao.com/link/map/${encodeURIComponent('사고 위치')},${lat},${lon}` : '';
    if (o.stage === 'check') return alerts.raise({ type: 'sos', level: 'warn', title: '큰 충격 뒤 정지 — 운전자 응답 확인 중(60초)', lat, lon, dedupe: 120 });
    if (o.stage === 'cancel') return alerts.raise({ type: 'sos', level: 'info', title: '운전자가 괜찮다고 응답', dedupe: 30, silent: true });
    if (o.stage === 'false') {
      await pushTo(s.sosNtfyUrl, s.sosNtfyToken, '대시픽: 앞선 알림은 잘못 보낸 것입니다', '운전자가 괜찮다고 알려 왔습니다.', '');
      return alerts.raise({ type: 'sos', level: 'info', title: '안전 확인 알림 정정(잘못 보냄)', dedupe: 30 });
    }
    if (o.stage !== 'alert') return null;
    // 증거 패키지 하루 공유 링크(충격 앞뒤 영상) — 받는 사람이 상황을 볼 수 있게
    const pk = evidence.makePackage({ kind: 'impact', ts: Number.isFinite(+o.ts) ? +o.ts : now(), title: '사고 후 응답 없음', source: '안전 확인' });
    const sh = evidence.share(pk.id, 1);
    const link = sh?.share ? `${s.publicUrl}/p/${sh.share.token}` : '';
    const body = `큰 충격 뒤 ${Math.round((+o.stopS || 120) / 60)}분 넘게 멈춰 있고 운전자가 응답하지 않습니다.\n충격 직전 속도 ${Math.round(+o.kmh || 0)}km/h\n위치: ${map || '알 수 없음'}\n영상(24시간): ${link}`;
    const sent = await pushTo(s.sosNtfyUrl, s.sosNtfyToken, '대시픽 긴급: 사고 후 응답 없음', body, map || link);
    let hook = null;
    if (s.sosWebhookUrl) {
      hook = await fetch(s.sosWebhookUrl, { method: 'POST', signal: AbortSignal.timeout(10000), headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'sos', text: body, lat, lon, map, video: link, ts: now() }) }).then((r) => r.ok).catch(() => false);
    }
    return alerts.raise({ type: 'sos', level: 'critical', title: '사고 후 응답 없음 — 비상 연락 전송', detail: `ntfy ${sent == null ? '설정 없음' : sent ? '성공' : '실패'} · 웹훅 ${hook == null ? '설정 없음' : hook ? '성공' : '실패'}`, lat, lon, dedupe: 600 });
  }

  // ---------------- 7 주간 리포트 ----------------
  /** 월요일 00:00 KST 기준 주 시작(epoch) */
  function weekStart(ts) {
    const d = new Date((ts + KST) * 1000);
    const day = (d.getUTCDay() + 6) % 7;   // 월=0
    return Math.floor((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - day * 86400e3) / 1000) - KST;
  }
  function weekStats(a, b) {
    const trips = journal.decorate(db.prepare('SELECT * FROM trips WHERE start_ts >= ? AND start_ts < ?').all(a, b));
    let dist = 0, moving = 0, gapS = 0; const scores = []; const byTag = {};
    for (const t of trips) {
      dist += t.dist_m || 0; moving += t.moving_s || 0;
      const sc = evidence.driveScore(t.start_ts, t.end_ts); if (sc.score != null) scores.push(sc.score);
      for (const g of evidence.gapsIn(t.start_ts, t.end_ts)) if (g.side === 'F') gapS += g.to - g.from;
      const tag = t.tag_eff || '미분류'; byTag[tag] = (byTag[tag] || 0) + (t.dist_m || 0);
    }
    const ev = (types) => db.prepare(`SELECT COUNT(*) n FROM alerts WHERE ts >= ? AND ts < ? AND type IN (${types.map(() => '?').join(',')})`).get(a, b, ...types).n;
    const days = Object.entries(kv('dataDaily', {})).filter(([d]) => d >= kstDay(a) && d < kstDay(b));
    return {
      trips: trips.length, distM: Math.round(dist), movingS: moving, byTag,
      score: scores.length ? Math.round(scores.reduce((x, y) => x + y, 0) / scores.length) : null,
      recRate: moving > 0 ? Math.max(0, +(100 - gapS / moving * 100).toFixed(1)) : null, gapS,
      impacts: ev(['impact', 'parkimpact']), parking: ev(['parking']), persons: ev(['person']), motions: ev(['motion']), recAlerts: ev(['recgap', 'feat-rec']),
      upBytes: days.reduce((x, [, v]) => x + (v || 0), 0),
    };
  }
  function weekly(force = false) {
    const thisWeek = weekStart(now()), a = thisWeek - 7 * 86400;
    const key = kstDay(a);
    const list = kv('weeklyReports', []);
    if (!force && list.some((r) => r.week === key)) return null;
    const cur = weekStats(a, thisWeek), prev = weekStats(a - 7 * 86400, a);
    const notes = [];
    if (cur.recRate != null && cur.recRate < 99) notes.push(`녹화율 ${cur.recRate}%`);
    if (cur.score != null && prev.score != null && prev.score - cur.score >= 10) notes.push(`운전 점수 ${prev.score}→${cur.score}`);
    if (cur.persons >= 5) notes.push(`사람 감지 ${cur.persons}건`);
    if (cur.impacts) notes.push(`충격 ${cur.impacts}건`);
    const r = { week: key, ts: now(), cur, prev, notes, disk: media.diskInfo() };
    db.kv.set('weeklyReports', [r, ...list.filter((x) => x.week !== key)].slice(0, 30));
    alerts.raise({ type: 'weekly', level: notes.length ? 'warn' : 'info', title: `지난주 ${(cur.distM / 1000).toFixed(0)}km · ${cur.trips}회${cur.score != null ? ` · 점수 ${cur.score}` : ''}`,
      detail: notes.length ? '확인: ' + notes.join(', ') : '특이 사항 없음', dedupe: 3600 });
    return r;
  }
  /** 10분마다: 월요일 8시(KST) 지나면 지난주 리포트 한 번 */
  function tick() {
    const d = new Date((now() + KST) * 1000);
    if (d.getUTCDay() === 1 && d.getUTCHours() >= 8) weekly(false);
  }
  const reports = () => kv('weeklyReports', []);
  /** 폰 상태 보고의 오늘 업로드 바이트 → 날짜별 최대값(주간 LTE 사용량용) */
  function noteData(up) {
    if (!Number.isFinite(+up)) return;
    const d = kv('dataDaily', {}), day = kstDay(now());
    d[day] = Math.max(d[day] || 0, +up);
    const keys = Object.keys(d).sort(); for (const k of keys.slice(0, Math.max(0, keys.length - 60))) delete d[k];
    db.kv.set('dataDaily', d);
  }

  return { renderBlur, highlight, highlights, highlightFile, addTimelapse, timelapses, tlFile, removeTimelapse, TL_RE,
    sos, weekly, weekStats, weekStart, tick, reports, noteData };
}

module.exports = { create };
