'use strict';
// 장면 분석(헤이홈 방식을 1초 사진에 맞춤)
//  1) 1초 사진을 1분씩 인식 작업자에 넘겨 사진마다 움직임 세기(축소 흑백 차분, 바뀐 픽셀 %)를 받는다
//  2) 주차 중(속도 3km/h 미만)에만: 민감도 이상이 minSec 이어지면 이벤트 시작, endSec 조용하면 끝, maxSec에서 나눔
//     (주행 중엔 화면 전체가 움직이므로 이벤트 안 만듦 · 화면 대부분이 바뀌면(driveRatio) 흔들림으로 보고 뺌)
//  3) 이벤트 동안 움직임이 큰 사진만 사물 인식 → 2장 이상에서 잡히거나 0.8 이상이면 확정 · 안 움직이는 물체(주차된 옆 차)는 뺌
//  4) (설정 시) OpenAI 호환 비전 모델(PAIS·vLLM 등)로 장면 판독(설명·사람 수·접촉·위험) → 알림
//  5) 하루 요약(규칙 + AI) · 하루 타임랩스(MP4)
const fs = require('fs'), path = require('path'), cp = require('child_process'), os = require('os');

const LABEL_KO = { person: '사람', car: '차량', truck: '차량', bus: '차량', moto: '오토바이', bike: '자전거', dog: '강아지', cat: '고양이' };

const WIN = 10;
let healthHook = () => {};   // 분석 묶음(초): 짧을수록 알림이 빠름(사진이 쌓이고 몇 초 뒤 분석)

function create({ db, env, cfg, log, frames, alerts = null, broadcast = () => {}, now = () => Math.floor(Date.now() / 1000), fetchImpl = (...a) => fetch(...a), ffmpeg = 'ffmpeg', imageUrl = () => null }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS fwin (w INTEGER PRIMARY KEY, state INTEGER NOT NULL DEFAULT 0, tries INTEGER NOT NULL DEFAULT 0, at INTEGER, n INTEGER, err TEXT);
    CREATE TABLE IF NOT EXISTS fmotion (ts INTEGER PRIMARY KEY, r REAL NOT NULL);
    CREATE TABLE IF NOT EXISTS fevents (
      id INTEGER PRIMARY KEY AUTOINCREMENT, start INTEGER NOT NULL, end INTEGER, peak REAL, thumb INTEGER,
      objects TEXT, dets TEXT, caption TEXT, scene TEXT, risk TEXT, notified INTEGER NOT NULL DEFAULT 0, noise INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS fevents_start ON fevents(start);
    CREATE TABLE IF NOT EXISTS dlog (ts INTEGER PRIMARY KEY, caption TEXT NOT NULL, weather TEXT, road TEXT, traffic TEXT, kmh REAL);
  `);
  const kv = { get: (k, d) => { try { const r = db.prepare('SELECT v FROM kv WHERE k = ?').get(k); return r ? JSON.parse(r.v) : d; } catch { return d; } },
    set: (k, v) => db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, JSON.stringify(v)) };
  const ai = { error: null, ms: null };

  // ---------- 10초 묶음 작업 ----------
  /** 사진이 있는 끝난 10초 구간을 대기열에(사진이 들어오고 2초 뒤). 처음엔 최근 6시간만 */
  function enqueue() {
    const c = cfg(); if (!c.vision || !c.sceneEnabled) return 0;
    const t = now(), last = Math.floor((t - 2) / WIN) - 1;
    let w = kv.get('scene.lastWin', null);
    if (w == null || w < last - 6 * 360) w = last - 6 * 360;
    if (last <= w) return 0;
    const have = new Set(frames.list((w + 1) * WIN, (last + 1) * WIN).map((x) => Math.floor(x / WIN)));
    const ins = db.prepare('INSERT OR IGNORE INTO fwin (w) VALUES (?)');
    let n = 0;
    for (const k of have) { ins.run(k); n++; }
    kv.set('scene.lastWin', last);
    return n;
  }
  const kmhAt = db.prepare('SELECT kmh FROM gps WHERE fix = 1 AND kmh IS NOT NULL AND ts BETWEEN ? AND ? ORDER BY ts DESC LIMIT 1');
  /** 주차 중인지: 최근 60초 안 마지막 속도가 3km/h 미만(위치 기록이 없으면 '모름' → 분석은 하되 화면 전체가 바뀌면 주행으로 봄) */
  //  + 신호 대기는 주차가 아님: 3분 동안 계속 멈춰 있어야 주차로 본다. GPS가 없으면 화면 움직임으로 판단(달리면 화면 전체가 계속 바뀜)
  const PARK_S = 180;
  const maxKmh = db.prepare('SELECT MAX(kmh) AS m, COUNT(*) AS n FROM gps WHERE fix = 1 AND kmh IS NOT NULL AND ts BETWEEN ? AND ?');
  const busy = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(r >= 8), 0) AS big FROM fmotion WHERE ts BETWEEN ? AND ?');
  const parkedAt = (ts) => {
    const r = kmhAt.get(ts - 60, ts);
    if (r) return r.kmh < 3 && maxKmh.get(ts - PARK_S, ts).m < 5;
    const g = maxKmh.get(ts - PARK_S, ts); if (g.n && g.m >= 5) return false;
    const b = busy.get(ts - PARK_S, ts - 1);
    return b.n < 20 || b.big / b.n < 0.15;
  };
  function next(sideHint = 'front') {
    const c = cfg(); if (!c.vision || !c.sceneEnabled) return null;
    const t = now();
    const backlog = db.prepare('SELECT COUNT(*) AS n FROM fwin WHERE state = 0').get().n;
    // 밀리면(3분 넘게) 최신 것부터 — 지금 일어나는 일을 먼저 알리고 지난 것은 한가할 때
    const j = db.prepare(`SELECT * FROM fwin WHERE state = 0 OR (state = 1 AND at < ? AND tries < 3) ORDER BY w ${backlog > 18 ? 'DESC' : ''} LIMIT 1`).get(t - 300);
    if (!j) return null;
    db.prepare('UPDATE fwin SET state = 1, at = ?, tries = tries + 1 WHERE w = ?').run(t, j.w);
    const from = j.w * WIN, ts = frames.list(from, from + WIN);
    const rel = (x) => path.relative(env.DATA_DIR, frames.fileOf(x));
    const prev = frames.list(from - 5, from).pop();
    return { kind: 'frames', id: 'fr:' + j.w, files: ts.map((x) => ({ ts: x, file: rel(x), parked: parkedAt(x) })), prev: prev ? rel(prev) : null,
      sens: c.motionSens, pixThr: 25, maskBottom: 0.1, driveRatio: 30, objects: c.visionObjects, rotate: sideHint === 'rear' && c.rearRotate180 ? 180 : 0, mask: masks() };
  }
  /** 감지 제외 영역(화면 비율 사각형들) */
  function masks() { try { const m = JSON.parse(cfg().sceneMask || '[]'); return Array.isArray(m) ? m : []; } catch { return []; } }

  // ---------- 이벤트 만들기(분 묶음을 넘어 이어짐) ----------
  function done(o) {
    const w = +String(o.id).slice(3), j = db.prepare('SELECT * FROM fwin WHERE w = ?').get(w);
    if (!j) return { ok: false, error: '작업 없음' };
    if (o.error) { db.prepare('UPDATE fwin SET state = CASE WHEN tries >= 3 THEN 3 ELSE 0 END, err = ? WHERE w = ?').run(String(o.error).slice(0, 300), w); return { ok: true }; }
    const motion = (Array.isArray(o.motion) ? o.motion : []).filter((m) => Array.isArray(m) && Number.isFinite(+m[0]) && Number.isFinite(+m[1])).map((m) => [Math.round(+m[0]), +m[1]]).sort((a, b) => a[0] - b[0]);
    const dets = new Map((Array.isArray(o.dets) ? o.dets : []).filter((d) => Array.isArray(d) && Array.isArray(d[1])).map((d) => [Math.round(+d[0]), d[1].slice(0, 30)]));
    if (o.health) try { healthHook(w * WIN, o.health); } catch {}
    const insM = db.prepare('INSERT OR REPLACE INTO fmotion (ts, r) VALUES (?, ?)');
    for (const [ts, r] of motion) insM.run(ts, r);
    const c = cfg(), need = Math.max(1, c.motionMinSec), finished = [];
    const st = kv.get('scene.state', { cur: null, above: 0, quiet: null });
    const end = (at) => { const ev = st.cur; st.cur = null; st.above = 0; st.quiet = null; ev.end = at; finished.push(ev); db.prepare('UPDATE fevents SET end = ?, peak = ?, dets = ? WHERE id = ?').run(ev.end, ev.peak, JSON.stringify(ev.dets), ev.id); };
    for (const [ts, r] of motion) {
      const parked = parkedAt(ts) && r < 30;
      if (!parked) { if (st.cur) end(ts); st.above = 0; continue; }
      if (st.cur && ts - (st.cur.lastTs || ts) > 30) end(st.cur.lastTs);   // 사진이 끊긴 사이(라이브 끊김)
      if (r >= c.motionSens) { st.above++; st.quiet = null; } else { st.above = 0; st.quiet = st.quiet ?? ts; }
      if (!st.cur) {
        if (st.above >= need) {
          const start = ts - need + 1;
          const id = Number(db.prepare('INSERT INTO fevents (start, peak, thumb) VALUES (?, ?, ?)').run(start, r, ts).lastInsertRowid);
          st.cur = { id, start, peak: r, peakTs: ts, dets: [], lastTs: ts };
        }
      } else {
        st.cur.lastTs = ts;
        if (r > st.cur.peak) { st.cur.peak = r; st.cur.peakTs = ts; }
        if (st.quiet != null && ts - st.quiet >= c.motionEndSec) end(st.quiet);
        else if (ts - st.cur.start >= c.motionMaxSec) end(ts);
      }
      if (st.cur && dets.has(ts) && st.cur.dets.length < 30) st.cur.dets.push([ts, dets.get(ts)]);
    }
    // 진행 중 이벤트: 대상이 확정되는 대로 바로 알림(끝날 때까지 안 기다림 — 헤이홈 start/tick 알림)
    if (st.cur && !st.cur.alerted) {
      const objs = confirm(st.cur.dets);
      if (notify(st.cur.id, objs, null, { early: true, thumb: bestThumb(st.cur, objs) })) st.cur.alerted = true;
    }
    kv.set('scene.state', st);
    db.prepare('UPDATE fwin SET state = 2, at = ?, n = ?, err = NULL WHERE w = ?').run(now(), motion.length, w);
    for (const ev of finished) finalize(ev).catch((e) => log('장면 이벤트 마무리 오류', e.message));
    return { ok: true, events: finished.length };
  }

  /** 확정: 2장 이상에서 잡혔거나 0.8 이상 · 안 움직이는 물체(옆 주차 차 등) 빼기 */
  function confirm(detsList) {
    const by = {};
    for (const [ts, ds] of detsList) for (const d of ds) { const [k, s, x1, y1, x2, y2] = d; (by[k] ||= []).push({ ts, s: +s, b: [+x1, +y1, +x2, +y2] }); }
    const out = {};
    for (const [k, arr] of Object.entries(by)) {
      const frames = new Set(arr.map((a) => a.ts)).size, best = Math.max(...arr.map((a) => a.s));
      if (!(best >= 0.8 || frames >= 2)) continue;
      // 정지 물체: 2장 이상 모든 상자가 서로 크게 겹치면(IoU 0.8+) 움직이지 않은 것
      if (frames >= 2) {
        const iou = (a, b) => { const ix = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1])); const u = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - ix; return u > 0 ? ix / u : 0; };
        const firsts = arr.filter((a) => a.ts === arr[0].ts), lasts = arr.filter((a) => a.ts === arr.at(-1).ts);
        const moved = firsts.some((a) => !lasts.some((b) => iou(a.b, b.b) >= 0.8)) || lasts.some((b) => !firsts.some((a) => iou(a.b, b.b) >= 0.8));
        if (!moved && arr[0].ts !== arr.at(-1).ts) continue;
      }
      out[k] = Math.round(best * 100) / 100;
    }
    return out;
  }

  /** 대표 사진: 사람 > 이륜차 > 차 순으로 가장 확실한 장면, 없으면 움직임이 가장 큰 순간 */
  function bestThumb(ev, objs) {
    let thumb = ev.peakTs, bestS = -1;
    for (const [ts, ds] of ev.dets) for (const [k, s] of ds) { const w = (k === 'person' ? 2 : k === 'moto' || k === 'bike' ? 1.5 : 1) * s; if (objs[k] && w > bestS) { bestS = w; thumb = ts; } }
    return thumb;
  }
  async function finalize(ev) {
    const objs = confirm(ev.dets);
    const thumb = bestThumb(ev, objs);
    const noise = Object.keys(objs).length === 0 && ev.peak < cfg().motionSens * 3 ? 1 : 0;   // 대상 없이 약한 움직임(빛·그림자·비)
    db.prepare('UPDATE fevents SET objects = ?, thumb = ?, noise = ? WHERE id = ?').run(JSON.stringify(objs), thumb, noise, ev.id);
    broadcast({ t: 'scene', id: ev.id, start: ev.start, end: ev.end, objects: objs });
    let scene = null;
    if (!noise && aiOn()) scene = await describe(ev.id).catch(() => null);
    notify(ev.id, objs, scene, { thumb });
  }

  /** 알림: 대상(사람 등)이 확정되면 한 번. AI가 접촉·위험으로 보면(먼저 알렸어도) 한 번 더 긴급으로 */
  function notify(id, objs, scene, { early = false, thumb = null } = {}) {
    const c = cfg(); if (!alerts || !c.sceneAlert) return false;
    const e = db.prepare('SELECT * FROM fevents WHERE id = ?').get(id); if (!e) return false;
    const want = (c.sceneAlertTargets || 'person,moto,bike').split(',');
    const hit = Object.keys(objs).filter((k) => want.includes(k));
    const danger = !!(scene && (scene.contact || scene.risk === '위험'));
    const risky = danger || scene?.risk === '주의';
    const who = [...new Set(hit.map((k) => LABEL_KO[k]))].join('·') || '움직임';
    const at = new Date((e.start + 9 * 3600) * 1000).toISOString().slice(11, 19);
    const img = imageUrl(thumb || e.thumb), link = 'sim=' + e.start;
    if (e.notified === 0 && (hit.length || risky)) {
      db.prepare('UPDATE fevents SET notified = ? WHERE id = ?').run(danger ? 2 : 1, id);
      alerts.raise({ type: 'parkscene', level: danger ? 'critical' : 'warn', title: `주차 중 차 주변 ${who}${scene?.contact ? ' · 차에 접촉' : ''}${early ? ' (지금)' : ''}`,
        detail: scene?.caption || `${at}부터${e.end ? ` ${Math.max(1, e.end - e.start)}초` : ' 진행 중'}`, image: img, link, key: 'parkscene:' + id, dedupe: 60 });
      return true;
    }
    if (e.notified === 1 && danger) {
      db.prepare('UPDATE fevents SET notified = 2 WHERE id = ?').run(id);
      alerts.raise({ type: 'parkscene', level: 'critical', title: `주차 중 차에 접촉${scene?.risk ? ' · ' + scene.risk : ''}`, detail: scene.caption, image: img, link, key: 'parkscene-ai:' + id, dedupe: 60 });
      return true;
    }
    return false;
  }

  // ---------- AI 장면 판독(OpenAI 호환) ----------
  const aiOn = () => { const c = cfg(); return !!(c.aiDescribe && c.aiBaseUrl && c.aiModel); };
  async function chat(messages, maxTokens = 260) {
    const c = cfg();
    let url = c.aiBaseUrl.replace(/\/+$/, ''); if (!url.endsWith('/chat/completions')) url += '/chat/completions';
    const t0 = Date.now();
    const r = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(c.aiApiKey ? { authorization: 'Bearer ' + c.aiApiKey } : {}) },
      body: JSON.stringify({ model: c.aiModel, messages, max_tokens: maxTokens, temperature: 0.2 }), signal: AbortSignal.timeout(c.aiTimeoutSec * 1000) });
    const txt = await r.text();
    if (!r.ok) throw new Error(`HTTP ${r.status}: ${txt.slice(0, 200)}`);
    ai.ms = Date.now() - t0;
    return String(JSON.parse(txt).choices?.[0]?.message?.content || '').trim();
  }
  /** 사진을 폭 640 JPEG로(전송량·토큰 줄이기) */
  function small(ts) {
    const f = frames.fileOf(ts); if (!fs.existsSync(f)) return null;
    try { return cp.execFileSync(ffmpeg, ['-v', 'error', '-i', f, '-vf', 'scale=640:-2', '-q:v', '5', '-f', 'mjpeg', 'pipe:1'], { timeout: 15000, maxBuffer: 8e6 }).toString('base64'); } catch { return fs.readFileSync(f).toString('base64'); }
  }
  async function describe(id) {
    const e = db.prepare('SELECT * FROM fevents WHERE id = ?').get(id); if (!e) return null;
    const objs = JSON.parse(e.objects || '{}');
    const pick = [...new Set([e.start, e.thumb, e.end].filter(Boolean))].map((t) => frames.list(t - 1, t + 2)[0]).filter(Boolean).slice(0, 3);
    const imgs = pick.map(small).filter(Boolean);
    if (!imgs.length) return null;
    const hint = Object.keys(objs).map((k) => LABEL_KO[k]).join(', ');
    const parts = [{ type: 'text', text:
      '주차된 차의 블랙박스(대시캠) 화면에서 움직임이 있던 장면이다(시간순 여러 장). 보이는 사실만으로 판독해 JSON 하나로만 답하라.\n' +
      '{"caption": "40자 이내 한 문장", "people": 보이는 사람 수(정수), "vehicles": 움직이는 차·이륜차 수(정수), ' +
      '"contact": 누군가 이 차에 닿거나 문·손잡이를 만지거나 차가 부딪히는 것이 보이면 true, "risk": "없음" | "주의"(차 가까이 머묾·들여다봄) | "위험"(접촉·충돌·문 열기 시도), "reason": "20자 이내"}\n' +
      '사람의 신원·외모·감정은 말하지 말라. 확실하지 않으면 빼라.' + (hint ? ` 참고(사물 인식): ${hint}.` : '') }];
    for (const b of imgs) parts.push({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + b } });
    let out;
    try { out = await chat([{ role: 'user', content: parts }]); ai.error = null; } catch (err) { ai.error = `${new Date().toISOString().slice(5, 16)} ${err.message}`; log('AI 장면 판독 실패', err.message); return null; }
    const m = /\{[\s\S]*\}/.exec(out); let j = {};
    if (m) try { j = JSON.parse(m[0]); } catch {}
    const scene = { caption: String(j.caption || out.split('\n')[0]).slice(0, 80) };
    if (Number.isFinite(+j.people)) scene.people = Math.max(0, Math.min(20, Math.round(+j.people)));
    if (Number.isFinite(+j.vehicles)) scene.vehicles = Math.max(0, Math.min(20, Math.round(+j.vehicles)));
    if (typeof j.contact === 'boolean') scene.contact = j.contact;
    if (['없음', '주의', '위험'].includes(j.risk)) scene.risk = j.risk;
    if (j.reason) scene.reason = String(j.reason).slice(0, 40);
    db.prepare('UPDATE fevents SET caption = ?, scene = ?, risk = ? WHERE id = ?').run(scene.caption, JSON.stringify(scene), scene.risk || null, id);
    broadcast({ t: 'sceneAi', id, scene });
    return scene;
  }

  // ---------- AI 주행 일지: 주행 중 N분마다 사진 한 장 설명(검색용) ----------
  let lastDrive = 0;
  async function driveTick() {
    const c = cfg(); if (!aiOn() || !c.driveCaptionMin) return null;
    const t = now(); if (t - lastDrive < c.driveCaptionMin * 60) return null;
    const ts = frames.list(t - 20, t + 1).pop(); if (!ts) return null;
    const sp = kmhAt.get(ts - 30, ts); if (!sp || sp.kmh < 10) return null;   // 주행 중일 때만
    lastDrive = t;
    const b = small(ts); if (!b) return null;
    let out;
    try { out = await chat([{ role: 'user', content: [{ type: 'text', text:
      '주행 중인 차의 블랙박스 화면이다. 보이는 사실만 JSON 하나로 답하라.\n{"caption": "도로·주변·교통 상황 30자 이내 한 문장", "weather": "맑음|흐림|비|눈|안개|밤", "road": "도심|고속도로|국도|골목|주차장|터널|교량", "traffic": "원활|서행|정체"}\n사람 신원·차 번호는 쓰지 말라.' },
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + b } }] }], 160); ai.error = null; }
    catch (e) { ai.error = `${new Date().toISOString().slice(5, 16)} ${e.message}`; return null; }
    const m = /\{[\s\S]*\}/.exec(out); let j = {}; if (m) try { j = JSON.parse(m[0]); } catch {}
    const pick = (v, ok) => (ok.includes(v) ? v : null);
    const row = { ts, caption: String(j.caption || out.split('\n')[0]).slice(0, 60), weather: pick(j.weather, ['맑음', '흐림', '비', '눈', '안개', '밤']), road: pick(j.road, ['도심', '고속도로', '국도', '골목', '주차장', '터널', '교량']), traffic: pick(j.traffic, ['원활', '서행', '정체']), kmh: sp.kmh };
    db.prepare('INSERT OR REPLACE INTO dlog (ts, caption, weather, road, traffic, kmh) VALUES (?, ?, ?, ?, ?, ?)').run(row.ts, row.caption, row.weather, row.road, row.traffic, row.kmh);
    return row;
  }
  function driveLog(from, to) { return db.prepare('SELECT * FROM dlog WHERE ts >= ? AND ts < ? ORDER BY ts').all(from, to); }
  /** 기록 검색: 주행 일지·주차 장면 설명·번호판·알림 */
  function search(q, { from = 0, to = now() + 60, limit = 100 } = {}) {
    q = String(q || '').trim().slice(0, 40); if (!q) return [];
    const like = '%' + q.replace(/[%_]/g, '') + '%', out = [];
    for (const r of db.prepare("SELECT * FROM dlog WHERE ts >= ? AND ts < ? AND (caption LIKE ? OR weather LIKE ? OR road LIKE ? OR traffic LIKE ?) ORDER BY ts DESC LIMIT ?").all(from, to, like, like, like, like, limit))
      out.push({ ts: r.ts, kind: '주행', text: [r.caption, r.road, r.weather, r.traffic].filter(Boolean).join(' · '), thumb: frames.urlOf(r.ts) });
    const contact = /접촉|닿|부딪/.test(q) ? 1 : 0;   // '접촉'은 AI 판독의 contact 값으로도 찾는다
    for (const e of db.prepare(`SELECT * FROM fevents WHERE noise = 0 AND start >= ? AND start < ? AND (caption LIKE ? OR risk LIKE ? OR (? = 1 AND scene LIKE '%"contact":true%')) ORDER BY start DESC LIMIT ?`).all(from, to, like, like, contact, limit))
      out.push({ ts: e.start, kind: '주차', text: e.caption || '', thumb: e.thumb ? frames.urlOf(e.thumb) : null });
    try { for (const p of db.prepare('SELECT * FROM plates WHERE ok = 1 AND ts >= ? AND ts < ? AND plate LIKE ? ORDER BY ts DESC LIMIT ?').all(from, to, like, limit))
      out.push({ ts: p.ts, kind: '번호판', text: p.plate, thumb: p.img ? `/plates-img/${p.id}.jpg` : null }); } catch {}
    for (const a of db.prepare('SELECT ts, title, detail FROM alerts WHERE ts >= ? AND ts < ? AND (title LIKE ? OR detail LIKE ?) ORDER BY ts DESC LIMIT ?').all(from, to, like, like, limit))
      out.push({ ts: a.ts, kind: '알림', text: a.title + (a.detail ? ' · ' + a.detail : ''), thumb: null });
    return out.sort((a, b) => b.ts - a.ts).slice(0, limit);
  }

  // ---------- 하루 요약 ----------
  const kstDay = (ts) => new Date((ts + 9 * 3600) * 1000).toISOString().slice(0, 10);
  const dayRange = (d) => { const t0 = Date.parse(d + 'T00:00:00+09:00') / 1000; return [t0, t0 + 86400]; };
  function events(from, to, { noise = false, limit = 500 } = {}) {
    return db.prepare(`SELECT * FROM fevents WHERE start >= ? AND start < ? ${noise ? '' : 'AND noise = 0'} AND end IS NOT NULL ORDER BY start DESC LIMIT ?`).all(from, to, limit)
      .map((e) => ({ id: e.id, start: e.start, end: e.end, peak: e.peak, thumb: e.thumb, objects: JSON.parse(e.objects || '{}'), caption: e.caption, scene: e.scene ? JSON.parse(e.scene) : null, risk: e.risk, noise: !!e.noise, notified: !!e.notified, thumbUrl: e.thumb ? frames.urlOf(e.thumb) : null }));
  }
  async function daily(d, { force = false } = {}) {
    const saved = kv.get('daily:' + d, null);
    if (saved && !force) return saved;
    const [a, b] = dayRange(d);
    const evs = events(a, b, { limit: 2000 }).reverse();
    const trips = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(dist_m), 0) AS m, COALESCE(MAX(max_kmh), 0) AS v FROM trips WHERE start_ts >= ? AND start_ts < ?').get(a, b);
    let plates = { n: 0, u: 0 }; try { plates = db.prepare('SELECT COUNT(*) AS n, COUNT(DISTINCT plate) AS u FROM plates WHERE ok = 1 AND ts >= ? AND ts < ?').get(a, b); } catch {}
    const frameN = Object.values(frames.day(d) || {}).reduce((x, y) => x + y, 0);
    const cnt = {}; for (const e of evs) for (const k of Object.keys(e.objects)) cnt[LABEL_KO[k]] = (cnt[LABEL_KO[k]] || 0) + 1;
    const hm = (t) => new Date((t + 9 * 3600) * 1000).toISOString().slice(11, 16);
    const rule = [`주행 ${trips.n}번 · ${(trips.m / 1000).toFixed(1)}km${trips.v ? ` · 최고 ${Math.round(trips.v)}km/h` : ''}`,
      `주차 중 움직임 ${evs.length}건${Object.keys(cnt).length ? ` (${Object.entries(cnt).map(([k, v]) => `${k} ${v}`).join(', ')})` : ''}`,
      `번호판 ${plates.n}건(${plates.u}대) · 1초 사진 ${frameN.toLocaleString()}장`].join('\n');
    let text = null;
    if (aiOn() && evs.length) {
      const lines = evs.slice(0, 200).map((e) => `${hm(e.start)} ${Object.keys(e.objects).map((k) => LABEL_KO[k]).join('·') || '움직임'} ${e.caption || ''}${e.scene?.contact ? ' [접촉]' : ''}`);
      try { text = await chat([{ role: 'user', content: `다음은 오늘 차량 블랙박스 기록이다.\n${rule}\n주차 중 움직임(시각·대상·설명):\n${lines.join('\n')}\n핵심만 한국어 2~3문장으로 요약하라. 접촉·위험이 있었으면 먼저 말하라.` }], 220); ai.error = null; }
      catch (err) { ai.error = `${new Date().toISOString().slice(5, 16)} ${err.message}`; }
    }
    const out = { day: d, rule, text, events: evs.length, at: now() };
    if (d < kstDay(now()) || force) kv.set('daily:' + d, out);
    return out;
  }
  /** 매일 23:55 이후 한 번: 그날 요약을 만들어 알림(설정 시) */
  async function tick() {
    const c = cfg(), t = now(), k = new Date((t + 9 * 3600) * 1000).toISOString();
    if (!c.dailySummary || k.slice(11, 16) < '23:55') return null;
    const d = k.slice(0, 10);
    if (kv.get('dailySent', '') === d) return null;
    kv.set('dailySent', d);
    const s = await daily(d, { force: true });
    if (alerts) alerts.raise({ type: 'daily', level: 'info', title: `오늘 요약 · ${d.slice(5)}`, detail: (s.text || s.rule).slice(0, 400), key: 'daily:' + d, dedupe: 3600 });
    return s;
  }

  // ---------- 하루 타임랩스 ----------
  const tlDir = path.join(env.DATA_DIR, 'timelapse'); fs.mkdirSync(tlDir, { recursive: true });
  const building = new Map();
  /** 하루 1초 사진 → 30배속 MP4(720p). 지난 날은 한 번 만들면 그대로, 오늘은 10분마다 새로 */
  function timelapse(d) {
    const out = path.join(tlDir, d + '.mp4');
    const [a, b] = dayRange(d);
    const fresh = fs.existsSync(out) && (d < kstDay(now()) || now() - fs.statSync(out).mtimeMs / 1000 < 600);
    if (fresh) return Promise.resolve(out);
    if (building.has(d)) return building.get(d);
    const ts = frames.list(a, b);
    if (ts.length < 2) return Promise.resolve(null);
    const list = path.join(os.tmpdir(), `dp-tl-${process.pid}-${d}.txt`);
    fs.writeFileSync(list, ts.map((t) => `file '${frames.fileOf(t)}'\nduration 0.0333`).join('\n') + `\nfile '${frames.fileOf(ts.at(-1))}'\n`);
    const p = new Promise((ok) => {
      const tmp = out + '.part.mp4';
      const ff = cp.spawn(ffmpeg, ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-vf', 'scale=-2:720,fps=30,format=yuv420p', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-movflags', '+faststart', tmp], { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = ''; ff.stderr.on('data', (x) => { err = (err + x).slice(-400); });
      ff.on('close', (code) => { try { fs.unlinkSync(list); } catch {} building.delete(d); if (code === 0) { fs.renameSync(tmp, out); log('타임랩스 생성', d, ts.length + '장'); ok(out); } else { log('타임랩스 실패', err.slice(-200)); ok(null); } });
    });
    building.set(d, p);
    return p;
  }

  function retention() {
    const c = cfg(), cut = now() - c.frameDays * 86400;
    db.prepare('DELETE FROM fmotion WHERE ts < ?').run(cut);
    db.prepare('DELETE FROM dlog WHERE ts < ?').run(now() - c.plateDays * 86400);
    db.prepare('DELETE FROM fwin WHERE w < ?').run(Math.floor(cut / WIN));
    db.prepare('DELETE FROM fevents WHERE start < ?').run(now() - c.plateDays * 86400);
    for (const f of fs.readdirSync(tlDir)) { const m = /^(\d{4}-\d{2}-\d{2})\.mp4$/.exec(f); if (m && dayRange(m[1])[1] < cut) try { fs.unlinkSync(path.join(tlDir, f)); } catch {} }
  }
  function motionRange(from, to) { return db.prepare('SELECT ts, r FROM fmotion WHERE ts >= ? AND ts < ? ORDER BY ts LIMIT 50000').all(from, to).map((x) => [x.ts, x.r]); }
  function stats() {
    const j = db.prepare('SELECT SUM(state = 0) AS queued, SUM(state = 2) AS done, SUM(state = 3) AS failed FROM fwin').get();
    const lag = db.prepare('SELECT MIN(w) AS w FROM fwin WHERE state = 0').get().w;
    const e = db.prepare('SELECT COUNT(*) AS n FROM fevents WHERE noise = 0 AND start >= ?').get(now() - 86400);
    return { jobs: j, lagSec: lag != null ? now() - lag * WIN : 0, events24h: e.n, ai: { on: aiOn(), error: ai.error, ms: ai.ms } };
  }

  /** 하루 시간대별 움직임(평균·상위)·이벤트 수 */
  function hourly(d) {
    const [a] = dayRange(d); const out = Array.from({ length: 24 }, (_, h) => ({ h, avg: 0, max: 0, n: 0, events: 0, people: 0 }));
    for (const r of db.prepare('SELECT ts, r FROM fmotion WHERE ts >= ? AND ts < ?').all(a, a + 86400)) { const o = out[Math.floor((r.ts - a) / 3600)]; o.avg += r.r; o.n++; o.max = Math.max(o.max, r.r); }
    for (const o of out) o.avg = o.n ? Math.round((o.avg / o.n) * 100) / 100 : 0;
    for (const e of db.prepare('SELECT start, objects FROM fevents WHERE noise = 0 AND start >= ? AND start < ?').all(a, a + 86400)) { const o = out[Math.floor((e.start - a) / 3600)]; o.events++; if ((e.objects || '').includes('person')) o.people++; }
    return out;
  }
  return { chat, setHealthHook: (f) => { healthHook = f; }, driveTick, driveLog, search, hourly, masks, enqueue, next, done, confirm, events, describe, daily, tick, timelapse, retention, motionRange, stats, chat, aiOn };
}

module.exports = { create, LABEL_KO };
