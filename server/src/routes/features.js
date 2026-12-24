'use strict';
// 기능 API: 대시캠 기능 실행, 주차·주행 기록(3차), 하이라이트·타임랩스·증거 패키지·감지 장면·리포트(4차), 장소로 찾기
//   server.js 라우터에서 분리. 처리하지 않은 요청이면 NEXT를 돌려준다(다음 라우트로).
const { NEXT } = require('./next');

function create(ctx) {
  const { vision, state, serveFile: sendFile, telehist, cfg, clipGroups, dayParam, db, decode, evidence, extras, journal, json, kstDay, log, now, num, path, pkgDetail, readJson, sendCmd, sendConfig, serveFile, snaps } = ctx;
  return async function route(req, res, p, u, sess) {
    // ---------- 기능(대시캠 API 조합) ----------
    if (p === '/api/feature' && req.method === 'POST') {   // 폰에 기능 실행 요청: snapshot | live | clock | adas | parking | quiet
      const o = await readJson(req, 4096);
      const ops = { snapshot: 60000, live: 20000, clock: 20000, adas: 30000, parking: 30000, quiet: 15000,
        preserve: 20000, record: 20000, edog: 20000, restore: 60000, cfgbackup: 40000, sostest: 15000, homebackup: 15000, verify: 150000, unblock: 10000 };
      if (!(o.op in ops)) return json(res, 400, { error: '알 수 없는 기능' });
      const extra = {};
      if (o.op === 'edog') {
        if (!['edog_on', 'edog_photo_enable', 'edog_ratelimit_enable', 'edog_roadconditions_enable'].includes(o.key)) return json(res, 400, { error: '단속 안내 항목 오류' });
        extra.key = o.key; extra.on = !!o.on;
      }
      if (o.op === 'restore') {
        const items = Array.isArray(o.items) ? o.items.slice(0, 30) : [];
        if (!items.length || !items.every((x) => x && /^[A-Za-z_]{1,40}$/.test(x.key) && /^[\w.-]{0,16}$/.test(String(x.value)))) return json(res, 400, { error: '복원 항목 형식 오류' });
        extra.items = items.map((x) => ({ key: x.key, value: String(x.value) }));
      }
      if (o.op === 'unblock') { const id = String(o.id || ''); if (id && !/^[A-Za-z]{1,40}\.cgi\|[A-Za-z_]{1,40}$/.test(id)) return json(res, 400, { error: '항목 형식 오류' }); extra.item = id; }
      if (o.op === 'live') { extra.rear = !!o.rear; state.liveRear = extra.rear; }
      if (o.op === 'quiet') extra.on = !!o.on;
      if (o.op === 'adas') { if (!['highway', 'city', 'restore'].includes(o.profile)) return json(res, 400, { error: '프로필: highway | city | restore' }); extra.profile = o.profile; }
      const r = await sendCmd('', {}, o.op, ops[o.op], extra);
      log('기능 실행', o.op, r.ok ? '성공' : r.error || '실패');
      return json(res, 200, r);
    }
    // ---------- 주행 기록 시뮬레이터: 한 구간의 위치·속도·방향 + 대시캠/폰 상태 이력 + 이벤트 + 클립 ----------
    // ---------- 서버 녹화 조각·번호판·인식 ----------
    if (p.startsWith('/rec/') && req.method === 'GET') {
      const f = vision.recPath(decode(p.slice(5)));
      return f ? sendFile(req, res, f, 'private, max-age=86400') : json(res, 404, {});
    }
    let m;
    if ((m = /^\/plates-img\/(\d+)(f?)\.jpg$/.exec(p))) {
      const f = vision.imgPath(+m[1], !!m[2]);
      return f ? sendFile(req, res, f, 'private, max-age=604800') : json(res, 404, {});
    }
    if (p === '/api/plates' && req.method === 'GET') {
      const q = u.searchParams, nt = ctx.more.notes();
      return json(res, 200, vision.plateList({ q: q.get('q') || '', from: num(q.get('from')), to: num(q.get('to')), limit: Math.max(1, Math.min(1000, Math.floor(num(q.get('limit')) || 200))), group: q.get('group') === '1', fuzzy: q.get('fuzzy') === '1', unread: q.get('unread') === '1' }).map((x) => (nt[x.plate] ? { ...x, note: nt[x.plate] } : x)));
    }
    // ---------- 장면 분석(주차 중 움직임 이벤트·AI 판독·하루 요약·타임랩스) ----------
    if (p === '/api/scene/events' && req.method === 'GET') {
      const q = u.searchParams; const d = q.get('day');
      let from = num(q.get('from')), to = num(q.get('to'));
      if (d) { if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return json(res, 400, { error: 'day' }); from = Date.parse(d + 'T00:00:00+09:00') / 1000; to = from + 86400; }
      if (!from || !to) { to = now() + 60; from = to - 86400; }
      return json(res, 200, ctx.scene.events(from, to, { noise: q.get('noise') === '1', limit: Math.min(1000, Math.floor(num(q.get('limit')) || 300)) }));
    }
    if ((m = /^\/api\/scene\/events\/(\d+)\/describe$/.exec(p)) && req.method === 'POST') {
      if (!ctx.scene.aiOn()) return json(res, 400, { error: '관리 → 서버 녹화·인식에서 AI 주소·모델을 넣고 켜 주세요' });
      const s2 = await ctx.scene.describe(+m[1]);
      return json(res, 200, s2 ? { ok: true, scene: s2 } : { ok: false, error: ctx.scene.stats().ai.error || '판독 실패' });
    }
    if (p === '/api/scene/daily' && req.method === 'GET') {
      const d = String(u.searchParams.get('day') || kstDay(now()));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return json(res, 400, { error: 'day' });
      return json(res, 200, await ctx.scene.daily(d, { force: u.searchParams.get('refresh') === '1' }));
    }
    // ---------- 추가 기능 ----------
    if (p === '/api/privacy' && req.method === 'GET') return json(res, 200, { ...ctx.more.privacy(), zones: cfg().privacyZones });
    if (p === '/api/privacy/pause' && req.method === 'POST') {
      const o = await readJson(req, 512);
      try { const until = ctx.more.pause(o.minutes); setImmediate(() => ctx.syncRec && ctx.syncRec()); return json(res, 200, { ok: true, until }); } catch (e) { return json(res, 400, { error: e.message }); }
    }
    if (p === '/api/datausage' && req.method === 'GET') return json(res, 200, ctx.more.usage(Math.max(1, Math.min(90, Math.floor(num(u.searchParams.get('days')) || 31)))));
    if (p === '/api/score' && req.method === 'GET') return json(res, 200, ctx.more.scores(Math.max(1, Math.min(90, Math.floor(num(u.searchParams.get('days')) || 30)))));
    if (p === '/api/camhealth' && req.method === 'GET') return json(res, 200, ctx.more.camStatus() || {});
    if (p === '/api/plates/reread' && req.method === 'GET') return json(res, 200, vision.rereadStatus());
    if (p === '/api/plates/reread' && req.method === 'POST') { const days = Math.max(0, Math.min(400, Math.floor(num(u.searchParams.get('days')) || 0))); return json(res, 200, { ok: true, ...vision.startReread(days) }); }
    if (p === '/api/plates/frequent' && req.method === 'GET') return json(res, 200, ctx.more.frequent(Math.max(1, Math.min(365, Math.floor(num(u.searchParams.get('days')) || 30)))));
    if (p === '/api/plates/note' && req.method === 'PUT') {
      const o = await readJson(req, 1024);
      try { return json(res, 200, { ok: true, ...ctx.more.setNote(o.plate, o.note) }); } catch (e) { return json(res, 400, { error: e.message }); }
    }
    // 기록 검색(AI 주행 일지·주차 장면 설명·번호판·알림)
    if (p === '/api/search' && req.method === 'GET') {
      const q = u.searchParams; const days = Math.max(1, Math.min(365, Math.floor(num(q.get('days')) || 30)));
      return json(res, 200, ctx.scene.search(q.get('q') || '', { from: now() - days * 86400, limit: 150 }));
    }
    if (p === '/api/drivelog' && req.method === 'GET') {
      const from = num(u.searchParams.get('from')), to = num(u.searchParams.get('to'));
      if (!from || !to || to <= from) return json(res, 400, { error: 'from·to' });
      return json(res, 200, ctx.scene.driveLog(from, to));
    }
    // 하이라이트 영상(릴): 하루의 중요한 순간 모음(목록만 ?list=1, 아니면 MP4). 기존 /api/highlights(장면 목록)와 별개
    if (p === '/api/reel' && req.method === 'GET') {
      const d = String(u.searchParams.get('day') || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return json(res, 400, { error: 'day' });
      if (u.searchParams.get('list') === '1') return json(res, 200, ctx.highlight.moments(d));
      const r = await ctx.highlight.build(d);
      return r.file ? sendFile(req, res, r.file, 'private, max-age=600') : json(res, 404, { error: r.moments.length ? '순간은 있으나 영상·사진이 없습니다' : '이날 하이라이트로 모을 순간이 없습니다' });
    }
    if (p === '/api/scene/hourly' && req.method === 'GET') {
      const d = String(u.searchParams.get('day') || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return json(res, 400, { error: 'day' });
      return json(res, 200, ctx.scene.hourly(d));
    }
    // 1초 사진 구간을 실제 시간 그대로 MP4로(서버 녹화가 없는 구간·장면 이벤트 증거용), 최대 30분
    if (p === '/api/frames/export' && req.method === 'GET') {
      let from = num(u.searchParams.get('from')), to = num(u.searchParams.get('to'));
      if (!from || !to || to <= from) return json(res, 400, { error: 'from·to(초)' });
      if (to - from > 1800) to = from + 1800;
      const ts = ctx.frames.list(from, to);
      if (ts.length < 1) return json(res, 404, { error: '이 구간에 1초 사진이 없습니다' });
      const list = path.join(require('os').tmpdir(), `dp-fx-${process.pid}-${Date.now()}.txt`);
      require('fs').writeFileSync(list, ts.map((t, i) => `file '${ctx.frames.fileOf(t)}'\nduration ${Math.min(5, (ts[i + 1] || t + 1) - t)}`).join('\n') + `\nfile '${ctx.frames.fileOf(ts.at(-1))}'\n`);
      const kst = new Date((from + 9 * 3600) * 1000).toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15);
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-disposition': `attachment; filename="dashpic_photos_${kst}.mp4"`, 'cache-control': 'no-store' });
      const ff = require('child_process').spawn('ffmpeg', ['-v', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-vf', 'fps=2,format=yuv420p', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
      ff.stdout.pipe(res);
      ff.on('close', () => { try { require('fs').unlinkSync(list); } catch {} res.end(); });
      req.on('close', () => { try { ff.kill('SIGKILL'); } catch {} });
      return;
    }
    if (p === '/api/scene/timelapse' && req.method === 'GET') {
      const d = String(u.searchParams.get('day') || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return json(res, 400, { error: 'day' });
      const f = await ctx.scene.timelapse(d);
      return f ? sendFile(req, res, f, 'private, max-age=600') : json(res, 404, { error: '이날 1초 사진이 없습니다' });
    }
    if (p === '/api/ai/test' && req.method === 'POST') {
      if (!cfg().aiBaseUrl || !cfg().aiModel) return json(res, 400, { error: 'AI 주소·모델을 먼저 저장하세요' });
      try { const t0 = Date.now(); const out = await ctx.scene.chat([{ role: 'user', content: "한 단어로 '정상'이라고만 답하라." }], 10); return json(res, 200, { ok: true, reply: out.slice(0, 40), ms: Date.now() - t0 }); }
      catch (e) { return json(res, 200, { ok: false, error: e.message.slice(0, 200) }); }
    }
    // ---------- 1초 사진 ----------
    if (p.startsWith('/frames/') && req.method === 'GET') {
      const f = ctx.frames.resolve(decode(p.slice(8)));
      return f ? sendFile(req, res, f, 'private, max-age=604800') : json(res, 404, {});
    }
    if (p === '/api/frames' && req.method === 'GET') {
      const from = num(u.searchParams.get('from')), to = num(u.searchParams.get('to'));
      if (!from || !to || to <= from || to - from > 12 * 3600) return json(res, 400, { error: 'from·to(초, 12시간 이내)' });
      return json(res, 200, ctx.frames.list(from, to));
    }
    if (p === '/api/frames/day' && req.method === 'GET') {
      const d = ctx.frames.day(String(u.searchParams.get('day') || ''));
      return d ? json(res, 200, d) : json(res, 400, { error: 'day=YYYY-MM-DD' });
    }
    if (p === '/api/recs/day' && req.method === 'GET') {
      const d = vision.day(String(u.searchParams.get('day') || ''));
      return d ? json(res, 200, d) : json(res, 400, { error: 'day=YYYY-MM-DD' });
    }
    if (p === '/api/recs/keep' && req.method === 'POST') {
      const o = await ctx.readJson(req, 4096); const from = num(o.from), to = num(o.to);
      if (!from || !to || to <= from || to - from > 86400) return json(res, 400, { error: 'from·to(초, 하루 이내)' });
      return json(res, 200, { ok: true, changed: vision.setKeep(from, to, o.on !== false) });
    }
    // 구간 내보내기: 서버 녹화 조각을 이어 한 파일(MP4)로 — 다시 인코딩하지 않아 빠르고 화질 그대로
    if (p === '/api/recs/export' && req.method === 'GET') {
      let from = num(u.searchParams.get('from')), to = num(u.searchParams.get('to'));
      const side = u.searchParams.get('side') === 'rear' ? 'rear' : 'front';
      if (!from || !to || to <= from) return json(res, 400, { error: 'from·to(초)' });
      if (to - from > 1800) to = from + 1800;   // 한 번에 30분까지
      const files = vision.filesFor(from, to, side);
      if (!files.length) return json(res, 404, { error: '이 구간에 서버 녹화가 없습니다' });
      // 자르기는 목록 안의 inpoint/outpoint로(출력 쪽 -ss는 이어 붙이기+복사와 함께 쓰면 빈 파일이 됨). 키프레임 단위로 맞춰진다
      const dur = Math.min(to, files.at(-1).ts + files.at(-1).dur) - Math.max(from, files[0].ts);
      const list = path.join(require('os').tmpdir(), `dp-exp-${process.pid}-${Date.now()}.txt`);
      require('fs').writeFileSync(list, files.map((f) => {
        let l = `file '${f.path.replace(/'/g, "'\\''")}'`;
        if (from > f.ts) l += `\ninpoint ${(from - f.ts).toFixed(3)}`;
        if (to < f.ts + f.dur) l += `\noutpoint ${(to - f.ts).toFixed(3)}`;
        return l;
      }).join('\n'));
      const kst = new Date((from + 9 * 3600) * 1000).toISOString().replace(/[-:]/g, '').replace('T', '_').slice(0, 15);
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-disposition': `attachment; filename="dashpic_${kst}_${side === 'rear' ? 'R' : 'F'}.mp4"`, 'cache-control': 'no-store' });
      const ff = require('child_process').spawn('ffmpeg', ['-v', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
      ff.stdout.pipe(res);
      let err = ''; ff.stderr.on('data', (d) => { err += d; });
      const done = () => { try { require('fs').unlinkSync(list); } catch {} };
      ff.on('close', (code) => { done(); if (code) log('내보내기 실패', err.slice(0, 200)); res.end(); });
      req.on('close', () => { try { ff.kill('SIGKILL'); } catch {} });
      log('서버 녹화 내보내기', side, files.length + '조각', Math.round(dur) + '초');
      return;
    }
    // 원본(4K)으로 다시 읽기: 폰이 대시캠에서 그 시각 원본을 받아 올리면 작업자가 다시 읽어 고친다
    if ((m = /^\/api\/plates\/(\d+)\/reread$/.exec(p)) && req.method === 'POST') {
      const pl = db.prepare('SELECT ts, side FROM plates WHERE id = ?').get(+m[1]);
      if (!pl) return json(res, 404, { error: '번호판 없음' });
      const r = await ctx.more2.reread(pl.ts, pl.side === 'rear');   // 새 앱: 4K 원본 ±1.5초 조각만 / 옛 앱: 1분 원본
      if (!r.ok) return json(res, 200, { ok: false, error: r.error || '폰 응답 없음' });
      return json(res, 200, { ok: true, name: r.name, cut: !!r.cut });
    }
    if ((m = /^\/api\/plates\/(\d+)$/.exec(p)) && req.method === 'DELETE') return json(res, 200, { ok: vision.removePlate(+m[1]) > 0 });
    // ---- 추가 기능 2 ----
    const m2 = ctx.more2;
    if (p === '/api/gaps' && req.method === 'GET') return json(res, 200, m2.gapStatus());
    if (p === '/api/report-video' && req.method === 'GET') {
      const from = num(u.searchParams.get('from')), to = num(u.searchParams.get('to'));
      if (from === null || to === null) return json(res, 400, { error: 'from·to' });
      if (u.searchParams.get('state') === '1') { if (!(to > from) || to - from > 600) return json(res, 400, { error: '구간은 10분 이내로' }); return json(res, 200, m2.videoState(from, to, u.searchParams.get('blur') !== '0')); }
      try { const r = await m2.insuranceVideo(from, to, { blur: u.searchParams.get('blur') !== '0' }); return sendFile(req, res, r.file, 'private, max-age=600'); }
      catch (e) { return json(res, 400, { error: e.message }); }
    }
    if (p === '/api/selfcheck' && req.method === 'GET') return json(res, 200, m2.selfStatus());
    if (p === '/api/routes' && req.method === 'GET') return json(res, 200, m2.routes(Math.max(7, Math.min(365, num(u.searchParams.get('days')) || 90))));
    if (p === '/api/danger' && req.method === 'GET') return json(res, 200, m2.danger(Math.max(7, Math.min(180, num(u.searchParams.get('days')) || 90))));
    if (p === '/api/maint' && req.method === 'GET') return json(res, 200, m2.maint());
    if (p === '/api/maint' && req.method === 'PUT') { try { return json(res, 200, m2.setMaint((await readJson(req, 16384)).items)); } catch (e) { return json(res, 400, { error: e.message }); } }
    if ((m = /^\/api\/maint\/([\w-]{1,30})\/done$/.exec(p)) && req.method === 'POST') { try { return json(res, 200, m2.maintDone(m[1])); } catch (e) { return json(res, 404, { error: e.message }); } }
    if (p === '/api/monthly' && req.method === 'GET') { try { return json(res, 200, m2.monthly(String(u.searchParams.get('m') || kstDay(now()).slice(0, 7)))); } catch (e) { return json(res, 400, { error: e.message }); } }
    if (p === '/api/places/suggest' && req.method === 'GET') return json(res, 200, m2.suggestPlaces());
    if (p === '/api/pipeline' && req.method === 'GET') return json(res, 200, await ctx.guard.pipeline());
    if (p === '/api/vision/status') {
      const st = vision.stats(), recording = !!ctx.mediamtx?.recording?.(), fr = ctx.frames.status();
      const mtx = recording ? await ctx.mediamtx.pathInfo('cam') : null;
      const age = vision.lastWriteAge();
      // 왜 녹화·인식이 안 되는지 한 줄씩
      const why = [];
      if (!recording) why.push(state.recWhy || '녹화 대기');
      else {
        if (mtx && !mtx.ok) why.push(mtx.error);
        else if (mtx && !mtx.ready) why.push('대시캠 라이브를 아직 못 받음(폰 → 대시캠 RTSP 연결 중이거나 실패: 폰 앱 진단·라이브 경로 확인)');
        if (age > 180) why.push(Number.isFinite(age) ? `녹화 파일이 ${Math.round(age / 60)}분째 안 써짐(녹화 폴더 권한 또는 라이브 끊김)` : '녹화 파일이 아직 하나도 없음');
      }
      if (fr.active && (fr.lastAgo == null || fr.lastAgo > 30)) why.push(`1초 사진이 안 쌓임${fr.error ? ': ' + fr.error : '(라이브를 기다리는 중)'}`);
      if (cfg().vision && !st.workerAlive) why.push('인식 작업자(vision 컨테이너)가 응답 없음 — VM에서 sudo dashpic status 로 vision이 running인지 확인');
      if (st.recs.queued > 30) why.push(`분석이 밀림(대기 ${st.recs.queued}개) — CPU가 부족하면 관리에서 '번호판 분석 장수'를 낮추세요`);
      return json(res, 200, { ...st, scene: ctx.scene.stats(), frames: fr, recording, mtx, lastWriteAge: Number.isFinite(age) ? Math.round(age) : null, why });
    }
    if (p === '/api/replay') {
      let from = num(u.searchParams.get('from')), to = num(u.searchParams.get('to'));
      const tripId = num(u.searchParams.get('trip'));
      if (tripId) { const t = db.prepare('SELECT * FROM trips WHERE id = ?').get(tripId); if (!t) return json(res, 404, { error: '주행 없음' }); from = t.start_ts - 30; to = (t.end_ts || now()) + 30; }
      if (!from || !to || to <= from) return json(res, 400, { error: 'from·to(초) 또는 trip 필요' });
      if (to - from > 12 * 3600) to = from + 12 * 3600;   // 한 번에 12시간까지
      const rows = db.prepare('SELECT ts, src, lat, lon, kmh, bearing FROM gps WHERE fix = 1 AND ts >= ? AND ts < ? ORDER BY ts').all(from, to);
      // 대시캠 GPS가 있는 초는 대시캠 값, 없으면 폰 값. 같은 초는 하나만
      const bySec = new Map();
      for (const r of rows) { const o = bySec.get(r.ts); if (!o || (o.src !== 'cam' && r.src === 'cam')) bySec.set(r.ts, r); }
      let pts = [...bySec.values()].sort((a, b) => a.ts - b.ts).map((r) => [r.ts, +r.lat.toFixed(6), +r.lon.toFixed(6), r.kmh == null ? null : +r.kmh.toFixed(1), r.bearing == null ? null : Math.round(r.bearing)]);
      const step = Math.max(1, Math.ceil(pts.length / 20000)); if (step > 1) pts = pts.filter((_, i) => i % step === 0);
      const events = db.prepare('SELECT ts, type, level, title, detail, clip FROM alerts WHERE ts >= ? AND ts < ? ORDER BY ts LIMIT 2000').all(from, to);
      const snapsIn = snaps.between(from, to).filter((x) => x.persons || x.vehicles).slice(0, 500).map((x) => ({ ts: x.ts, file: x.file, note: x.note, persons: x.persons || 0, vehicles: x.vehicles || 0 }));
      const clips = clipGroups('ts >= ? AND ts < ?', [from - 60, to]).filter((c) => c.front?.server || c.rear?.server || c.front?.phone || c.rear?.phone).sort((a, b) => a.ts - b.ts);
      const harsh = require('../telehist').harsh(pts, { speeding: cfg().replaySpeedKmh || 0 });
      // 그래프용: 폰 GPS(고도·정확도·속도)와 대시캠 속도를 따로 — 같은 시각 두 센서를 비교
      let phone = rows.filter((r) => r.src === 'phone').map((r) => r.ts);
      const prow = db.prepare("SELECT ts, alt, acc, kmh FROM gps WHERE src = 'phone' AND fix = 1 AND ts >= ? AND ts < ? ORDER BY ts").all(from, to);
      const pstep = Math.max(1, Math.ceil(prow.length / 8000));
      phone = prow.filter((_, i) => i % pstep === 0).map((r) => [r.ts, r.alt == null ? null : +r.alt.toFixed(1), r.acc == null ? null : +r.acc.toFixed(1), r.kmh == null ? null : +r.kmh.toFixed(1)]);
      const crow = rows.filter((r) => r.src === 'cam' && r.kmh != null); const cstep = Math.max(1, Math.ceil(crow.length / 8000));
      const camSpd = crow.filter((_, i) => i % cstep === 0).map((r) => [r.ts, +r.kmh.toFixed(1)]);
      const plates = vision.plateList({ from, to, limit: 1000 }).reverse();
      return json(res, 200, { from, to, phone, camSpd, gps: pts, tele: telehist.range(from, to), events, snaps: snapsIn, clips, harsh, recs: vision.list(from, to), plates, objs: vision.objsRange(from, to), boxes: vision.boxRange(from, to), hazards: vision.hazards(from, to, pts), tailgateRatio: cfg().tailgateRatio, frames: ctx.frames.list(from, to), scenes: ctx.scene.events(from, to).reverse(), drive: ctx.scene.driveLog(from, to) });
    }
    if (p === '/api/camverify') return json(res, 200, db.kv.get('camVerify') || { ts: 0, items: [] });
    // ---------- 3차: 주차·주행 기록 ----------
    if (p === '/api/park/note' && req.method === 'POST') { const o = await readJson(req, 1024); return json(res, 200, journal.setSpotNote(o.note)); }
    if (p === '/api/park/timer') {
      if (req.method === 'POST') { const o = await readJson(req, 1024); try { return json(res, 200, journal.setTimer(o.minutes)); } catch (e) { return json(res, 400, { error: e.message }); } }
      if (req.method === 'DELETE') { journal.cancelTimer('직접 취소'); return json(res, 200, { ok: true }); }
      return json(res, 200, journal.timer());
    }
    if (p === '/api/parks') return json(res, 200, { current: journal.current(), spot: journal.spot(), timer: journal.timer(), sessions: journal.sessions(30) });
    if (p === '/api/near') {   // 장소로 영상 찾기: 그 근처를 지난 시간 + 그때의 클립·감지 장면
      const lat = +u.searchParams.get('lat'), lon = +u.searchParams.get('lon');
      if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180) || !u.searchParams.get('lat')) return json(res, 400, { error: '좌표 필요' });
      const r = Math.min(1000, Math.max(30, +u.searchParams.get('r') || 150)), days = Math.min(365, Math.max(1, +u.searchParams.get('days') || 60));
      const passes = journal.near(lat, lon, r, days).map((x) => ({ ...x,
        clips: clipGroups('ts >= ? AND ts <= ?', [x.from - 60, x.to]).filter((c) => c.front?.server || c.rear?.server || c.front?.phone || c.rear?.phone),
        snaps: snaps.between(x.from - 30, x.to + 30).filter((s) => s.persons || s.vehicles).length }));
      return json(res, 200, { r, days, passes });
    }
    if (p === '/api/stats/monthly') return json(res, 200, journal.monthly(12));
    if (p === '/api/places') return json(res, 200, journal.places(dayParam(u.searchParams.get('day'))));
    // 5차 9 업무용승용차 운행기록부(국세청 서식 엑셀) · 월별 업무 주행 요약
    if (p === '/api/logbook.xlsx') {
      const from = String(u.searchParams.get('from') || ''), to = String(u.searchParams.get('to') || from);
      let r; try { r = journal.logbookXlsx(from, to, cfg()); } catch (e) { return json(res, 400, { error: e.message }); }
      res.writeHead(200, { 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'content-length': r.buf.length, 'cache-control': 'no-store',
        'content-disposition': `attachment; filename="logbook-${from}_${to}.xlsx"; filename*=UTF-8''${encodeURIComponent(`운행기록부_${from}_${to}.xlsx`)}` });
      return res.end(r.buf);
    }
    if (p === '/api/logbook/summary') { try { return json(res, 200, { year: u.searchParams.get('year'), months: journal.logbookSummary(u.searchParams.get('year'), cfg()) }); } catch (e) { return json(res, 400, { error: e.message }); } }
    if (p === '/api/trips/export') {
      let csv; try { csv = journal.exportCsv(String(u.searchParams.get('month') || '')); } catch (e) { return json(res, 400, { error: e.message }); }
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="trips-${u.searchParams.get('month')}.csv"`, 'cache-control': 'no-store' });
      return res.end(csv);
    }
    if (/^\/api\/trips\/\d+$/.test(p) && req.method === 'PUT') {
      const o = await readJson(req, 2048);
      try { return json(res, 200, { ok: journal.setTag(+p.split('/').pop(), o.tag, o.note) }); } catch (e) { return json(res, 400, { error: e.message }); }
    }
    // ---------- 4차 ----------
    if (p === '/api/highlights') return json(res, 200, extras.highlights());
    if (p.startsWith('/highlights/')) { const f = extras.highlightFile(decode(path.basename(p))); return f ? serveFile(req, res, f, 'private, max-age=86400') : json(res, 404, {}); }
    if (p === '/api/timelapses') {
      if (req.method === 'DELETE') return json(res, 200, { ok: extras.removeTimelapse(String(u.searchParams.get('file') || '')) });
      return json(res, 200, extras.timelapses());
    }
    if (p.startsWith('/timelapse/')) { const f = extras.tlFile(decode(path.basename(p))); return f ? serveFile(req, res, f, 'private, max-age=86400') : json(res, 404, {}); }
    if (p === '/api/timelapse/make' && req.method === 'POST') {   // 폰에 그날 타임랩스 만들기 요청
      const o = await readJson(req, 1024);
      const day = dayParam(o.day) || kstDay(now());
      return json(res, 200, await sendCmd('', {}, 'timelapse', 15000, { day }));
    }
    if (p === '/api/reports/weekly') {
      if (req.method === 'POST') return json(res, 200, extras.weekly(true));
      return json(res, 200, extras.reports());
    }
    if (p === '/api/geofences/profile' && req.method === 'PUT') {   // 6 장소별 대시캠 프로필
      const o = await readJson(req, 4096);
      const id = num(o.id); const pr = o.profile;
      const KEYS = { parkSens: /^\d{1,3}$/, volume: /^\d{1,2}$/, mute: /^[01]$/, edog: /^[01]$/, motion: /^[01]$/, motionRoi: /^(all|bottom|center|left|right)$/, parkSpot: /^[01]$/ };
      if (pr !== null && (typeof pr !== 'object' || Array.isArray(pr) || Object.entries(pr).some(([k, v]) => !KEYS[k] || (v !== '' && v != null && !KEYS[k].test(String(v)))))) return json(res, 400, { error: '프로필 항목 오류' });
      const clean = pr && Object.fromEntries(Object.entries(pr).filter(([, v]) => v !== '' && v != null).map(([k, v]) => [k, String(v)]));
      const r = db.prepare('UPDATE geofences SET profile = ? WHERE id = ?').run(clean && Object.keys(clean).length ? JSON.stringify(clean) : null, id);
      sendConfig();
      return json(res, 200, { ok: r.changes > 0 });
    }
    // 구간으로 증거 패키지 만들기(시뮬레이터 등): 최대 30분
    if (p === '/api/packages' && req.method === 'POST') {
      const o = await readJson(req, 2048); const from = num(o.from), to = num(o.to);
      if (!from || !to || to <= from || to - from > 1800) return json(res, 400, { error: 'from·to(초, 30분 이내)' });
      const pk = evidence.makePackage({ kind: 'range', ts: from, before: 0, after: to - from, title: String(o.title || ('구간 ' + new Date((from + 9 * 3600) * 1000).toISOString().slice(5, 16).replace('T', ' '))).slice(0, 80), source: '직접 지정' });
      return json(res, 200, { ok: true, pkg: pk });
    }
    if (p === '/api/packages') return json(res, 200, evidence.packages());
    if (p.startsWith('/api/packages/')) {
      const [id, action] = p.slice(14).split('/');
      const pk = evidence.getPkg(id);
      if (!pk) return json(res, 404, { error: '패키지 없음' });
      if (action === 'share' && req.method === 'POST') {
        const o = await readJson(req, 1024);
        const r = evidence.share(id, o.days, { blur: !!o.blur });
        if (o.blur) {   // 폰에 사람 찾기 요청 → 'boxes'로 오면 가림본을 만든다
          const names = clipGroups('ts >= ? AND ts <= ?', [pk.from - 60, pk.to]).flatMap((c) => [c.front, c.rear]).filter((x) => x && x.server).map((x) => x.name).slice(0, 12);
          const res2 = await sendCmd('', {}, 'blurscan', 15000, { names });
          r.blurScan = res2.ok ? `폰에서 ${names.length}개 분석 중` : `폰 연결 필요(${res2.error || '실패'}) — 연결되면 다시 공유를 만드세요`;
        }
        return json(res, 200, r);
      }
      if (action === 'share' && req.method === 'DELETE') return json(res, 200, evidence.unshare(id));
      if (action === 'hold' && req.method === 'POST') {   // 법적 보존: 켜 두면 지울 수 없음(풀 때도 감사 로그)
        const o = await readJson(req, 1024); const on = !!o.hold;
        req.auditDetail = `법적 보존 ${on ? '켬' : '풂'}: ${pk.title || id}${o.reason ? ' — ' + String(o.reason).slice(0, 100) : ''}`;
        const r = evidence.setHold(id, on, String(o.reason || '').slice(0, 200));
        return json(res, 200, { ok: !!r, hold: r?.hold || null });
      }
      if (!action && req.method === 'DELETE') { if (pk.hold) return json(res, 409, { error: '법적 보존 중인 증거는 지울 수 없습니다(먼저 보존을 푸세요)' }); req.auditDetail = '증거 삭제: ' + (pk.title || id); return json(res, 200, { ok: evidence.removePkg(id) }); }
      if (!action) return json(res, 200, pkgDetail(pk, false));
      return json(res, 404, {});
    }
    if (p === '/api/camcfg') {
      const h = evidence.camCfg();
      const i = num(u.searchParams.get('i'));
      if (i !== null) return h[i] ? json(res, 200, h[i]) : json(res, 404, {});
      return json(res, 200, h.map((e, k) => ({ i: k, ts: e.ts, reason: e.reason, n: Object.keys(e.flat).length, diff: e.diff })));
    }
    if (p === '/api/snaps') {
      if (req.method === 'DELETE') return json(res, 200, { ok: snaps.remove(String(u.searchParams.get('file') || '')) });
      return json(res, 200, snaps.query({ persons: u.searchParams.get('persons') === '1', limit: num(u.searchParams.get('limit')) || 60 }));
    }
    if (p.startsWith('/snaps/orig/')) {   // 대시캠 원본 사진(4K) — 내려받기
      const n = decode(path.basename(p)), f = snaps.origOf(n);
      if (f && require('fs').existsSync(f)) res.setHeader('Content-Disposition', `attachment; filename="${n}"`);
      return f && require('fs').existsSync(f) ? serveFile(req, res, f, 'private, max-age=86400') : json(res, 404, { error: '원본이 아직 서버에 없습니다(폰이 올리는 중)' });
    }
    if (p.startsWith('/snaps/')) {
      const f = snaps.fileOf(decode(path.basename(p)));
      return f ? serveFile(req, res, f, 'private, max-age=86400') : json(res, 404, {});
    }
    if (p === '/api/trips/report') {   // 10 주행 리포트: 주행 + 그 시간대의 충격·주차 클립·사람 감지·알림
      const t = db.prepare('SELECT * FROM trips WHERE id = ?').get(num(u.searchParams.get('id')));
      if (!t) return json(res, 404, { error: '주행 없음' });
      const a = t.start_ts - 60, b = t.end_ts + 300;
      const clipsIn = clipGroups("kind != 'NO' AND ts >= ? AND ts <= ?", [a, b]);
      const al = db.prepare("SELECT * FROM alerts WHERE ts >= ? AND ts <= ? AND type NOT IN ('drive','park','phone','battery','data') ORDER BY ts").all(a, b);
      const persons = snaps.between(a, b).filter((s) => s.persons > 0);
      const mv = t.moving_s || 0;
      return json(res, 200, {
        score: evidence.driveScore(t.start_ts, t.end_ts), gaps: evidence.gapsIn(t.start_ts, t.end_ts),
        trip: t, durationS: t.end_ts - t.start_ts, movingS: mv,
        avgKmh: mv > 0 ? +(t.dist_m / mv * 3.6).toFixed(1) : null,
        clips: clipsIn, alerts: al, persons,
        summary: { impacts: clipsIn.filter((c) => c.kind === 'EV').length, parking: clipsIn.filter((c) => c.kind === 'PA').length,
          persons: persons.length, warnings: al.filter((x) => x.level !== 'info').length },
      });
    }
    return NEXT;
  };
}
module.exports = { create };
