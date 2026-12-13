/* Print Hub service worker.
 * - Makes the site installable as a mobile / desktop app.
 * - Caches the app shell so it opens instantly and shows an offline page when there is no signal.
 * - NEVER caches /api/ or /files/ (live data, requests, private uploads, admin traffic).
 * Bump VERSION when you change any file listed in SHELL so installed apps pick up the update.
 */
'use strict';
const VERSION = 'v4';
const CACHE = 'print-hub-' + VERSION;
const SHELL = [
  './',
  'index.html',
  'offline.html',
  'manifest.webmanifest',
  'styles.css',
  'seed.js', 'core.js', 'site.js',
  'usaf-symbol-white.png', 'badge.png',
  'icon-192.png', 'icon-512.png', 'apple-touch-icon.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => Promise.all(SHELL.map((u) => c.add(new Request(u, { cache: 'reload' })).catch(() => null))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('print-hub-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (e) => { if (e.data === 'SKIP_WAITING') self.skipWaiting(); });

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;                         // fonts, hls.js, camera feeds: let the browser handle
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/files/')) return;   // always live, never cached
  if (req.headers.has('range')) return;                                    // video / large file range requests

  // Page loads: network first, fall back to the cached shell, then the offline page.
  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put('index.html', copy)).catch(() => {});
        return res;
      }).catch(() => caches.match('index.html').then((r) => r || caches.match('offline.html')))
    );
    return;
  }

  // Static assets (site.js, core.js, styles...): network first so people always get the newest code
  // when online. The cached copy is only used when offline.
  e.respondWith(
    fetch(req, { cache: 'no-cache' }).then((res) => {
      if (res && res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {}); }
      return res;
    }).catch(() => caches.match(req))
  );
});
