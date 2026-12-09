// Марта: уведомления (Web Push)
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (er) { d = { body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Марта', {
    body: d.body || '', icon: 'icon-192.png', badge: 'favicon-32.png', tag: d.tag || undefined, renotify: !!d.tag, data: { chat: d.chat || '' },
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const chat = (e.notification.data || {}).chat || '';
  const url = new URL(self.registration.scope);
  if (chat) url.searchParams.set('chat', chat);
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((ws) => {
    const w = ws.find((x) => x.url.startsWith(self.registration.scope));
    if (w) { w.postMessage({ marta: 'open', chat }); return w.focus(); }
    return self.clients.openWindow(url.href);
  }));
});
