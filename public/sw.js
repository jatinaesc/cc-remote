self.addEventListener('push', e => {
  const d = e.data ? e.data.json() : { title: 'cc-remote', body: '', tag: 'cc' };
  // renotify: without it Android replaces an earlier alert of the same session silently
  e.waitUntil(self.registration.showNotification(d.title, { body: d.body, tag: d.tag, renotify: true, icon: '/icon-192.png', data: { url: d.url || '/' } }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = e.notification.data.url;
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    if (list.length) { list[0].postMessage({ url }); return list[0].focus(); }
    return clients.openWindow(url);
  }));
});
