'use strict';

/* 黑白音乐 Service Worker
   1) 缓存外壳（HTML/CSS/JS/图标），音频与 /api/* 走网络
   2) 关键功能：把网盘音频“同源代理”给 <audio>，实现边下边播
      —— HTTPS 页面不能直接加载 http://127.0.0.1 的音频（混合内容），
         但在这里 fetch 是被允许的，于是转发成同源地址给播放器用。

   改代码后把 VERSION 加一，旧缓存会在 activate 时清掉。 */

const VERSION = 'heibai-20261209224032';

const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest?v=20261209224032',
  'assets/style.css?v=20261209224032',
  'assets/fx-core.js?v=20261209224032',
  'assets/app.js?v=20261209224032',
  'assets/vendor/hb-pinyin.js',
  'assets/icon-192.png',
];

/* 网盘代理凭证（页面通过 postMessage 传进来，只存在内存里） */
let ddBasic = '';

self.addEventListener('message', (ev) => {
  const d = ev.data || {};
  if (d.type === 'dd-auth' && typeof d.basic === 'string') ddBasic = d.basic;
});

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

/* 同源代理：/__hb_stream?u=<encodeURIComponent(原始地址)>
   Range 头原样透传，所以能拖动进度、不用整首下载。 */
async function proxyStream(req) {
  const url = new URL(req.url);
  const target = url.searchParams.get('u');
  if (!target) return new Response('missing u', { status: 400 });

  const headers = {};
  if (ddBasic) headers.Authorization = ddBasic;
  const range = req.headers.get('range');
  if (range) headers.Range = range;

  const auth = ddBasic ? { Authorization: ddBasic } : {};
  let upstream;
  try {
    upstream = await fetch(target, { headers, redirect: 'follow' });
    // 有的服务会回 206 却不给 Content-Range，这种响应浏览器（尤其 <audio>）视为非法。
    // 遇到就丢掉 Range 重新取整段，用 200 返回，至少能边下边播。
    if (range && upstream.status === 206 && !upstream.headers.get('content-range')) {
      try { upstream.body && upstream.body.cancel && upstream.body.cancel(); } catch (e) {}
      upstream = await fetch(target, { headers: auth, redirect: 'follow' });
    }
  } catch (e) {
    return new Response('upstream failed', { status: 502 });
  }

  const out = new Headers();
  const status = (upstream.status === 206 && !upstream.headers.get('content-range')) ? 200 : upstream.status;
  const ct = upstream.headers.get('content-type');
  if (ct) out.set('Content-Type', ct);
  const cr = upstream.headers.get('content-range');
  if (cr) out.set('Content-Range', cr);
  const cl = upstream.headers.get('content-length');
  if (cl) out.set('Content-Length', cl);
  out.set('Accept-Ranges', 'bytes');
  out.set('Cache-Control', 'no-store');

  return new Response(upstream.body, { status, headers: out });
}

self.addEventListener('fetch', (ev) => {
  const req = ev.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // 网盘音频代理（必须放在最前面）
  if (url.pathname === '/__hb_stream') {
    ev.respondWith(proxyStream(req));
    return;
  }

  if (url.pathname.startsWith('/api/') || url.pathname === '/audio') return;   // 音频走网络

  if (req.mode === 'navigate') {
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

  ev.respondWith(
    caches.match(req).then(hit => hit || fetch(req).then(res => {
      const copy = res.clone();
      caches.open(VERSION).then(c => c.put(req, copy)).catch(() => {});
      return res;
    }))
  );
});
