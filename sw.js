const CACHE = 'dbr-log-viewer-v3';
const appFiles = [
  './', './index.html', './mobile.css?v=3', './logviewer.css', './mobile.js?v=3',
  './i18n.js', './dialog.js', './logviewer.js?v=3', './logviewer-tools.js',
  './plotly-basic-2.32.0.min.js', './manifest.webmanifest', './icon.png',
];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(appFiles.map(path => new Request(path, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(
    keys.filter(key => key.startsWith('dbr-log-viewer-') && key !== CACHE)
      .map(key => caches.delete(key))
  )));
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || !request.url.startsWith(self.registration.scope)) return;
  event.respondWith(caches.open(CACHE).then(async cache => {
    if (request.mode === 'navigate') return (await cache.match('./index.html')) || fetch(request);
    return (await cache.match(request)) || fetch(request);
  }));
});
