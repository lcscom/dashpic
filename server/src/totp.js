'use strict';
// TOTP(RFC 6238): HMAC-SHA1, 30초, 6자리. 인증 앱(구글 OTP·Authy·1Password 등) 호환
const crypto = require('crypto');
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function b32encode(buf) {
  let bits = 0, val = 0, out = '';
  for (const b of buf) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function b32decode(s) {
  const clean = String(s).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, val = 0; const out = [];
  for (const c of clean) { val = (val << 5) | B32.indexOf(c); bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
function hotp(secretB32, counter) {
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', b32decode(secretB32)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1e6).padStart(6, '0');
}
const counterAt = (ms = Date.now()) => Math.floor(ms / 30000);
/** 맞으면 쓰인 카운터(재사용 방지용), 아니면 -1. 앞뒤 30초 허용 */
function check(secretB32, code, ms = Date.now(), lastUsed = -1) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return -1;
  const now = counterAt(ms);
  for (const k of [now, now - 1, now + 1]) {
    if (k <= lastUsed) continue;
    const want = hotp(secretB32, k);
    if (crypto.timingSafeEqual(Buffer.from(want), Buffer.from(c))) return k;
  }
  return -1;
}
const newSecret = () => b32encode(crypto.randomBytes(20));
const uri = (secret, account, issuer = '대시픽') => `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
module.exports = { b32encode, b32decode, hotp, check, counterAt, newSecret, uri };
