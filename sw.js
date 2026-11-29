// Offline support: serve the app from the cache, refresh the cache in the background.
const VERSION = 'v14';
const CACHE = 'choir-practice-' + VERSION;
const SHELL = [
  './', 'index.html', 'manifest.webmanifest', 'css/style.css',
  'js/app.js', 'js/audio.js', 'js/game.js', 'js/parsers.js', 'js/pitch.js', 'js/storage.js', 'js/zip.js', 'js/pdfview.js', 'js/config.js', 'js/sync.js', 'js/pdflyrics.js',
  'demo/old-hundredth.musicxml', 'icons/icon-192.png', 'icons/icon-512.png',
];
const PDFJS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/';

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('choir-practice-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const sameOrigin = url.origin === self.location.origin;
  if (!sameOrigin && !req.url.startsWith(PDFJS)) return;
  e.respondWith(caches.open(CACHE).then(async cache => {
    const cached = await cache.match(req, { ignoreSearch: sameOrigin });
    const fresh = fetch(req).then(res => {
      if (res.ok) cache.put(req, res.clone());
      return res;
    }).catch(() => cached);
    return cached || fresh;
  }));
});
