// Minimal service worker: makes the app installable and opens the right clip when a notification is tapped.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = e.notification.data && e.notification.data.url || '/';
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) { c.postMessage({ open: e.notification.data && e.notification.data.clip }); return c.focus(); }
    return self.clients.openWindow(url);
  })());
});

// Web Push: pushes carry no payload, so ask the server which clip just arrived.
self.addEventListener('push', e => {
  e.waitUntil((async () => {
    let clip = null;
    try {
      const sub = await self.registration.pushManager.getSubscription();
      clip = await (await fetch('/api/push/latest?endpoint=' + encodeURIComponent(sub.endpoint))).json();
    } catch {}
    const title = !clip ? 'New canon clip' : clip.parent ? `${clip.from} sang on your canon` : `${clip.from} sent you a clip`;
    return self.registration.showNotification(title, {
      body: 'Tap to sing on it now', icon: 'icon.svg', tag: clip ? clip.id : 'canon', renotify: true,
      data: { clip: clip && clip.id, url: clip ? `/?clip=${clip.id}` : '/' },
    });
  })());
});
