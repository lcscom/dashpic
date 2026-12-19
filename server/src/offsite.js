'use strict';
// 5차 5 백업 외부 사본: VM 디스크와 다른 곳(S3 호환 저장소 또는 마운트한 NAS 폴더)에 암호화 사본을 둔다.
//   암호화: AES-256-GCM, 키 = scrypt(관리자가 정한 암호, 파일마다 새 소금). 형식: "DPBK1" + 소금16 + IV12 + 암호문 + 태그16
//   S3: AWS Signature V4를 직접 계산(AWS S3·Cloudflare R2·Backblaze B2·MinIO 등 S3 호환이면 동작). 업로드는 스트리밍(UNSIGNED-PAYLOAD)
//   암호를 잃으면 외부 사본은 풀 수 없다 → 관리 화면에서 경고하고, 풀 때는 src/tools/decrypt-backup.js(VM: sudo dashpic decrypt)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');

const MAGIC = Buffer.from('DPBK1');
const kdf = (pass, salt) => crypto.scryptSync(String(pass), salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 << 20 });

async function encryptFile(src, dst, pass) {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', kdf(pass, salt), iv);
  const out = fs.createWriteStream(dst, { mode: 0o600 });
  out.write(Buffer.concat([MAGIC, salt, iv]));
  await pipeline(fs.createReadStream(src), c, out, { end: false }).catch(async (e) => { out.destroy(); throw e; });
  await new Promise((ok, no) => out.end(c.getAuthTag(), (e) => (e ? no(e) : ok())));
}

async function decryptFile(src, dst, pass) {
  const st = fs.statSync(src);
  if (st.size < MAGIC.length + 16 + 12 + 16) throw new Error('파일이 너무 작습니다');
  const fd = fs.openSync(src, 'r');
  const head = Buffer.alloc(MAGIC.length + 28), tag = Buffer.alloc(16);
  fs.readSync(fd, head, 0, head.length, 0); fs.readSync(fd, tag, 0, 16, st.size - 16); fs.closeSync(fd);
  if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('대시픽 암호화 백업이 아닙니다');
  const salt = head.subarray(MAGIC.length, MAGIC.length + 16), iv = head.subarray(MAGIC.length + 16, MAGIC.length + 28);
  const d = crypto.createDecipheriv('aes-256-gcm', kdf(pass, salt), iv); d.setAuthTag(tag);
  const tmp = dst + '.part';
  try {
    await pipeline(fs.createReadStream(src, { start: head.length, end: st.size - 17 }), d, fs.createWriteStream(tmp, { mode: 0o600 }));
  } catch (e) { fs.rmSync(tmp, { force: true }); throw new Error(/auth/i.test(e.message) ? '암호가 틀렸거나 파일이 손상됨' : e.message); }
  fs.renameSync(tmp, dst);
}

// ---------------- S3 (SigV4) ----------------
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest();
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
const encPath = (p) => p.split('/').map(enc).join('/');

/** SigV4 서명 헤더(테스트에서 AWS 문서 예제로 검증) */
function sign({ method, host, path: p, query = {}, headers = {}, payloadHash, region, key, secret, date }) {
  const amz = date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = amz.slice(0, 8);
  const h = { ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])), host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amz };
  const names = Object.keys(h).sort();
  const cq = Object.keys(query).sort().map((k) => `${enc(k)}=${enc(String(query[k]))}`).join('&');
  const creq = [method, encPath(p), cq, names.map((n) => `${n}:${h[n]}\n`).join(''), names.join(';'), payloadHash].join('\n');
  const scope = `${day}/${region}/s3/aws4_request`;
  const sts = ['AWS4-HMAC-SHA256', amz, scope, sha256(creq)].join('\n');
  const kSign = hmac(hmac(hmac(hmac('AWS4' + secret, day), region), 's3'), 'aws4_request');
  const sig = crypto.createHmac('sha256', kSign).update(sts).digest('hex');
  return { ...h, authorization: `AWS4-HMAC-SHA256 Credential=${key}/${scope}, SignedHeaders=${names.join(';')}, Signature=${sig}`, signature: sig };
}

function s3({ endpoint, region, bucket, prefix = '', key, secret }) {
  const u = new URL(endpoint);
  const lib = u.protocol === 'http:' ? http : https;
  const base = (u.pathname.replace(/\/$/, '') + '/' + bucket).replace(/\/+/g, '/');   // 경로 방식(path-style): R2·MinIO·B2 모두 지원
  const objPath = (name) => `${base}/${prefix ? prefix.replace(/^\/|\/$/g, '') + '/' : ''}${name}`;
  function req(method, p, { query = {}, body = null, stream = null, size = 0, headers = {} } = {}) {
    const payloadHash = stream ? 'UNSIGNED-PAYLOAD' : sha256(body || '');
    const hh = sign({ method, host: u.host, path: p, query, headers: { ...headers, ...(stream || body ? { 'content-length': stream ? size : Buffer.byteLength(body) } : {}) }, payloadHash, region, key, secret, date: new Date() });
    delete hh.signature;
    const qs = Object.keys(query).sort().map((k) => `${enc(k)}=${enc(String(query[k]))}`).join('&');
    return new Promise((ok, no) => {
      const r = lib.request({ protocol: u.protocol, hostname: u.hostname, port: u.port || undefined, method, path: encPath(p) + (qs ? '?' + qs : ''), headers: hh, timeout: 120000 }, (res) => {
        const a = []; res.on('data', (x) => a.push(x)); res.on('end', () => {
          const b = Buffer.concat(a);
          if (res.statusCode >= 300) return no(new Error(`S3 ${method} HTTP ${res.statusCode} ${(b.toString().match(/<Code>([^<]+)/) || [])[1] || ''}`.trim()));
          ok({ status: res.statusCode, body: b, headers: res.headers });
        });
      });
      r.on('timeout', () => r.destroy(new Error('S3 시간 초과'))); r.on('error', no);
      if (stream) stream.pipe(r); else r.end(body || undefined);
    });
  }
  return {
    async put(name, file) { const size = fs.statSync(file).size; await req('PUT', objPath(name), { stream: fs.createReadStream(file), size }); },
    async list() {
      const out = []; let token = null;
      do {
        const q = { 'list-type': 2, prefix: prefix ? prefix.replace(/^\/|\/$/g, '') + '/' : '' };
        if (token) q['continuation-token'] = token;
        const r = await req('GET', base, { query: q });
        const x = r.body.toString();
        for (const m of x.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
          const k = (m[1].match(/<Key>([^<]+)/) || [])[1]; const sz = +(m[1].match(/<Size>(\d+)/) || [])[1] || 0;
          if (k) out.push({ file: k.split('/').pop(), key: k, size: sz });
        }
        token = /<IsTruncated>true/.test(x) ? (x.match(/<NextContinuationToken>([^<]+)/) || [])[1] : null;
      } while (token && out.length < 10000);
      return out;
    },
    async del(name) { await req('DELETE', objPath(name)); },
    async get(name, dst) {
      const r = await req('GET', objPath(name));
      fs.writeFileSync(dst, r.body, { mode: 0o600 });
    },
  };
}

// ---------------- 폴더(마운트한 NAS 등) ----------------
function dir(d) {
  return {
    async put(name, file) { fs.mkdirSync(d, { recursive: true }); const tmp = path.join(d, name + '.part'); fs.copyFileSync(file, tmp); fs.renameSync(tmp, path.join(d, name)); },
    async list() { try { return fs.readdirSync(d).filter((f) => !f.endsWith('.part')).map((f) => ({ file: f, size: fs.statSync(path.join(d, f)).size })); } catch { return []; } },
    async del(name) { fs.rmSync(path.join(d, name), { force: true }); },
    async get(name, dst) { fs.copyFileSync(path.join(d, name), dst); },
  };
}

const ENC_RE = /^dashpic-\d{8}-\d{6}\.db\.enc$/;
/** 설정에서 대상 만들기(없으면 null) */
function target(c) {
  if (c.offsiteType === 's3' && c.s3Endpoint && c.s3Bucket && c.s3Key && c.s3Secret) return s3({ endpoint: c.s3Endpoint, region: c.s3Region || 'auto', bucket: c.s3Bucket, prefix: c.s3Prefix, key: c.s3Key, secret: c.s3Secret });
  if (c.offsiteType === 'dir' && c.offsiteDir) return dir(c.offsiteDir);
  return null;
}

module.exports = { encryptFile, decryptFile, sign, s3, dir, target, ENC_RE };
