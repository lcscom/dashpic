'use strict';
const NAME_RE = /^(NO|PA|EV)(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(\d{6})([FR])\.MP4$/;
const KST = 9 * 3600;

/** 클립 이름 → 메타. 대시캠 시계는 현지(KST) 기준이므로 epoch로 바꿀 때 9시간을 뺀다. */
function parseClip(name) {
  const m = NAME_RE.exec(name || '');
  if (!m) return null;
  const [, kind, Y, M, D, h, mi, s, counter, cam] = m;
  const ts = Date.UTC(+Y, +M - 1, +D, +h, +mi, +s) / 1000 - KST;
  return { name, kind, cam, counter: +counter, ts, day: `${Y}-${M}-${D}`, front: name.replace(/R\.MP4$/, 'F.MP4') };
}

const kstDay = (ts) => new Date((ts + KST) * 1000).toISOString().slice(0, 10);
/** KST 날짜의 [시작, 끝) epoch */
function dayRange(day) {
  const [Y, M, D] = day.split('-').map(Number);
  const start = Date.UTC(Y, M - 1, D) / 1000 - KST;
  return [start, start + 86400];
}

function haversine(a, b) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

const num = (v) => (v === null || v === undefined || v === '' || Number.isNaN(+v) ? null : +v);
const now = () => Math.floor(Date.now() / 1000);

module.exports = { NAME_RE, parseClip, kstDay, dayRange, haversine, num, now };
