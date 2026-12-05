const CACHE_NAME = 'deild-v70';
const ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-192.png',
  './icon-maskable-512.png',
  './apple-touch-icon.png',
  './logo.jpg',
  './favicon.svg',
  './favicon-32.png',
  './deild-mark.svg',
  './tailwind.css',
  './fonts.css',
  './qrcode.min.js',
  './plus-jakarta-sans-latin-400-normal.woff2',
  './plus-jakarta-sans-latin-500-normal.woff2',
  './plus-jakarta-sans-latin-600-normal.woff2',
  './plus-jakarta-sans-latin-700-normal.woff2',
  './plus-jakarta-sans-latin-800-normal.woff2',
  './space-grotesk-latin-500-normal.woff2',
  './space-grotesk-latin-600-normal.woff2',
  './space-grotesk-latin-700-normal.woff2'
];

// Files the app loads from other websites. They are saved the first time the phone is online so the app also opens offline.
const CDN_URLS = [
  'https://cdn.jsdelivr.net/npm/barcode-detector@3/dist/iife/polyfill.min.js'
];
const CDN_HOSTS = ['cdn.jsdelivr.net'];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      // One missing file must not stop the whole app from installing, so each file is added on its own.
      await Promise.allSettled(ASSETS.map((url) => cache.add(url)));
      await Promise.allSettled(CDN_URLS.map((url) => cache.add(new Request(url, { mode: 'cors' }))));
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  const sameOrigin = url.origin === self.location.origin;
  const isCdn = CDN_HOSTS.includes(url.hostname);
  if (!sameOrigin && !isCdn) return; // the worker's API and everything else always goes straight to the network

  const isHtmlNav = sameOrigin && (
    e.request.mode === 'navigate' ||
    (e.request.headers.get('accept') || '').includes('text/html') ||
    e.request.url.endsWith('/index.html'));

  if (isHtmlNav) {
    e.respondWith(
      fetch(e.request, { cache: 'no-store' })
        .then((res) => {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(e.request, clone));
          return res;
        })
        .catch(() => caches.match(e.request).then((cached) => cached || caches.match('./index.html')))
    );
    return;
  }

  if (isCdn) {
    // Saved copy first (instant, works offline); a fresh copy is fetched in the background for next time.
    e.respondWith(
      caches.open(CACHE_NAME).then((cache) =>
        cache.match(e.request).then((cached) => {
          const refresh = fetch(e.request).then((res) => {
            if (res && (res.ok || res.type === 'opaque')) cache.put(e.request, res.clone());
            return res;
          }).catch(() => cached);
          return cached || refresh;
        })
      )
    );
    return;
  }

  e.respondWith(
    caches.match(e.request).then((cached) => {
      if (cached) return cached;
      return fetch(e.request).then((res) => {
        if (res && res.status === 200) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(e.request, clone));
        }
        return res;
      });
    })
  );
});
