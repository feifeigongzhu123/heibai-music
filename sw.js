'use strict';

/* 黑白音乐 Service Worker
   只缓存外壳（HTML/CSS/JS/图标），音频与 /api/* 一律走网络。
   改代码后把 VERSION 加一，旧缓存会在 activate 时清掉。 */

const VERSION = 'heibai-20261129111701';
const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest?v=20261129111701',
  'assets/style.css?v=20261129111701',
  'assets/fx-core.js?v=20261129111701',
  'assets/app.js?v=20261129111701',
  'assets/icon-192.png',
];

self.addEventListener('install', (ev) => {
  ev.waitUntil(
    caches.open(VERSION)
      .then(c => c.addAll(SHELL))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (ev) => {
  ev.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (ev) => {
  const req = ev.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname === '/audio') return;   // 音频走网络

  if (req.mode === 'navigate') {
    // 页面：网络优先，断网时回落到缓存的 index
    ev.respondWith(
      fetch(req)
        .then(res => {
          const copy = res.clone();
          caches.open(VERSION).then(c => c.put('index.html', copy)).catch(() => {});
          return res;
        })
        .catch(() => caches.match('index.html'))
    );
    return;
  }

  // 静态资源：缓存优先
  ev.respondWith(
    caches.match(req).then(hit => hit || fetch(req).then(res => {
      const copy = res.clone();
      caches.open(VERSION).then(c => c.put(req, copy)).catch(() => {});
      return res;
    }))
  );
});
