// Hopps service worker (v2): Web Push only. No caching — the dashboard is always live data, and the
// page reloads itself when the daemon updates.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (ev) => ev.waitUntil(self.clients.claim()));

// Every push MUST show a notification (iOS revokes a subscription whose pushes show nothing), so
// a missing or unreadable payload still shows a generic one.
self.addEventListener('push', (ev) => {
  let d = {};
  try { d = ev.data ? ev.data.json() : { title: '🐰 Hopps', body: 'Something new in Hopps' }; } catch { try { d = { title: '🐰 Hopps', body: ev.data.text() }; } catch { d = { title: '🐰 Hopps', body: '' }; } }
  ev.waitUntil(self.registration.showNotification(d.title || '🐰 Hopps', {
    body: d.body || '',
    tag: d.tag || undefined,
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    data: { url: d.url || '/' },
  }));
});

// Tap → open (or focus) Hopps on the page the alert is about. Only same-origin paths.
self.addEventListener('notificationclick', (ev) => {
  ev.notification.close();
  let url = String(ev.notification.data?.url || '/');
  if (!url.startsWith('/') || url.startsWith('//')) url = '/';
  const target = new URL(url, self.location.origin).href;
  ev.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (new URL(w.url).origin !== self.location.origin) continue;
      await w.focus();
      if ('navigate' in w) { try { await w.navigate(target); return; } catch { /* fall through */ } }
      w.postMessage({ type: 'open', url });
      return;
    }
    await self.clients.openWindow(target);
  })());
});
