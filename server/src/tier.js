'use strict';
// 5차 6 클립 저장 계층화: 오래된 클립 원본을 VM 디스크에서 NAS 폴더나 S3 호환 저장소로 옮긴다.
//   - 폴더(dir): 그대로 복사(내 NAS) → 재생은 그 파일을 바로 제공
//   - S3: 외부 사본과 같은 암호로 AES-256-GCM 암호화해 올림 → 재생할 때 받아 풀어 캐시(LRU, 용량 상한)에 두고 제공
//   포스터(썸네일)는 서버에 남는다. 보존 기간이 지나 클립을 지우면 원격 사본도 지운다.
const fs = require('fs');
const path = require('path');
const offsite = require('./offsite');
const { now } = require('./util');

function create({ db, env, cfg, media, log, alerts }) {
  const cacheDir = path.join(env.DATA_DIR, 'tiercache');
  const setTierQ = db.prepare('UPDATE clips SET tier = ? WHERE name = ?');
  const tierOf = (name) => db.prepare('SELECT tier FROM clips WHERE name = ?').get(name)?.tier || null;

  function target(type) {
    const c = cfg();
    if (type === 'dir') return c.tierDir ? offsite.dir(c.tierDir) : null;
    if (type === 's3') return c.s3Endpoint && c.s3Bucket && c.s3Key && c.s3Secret
      ? offsite.s3({ endpoint: c.s3Endpoint, region: c.s3Region || 'auto', bucket: c.s3Bucket, prefix: c.tierS3Prefix || 'dashpic-clips', key: c.s3Key, secret: c.s3Secret }) : null;
    return null;
  }
  const dirPath = (name) => { const d = cfg().tierDir; return d ? path.join(d, name) : null; };

  let busy = false;
  /** 한 번에 최대 n개 옮기기(주기 작업이 1시간마다) */
  async function run(n = 20) {
    const c = cfg();
    if (busy || c.tierType === 'none' || !c.tierAfterDays) return { moved: 0 };
    if (c.tierType === 's3' && !c.offsitePass) return { moved: 0, error: 'S3 계층화에는 외부 사본 암호가 필요합니다' };
    const t = target(c.tierType); if (!t) return { moved: 0, error: '대상 설정이 비어 있음' };
    busy = true;
    let moved = 0, bytes = 0; const errors = [];
    try {
      const rows = db.prepare('SELECT name, size FROM clips WHERE on_server = 1 AND tier IS NULL AND ts < ? ORDER BY ts LIMIT ?').all(now() - c.tierAfterDays * 86400, n);
      for (const r of rows) {
        const f = media.fileOf(r.name);
        if (!f || !fs.existsSync(f)) continue;
        const size = fs.statSync(f).size;
        try {
          if (c.tierType === 'dir') {
            await t.put(r.name, f);
            if (fs.statSync(dirPath(r.name)).size !== size) throw new Error('복사 크기가 다름');
          } else {
            const tmp = path.join(env.DATA_DIR, 'tmp-tier-' + r.name + '.enc');
            try {
              await offsite.encryptFile(f, tmp, c.offsitePass);
              await t.put(r.name + '.enc', tmp);
            } finally { fs.rmSync(tmp, { force: true }); }
          }
          setTierQ.run(c.tierType, r.name);
          fs.rmSync(f, { force: true });
          moved++; bytes += size;
        } catch (e) { errors.push(`${r.name}: ${e.message}`); }
      }
    } finally { busy = false; }
    const st = { ts: now(), moved, bytes, errors: errors.slice(0, 5) };
    if (moved || errors.length) { db.kv.set('tierLast', st); log('클립 계층화', `${moved}개 ${Math.round(bytes / 1e6)}MB 옮김`, errors.length ? `실패 ${errors.length}` : ''); }
    if (errors.length) alerts.raise({ type: 'tier', level: 'warn', title: '클립 옮기기 일부 실패', detail: errors.slice(0, 3).join(' · '), dedupe: 6 * 3600 });
    return st;
  }

  /** 캐시 정리: 오래 안 본 것부터 상한까지 */
  function pruneCache() {
    const cap = (cfg().tierCacheGb || 5) * 1e9;
    let l = []; try { l = fs.readdirSync(cacheDir).filter((f) => f.endsWith('.MP4')).map((f) => { const p = path.join(cacheDir, f); const s = fs.statSync(p); return { p, size: s.size, at: s.atimeMs > s.mtimeMs ? s.atimeMs : s.mtimeMs }; }); } catch { return; }
    let used = l.reduce((a, b) => a + b.size, 0);
    for (const x of l.sort((a, b) => a.at - b.at)) { if (used <= cap) break; fs.rmSync(x.p, { force: true }); used -= x.size; }
  }
  const inflight = new Map();
  /** 옮긴 클립의 재생 가능한 로컬 경로(폴더면 그 파일, S3면 받아 풀어 캐시). 아니면 null */
  async function fetch(name) {
    const tr = tierOf(name); if (!tr) return null;
    if (tr === 'dir') { const p = dirPath(name); return p && fs.existsSync(p) ? p : null; }
    const cp = path.join(cacheDir, name);
    if (fs.existsSync(cp)) { const t = new Date(); try { fs.utimesSync(cp, t, t); } catch {} return cp; }
    if (inflight.has(name)) return inflight.get(name);
    const job = (async () => {
      const c = cfg(), t = target('s3'); if (!t || !c.offsitePass) return null;
      fs.mkdirSync(cacheDir, { recursive: true });
      const enc = path.join(cacheDir, name + '.enc.part');
      try {
        await t.get(name + '.enc', enc);
        await offsite.decryptFile(enc, cp, c.offsitePass);
        pruneCache();
        return cp;
      } catch (e) { log('옮긴 클립 받기 실패', name, e.message); return null; }
      finally { fs.rmSync(enc, { force: true }); }
    })();
    inflight.set(name, job);
    try { return await job; } finally { inflight.delete(name); }
  }
  /** 이미 로컬(캐시·폴더)에 있으면 바로 경로 */
  function localPath(name) {
    const tr = tierOf(name); if (!tr) return null;
    if (tr === 'dir') { const p = dirPath(name); return p && fs.existsSync(p) ? p : null; }
    const cp = path.join(cacheDir, name); return fs.existsSync(cp) ? cp : null;
  }
  /** 보존 정리로 클립을 지울 때 원격도 */
  async function remove(name, tr) {
    const t = target(tr); if (!t) return;
    await t.del(tr === 's3' ? name + '.enc' : name).catch((e) => log('옮긴 클립 지우기 실패', name, e.message));
    fs.rmSync(path.join(cacheDir, name), { force: true });
  }
  function stats() {
    const r = db.prepare("SELECT tier, COUNT(*) n, COALESCE(SUM(size),0) bytes FROM clips WHERE tier IS NOT NULL GROUP BY tier").all();
    let cache = 0; try { for (const f of fs.readdirSync(cacheDir)) cache += fs.statSync(path.join(cacheDir, f)).size; } catch {}
    return { byTier: r, cacheBytes: cache, last: db.kv.get('tierLast') };
  }
  return { run, fetch, localPath, remove, stats, tierOf };
}
module.exports = { create };
