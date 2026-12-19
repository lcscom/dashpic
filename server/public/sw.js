// 대시픽 서비스 워커 — 웹 푸시 알림만 다룬다(오프라인 캐시 없음)
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: e.data ? e.data.text() : '대시픽' }; }
  e.waitUntil(self.registration.showNotification(d.title || '대시픽', {
    body: d.body || '', tag: d.tag || 'dashpic', renotify: true, icon: '/icon.svg', badge: '/icon.svg',
    ...(d.image ? { image: d.image } : {}), data: { url: d.url || '/' }, timestamp: d.ts ? d.ts * 1000 : Date.now(),
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/', self.location.origin);
  if (url.origin !== self.location.origin) url.href = self.location.origin + '/';
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) if (new URL(c.url).origin === url.origin) { await c.focus(); try { await c.navigate(url.href); } catch {} return; }
    await self.clients.openWindow(url.href);
  })());
});
