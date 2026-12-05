self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('push', event => {
    const data = {title: 'Gantumoote', body: 'A new location report is available.'};
    try { Object.assign(data, event.data.json()); } catch (error) {}
    event.waitUntil(self.registration.showNotification(data.title, {
        body: data.body,
        tag: data.device_id ? 'gantu-' + data.device_id : 'gantu-location',
        icon: '/icon.svg',
        data: {deviceId: data.device_id},
    }));
});

self.addEventListener('notificationclick', event => {
    event.notification.close();
    event.waitUntil((async () => {
        const device = event.notification.data?.deviceId;
        const target = new URL('/', self.location.origin);
        if (device) target.searchParams.set('device', device);
        const windows = await self.clients.matchAll({type: 'window', includeUncontrolled: true});
        for (const window of windows) {
            if (new URL(window.url).pathname !== '/') continue;
            try {
                const destination = device && window.url !== target.href ? await window.navigate(target.href) : window;
                if (destination) {
                    await destination.focus();
                    return;
                }
            } catch (error) {}
        }
        await self.clients.openWindow(target.href);
    })());
});
