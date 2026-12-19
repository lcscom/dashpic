'use strict';
// 블루투스로 대시캠 Wi-Fi 켜기 — '켜는 명령' 학습기.
// 폰에서 공식 70mai 앱으로 대시캠에 붙는 동안 찍은 블루투스 HCI 기록(btsnoop_hci.log, 또는 그것이 든 버그 리포트 zip)을 읽어
// 그 앱이 대시캠에 보낸 GATT 쓰기·읽기·알림 켜기를 순서대로 뽑고, 폰 앱(BleLogic)이 그대로 재생할 단계 문자열로 만든다.
const zlib = require('zlib');

const STD_SVC = new Set(['1800', '1801', '180a', '180f']);   // GAP·GATT·기기 정보·배터리: 켜는 명령과 무관
const u16 = (b, o) => b.readUInt16LE(o);
const uuidOf = (b) => {
  if (b.length === 2) return u16(b, 0).toString(16).padStart(4, '0');
  if (b.length === 16) { const h = Buffer.from(b).reverse().toString('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; }
  return null;
};
const short = (u) => { const m = /^0000([0-9a-f]{4})-0000-1000-8000-00805f9b34fb$/.exec(u || ''); return m ? m[1] : u; };
const full = (u) => (u && u.length === 4 ? `0000${u}-0000-1000-8000-00805f9b34fb` : u);
const addrOf = (b, o) => [...b.subarray(o, o + 6)].reverse().map((x) => x.toString(16).padStart(2, '0')).join(':').toUpperCase();
const NAME_RE = /^(70mai|A810|A800|A510|Omni|Dash ?Cam)/i;

/** 버그 리포트 zip에서 btsnoop 기록 꺼내기(중앙 디렉터리만 읽음, deflate/저장만 지원) */
function fromZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 70000); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('zip 형식 오류');
  let n = u16(buf, eocd + 10), off = buf.readUInt32LE(eocd + 16);
  const hits = [];
  while (n-- > 0 && off + 46 <= buf.length && buf.readUInt32LE(off) === 0x02014b50) {
    const method = u16(buf, off + 10), csize = buf.readUInt32LE(off + 20), nl = u16(buf, off + 28), el = u16(buf, off + 30), cl = u16(buf, off + 32), lho = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nl);
    if (/btsnoop_hci\.log(\.last)?$/i.test(name) || /btsnoop.*\.(log|cfa)$/i.test(name)) hits.push({ name, method, csize, lho });
    off += 46 + nl + el + cl;
  }
  if (!hits.length) throw new Error('zip 안에 btsnoop_hci.log 없음 — 개발자 옵션의 "블루투스 HCI 스누프 로그"를 "사용(전체)"로 켰는지 확인');
  hits.sort((a, b) => (/\.last$/.test(a.name) - /\.last$/.test(b.name)) || b.csize - a.csize);   // 현재 기록 우선
  const h = hits[0], lo = h.lho, data = buf.subarray(lo + 30 + u16(buf, lo + 26) + u16(buf, lo + 28)).subarray(0, h.csize);
  if (h.method === 0) return data;
  if (h.method === 8) return zlib.inflateRawSync(data);
  throw new Error('zip 압축 방식 미지원(' + h.method + ')');
}

/** btsnoop → 연결별 GATT 활동 */
function parse(input) {
  let buf = input;
  if (buf.readUInt32LE(0) === 0x04034b50) buf = fromZip(buf);
  if (buf.length < 16 || buf.toString('latin1', 0, 8) !== 'btsnoop\0') throw new Error('btsnoop 기록이 아님(파일 첫머리가 btsnoop 가 아님)');
  const link = buf.readUInt32BE(12);   // 1002 = H4(첫 바이트가 패킷 종류), 1001 = 종류 없음(플래그로 구분)
  if (link !== 1002 && link !== 1001) throw new Error('지원하지 않는 btsnoop 종류 ' + link);
  const names = new Map();     // 주소 → 광고 이름
  const conns = [];            // {handle, addr, name, svcs, chars, descs, ops, open}
  const live = new Map();      // 핸들 → 지금 연결
  const frag = new Map();      // 핸들+방향 → 조립 중 L2CAP
  const conn = (h) => { let c = live.get(h); if (!c) { c = { handle: h, addr: null, name: null, svcs: [], chars: [], descs: new Map(), ops: [], pendType: null, prep: new Map(), truncated: 0 }; live.set(h, c); conns.push(c); } return c; };
  let off = 16, n = 0, t0 = null;
  while (off + 24 <= buf.length) {
    const incl = buf.readUInt32BE(off + 4), flags = buf.readUInt32BE(off + 8);
    const ts = Number(buf.readBigUInt64BE(off + 16)); off += 24;
    if (incl > 70000 || off + incl > buf.length) break;
    let p = buf.subarray(off, off + incl); off += incl; n++;
    const t = ts / 1000; if (t0 === null) t0 = t;
    const rx = (flags & 1) === 1;
    let type;
    if (link === 1002) { type = p[0]; p = p.subarray(1); } else type = flags & 2 ? (rx ? 4 : 1) : 2;
    if (type === 4 && p.length >= 2) event(p, t);
    else if (type === 2 && p.length >= 4) acl(p, rx, t);
  }
  function event(p, t) {
    const code = p[0], e = p.subarray(2);
    if (code === 0x3e && e.length) {
      const sub = e[0];
      if ((sub === 0x01 || sub === 0x0a) && e.length >= 11 && e[1] === 0) {
        const h = u16(e, 2) & 0x0fff; live.delete(h); const c = conn(h); c.addr = addrOf(e, 6); c.name = names.get(c.addr) || null; c.at = t;
      } else if (sub === 0x02 && e.length >= 12) {
        let o = 2; for (let i = 0; i < e[1] && o + 9 <= e.length; i++) { const a = addrOf(e, o + 2), dl = e[o + 8]; adName(a, e.subarray(o + 9, o + 9 + dl)); o += 10 + dl; }
      } else if (sub === 0x0d && e.length >= 26) {
        let o = 2; for (let i = 0; i < e[1] && o + 24 <= e.length; i++) { const a = addrOf(e, o + 3), dl = e[o + 23]; adName(a, e.subarray(o + 24, o + 24 + dl)); o += 24 + dl; }
      }
    } else if (code === 0x03 && e.length >= 9 && e[0] === 0) {          // 클래식 연결
      const h = u16(e, 1) & 0x0fff; live.delete(h); const c = conn(h); c.addr = addrOf(e, 3); c.name = names.get(c.addr) || null; c.at = t;
    } else if (code === 0x05 && e.length >= 3) { live.delete(u16(e, 1) & 0x0fff); }
    else if (code === 0x07 && e.length >= 7 && e[0] === 0) {           // 원격 이름(클래식)
      const a = addrOf(e, 1), nm = e.subarray(7).toString('utf8').replace(/\0.*$/s, ''); if (nm) setName(a, nm);
    }
  }
  function adName(a, d) {
    for (let o = 0; o + 1 < d.length;) { const l = d[o]; if (!l) break; const ty = d[o + 1]; if (ty === 0x08 || ty === 0x09) setName(a, d.subarray(o + 2, o + 1 + l).toString('utf8')); o += l + 1; }
  }
  function setName(a, nm) { if (!nm) return; if (!names.has(a) || nm.length > names.get(a).length) names.set(a, nm); for (const c of live.values()) if (c.addr === a && !c.name) c.name = nm; }
  function acl(p, rx, t) {
    const hf = u16(p, 0), h = hf & 0x0fff, pb = (hf >> 12) & 3, len = u16(p, 2), d = p.subarray(4, 4 + len);
    const key = h + (rx ? 'r' : 't');
    if (pb === 1) { const f = frag.get(key); if (!f) return; f.parts.push(d); f.got += d.length; if (f.got >= f.need) { frag.delete(key); l2(h, rx, Buffer.concat(f.parts).subarray(0, f.need + 4), t); } return; }
    if (d.length < 4) return;
    const need = u16(d, 0);
    if (d.length - 4 >= need) l2(h, rx, d.subarray(0, need + 4), t);
    else frag.set(key, { need, got: d.length - 4, parts: [d] });
  }
  function l2(h, rx, d, t) {
    if (u16(d, 2) !== 0x0004) return;     // ATT
    const a = d.subarray(4); if (!a.length) return;
    const c = conn(h), op = a[0];
    if (!rx) {
      if (op === 0x08 && a.length >= 7) c.pendType = uuidOf(a.subarray(5));                 // Read By Type 요청
      else if ((op === 0x12 || op === 0x52) && a.length >= 3) c.ops.push({ op: op === 0x12 ? 'w' : 'c', h: u16(a, 1), v: a.subarray(3).toString('hex'), t });
      else if (op === 0x0a && a.length >= 3) c.ops.push({ op: 'r', h: u16(a, 1), t });
      else if (op === 0x16 && a.length >= 5) { const hh = u16(a, 1), o = u16(a, 3); if (!c.prepAt) c.prepAt = t; const cur = c.prep.get(hh) || Buffer.alloc(0); const nb = Buffer.alloc(Math.max(cur.length, o + a.length - 5)); cur.copy(nb); a.subarray(5).copy(nb, o); c.prep.set(hh, nb); }
      else if (op === 0x18 && a.length >= 2) { if (a[1] === 1) for (const [hh, v] of c.prep) c.ops.push({ op: 'w', h: hh, v: v.toString('hex'), t: c.prepAt || t }); c.prep.clear(); c.prepAt = 0; }
    } else {
      if (op === 0x11 && a.length >= 2) { const l = a[1]; for (let o = 2; o + l <= a.length; o += l) c.svcs.push({ start: u16(a, o), end: u16(a, o + 2), uuid: uuidOf(a.subarray(o + 4, o + l)) }); }
      else if (op === 0x09 && a.length >= 2 && (c.pendType === '2803' || c.pendType === null)) {
        const l = a[1]; if (l === 7 || l === 21) for (let o = 2; o + l <= a.length; o += l) c.chars.push({ decl: u16(a, o), props: a[o + 2], vh: u16(a, o + 3), uuid: uuidOf(a.subarray(o + 5, o + l)) });
      } else if (op === 0x05 && a.length >= 2) { const l = a[1] === 1 ? 4 : 18; for (let o = 2; o + l <= a.length; o += l) c.descs.set(u16(a, o), uuidOf(a.subarray(o + 2, o + l))); }
      else if (op === 0x1b || op === 0x1d) c.notes = (c.notes || 0) + 1;
    }
  }
  return { packets: n, conns: conns.map((c) => ({ ...c, name: c.name || names.get(c.addr) || null })) };
}

const svcOf = (c, h) => c.svcs.find((s) => h >= s.start && h <= s.end) || null;
/** 값 핸들 → 특성(+서비스). CCCD 핸들이면 그 앞의 특성 */
function charOf(c, h) {
  const ch = c.chars.find((x) => x.vh === h);
  if (ch) return { ch, svc: svcOf(c, h), cccd: false };
  const desc = c.descs.get(h);
  const prev = c.chars.filter((x) => x.vh < h).sort((a, b) => b.vh - a.vh)[0];
  if (prev && (desc === '2902' || (!desc && c.chars.every((x) => x.decl !== h)))) {
    const next = c.chars.filter((x) => x.decl > prev.vh).sort((a, b) => a.decl - b.decl)[0];
    if (!next || h < next.decl) return { ch: prev, svc: svcOf(c, h), cccd: desc === '2902' };
  }
  return null;
}

/** 연결 하나 → 폰이 재생할 단계 */
function stepsFor(c) {
  const out = []; let last = null; const seenN = new Set();
  for (const o of c.ops) {
    const m = charOf(c, o.h);
    const svcU = (m?.svc || svcOf(c, o.h))?.uuid; if (svcU && STD_SVC.has(short(svcU))) continue;
    const isCccd = m && (m.cccd || ((o.v === '0100' || o.v === '0200') && m.ch.vh !== o.h));
    let target = m ? `${m.svc ? full(m.svc.uuid) + '/' : ''}${full(m.ch.uuid)}` : `#${o.h}`;
    if (isCccd) { if (o.op === 'r') continue; if (seenN.has(target)) continue; seenN.add(target); }
    else if (o.op === 'r' && !m) continue;    // 모르는 핸들 읽기는 건너뜀
    if (last !== null && o.t - last > 400 && out.length) out.push(`d:${Math.min(3000, Math.round(o.t - last))}`);
    last = o.t;
    out.push(isCccd ? `n:${target}` : o.op === 'r' ? `r:${target}` : `${o.op}:${target}:${o.v}`);
    if (out.length >= 40) break;
  }
  return out;
}

function learn(buf) {
  const { packets, conns } = parse(buf);
  const cand = conns.filter((c) => c.ops.length || c.chars.length).map((c) => {
    const steps = stepsFor(c);
    const custom = c.ops.filter((o) => { const s = svcOf(c, o.h); return !s || !STD_SVC.has(short(s.uuid)); }).length;
    return { addr: c.addr, name: c.name, writes: c.ops.filter((o) => o.op !== 'r').length, reads: c.ops.filter((o) => o.op === 'r').length, chars: c.chars.length, notes: c.notes || 0, steps,
      cam: NAME_RE.test(c.name || ''), score: (NAME_RE.test(c.name || '') ? 1000 : 0) + custom, gattKnown: c.chars.length > 0 };
  }).sort((a, b) => b.score - a.score);
  const best = cand.find((c) => c.steps.length) || null;
  return { packets, candidates: cand.slice(0, 10).map(({ score, ...r }) => r), best, steps: best ? best.steps.join('; ') : '' };
}

/** 폰(BleLogic.parse)과 같은 규칙으로 단계 문자열 검사 → 정리된 문자열. 틀리면 예외 */
const U = /^(?:[0-9a-f]{4}|[0-9a-f]{8}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
function validateSteps(spec) {
  const lines = String(spec ?? '').split(/[;\n]/).map((x) => x.trim()).filter((x) => x && !x.startsWith('//'));
  if (lines.length > 40) throw new Error('켜는 명령: 최대 40단계');
  for (const raw of lines) {
    const op = raw[0].toLowerCase();
    if (raw[1] !== ':' || raw.length < 3) throw new Error('켜는 명령 형식 오류: ' + raw.slice(0, 60));
    const rest = raw.slice(2);
    if (op === 'd') { if (!/^\d{1,5}$/.test(rest.trim())) throw new Error('기다림(ms) 오류: ' + raw); continue; }
    if (!'wcnr'.includes(op)) throw new Error('켜는 명령 동작 오류(w·c·n·r·d): ' + raw.slice(0, 60));
    const [target, val] = rest.split(':');
    const [a, b] = target.includes('/') ? target.split('/') : [null, target];
    const ok = (u) => U.test(u.trim().toLowerCase().replace(/^0x/, ''));
    if (a !== null && !ok(a)) throw new Error('서비스 UUID 오류: ' + raw.slice(0, 60));
    if (b.startsWith('#') ? !/^#(0x[0-9a-f]{1,4}|\d{1,5})$/i.test(b) : !ok(b)) throw new Error('특성 오류: ' + raw.slice(0, 60));
    if ('wc'.includes(op)) { const h = String(val ?? '').replace(/[\s:-]/g, '').replace(/^0x/i, ''); if (!h.length || h.length % 2 || !/^[0-9a-f]+$/i.test(h) || h.length > 1024) throw new Error('보낼 값(hex) 오류: ' + raw.slice(0, 60)); }
  }
  return lines.join('; ');
}

module.exports = { parse, learn, validateSteps, fromZip };
