self.addEventListener('push', e => {
  const d = e.data ? e.data.json() : { title: 'cc-remote', body: '' };
  e.waitUntil(self.registration.showNotification(d.title, { body: d.body, tag: d.tag, data: { url: d.url || '/' } }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = e.notification.data.url;
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    if (list.length) { list[0].postMessage({ url }); return list[0].focus(); }
    return clients.openWindow(url);
  }));
});
