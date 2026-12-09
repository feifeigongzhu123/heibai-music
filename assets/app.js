'use strict';

/* 黑白音乐 — 基础播放
   数据源：/api/tracks（serve.py）；纯静态部署时回退到 ./tracks.json */

const ROW_H = 56;

const state = {
  tracks: [],
  allTracks: [],           // 全库：视图（我喜欢 / 歌单）都从这份里取
  index: -1,
  mode: 'order',           // order | single | shuffle
  order: [],
  volume: 0.8,
  renderedFrom: -1,
  renderedTo: -1,
  queueTracks: [],         // 点歌台「追加到下一首」的队列（先点先放）
};

const el = {
  meta: document.getElementById('meta'),
  viewport: document.getElementById('viewport'),
  spacer: document.getElementById('spacer'),
  rows: document.getElementById('rows'),
  empty: document.getElementById('empty'),
  audio: document.getElementById('audio'),
  nowTitle: document.getElementById('nowTitle'),
  nowArtist: document.getElementById('nowArtist'),
  curTime: document.getElementById('curTime'),
  durTime: document.getElementById('durTime'),
  bar: document.getElementById('bar'),
  barFill: document.getElementById('barFill'),
  volBar: document.getElementById('volBar'),
  volFill: document.getElementById('volFill'),
  btnPlay: document.getElementById('btnPlay'),
  btnPrev: document.getElementById('btnPrev'),
  btnNext: document.getElementById('btnNext'),
  btnMode: document.getElementById('btnMode'),
  btnLyrics: document.getElementById('btnLyrics'),
  btnFx: document.getElementById('btnFx'),
  lyricsPanel: document.getElementById('lyricsPanel'),
  lyricsBody: document.getElementById('lyricsBody'),
  lyricsClose: document.getElementById('lyricsClose'),
  fxPop: document.getElementById('fxPop'),
  fxOn: document.getElementById('fxOn'),
  fxPresets: document.getElementById('fxPresets'),
  fxSliders: document.getElementById('fxSliders'),
  fxReset: document.getElementById('fxReset'),
  fxUnlock: document.getElementById('fxUnlock'),
  fxTip: document.getElementById('fxTip'),
  fxTune: document.getElementById('fxTune'),
  btnOut: document.getElementById('btnOut'),
  btnScan: document.getElementById('btnScan'),
  btnLocal: document.getElementById('btnLocal'),
  filePicker: document.getElementById('filePicker'),
  scanPop: document.getElementById('scanPop'),
  scanGo: document.getElementById('scanGo'),
  scanDeep: document.getElementById('scanDeep'),
  scanStat: document.getElementById('scanStat'),
  scanClear: document.getElementById('scanClear'),
  outPop: document.getElementById('outPop'),
  outList: document.getElementById('outList'),
  outRefresh: document.getElementById('outRefresh'),
  outTip: document.getElementById('outTip'),
  btnVoice: document.getElementById('btnVoice'),
  voiceBar: document.getElementById('voiceBar'),
  voiceText: document.getElementById('voiceText'),
  voiceHint: document.getElementById('voiceHint'),
  voiceWake: document.getElementById('voiceWake'),
  btnSpace: document.getElementById('btnSpace'),
  spacePop: document.getElementById('spacePop'),
  spaceOn: document.getElementById('spaceOn'),
  spacePad: document.getElementById('spacePad'),
  spaceDot: document.getElementById('spaceDot'),
  spaceDist: document.getElementById('spaceDist'),
  spaceDistVal: document.getElementById('spaceDistVal'),
  spaceElev: document.getElementById('spaceElev'),
  spaceElevVal: document.getElementById('spaceElevVal'),
  spaceSpeed: document.getElementById('spaceSpeed'),
  spaceSpeedVal: document.getElementById('spaceSpeedVal'),
};

const MODES = { order: '顺序播放', single: '单曲循环', shuffle: '随机播放' };

/* ---------- 工具 ---------- */
function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) return '0:00';
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return m + ':' + String(s).padStart(2, '0');
}

/* ---------- 手机本地曲库（IndexedDB，重开页面还在） ----------
   浏览器里的 blob: URL 一刷新就失效，所以选进来的歌要真存下来：
   songs 存音频 Blob，lyrics 存同名 .lrc 文本，索引存 localStorage。 */
const PH_DB = 'heibai-phone';

const PH_VER = 3;

function phOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(PH_DB, PH_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('songs')) db.createObjectStore('songs');
      if (!db.objectStoreNames.contains('lyrics')) db.createObjectStore('lyrics');
      // 网盘歌曲缓存：key = 网盘里的路径，value = {blob, name, size, title, artist, at}
      if (!db.objectStoreNames.contains('cache')) db.createObjectStore('cache');
      // 背景音取样（海浪 10 秒等）
      if (!db.objectStoreNames.contains('amb')) db.createObjectStore('amb');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function phTx(store, mode, fn) {
  const db = await phOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const os = tx.objectStore(store);
    let out;
    const req = fn(os);
    if (req) req.onsuccess = () => { out = req.result; };
    tx.oncomplete = () => resolve(out);
    tx.onerror = () => reject(tx.error);
  });
}

const phPut = (store, key, val) => phTx(store, 'readwrite', os => os.put(val, key));
const phGet = (store, key) => phTx(store, 'readonly', os => os.get(key));
const phDel = (store, key) => phTx(store, 'readwrite', os => os.delete(key));
const phKeys = (store) => phTx(store, 'readonly', os => os.getAllKeys());

const phLib = {
  list: restore('phoneLib', []) || [],      // [{fileName, artist, title, format, sizeMB}]
  urls: new Map(),
  saving: false,
};

async function phEnsureUrl(fileName) {
  if (phLib.urls.has(fileName)) return phLib.urls.get(fileName);
  const blob = await phGet('songs', fileName);
  if (!blob) return '';
  const url = URL.createObjectURL(blob);
  phLib.urls.set(fileName, url);
  return url;
}

/* ---------- 网盘歌曲本地缓存 ----------
   用户点了「喜欢」的网盘歌曲会下载进浏览器存储，之后播放优先走本地，
   省流量、免签名过期；上限 1000 首 / 4GB（且不超过剩余配额的一半）。 */
const CACHE_MAX_COUNT = 1000;
const CACHE_MAX_BYTES = 4 * 1024 * 1024 * 1024;

const ddCache = {
  stats: { count: 0, bytes: 0 },     // 内存里维护，避免每次遍历
  urls: new Map(),                   // davPath -> blob URL
  queue: [],
  running: false,
};

async function ddCacheLoadStats() {
  try {
    const keys = await phKeys('cache');
    let bytes = 0;
    for (const k of keys) {
      const v = await phGet('cache', k);
      if (v && v.size) bytes += v.size;
    }
    ddCache.stats = { count: keys.length, bytes };
  } catch (e) {
    ddCache.stats = { count: 0, bytes: 0 };
  }
  return ddCache.stats;
}

function ddCacheUrl(davPath, blob) {
  let u = ddCache.urls.get(davPath);
  if (!u) {
    u = URL.createObjectURL(blob);
    ddCache.urls.set(davPath, u);
  }
  return u;
}

async function ddCacheGetUrl(davPath) {
  if (ddCache.urls.has(davPath)) return ddCache.urls.get(davPath);
  const v = await phGet('cache', davPath);
  if (!v || !v.blob) return '';
  return ddCacheUrl(davPath, v.blob);
}

async function ddCacheDelete(davPath) {
  const v = await phGet('cache', davPath).catch(() => null);
  if (v && v.size) ddCache.stats.bytes = Math.max(0, ddCache.stats.bytes - v.size);
  if (v) ddCache.stats.count = Math.max(0, ddCache.stats.count - 1);
  const u = ddCache.urls.get(davPath);
  if (u) { URL.revokeObjectURL(u); ddCache.urls.delete(davPath); }
  try { await phDel('cache', davPath); } catch (e) {}
}

async function ddCacheClearAll() {
  const keys = await phKeys('cache').catch(() => []);
  for (const k of keys) { try { await phDel('cache', k); } catch (e) {} }
  ddCache.urls.forEach(u => URL.revokeObjectURL(u));
  ddCache.urls.clear();
  ddCache.stats = { count: 0, bytes: 0 };
  save('ddCacheStats', ddCache.stats);
}

function ddCacheCanAdd(size) {
  if (ddCache.stats.count >= CACHE_MAX_COUNT) return '已达 1000 首上限';
  if (ddCache.stats.bytes + size > CACHE_MAX_BYTES) return '已达 4GB 上限';
  return '';
}

/* 下载一首网盘歌曲到本地（串行，避免同时占内存/带宽） */
async function ddCacheDownload(track) {
  if (!track || !track.davPath) return;
  if (await phGet('cache', track.davPath).catch(() => null)) return;      // 已有
  const res = await ddApi('/api/fs/get', { path: track.davPath, password: '' }, true);
  const data = res.data || {};
  const url = ddPickUrl(dd.base, track.davPath, data);
  if (!url) throw new Error('没拿到下载地址');
  const size = data.size || 0;
  const block = ddCacheCanAdd(size);
  if (block) throw new Error(block);

  const r = await ddFetch(url, { method: 'GET' }, 120000);
  if (!r.ok) throw new Error('下载失败 HTTP ' + r.status);

  // 分块读，避免一次性把整个文件读进内存
  const parts = [];
  let got = 0;
  if (r.body && r.body.getReader) {
    const reader = r.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      got += value.length;
      if (size) phToast(`缓存 ${track.title || ''} ${Math.min(99, Math.round(got / size * 100))}%`, got / size);
      if (got > CACHE_MAX_BYTES) throw new Error('文件太大');
    }
  } else {
    parts.push(new Uint8Array(await r.arrayBuffer()));
    got = parts[0].length;
  }

  const blob = new Blob(parts, { type: 'audio/mpeg' });
  parts.length = 0;

  await phPut('cache', track.davPath, {
    blob, size: got, name: track.fileName || '', title: track.title, artist: track.artist, at: Date.now(),
  });
  ddCache.stats.count++;
  ddCache.stats.bytes += got;
  save('ddCacheStats', ddCache.stats);
  ddCacheUrl(track.davPath, blob);
  return got;
}

function ddCacheQueue(track) {
  if (!track || !track.davPath) return;
  if (ddCache.queue.some(t => t.davPath === track.davPath)) return;
  ddCache.queue.push(track);
  ddCacheRun();
}

async function ddCacheRun() {
  if (ddCache.running) return;
  ddCache.running = true;
  while (ddCache.queue.length) {
    const t = ddCache.queue.shift();
    let got = 0;
    try {
      got = await ddCacheDownload(t);
      if (got && !ddCache.bulk) phToast(`已缓存到本地：${t.title || t.fileName || ''}`, 1, 1600);
    } catch (e) {
      if (!ddCache.bulk) phToast('缓存失败：' + (e.message || e), undefined, 2200);
    }
    if (ddCache.bulk) {
      ddCache.bulk.done++;
      phToast('下载到本地 ' + ddCache.bulk.done + ' / ' + ddCache.bulk.total,
        ddCache.bulk.done / Math.max(1, ddCache.bulk.total), 1400);
    }
    await new Promise(r => setTimeout(r, 120));    // 让出主线程，别影响播放
  }
  ddCache.running = false;
  if (ddCache.bulk) {
    const b = ddCache.bulk;
    ddCache.bulk = null;
    phToast('已下载到本地：' + b.done + ' 首', 1, 2600);
  }
  renderCacheStat();
}

function renderCacheStat() {
  const box = document.getElementById('ddCacheStat');
  if (!box) return;
  const { count, bytes } = ddCache.stats;
  const mb = bytes / 1048576;
  box.textContent = `${count} 首 · ${mb < 1 ? '<1' : Math.round(mb)} MB`;
}

function phTrack(meta) {
  return {
    artist: meta.artist, title: meta.title, tag: '',
    format: meta.format, sizeMB: meta.sizeMB,
    cat: '手机', source: '手机存储',
    path: 'ph:' + meta.fileName,
    fileName: meta.fileName,
    phone: true, local: true,
  };
}

/* 把选中的文件写进手机存储；.lrc 一起收。

   大文件夹（几百首、几个 GB）要注意两件事：
   1) 每写几首就让出主线程（await 一次宏任务），否则 UI 会像死机；
   2) 先算配额，装不下的部分直接不写，避免写到一半失败。
   blob URL 一律懒加载（播放时才建），不在导入时批量占内存。 */
let phBusy = false;

async function phImport(files) {
  const audio = [];
  const lyrics = new Map();
  for (const f of files) {
    if (/\.lrc$/i.test(f.name)) {
      try { lyrics.set(f.name.replace(/\.lrc$/i, ''), await f.text()); } catch (e) {}
    } else if (/\.(mp3|wav|flac|m4a|ape|ogg|aac)$/i.test(f.name) || /^audio\//.test(f.type)) {
      audio.push(f);
    }
  }
  if (!audio.length) { phToast('选中的文件里没有音频'); return 0; }

  const have = new Set(phLib.list.map(m => m.fileName));
  const queue = audio.filter(f => !have.has(f.name));
  if (!queue.length) return 0;

  // 配额预检：留 10% 余量
  let free = Infinity;
  try {
    const est = await navigator.storage.estimate();
    free = Math.max(0, (est.quota || 0) - (est.usage || 0));
  } catch (e) {}
  const limit = Math.min(isFinite(free) ? free * 0.5 : 1.5e9, 1.5e9);

  phBusy = true;
  phToast(`准备存 ${queue.length} 首…`, 0);
  let added = 0;
  let used = 0;
  let stopped = '';

  for (let i = 0; i < queue.length; i++) {
    const f = queue[i];
    if (used + f.size > limit) { stopped = 'space'; break; }

    try {
      await phPut('songs', f.name, f);
    } catch (e) {
      stopped = 'space';
      break;
    }
    used += f.size;

    const stem = f.name.replace(/\.[^.]+$/, '');
    const [artist, title] = splitArtistTitle(stem);
    phLib.list.push({
      fileName: f.name, artist, title,
      format: (f.name.split('.').pop() || '').toUpperCase(),
      sizeMB: Math.round(f.size / 1e5) / 10,
    });
    have.add(f.name);
    added++;

    const lrc = lyrics.get(stem);
    if (lrc) { try { await phPut('lyrics', stem, lrc); } catch (e) {} }

    phToast(`正在存进手机 ${i + 1}/${queue.length}`, (i + 1) / queue.length);

    // 让出主线程：每首一次短让步，每 10 首再多给一帧
    await new Promise(r => setTimeout(r, 0));
    if (i % 10 === 9) await new Promise(r => requestAnimationFrame(() => r()));
  }

  save('phoneLib', phLib.list);
  phBusy = false;
  try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch (e) {}

  if (stopped === 'space') {
    phToast(`手机空间不够，已存 ${added} 首（可先删些不常听的）`, 1, 4000);
  } else {
    phToast(`已存 ${added} 首`, 1, 1600);
  }
  return added;
}

/* 存歌进度小提示 */
let phToastTimer = null;
function phToast(text, progress, hold) {
  let box = document.getElementById('phToast');
  if (!box) {
    box = document.createElement('div');
    box.id = 'phToast';
    box.className = 'ph-toast';
    box.innerHTML = '<div class="ph-toast-text"></div><div class="ph-toast-bar"><i></i></div>';
    document.body.appendChild(box);
  }
  box.querySelector('.ph-toast-text').textContent = text;
  const bar = box.querySelector('.ph-toast-bar');
  const fill = box.querySelector('.ph-toast-bar i');
  if (typeof progress === 'number') {
    bar.hidden = false;
    fill.style.width = Math.round(Math.max(0, Math.min(1, progress)) * 100) + '%';
  } else {
    bar.hidden = true;
  }
  box.hidden = false;
  clearTimeout(phToastTimer);
  if (progress === 1 || progress === undefined) {
    phToastTimer = setTimeout(() => { box.hidden = true; }, hold || 1500);
  }
}

function audioUrl(track) {
  if (track.phone) return phLib.urls.get(track.fileName) || '';   // 存在手机里的歌
  if (track.remote || /^dd:/.test(track.path || '')) {
    return track.playUrl || '';                                 // 网盘：每次播放前重新签的直链
  }
  if (track.local) return track.path;                       // 临时 blob（未入库）
  if (track.abs) return '/audio?abs=' + encodeURIComponent(track.path);
  if (/^\/api\//.test(track.path)) return track.path;       // 网盘代理：/api/dav/audio?...
  if (/^(https?|blob):/i.test(track.path)) return track.path;
  return '/audio?p=' + encodeURIComponent(track.path);
}

/* ---------- 手机端诊断（把错误留在本地，方便一眼看出问题） ----------
   只记录：JS 异常、未处理的 Promise、失败的请求（>=400 或网络错误）。
   不记录任何账号密码。 */
const diag = { errors: [], fetches: [] };

function diagPush(list, item) {
  list.push(item);
  if (list.length > 60) list.shift();
}

window.addEventListener('error', (e) => {
  diagPush(diag.errors, {
    at: new Date().toLocaleTimeString(), kind: 'error',
    msg: (e.message || '') + ' @' + (e.filename || '').split('/').pop() + ':' + e.lineno,
  });
});
window.addEventListener('unhandledrejection', (e) => {
  const r = e.reason;
  diagPush(diag.errors, {
    at: new Date().toLocaleTimeString(), kind: 'promise',
    msg: (r && (r.message || r)) || 'unknown',
  });
});

/* 包一层 fetch：失败或 4xx/5xx 时记一条（不改行为） */
const rawFetch = window.fetch.bind(window);
window.fetch = function (input, init) {
  const url = typeof input === 'string' ? input : (input && input.url) || '';
  const t0 = performance.now();
  return rawFetch(input, init).then(res => {
    if (!res.ok) {
      diagPush(diag.fetches, {
        at: new Date().toLocaleTimeString(), status: res.status,
        ms: Math.round(performance.now() - t0), url: url.replace(/\?.*sign=[^&]*/, '?sign=***').slice(-90),
      });
    }
    return res;
  }).catch(err => {
    diagPush(diag.fetches, {
      at: new Date().toLocaleTimeString(), status: 'NET',
      ms: Math.round(performance.now() - t0), url: url.slice(-90),
      msg: (err && err.message) || String(err),
    });
    throw err;
  });
};

/* 音频元素自己的失败（跨域、证书、格式）不会经过 fetch，必须单独记 */
const MEDIA_ERR = {
  1: '加载被中止', 2: '网络错误', 3: '解码失败', 4: '地址不支持或跨域被拒',
};
el.audio.addEventListener('error', () => {
  const e = el.audio.error || {};
  // 直接给用户一句能照做的提示：阿里云/百度直链常常被跨域拒
  const src = el.audio.src || '';
  try {
    const host = new URL(src).host;
    const alistHost = new URL(dd.base || 'http://x').host;
    if (e.code === 4 && host && host !== alistHost) {
      el.meta.textContent = '直链被拒：在 Alist 里给该存储打开「Web 代理」再试';
    }
  } catch (err) {}
  diagPush(diag.errors, {
    at: new Date().toLocaleTimeString(), kind: 'audio',
    msg: 'code=' + (e.code || '?') + ' ' + (MEDIA_ERR[e.code] || e.message || '') +
         ' src=' + (el.audio.src || '').replace(/sign=[^&]*/, 'sign=***').slice(0, 60),
  });
});
el.audio.addEventListener('play', () => {
  const p = el.audio.play();
  if (p && p.catch) p.catch(err => diagPush(diag.errors, {
    at: new Date().toLocaleTimeString(), kind: 'play', msg: (err && err.message) || 'play 被拒',
  }));
});

function diagText() {
  const build = document.querySelector('meta[name=hb-build]')?.content || 'multi-file';
  const head = [
    '黑白音乐诊断 ' + new Date().toLocaleString(),
    '页面: ' + location.href.slice(0, 90),
    '构建: ' + build + ' | 版本: ' + (RUN_VER || '(单文件)') + ' | UA: ' + navigator.userAgent.slice(0, 80),
    '网盘: ' + (dd.base || '(未连接)') + (dd.token ? ' (已登录)' : ''),
    '曲目: ' + state.tracks.length + ' | 手机存储: ' + phLib.list.length + ' | 缓存: ' + ddCache.stats.count,
    '网络: ' + (navigator.onLine ? '在线' : '离线'),
    '',
  ];
  const errs = diag.errors.length
    ? diag.errors.map(e => '[错误] ' + e.at + ' ' + e.kind + ' ' + e.msg)
    : ['[错误] 无'];
  const fes = diag.fetches.length
    ? diag.fetches.map(f => '[' + f.status + '] ' + f.at + ' ' + f.ms + 'ms ' + f.url + (f.msg ? ' — ' + f.msg : ''))
    : ['[请求] 全部正常'];
  return head.concat(errs, [''], fes).join('\n');
}

/* ---------- 版本自检与更新 ----------
   安卓上常见“刷新了还是旧版”：Service Worker 缓存外壳 + Pages CDN 缓存 + 主屏 PWA
   长时间不重新导航，三层叠在一起。这里每次启动主动探一次线上版本号，发现更新就亮一个
   按钮；点它只清掉播放器的外壳缓存（**保留 hb-vosk 语音模型缓存**，不然又要下 42MB）。 */
const RUN_VER = (() => {
  const src = [...document.scripts].map(x => x.src).find(u => /assets\/app\.js\?v=\d{14}/.test(u));
  const m = src && src.match(/v=(\d{14})/);
  return m ? m[1] : '';
})();

async function checkUpdate() {
  if (!RUN_VER || !navigator.onLine) return;
  try {
    const html = await fetch('./index.html?probe=' + Date.now(), { cache: 'no-store' }).then(r => r.text());
    const m = html.match(/assets\/app\.js\?v=(\d{14})/);
    if (!m || Number(m[1]) <= Number(RUN_VER)) return;
    const b = document.getElementById('btnUpdate');
    if (b) b.hidden = false;
  } catch (e) {}
}

async function applyUpdate() {
  const b = document.getElementById('btnUpdate');
  if (b) { b.textContent = '正在更新…'; b.disabled = true; }
  try {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k.startsWith('heibai-')).map(k => caches.delete(k)));
  } catch (e) {}
  const u = new URL(location.href);
  u.searchParams.set('upd', String(Date.now()));
  location.replace(u.toString());
}

(() => {
  const b = document.getElementById('btnUpdate');
  if (b) b.addEventListener('click', applyUpdate);
  setTimeout(checkUpdate, 4000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkUpdate();
  });
})();

/* 刷新到最新版：只加一个时间戳重载。
   之前那版会先注销 Service Worker 再清缓存，安卓 Chrome 上容易判成“页面异常退出”，
   而且清缓存过程本身很卡；改成轻量刷新就够了（页面本身是 network-first，
   资源地址每次发布都带新的 ?v=）。 */
function hardUpdate() {
  try {
    const u = new URL(location.href);
    u.searchParams.set('fresh', String(Date.now()));
    location.replace(u.toString());
  } catch (e) {
    location.reload();
  }
}

function save(key, value) {
  try { localStorage.setItem('heibai.' + key, JSON.stringify(value)); } catch (e) {}
}

function restore(key, fallback) {
  try {
    const raw = localStorage.getItem('heibai.' + key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch (e) { return fallback; }
}

/* ---------- 载入曲库 ---------- */
async function loadTracks() {
  if (new URLSearchParams(location.search).get('demo') === 'empty') {
    document.body.classList.add('static-mode');
    el.meta.textContent = '手机模式';
    showWelcome();
    return;
  }

  let data = null;
  let apiOk = false;
  try {
    const res = await fetch('/api/tracks', { cache: 'no-store' });
    if (res.ok) { data = await res.json(); apiOk = true; }
  } catch (e) { /* 静态部署：忽略 */ }

  // 纯静态部署（手机独立使用）：隐藏依赖服务端的入口
  document.body.classList.toggle('static-mode', !apiOk);

  if (!data) {
    try {
      const res = await fetch('tracks.json', { cache: 'no-store' });
      if (res.ok) data = await res.json();
    } catch (e) { /* 忽略 */ }
  }

  if (!data || !Array.isArray(data.tracks) || data.tracks.length === 0) {
    el.meta.textContent = '手机模式';
    showWelcome();
    return;
  }

  state.allTracks = data.tracks.slice();
  state.libDir = data.musicDir || '';
  document.body.classList.remove('no-tracks');
  syncView();
}

/* 没有曲目时的首屏：品牌 + 两个入口（导入文件夹 / 网盘） */
function showWelcome() {
  el.empty.hidden = false;
  document.body.classList.add('no-tracks');
  setTimeout(syncPlayerHeight, 0);
  el.empty.replaceChildren();

  const mark = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  mark.setAttribute('class', 'empty-mark');
  mark.setAttribute('viewBox', '0 0 32 32');
  mark.innerHTML = '<circle cx="16" cy="16" r="12.6" fill="none" stroke="currentColor" stroke-width="1.6"/>'
    + '<path d="M16 3.4a12.6 12.6 0 0 0 0 25.2z" fill="currentColor"/>';

  const title = document.createElement('div');
  title.className = 'empty-title';
  title.textContent = '黑白音乐';

  const sub = document.createElement('div');
  sub.className = 'empty-sub';
  sub.textContent = '还没有歌。选一个音乐文件夹，歌会存进这台手机，下次打开还在。';

  const actions = document.createElement('div');
  actions.className = 'empty-actions';

  const pick = document.createElement('button');
  pick.className = 'empty-btn primary';
  pick.textContent = '导入音乐文件夹';
  pick.addEventListener('click', () => {
    const fp = document.getElementById('folderPicker');
    if (fp) fp.click(); else if (el.filePicker) el.filePicker.click();
  });

  const netdisk = document.createElement('button');
  netdisk.className = 'empty-btn';
  netdisk.textContent = '连接网盘';
  netdisk.addEventListener('click', () => {
    settingsOpen(true);
    const row = document.getElementById('setRowDav');
    if (row) { row.hidden = false; row.click(); }
  });

  const tip = document.createElement('div');
  tip.className = 'empty-tip';
  tip.textContent = '音效 · 歌词 · 语音点歌 · 3D 音效';

  actions.append(pick, netdisk);
  el.empty.append(mark, title, sub, actions, tip);
}

/* ---------- 虚拟列表 ---------- */
function makeRow(i) {
  const t = state.tracks[i];
  const row = document.createElement('div');
  row.className = 'row';
  row.dataset.i = i;
  row.style.position = 'absolute';
  row.style.left = '0';
  row.style.right = '0';
  row.style.top = (i * ROW_H) + 'px';

  const idx = document.createElement('span');
  idx.className = 'idx';
  idx.textContent = String(i + 1).padStart(2, '0');

  const title = document.createElement('span');
  title.className = 'title';
  if (t.cat && t.cat !== '网盘' && t.cat !== '手机') {
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = t.cat;
    title.appendChild(badge);
  }
  const name = document.createElement('span');
  name.className = 't';
  name.textContent = t.title || '(未知曲目)';
  title.appendChild(name);
  const artist = document.createElement('span');
  artist.className = 'a';
  artist.textContent = t.artist;
  title.appendChild(artist);

  if (t.missing) {
    const miss = document.createElement('span');
    miss.className = 'badge miss';
    miss.textContent = '缺';
    title.appendChild(miss);
    row.classList.add('missing');
  }

  // 右侧的「喜欢 / 移出」按钮（不放标题里，靠右更好点）
  let heart = null;
  if (!t.local) {
    const inPl = view.type === 'pl';
    heart = document.createElement('span');
    heart.className = 'like-mini' + (inPl ? '' : (isLiked(t) ? ' on' : ''));
    heart.title = inPl ? '从这个歌单移除' : '喜欢 / 取消';
    if (inPl) {
      heart.textContent = '✕';
    } else {
      heart.innerHTML = '<svg viewBox="0 0 24 24"><path d="M12 20.4S4.3 15.6 3 11.3A4.8 4.8 0 0 1 12 7.5a4.8 4.8 0 0 1 9 3.8c-1.3 4.3-9 9.1-9 9.1z"/></svg>';
    }
    heart.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (inPl) removeFromPlaylist(view.id, t.path);
      else toggleLike(t);
    });
  }

  row.append(idx, title);
  if (heart) row.appendChild(heart);
  return row;
}

/* 3000 首以内直接全部渲染，用浏览器原生滚动：
   虚拟滚动虽然省内存，但对“滚动事件不派发 / 手指滑不动”这类内核问题很敏感，
   在这个量级上全量渲染的代价（2483 个 div）完全可接受，也更稳。 */
const FULL_RENDER_LIMIT = 3000;

function renderWindow(force) {
  const total = state.tracks.length;

  if (total <= FULL_RENDER_LIMIT) {
    if (!force && state.renderedAll === total) { markActive(); return; }
    state.renderedAll = total;
    state.renderedFrom = 0;
    state.renderedTo = total;
    const frag = document.createDocumentFragment();
    for (let i = 0; i < total; i++) frag.appendChild(makeRow(i));
    el.rows.replaceChildren(frag);
    markActive();
    return;
  }

  state.renderedAll = -1;
  const top = el.viewport.scrollTop;
  const height = el.viewport.clientHeight;
  const start = Math.max(0, Math.floor(top / ROW_H) - 6);
  const end = Math.min(total, Math.ceil((top + height) / ROW_H) + 6);

  if (!force && start === state.renderedFrom && end === state.renderedTo) {
    markActive();
    return;
  }
  state.renderedFrom = start;
  state.renderedTo = end;

  const frag = document.createDocumentFragment();
  for (let i = start; i < end; i++) frag.appendChild(makeRow(i));
  el.rows.replaceChildren(frag);
  markActive();
}

/* 只更新“上一个活动行”和“当前活动行”。
   之前是遍历全部行节点，全量渲染 2000+ 首时每帧要摸 2000 个节点，
   滚动就会明显卡顿（甚至像滑不动）。 */
function markActive() {
  const idx = state.index;
  const prev = state.activeRowEl;

  if (prev && Number(prev.dataset.i) === idx) {
    prev.classList.add('active');
    prev.classList.toggle('playing', !el.audio.paused);
    return;
  }
  if (prev) prev.classList.remove('active', 'playing');

  const next = idx >= 0
    ? el.rows.querySelector('.row[data-i="' + idx + '"]')
    : null;
  if (next) {
    next.classList.add('active');
    next.classList.toggle('playing', !el.audio.paused);
  }
  state.activeRowEl = next;
}

function scrollToIndex(i) {
  const top = i * ROW_H;
  const viewTop = el.viewport.scrollTop;
  const viewBottom = viewTop + el.viewport.clientHeight;
  if (top < viewTop || top + ROW_H > viewBottom) {
    el.viewport.scrollTop = Math.max(0, top - el.viewport.clientHeight / 2 + ROW_H / 2);
  }
}

/* ---------- 播放 ---------- */
/* Alist 的 raw_url 带签名，过期后要重新要一次 */
async function ddRefreshUrl(track) {
  // 缓存命中：直接播本地，不联网、不怕签名过期
  if (track.davPath) {
    const local = await ddCacheGetUrl(track.davPath);
    if (local) { track.playUrl = local; return local; }
  }
  if (!dd.base) dd.base = restore('ddBase', '');
  if (!dd.pass) dd.pass = restore('ddPass', '');
  if (!dd.user) dd.user = restore('ddUser', 'admin');
  if (!dd.token) {
    const user = dd.user || restore('ddUser', 'admin');
    const pass = dd.pass || restore('ddPass', '');
    if (!dd.base || !pass) throw new Error('网盘未连接');
    const r = await ddApi('/api/auth/login', { username: user, password: pass }, false);
    dd.token = (r.data || {}).token || '';
    dd.user = user;
    dd.pass = pass;
  }
  const res = await ddApi('/api/fs/get', { path: track.davPath, password: '' }, true);
  const data = res.data || {};
  const url = ddPickUrl(dd.base, track.davPath, data);
  if (!url) throw new Error('网盘没有给出播放地址');
  track.playUrl = url;
  track.rawUrl = data.raw_url || data.raw_url_template || '';
  track.ddSign = data.sign || '';
  ddPushAuthToSw();          // 关键：页面刷新后 SW 里没有凭据，远程音频会 401
  return url;
}

/* ---------- 缺失曲目 & 自动跳过 ----------
   歌单里可以保留“找不到文件”的占位条目（missing: true），
   播放时自动跳到下一首，不会卡在打不开的那首上。 */
const skipGuard = { count: 0, since: 0 };

function skipToast(text) {
  phToast(text, undefined, 1800);
}

function reportSkip(text) {
  const now = Date.now();
  if (now - skipGuard.since > 6000) { skipGuard.count = 0; skipGuard.since = now; }
  skipGuard.count++;
  if (skipGuard.count > 5) {
    skipToast('连续 ' + skipGuard.count + ' 首都打不开：请到设置 → 网盘 点一次「连接」');
    vskStatus && vskStatus('');
    return false;
  }
  skipToast(text);
  return true;
}

/* 从 i 开始往后找第一首“能播”的；找不到就返回 -1 */
function nextPlayable(from) {
  const n = state.tracks.length;
  for (let step = 1; step <= n; step++) {
    const j = (from + step) % n;
    const t = state.tracks[j];
    if (t && !t.missing) return j;
  }
  return -1;
}

function skipToNext(from, reason) {
  const j = nextPlayable(from);
  if (j < 0) { el.nowArtist.textContent = '这个列表里没有可播放的歌'; return; }
  const t = state.tracks[from];
  const label = t ? (t.title || t.artist || '') : '';
  if (reportSkip((reason ? reason + '：' : '跳过：') + label)) playIndex(j);
}

async function playIndex(i, { autoplay = true } = {}) {
  if (i < 0 || i >= state.tracks.length) return;
  state.index = i;
  const t = state.tracks[i];
  if (!t) return;
  if (t.missing) { skipToNext(i, '这首没有文件'); return; }
  if (t.phone) await phEnsureUrl(t.fileName);
  bumpPlay(t);
  if (!t.davPath && /^dd:/.test(t.path || '')) t.davPath = t.path.slice(3);
  // 每次换曲重置重试标记（同一首再点还能再试一次）
  t.retried = false;

  /* APE 浏览器解不了，静态部署没有转码服务：直接跳过并说明，别让它算作“加载失败” */
  if ((t.format || '').toUpperCase() === 'APE') {
    skipToNext(i, 'APE 需要转码，网页版不支持');
    return;
  }

  /* 同一个文件连续失败两次才认定坏（临时断网/403 不背锅）；
     而且只跳过“这一首”，不影响整个列表。 */
  if (t.badCount >= 2) { skipToNext(i, '这个文件之前没加载成功'); return; }

  if (t.davPath) {
    try {
      await ddRefreshUrl(t);
      if (!t.playUrl) throw new Error('没拿到播放地址');

      if (!/^blob:/.test(t.playUrl)) {
        if (location.protocol === 'https:' && /^http:\/\//i.test(t.playUrl) && ddSwReady()) {
          // HTTPS 页面 + HTTP 网盘：交给 SW 同源代理，边下边播
          ddPushAuthToSw();
          t.playUrl = ddStreamUrl(t);
        } else if (location.protocol === 'https:' && /^http:\/\//i.test(t.playUrl)) {
          await ddBlobPlayable(t);    // 没有 SW 才退化成整首缓冲
        }
      }
    } catch (e) {
      const msg = ddErrText(e);
      el.meta.textContent = '这首打不开：' + msg;
      el.nowArtist.textContent = '网盘 · ' + msg;
      t.badCount = (t.badCount || 0) + 1;
      skipToNext(i, '打不开（' + msg + '）');
      return;
    }
  }
  el.audio.src = audioUrl(t);
  el.nowTitle.textContent = t.title || '(未知曲目)';
  el.nowArtist.textContent = [t.artist, t.tag].filter(Boolean).join(' · ') || '—';
  el.curTime.textContent = '0:00';
  el.durTime.textContent = '0:00';
  el.barFill.style.width = '0%';
  scrollToIndex(i);
  markActive();
  save('index', i);
  t.badCount = 0;                  // 这次成功起播，清掉失败计数
  if (autoplay) {
    ensureAudioGraph();
    el.audio.play().catch(() => {});
  }
  updateMediaSession(t);
  loadLyricsFor(t);
}

function nextIndex(step) {
  const n = state.tracks.length;
  if (n === 0) return -1;
  if (state.mode === 'shuffle') {
    if (n === 1) return 0;
    let i = state.index;
    while (i === state.index) i = Math.floor(Math.random() * n);
    return i;
  }
  return (state.index + step + n) % n;
}

/* ---------- 追加队列：点歌台 / 歌手清单都往这里加 ---------- */
function queueAddOne(t) {
  if (!t || !t.path) return false;
  if (state.queueTracks.some(x => x.path === t.path)) return false;
  state.queueTracks.push(t);
  renderKtvFoot();
  return true;
}

function queueAddMany(list) {
  let n = 0;
  (list || []).forEach(t => { if (queueAddOne(t)) n++; });
  renderKtvFoot();
  return n;
}

/* 放队列里的下一首；不在当前列表里就插到正在播的后面，保证看得见 */
function queueNextTrack() {
  if (!state.queueTracks.length) return false;
  const t = state.queueTracks.shift();
  renderKtvFoot();
  let i = state.tracks.findIndex(x => x && x.path === t.path);
  if (i < 0) {
    const at = state.index >= 0 ? state.index + 1 : 0;
    state.tracks.splice(at, 0, t);
    el.spacer.style.height = (state.tracks.length * ROW_H) + 'px';
    el.empty.hidden = state.tracks.length > 0;
    renderWindow(true);
    i = at;
  }
  playIndex(i);
  return true;
}

function nextOrQueue(step) {
  if (step > 0 && state.queueTracks.length) { queueNextTrack(); return; }
  playIndex(nextIndex(step));
}

function onEnded() {
  if (state.mode === 'single') {
    el.audio.currentTime = 0;
    el.audio.play().catch(() => {});
    return;
  }
  if (state.queueTracks.length) { queueNextTrack(); return; }
  const i = nextIndex(1);
  if (i >= 0) playIndex(i);
}

function togglePlay() {
  if (state.index < 0) {
    if (state.tracks.length) playIndex(0);
    return;
  }
  ensureAudioGraph();
  if (el.audio.paused) el.audio.play().catch(() => {});
  else el.audio.pause();
}

/* ---------- 进度 / 音量 ---------- */
function seekFromEvent(ev) {
  const rect = el.bar.getBoundingClientRect();
  const ratio = Math.min(1, Math.max(0, (ev.clientX - rect.left) / rect.width));
  if (isFinite(el.audio.duration)) {
    el.audio.currentTime = ratio * el.audio.duration;
    el.barFill.style.width = (ratio * 100) + '%';
  }
}

/* 播放条高度随屏幕/换行变化，实测后写回 --player-h（列表高度、弹层位置都靠它） */
let playerH = 0;
function syncPlayerHeight() {
  const p = document.querySelector('.player');
  if (!p) return;
  const h = Math.round(p.getBoundingClientRect().height);
  if (!h || h === playerH) return;
  playerH = h;
  document.documentElement.style.setProperty('--player-h', h + 'px');
}

window.addEventListener('resize', syncPlayerHeight);
window.addEventListener('orientationchange', () => setTimeout(syncPlayerHeight, 120));
document.addEventListener('DOMContentLoaded', syncPlayerHeight);

function setVolume(v) {
  state.volume = Math.min(1, Math.max(0, v));
  // 音量曲线：前半段变化慢一点，靠后的部分更接近满音量，听着更响
  el.audio.volume = Math.pow(state.volume, 0.65);
  if (typeof window.__syncVolUI === 'function' && document.getElementById('setVol') !== document.activeElement) {
    try { window.__syncVolUI(); } catch (e) {}
  }
  el.volFill.style.width = (state.volume * 100) + '%';
  save('volume', state.volume);
}

/* ---------- 媒体键 ---------- */
function updateMediaSession(t) {
  setTimeout(syncPlayerHeight, 0);
  if (!('mediaSession' in navigator)) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: t.title || '',
    artist: t.artist || '',
    album: t.source || '',
  });
  navigator.mediaSession.setActionHandler('play', () => el.audio.play());
  navigator.mediaSession.setActionHandler('pause', () => el.audio.pause());
  navigator.mediaSession.setActionHandler('previoustrack', () => playIndex(nextIndex(-1)));
  navigator.mediaSession.setActionHandler('nexttrack', () => nextOrQueue(1));
}

/* ---------- 事件绑定 ---------- */
el.viewport.addEventListener('scroll', () => renderWindow(false), { passive: true });

/* 兜底：有些环境（WebView / 抽风的内核）不派发 scroll 事件，
   表现为“列表能拉动但内容不变”。这里逐帧比一次 scrollTop，变了就重绘。
   renderWindow 内部有区间判等，代价极小。 */
let lastTop = -1;
(function watchScroll() {
  requestAnimationFrame(watchScroll);
  if (document.hidden) return;
  const top = el.viewport.scrollTop;
  if (top !== lastTop) {
    lastTop = top;
    renderWindow(false);
  }
})();
window.addEventListener('resize', () => renderWindow(true));

el.rows.addEventListener('click', ev => {
  const row = ev.target.closest('.row');
  if (row) playIndex(Number(row.dataset.i));
});

el.btnPlay.addEventListener('click', togglePlay);
el.btnPrev.addEventListener('click', () => playIndex(nextIndex(-1)));
el.btnNext.addEventListener('click', () => nextOrQueue(1));

/* 底部语音键：点一下开始听，常驻唤醒时等于「现在就说」 */
(() => {
  const vb = document.getElementById('btnVoiceBar');
  if (!vb) return;
  vb.addEventListener('click', () => voiceStart());
})();

/* 设置里的音量滑杆 */
(() => {
  const box = document.getElementById('setVol');
  const lab = document.getElementById('setVolVal');
  if (!box) return;
  const sync = () => {
    box.value = String(Math.round(state.volume * 100));
    if (lab) lab.textContent = Math.round(state.volume * 100) + '%';
  };
  box.addEventListener('input', () => {
    setVolume(Number(box.value) / 100);
    if (lab) lab.textContent = box.value + '%';
  });
  sync();
  window.__syncVolUI = sync;
})();

el.btnMode.addEventListener('click', () => {
  const order = ['order', 'single', 'shuffle'];
  state.mode = order[(order.indexOf(state.mode) + 1) % order.length];
  el.btnMode.textContent = MODES[state.mode];
  save('mode', state.mode);
});

/* 兜底：切预设的淡入淡出如果被打断（切后台/静音），master 可能停在 0，导致"在播但没声" */
function ensureAudible() {
  if (!fx.nodes || !fx.nodes.master || !fx.ctx) return;
  setTimeout(() => {
    if (!el.audio.paused && fx.nodes.master.gain.value < 0.5) {
      const t0 = fx.ctx.currentTime;
      const g = fx.nodes.master.gain;
      g.cancelScheduledValues(t0);
      g.setValueAtTime(Math.max(g.value, 0.0001), t0);
      g.linearRampToValueAtTime(1, t0 + 0.08);
    }
  }, 120);
}

el.audio.addEventListener('play', () => {
  document.body.classList.add('playing');     // 图标由 CSS 切换，永远只显示一个
  markActive();
  // 播放中暂停收音（避免把自己的音乐当成指令），暂停后再续上
  if (voiceCfg.wake && voiceState.rec) {
    try { voiceState.rec.stop(); } catch (e) {}
  }
  syncTickerStart();
  ensureAudible();
  // 浏览器/系统休眠后 AudioContext 可能被挂起，表现为进度条在走但没声音
  if (fx.ctx && fx.ctx.state !== 'running') {
    fx.ctx.resume().catch(() => {});
    if (fx.nodes && fx.nodes.master) {
      const g = fx.nodes.master.gain;
      const t0 = fx.ctx.currentTime;
      g.cancelScheduledValues(t0);
      g.setValueAtTime(g.value, t0);
      g.linearRampToValueAtTime(1, t0 + 0.05);
    }
  }
});
el.audio.addEventListener('pause', () => {
  document.body.classList.remove('playing');
  markActive();
  if (voiceCfg.wake && !voiceState.rec && !voiceState.listening) {
    setTimeout(() => {
      if (!voiceCfg.wake || !el.audio.paused) return;
      try { voiceState.rec = voiceBuildRec(true); voiceState.rec.start(); } catch (e) {}
    }, 300);
  }
  syncTickerStop();
});
el.audio.addEventListener('loadedmetadata', () => {
  el.durTime.textContent = fmtTime(el.audio.duration);
  const t = state.tracks[state.index];
  if (t) {
    el.nowArtist.textContent = [t.artist, t.tag].filter(Boolean).join(' · ') || '—';
  }
});
el.audio.addEventListener('timeupdate', () => {
  const d = el.audio.duration;
  if (isFinite(d) && d > 0) {
    el.barFill.style.width = (el.audio.currentTime / d * 100) + '%';
    el.curTime.textContent = fmtTime(el.audio.currentTime);
  }
  syncLyrics(playbackTime());
});
el.audio.addEventListener('ended', onEnded);
/* 播放失败兜底：有些 FLAC/文件元数据块不规范，Chrome 的 demuxer 打不开。
   带 fix=1 让服务端无损重封装后重试一次（不重新编码，很快）。 */
const fixTried = new Set();

el.audio.addEventListener('error', () => {
  const t = state.tracks[state.index] || {};
  const base = audioUrl(t);
  const plain = base.split('&fix=1')[0];

  // 自签 HTTPS 直连失败：自动改成 blob 再试一次（很多机型只在子资源上拒证书）
  if (/^https:\/\/(127\.0\.0\.1|localhost)/i.test(base) && !t.blobTried) {
    t.blobTried = true;
    el.nowArtist.textContent = '正在改用本地缓冲播放…';
    ddBlobPlayable(t).then(() => {
      el.audio.src = audioUrl(t);
      el.audio.play().catch(() => {});
    }).catch(() => {
      el.nowArtist.textContent = '音频被拒：改用 http://127.0.0.1:端口 试试';
    });
    return;
  }
  if (location.protocol === 'https:' && /^http:\/\/(127\.0\.0\.1|localhost)/i.test(base)) {
    el.nowArtist.textContent = '音频被拦：HTTPS 页面加载 HTTP 音源，用注入版或把网盘改 HTTPS';
    return;
  }

  if (!t.local && /\/audio\?/.test(base) && !base.includes('fix=1') && !fixTried.has(plain)) {
    fixTried.add(plain);
    el.nowArtist.textContent = '正在重试（修复文件头）…';
    el.audio.src = plain + (plain.includes('?') ? '&' : '?') + 'fix=1';
    el.audio.play().catch(() => {});
    return;
  }

  /* 远程曲目失败：换一条取法再试一次（清掉 SW 代理 + 重新签名 + 直接取字节），
     还失败才跳过。很多“文件播放失败”其实是凭据/代理没就绪。 */
  if (t && (t.davPath || /^dd:/.test(t.path || '')) && !t.retried) {
    t.retried = true;
    el.nowArtist.textContent = '正在换一种方式重试…';
    (async () => {
      try {
        delete t.playUrl;
        t.blobTried = false;
        await ddRefreshUrl(t);            // 重新签名 + 同步 SW 凭据
        if (!t.playUrl) throw new Error('没拿到地址');
        await ddBlobPlayable(t);          // 直接取字节，绕开 SW 代理
        el.audio.src = audioUrl(t);
        await el.audio.play();
        el.nowArtist.textContent = [t.artist, t.tag].filter(Boolean).join(' · ') || '—';
        return;
      } catch (e2) {
        t.badCount = (t.badCount || 0) + 1;
        skipToNext(state.index, '读不到这个文件（' + ddErrText(e2) + '）');
        return;
      }
    })();
    return;
  }

  const fmt = (t.format || '').toUpperCase();
  if (fmt === 'APE') {
    el.nowArtist.textContent = 'APE 播放失败：需要转码，确认 tools\\ffmpeg.exe 存在';
  } else if (t.local) {
    el.nowArtist.textContent = '播放失败：这个文件浏览器可能不支持';
  } else {
    el.nowArtist.textContent = '播放失败（文件可能已损坏或被移动）';
  }
});

let dragging = false;
el.bar.addEventListener('pointerdown', ev => { dragging = true; seekFromEvent(ev); });
window.addEventListener('pointermove', ev => { if (dragging) seekFromEvent(ev); });
window.addEventListener('pointerup', () => { dragging = false; });

el.volBar.addEventListener('click', ev => {
  const rect = el.volBar.getBoundingClientRect();
  setVolume((ev.clientX - rect.left) / rect.width);
});

document.addEventListener('keydown', ev => {
  if (ev.target.tagName === 'INPUT' || ev.target.tagName === 'TEXTAREA') return;
  if (ev.code === 'Space') { ev.preventDefault(); togglePlay(); }
  else if (ev.code === 'ArrowRight' && el.audio.duration) el.audio.currentTime = Math.min(el.audio.duration, el.audio.currentTime + 5);
  else if (ev.code === 'ArrowLeft' && el.audio.duration) el.audio.currentTime = Math.max(0, el.audio.currentTime - 5);
  else if (ev.code === 'ArrowUp') { ev.preventDefault(); setVolume(state.volume + 0.05); }
  else if (ev.code === 'ArrowDown') { ev.preventDefault(); setVolume(state.volume - 0.05); }
});

/* ---------- 启动 ---------- */
state.mode = restore('mode', 'order');
el.btnMode.textContent = MODES[state.mode] || MODES.order;
setVolume(restore('volume', 1));

/* ============================================================
   歌词
   ============================================================ */
const lyricState = { times: [], nodes: [], active: -1, path: '', loaded: false };
const lyricAutoTried = new Set();   // 本次会话里自动抓过但没结果的曲目，避免反复请求

/* 歌词偏移：不同来源的 lrc 时间轴常有 0.3~1 秒误差，允许每首单独微调 */
const lyricOffsets = restore('lyricOffsets', {}) || {};

/* 真实“听到”的时间：currentTime 是解码进度，声音要经过音频线程 + 设备缓冲
   才到耳朵，所以实际出声比 currentTime 晚 outputLatency 左右。歌词要按听到的走。 */
const aimClock = { t: 0, at: 0, rate: 1 };

function playbackTime() {
  /* audio.currentTime 是按块更新的（实测中位 40ms、最长 150ms），
     只读它歌词会“顿一下再跳”。用 performance.now 在两次更新之间补间，
     单次补间最多 0.3 秒，卡住/缓冲时不会越走越远。 */
  const raw = el.audio.currentTime || 0;
  let t = raw;

  if (!el.audio.paused && !el.audio.seeking) {
    if (raw !== aimClock.t) {
      aimClock.t = raw;
      aimClock.at = performance.now();
      aimClock.rate = el.audio.playbackRate || 1;
      t = raw;
    } else {
      const dt = (performance.now() - aimClock.at) / 1000;
      t = raw + Math.min(0.3, Math.max(0, dt) * aimClock.rate);
    }
  }

  if (fx.ctx && !el.audio.paused) {
    const lat = (fx.ctx.outputLatency || 0) + (fx.ctx.baseLatency || 0);
    if (isFinite(lat) && lat > 0 && lat < 1.5) t -= lat;
  }
  return Math.max(0, t);
}

/* 偏移模型：单点＝整首平移；两点＝头部/尾部分别对齐，中间线性插值。
   老数据是数字，当作单点，继续兼容。 */
/* 全局提前量：歌词比歌声早出现一点，读起来才跟得上（酷狗等播放器都这么做）。
   每首的校准是叠加在它之上的“差值”。 */
const lyricLead = { v: 0.2 };
lyricLead.v = Math.max(0, Math.min(1, Number(restore('lyricLead', 0)) || 0));

function lyricOffset(at) {
  const lead = lyricLead.v;
  const v = lyricOffsets[lyricState.path];
  if (!v) return lead;
  if (typeof v === 'number') return v + lead;
  const t = (at == null) ? playbackTime() : at;
  const A = v.a;
  const B = v.b;
  if (!A && !B) return lead;
  if (!B) return A[1] + lead;
  if (!A) return B[1] + lead;
  if (Math.abs(B[0] - A[0]) < 1) return A[1] + lead;
  if (t <= A[0]) return A[1] + lead;
  if (t >= B[0]) return B[1] + lead;
  return A[1] + lead + (B[1] - A[1]) * ((t - A[0]) / (B[0] - A[0]));
}

const clampOff = v => Math.max(-8, Math.min(8, Math.round(v * 20) / 20));

/* 把整首整体提前/延后：有两点时两点一起平移，保持曲线形状 */
function setLyricOffset(delta) {
  if (!lyricState.path) return;
  const v = lyricOffsets[lyricState.path];
  if (v && typeof v === 'object') {
    if (v.a) v.a[1] = clampOff(v.a[1] + delta);
    if (v.b) v.b[1] = clampOff(v.b[1] + delta);
    lyricOffsets[lyricState.path] = v;
  } else {
    const next = clampOff((typeof v === 'number' ? v : 0) + delta);
    if (next === 0) delete lyricOffsets[lyricState.path];
    else lyricOffsets[lyricState.path] = next;
  }
  save('lyricOffsets', lyricOffsets);
  renderLyricOffset();
  lyricState.active = -1;                       // 强制重算当前句
  syncLyrics();
}

/* 一键对齐：听到某句刚开口时点一下，按播放进度自动判头/尾。
   开头附近＝校头，后半段＝校尾，两点都有就得到一条时间轴校准线。 */
/* ---------- 打拍校准 ----------
   听到新的一句刚开始就点一下（点 3 下以上），每一下都是对“这一句该出现的时刻”
   的一次测量，取中位数即为这首歌的偏移；几次打拍的离散度就是可信度。
   前半首打的点校开头，后半首打的点校结尾，两端都打过就是一条斜线。 */
const calib = { buf: [], side: null, applied: null };

function calibResetBuf() {
  calib.buf = [];
  calib.side = null;
}

function median(xs) {
  const s = xs.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function calibHandleTap() {
  if (!lyricState.path) return;
  const times = lyricState.times;
  if (!times.length || times[0] == null) { toastLyric('这首歌没有时间轴歌词'); return; }

  const heard = playbackTime();
  let idx = -1;
  let best = Infinity;
  for (let i = 0; i < times.length; i++) {
    if (times[i] == null) continue;
    const d = Math.abs(times[i] - heard);
    if (d < best) { best = d; idx = i; }
  }
  if (idx < 0 || best > 1.5) { toastLyric('离最近一句太远，再点一次'); return; }

  const dur = isFinite(el.audio.duration) ? el.audio.duration : 0;
  const side = (!dur || heard < dur * 0.5) ? 'head' : 'tail';
  if (calib.side && calib.side !== side) calibResetBuf();
  calib.side = side;

  calib.buf.push(clampOff(times[idx] - heard));
  if (calib.buf.length < 3) {
    toastLyric(`打拍 ${calib.buf.length}/3`);
    const lb = document.getElementById('lyCalInfo');
    if (lb) lb.textContent = `已打 ${calib.buf.length} 拍，再点 ${3 - calib.buf.length} 下`;
    return;
  }

  const off = clampOff(median(calib.buf));
  const spread = Math.max(...calib.buf) - Math.min(...calib.buf);
  applyCalibration(side, heard, off);
  toastLyric(`${side === 'head' ? '开头' : '结尾'} ${off > 0 ? '+' : ''}${off.toFixed(2)}s · ${calib.buf.length} 拍 误差±${(spread / 2).toFixed(2)}`);
  calibResetBuf();
}

/* off 是“这句应该在听到的第几秒出现”：正数=显示更早，负数=显示更晚 */
function applyCalibration(side, heard, off) {
  const track = off - lyricLead.v;      // 存差值，全局提前量另算
  let v = lyricOffsets[lyricState.path];
  if (v == null) v = {};
  else if (typeof v === 'number') v = { a: [heard, v] };

  const at = Math.round(heard * 10) / 10;
  if (side === 'head') {
    v.a = [at, clampOff(track)];
    if (!v.b) v.b = [Math.round((isFinite(el.audio.duration) ? el.audio.duration : 0) * 10) / 10, 0];
  } else {
    v.b = [at, clampOff(track)];
    if (!v.a) v.a = [0, 0];
  }
  lyricOffsets[lyricState.path] = v;
  save('lyricOffsets', lyricOffsets);
  lyricState.active = -1;
  syncLyrics();
  renderLyricOffset();
  calib.applied = { side, off };
  renderCalibInfo();
}

/* 服务端自动测量：可信度够高才采纳，不够就老老实实说要打拍 */
async function calibAuto() {
  if (!lyricState.path) return;
  const path = lyricState.path;
  const info = document.getElementById('lyCalInfo');
  if (info) info.textContent = '正在分析音频…';
  try {
    const res = await fetch('/api/lyrics/align?p=' + encodeURIComponent(path)).then(r => r.json());
    if (lyricState.path !== path) return;
    if (!res.ok) {
      if (info) info.textContent = '自动测量没把握，用打拍更准';
      return;
    }
    const dur = isFinite(el.audio.duration) ? el.audio.duration : 0;
    const off = Number(res.off) || 0;
    applyCalibration('head', 0, off);
    if (off !== 0 || dur) {
      // 自动结果是整首一个值：头尾都写同一个
      const v = { a: [0, clampOff(off - lyricLead.v)], b: [Math.round(dur * 10) / 10, clampOff(off - lyricLead.v)] };
      lyricOffsets[lyricState.path] = v;
      save('lyricOffsets', lyricOffsets);
      lyricState.active = -1;
      syncLyrics();
      renderLyricOffset();
    }
    if (info) info.textContent = `自动测得 ${off > 0 ? '+' : ''}${off.toFixed(2)}s（可信度 ${res.conf}）`;
  } catch (e) {
    if (info) info.textContent = '自动测量失败，用打拍';
  }
}

function renderCalibInfo() {
  const box = document.getElementById('lyCalInfo');
  if (!box) return;
  const v = lyricOffsets[lyricState.path];
  if (!v) { box.textContent = '这首还没校准'; return; }
  const f = o => (o > 0 ? '+' : '') + o.toFixed(2);
  if (typeof v === 'number') box.textContent = '整首 ' + f(v + lyricLead.v) + 's';
  else if (v.a && v.b) box.textContent = '头 ' + f(v.a[1] + lyricLead.v) + 's · 尾 ' + f(v.b[1] + lyricLead.v) + 's';
  else if (v.a || v.b) box.textContent = (v.a ? '头 ' : '尾 ') + f((v.a || v.b)[1] + lyricLead.v) + 's';
}

/* 复位这首歌的校准 */
function resetLyricOffset() {
  if (!lyricState.path) return;
  if (!lyricOffsets[lyricState.path]) return;
  delete lyricOffsets[lyricState.path];
  save('lyricOffsets', lyricOffsets);
  lyricState.active = -1;
  syncLyrics();
  renderLyricOffset();
  toastLyric('校准已复位');
}

function toastLyric(text) {
  const box = document.getElementById('lyOffsetVal');
  if (!box) return;
  box.dataset.msg = text;
  renderLyricOffset();
  clearTimeout(toastLyric._t);
  toastLyric._t = setTimeout(() => {
    delete box.dataset.msg;
    renderLyricOffset();
  }, 1600);
}

function renderLyricOffset() {
  const box = document.getElementById('lyOffsetVal');
  if (!box) return;
  if (box.dataset.msg) {
    box.textContent = box.dataset.msg;
    return;
  }
  const v = lyricOffsets[lyricState.path];
  let text = '0.0s';
  if (typeof v === 'number') text = (v > 0 ? '+' : '') + v.toFixed(1) + 's';
  else if (v && (v.a || v.b)) {
    const f = o => (o > 0 ? '+' : '') + o.toFixed(1);
    if (v.a && v.b) text = '头' + f(v.a[1]) + ' 尾' + f(v.b[1]);
    else text = (v.a ? '头' : '尾') + f((v.a || v.b)[1]);
  }
  box.textContent = text;
}

const TAG_RE = /\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const META_RE = /^\[(ti|ar|al|by|offset|re|ve|length|kana):?/i;

function parseLrc(text) {
  const timed = [];
  let plain = [];
  let offsetMs = 0;
  const offMatch = text.match(/\[offset:\s*([+-]?\d+)\]/i);
  if (offMatch) offsetMs = parseInt(offMatch[1], 10) || 0;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (META_RE.test(line) && !line.match(TAG_RE)) continue;

    TAG_RE.lastIndex = 0;
    const stamps = [];
    let m;
    let lastEnd = 0;
    while ((m = TAG_RE.exec(line)) !== null) {
      const mm = parseInt(m[1], 10);
      const ss = parseInt(m[2], 10);
      const frac = m[3] ? parseInt(m[3].padEnd(3, '0'), 10) / 1000 : 0;
      stamps.push(mm * 60 + ss + frac + offsetMs / 1000);
      lastEnd = m.index + m[0].length;
    }
    const body = line.slice(lastEnd).trim();
    if (stamps.length) {
      if (body) stamps.forEach(t => timed.push({ t, text: body }));
    } else if (!META_RE.test(line)) {
      plain.push(line);
    }
  }

  if (timed.length) {
    timed.sort((a, b) => a.t - b.t);
    return { lines: timed, timed: true };
  }
  return { lines: plain.map(text => ({ t: null, text })), timed: false };
}

function renderLyrics(parsed) {
  lyricState.times = parsed.lines.map(l => l.t);
  lyricState.nodes = [];
  lyricState.active = -1;
  el.lyricsBody.replaceChildren();

  if (!parsed.lines.length) {
    showLyricsHint('这首歌没有歌词');
    return;
  }

  const frag = document.createDocumentFragment();
  parsed.lines.forEach((line, i) => {
    const div = document.createElement('div');
    div.className = 'ly' + (parsed.timed ? ' timed' : '');
    div.textContent = line.text;
    if (parsed.timed) {
      div.dataset.t = line.t;
      div.addEventListener('click', () => {
        if (isFinite(el.audio.duration)) el.audio.currentTime = Math.max(0, line.t - lyricOffset(line.t));
      });
    }
    frag.appendChild(div);
    lyricState.nodes.push(div);
  });
  el.lyricsBody.appendChild(frag);
  el.lyricsBody.scrollTop = 0;

  // 立刻把悬浮条挂上第一句，暂停时也能看到
  const first = lyricState.nodes[0];
  const second = lyricState.nodes[1];
  ktvSet(first ? first.textContent : '', second ? second.textContent : '');
  syncLyrics();
}

function showLyricsHint(html, withFetch) {
  lyricState.times = [];
  lyricState.nodes = [];
  lyricState.active = -1;
  el.lyricsBody.replaceChildren();
  ktvHide();
  const box = document.createElement('div');
  box.className = 'lyrics-hint';
  box.textContent = html;
  el.lyricsBody.appendChild(box);

  if (withFetch) {
    const btn = document.createElement('button');
    btn.textContent = '联网获取歌词';
    btn.addEventListener('click', () => fetchLyrics());
    box.appendChild(btn);
  }
}

const ddCacheLrc = new Map();

/* 从网盘同一目录取同名 .lrc */
/* 歌词文件编码很乱：有 UTF-8、有 GBK/GB18030，还有带 BOM 的。
   之前一律按 UTF-8 读，GBK 的就变乱码。这里按字节取回再猜编码。 */
function decodeLrcBytes(buf) {
  const bytes = new Uint8Array(buf);
  // 去掉 UTF-8 BOM 和 UTF-16 BOM
  if (bytes.length > 2 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  if (bytes.length > 1 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (bytes.length > 1 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }
  // 先严格按 UTF-8 解；失败说明不是 UTF-8（多半是 GBK）
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (e) {
    try { return new TextDecoder('gb18030').decode(bytes); } catch (e2) {}
    try { return new TextDecoder('gbk').decode(bytes); } catch (e3) {}
    return new TextDecoder('utf-8').decode(bytes);
  }
}

/* ============================================================
   在线歌词：网易云（vkeys 公开接口，国内可直连）→ LRCLIB 兜底
   · 只在用户点「联网获取歌词」时请求，不自动刷流量
   · 拿到就存进本机 IndexedDB（键 lx:<path>），下次离线也有
   ============================================================ */
function lrcKeyOf(track) { return 'lx:' + (track.path || track.davPath || track.title || ''); }

async function lrcFetchJson(url, ms = 9000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { cache: 'no-store', signal: ctl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(timer); }
}

/* 歌名/歌手相似度（同音也能认：voiceNorm + 拼音） */
function lrcPairScore(song, singer, track) {
  const nt = voiceNorm(track.title);
  const na = voiceNorm(track.artist);
  const ns = voiceNorm(song);
  const ng = voiceNorm(singer);
  let sc = 0;
  if (ns === nt) sc += 60;
  else if (ns && nt && (ns.includes(nt) || nt.includes(ns))) sc += 32;
  else if (pySyls(ns) && pySyls(nt) && sylSame(pySyls(ns), pySyls(nt))) sc += 40;
  if (na && ng === na) sc += 40;
  else if (na && (ng.includes(na) || na.includes(ng))) sc += 20;
  // 伴奏 / Live 版本降权（除非原曲本身就是 Live）
  const bad = /伴奏|纯音乐|off ?vocal|instrumental/i.test(song);
  const wantBad = /伴奏|纯音乐|instrumental/i.test(track.title || '');
  if (bad && !wantBad) sc -= 30;
  const live = /live|现场/i.test(song);
  const wantLive = /live|现场/i.test(track.title || '');
  if (live && !wantLive) sc -= 12;
  return sc;
}

async function onlineLrcFromVkeys(track) {
  const q = [track.title, track.artist].filter(Boolean).join(' ').trim();
  if (!q) return '';
  const j = await lrcFetchJson('https://api.vkeys.cn/v2/music/netease?word=' + encodeURIComponent(q));
  const list = (j && j.data) || [];
  let best = null, bestSc = 0;
  list.forEach(x => {
    const sc = lrcPairScore(x.song || '', x.singer || '', track);
    if (sc > bestSc) { bestSc = sc; best = x; }
  });
  if (!best || bestSc < 55) return '';
  const d = await lrcFetchJson('https://api.vkeys.cn/v2/music/netease/lyric?id=' + encodeURIComponent(best.id));
  const lrc = d && d.data && d.data.lrc;
  return lrc && /\[\d{1,2}:\d{1,2}/.test(lrc) ? lrc : '';
}

async function onlineLrcFromLrclib(track) {
  const title = String(track.title || '').trim();
  if (!title) return '';
  const artist = String(track.artist || '').trim();
  const bare = title.replace(/[（(].*?[)）]/g, '').trim() || title;
  const urls = [
    'https://lrclib.net/api/search?track_name=' + encodeURIComponent(bare) + (artist ? '&artist_name=' + encodeURIComponent(artist) : ''),
    'https://lrclib.net/api/search?q=' + encodeURIComponent([title, artist].filter(Boolean).join(' ')),
  ];
  const dur = (isFinite(el.audio.duration) && el.audio.duration > 30) ? el.audio.duration : 0;
  let best = null, bestSc = 0;
  for (const u of urls) {
    let arr;
    try { arr = await lrcFetchJson(u); } catch (e) { continue; }
    if (!Array.isArray(arr)) continue;
    arr.forEach(x => {
      let sc = lrcPairScore(x.trackName || x.name || '', x.artistName || '', track);
      if (dur && x.duration) {
        const d = Math.abs(x.duration - dur);
        if (d <= 3) sc += 20; else if (d <= 8) sc += 8; else if (d > 45) sc -= 12;
      }
      if (x.syncedLyrics) sc += 8;
      if (sc > bestSc) { bestSc = sc; best = x; }
    });
    if (best && bestSc >= 85) break;
  }
  if (!best || bestSc < 50) return '';
  return (best.syncedLyrics || '').trim();
}

/* 去掉歌词文件头部的制作名单（作词/作曲/编曲…）和纯时间戳空行 */
function cleanLrc(text) {
  const drop = /^(作词|作曲|编曲|制作人|监制|出品|发行|录音|混音|母带|吉他|贝斯|鼓手|和声|弦乐|词|曲|演唱|原唱|OP|SP)\s*[:：]/i;
  const out = [];
  String(text || '').split('\n').forEach(line => {
    const m = line.match(/^\[[^\]]*\]\s*(.*)$/);
    const body = (m ? m[1] : line).trim();
    if (m && !body) return;                 // 纯时间戳空行
    if (body && drop.test(body)) return;    // 制作名单
    out.push(line);
  });
  return out.join('\n');
}

/* 拿歌词：先本机缓存 → 网易云 → LRCLIB */
async function onlineLyricsFor(track) {
  const key = lrcKeyOf(track);
  const cached = await phGet('lyrics', key).catch(() => null);
  if (cached && cached.lrc) return cached.lrc;
  for (const fn of [onlineLrcFromVkeys, onlineLrcFromLrclib]) {
    let lrc = '';
    try { lrc = await fn(track); } catch (e) {}
    if (lrc) {
      lrc = cleanLrc(lrc);
      try { await phPut('lyrics', key, { lrc: lrc, at: Date.now() }); } catch (e) {}
      return lrc;
    }
  }
  return '';
}

async function ddSidecarLrc(davPath) {
  const lrcPath = davPath.replace(/\.[^./]+$/, '.lrc');
  const basic = ddBasicAuth();

  // 先试 WebDAV（最稳）
  if (basic) {
    try {
      const r = await ddFetch(ddDavUrl(lrcPath), { method: 'GET', headers: { Authorization: basic } }, 20000);
      if (r.ok) return decodeLrcBytes(await r.arrayBuffer());
    } catch (e) {}
  }

  const res = await ddApi('/api/fs/get', { path: lrcPath, password: '' }, true);
  const url = ddPickUrl(dd.base, lrcPath, res.data || {});
  if (!url) return '';
  const r = await ddFetch(url, { method: 'GET' }, 20000);
  if (!r.ok) return '';
  return decodeLrcBytes(await r.arrayBuffer());
}

async function loadLyricsFor(track) {
  const path = track.path;

  if (lyricState.path === path && lyricState.loaded) {
    if (el.lyricsPanel.classList.contains('open')) syncLyrics();
    return;
  }

  lyricState.path = path;
  lyricState.loaded = false;
  renderLyricOffset();
  ktvHide();                                // 换歌先清空悬浮条，等新歌词

  // 不论歌词页开没开都要加载：悬浮 KTV 条也要用
  showLyricsHint('正在读取歌词…');

  if (!track.davPath && /^dd:/.test(path || '')) track.davPath = path.slice(3);
  // 网盘曲目：同目录里如果有同名 .lrc，直接从 Alist 读（纯静态部署也有歌词）
  if (track.davPath && !ddCacheLrc.has(track.davPath)) {
    showLyricsHint('正在读取歌词…');
    const text = await ddSidecarLrc(track.davPath).catch(() => '');
    if (lyricState.path !== path) return;
    if (text && text.trim() && /\[\d{1,2}:\d{1,2}/.test(text)) {
      ddCacheLrc.set(track.davPath, text);
      lyricState.loaded = true;
      renderLyrics(parseLrc(text));
      return;
    }
    ddCacheLrc.set(track.davPath, '');
  }
  if (track.davPath) {
    const cached = ddCacheLrc.get(track.davPath);
    if (cached) {
      lyricState.loaded = true;
      renderLyrics(parseLrc(cached));
      return;
    }
    // 之前联网拿过就直接用
    const online = await phGet('lyrics', lrcKeyOf(track)).catch(() => null);
    if (lyricState.path !== path) return;
    lyricState.loaded = true;
    if (online && online.lrc) { renderLyrics(parseLrc(online.lrc)); return; }
    showLyricsHint('这首歌没有歌词文件，可以联网找一份：', true);
    return;
  }

  // 手机存储里的歌：先看导入时一起收进来的 .lrc
  if (track.phone) {
    const stem = (track.fileName || '').replace(/\.[^.]+$/, '');
    let text = '';
    try { text = await phGet('lyrics', stem); } catch (e) {}
    if (lyricState.path !== path) return;
    if (text) {
      lyricState.loaded = true;
      renderLyrics(parseLrc(text));
      return;
    }
    const online = await phGet('lyrics', lrcKeyOf(track)).catch(() => null);
    if (lyricState.path !== path) return;
    lyricState.loaded = true;
    if (online && online.lrc) { renderLyrics(parseLrc(online.lrc)); return; }
    showLyricsHint('这首歌没有歌词文件，可以联网找一份：', true);
    return;
  }

  try {
    const res = await fetch('/api/lyrics?p=' + encodeURIComponent(path), { cache: 'no-store' });
    const data = await res.json();
    if (lyricState.path !== path) return;  // 已切歌

    if (data.ok) {
      lyricState.loaded = true;
      renderLyrics(parseLrc(data.lrc));
      return;
    }

    // 本地没有：自动联网抓一次（同一首失败过就不再反复试）
    if (lyricAutoTried.has(path)) {
      lyricState.loaded = true;
      showLyricsHint('这首歌没找到歌词', true);
      return;
    }
    lyricAutoTried.add(path);
    showLyricsHint('本地没有，正在联网获取…');
    const r2 = await fetch('/api/lyrics/fetch?p=' + encodeURIComponent(path), { cache: 'no-store' });
    const d2 = await r2.json();
    if (lyricState.path !== path) return;
    lyricState.loaded = true;
    if (d2.ok) {
      renderLyrics(parseLrc(d2.lrc));
    } else {
      showLyricsHint('没找到这首歌的歌词', true);
    }
  } catch (e) {
    if (lyricState.path !== path) return;
    lyricState.loaded = true;
    showLyricsHint('读取歌词失败', true);
  }
}

async function fetchLyrics() {
  const idx = state.index;
  if (idx < 0) { showLyricsHint('先播一首歌'); return; }
  const track = state.tracks[idx];
  showLyricsHint('正在联网获取歌词…');
  let lrc = '';
  try { lrc = await onlineLyricsFor(track); } catch (e) {}
  if (lyricState.path !== track.path) return;   // 期间切歌了
  lyricState.loaded = true;
  if (lrc) {
    renderLyrics(parseLrc(lrc));
    phToast('已获取歌词并保存到本机', 1, 1600);
  } else {
    showLyricsHint('没找到这首歌的歌词（也可以在歌曲同目录放一个同名 .lrc）：', true);
  }
}

/* 悬浮 KTV 歌词条（整句点亮，无逐字进度） */
let syncRaf = null;

/* timeupdate 只有 4Hz，最多能落后 250ms，观感就是“歌词慢半拍”。
   播放时用 rAF 逐帧对齐（内部有 active 判等，开销很小）。 */
function syncTick() {
  syncRaf = requestAnimationFrame(syncTick);
  syncLyrics(playbackTime());
}
function syncTickerStart() { if (!syncRaf) syncRaf = requestAnimationFrame(syncTick); }
function syncTickerStop() { if (syncRaf) { cancelAnimationFrame(syncRaf); syncRaf = null; } }

function ktvSet(curText, nextText) {
  const bar = document.getElementById('ktvBar');
  if (!bar) return;
  if (el.lyricsPanel.classList.contains('open')) { bar.hidden = true; return; }

  const cur = document.getElementById('ktvCur');
  const next = document.getElementById('ktvNext');

  if (cur.textContent !== (curText || '')) {
    cur.textContent = curText || '';
    if (curText) {
      cur.classList.remove('pop');
      void cur.offsetWidth;          // 强制重排，让动画重新触发
      cur.classList.add('pop');
    }
  }
  next.textContent = nextText || '';

  bar.hidden = !curText;
}

function ktvHide() {
  const bar = document.getElementById('ktvBar');
  if (bar) bar.hidden = true;
}

/* 浏览器自带的 smooth 滚动实测要 200~470ms 才停稳，读居中那行就会觉得“慢半拍”。
   自己做一段 60~180ms 的缓动，切句基本跟手。 */
let lyScrollRaf = null;

function lyScrollTo(top, instant) {
  const box = el.lyricsBody;
  if (lyScrollRaf) { cancelAnimationFrame(lyScrollRaf); lyScrollRaf = null; }
  const from = box.scrollTop;
  const to = Math.max(0, top);
  const dist = to - from;
  if (instant || Math.abs(dist) < 1) { box.scrollTop = to; return; }

  const dur = Math.min(180, 60 + Math.abs(dist) * 0.4);
  const t0 = performance.now();
  const step = () => {
    const k = Math.min(1, (performance.now() - t0) / dur);
    box.scrollTop = from + dist * (1 - Math.pow(1 - k, 3));
    lyScrollRaf = k < 1 ? requestAnimationFrame(step) : null;
  };
  lyScrollRaf = requestAnimationFrame(step);
}

function syncLyrics(time) {
  time = (time == null ? playbackTime() : time) + lyricOffset();
  const times = lyricState.times;
  if (!times.length || times[0] === null) return;

  let lo = 0, hi = times.length - 1, cur = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= time) { cur = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  if (cur === lyricState.active) return;

  const prev = lyricState.nodes[lyricState.active];
  if (prev) prev.classList.remove('active');
  const node = lyricState.nodes[cur];
  if (node) {
    node.classList.add('active');
    const box = el.lyricsBody;
    const top = node.offsetTop - box.clientHeight / 2 + node.offsetHeight / 2;
    // 跳转/打开歌词页这种大位移直接落位，正常切句才做短缓动
    const jump = !el.lyricsPanel.classList.contains('open') || Math.abs(top - box.scrollTop) > box.clientHeight * 1.5;
    lyScrollTo(top, jump);
  }
  lyricState.active = cur;

  const next = lyricState.nodes[cur + 1];
  ktvSet(node ? node.textContent : '', next ? next.textContent : '');
}

/* ============================================================
   音效（Web Audio）—— 仿酷狗“蝰蛇音效”的一组预设
   链路：增益 → 高通 → 5 段 EQ → 低架 → 高架 → 软饱和
         → 干/湿混响 → 立体声扩展 → 3D → 压缩 → 输出
   预设数据与节点搭建在 fx-core.js（验收页 test.html 用的是同一份）。
   ============================================================ */
const FX_VERSION = 3;
const FX_DEFAULT = { on: true, preset: 'flat', custom: false, locked: true, ...stripLabel(FX_PRESETS.flat) };

function stripLabel(p) {
  const out = { ...p };
  delete out.label;
  out.eq = (p.eq || new Array(FX_BANDS.length).fill(0)).slice();
  return out;
}

const fx = { ctx: null, nodes: null, state: JSON.parse(JSON.stringify(FX_DEFAULT)) };

function dbToGain(db) { return fxDbToGain(db); }

function ensureAudioGraph() {
  if (fx.ctx) {
    if (fx.ctx.state === 'suspended') fx.ctx.resume().catch(() => {});
    return;
  }
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return;
  let ctx;
  try { ctx = new AC(); } catch (e) { return; }

  try {
    const src = ctx.createMediaElementSource(el.audio);
    const built = fxBuildChain(ctx);       // 链路在 fx-core.js，验收页用同一份
    src.connect(built.input);
    built.nodes.master.connect(ctx.destination);

    fx.ctx = ctx;
    fx.nodes = built.nodes;
    applyFx();
    applySpace();

    // 恢复上次选的输出设备（车载蓝牙等）；失败就留在系统默认
    if (!outputApplied && outputId) {
      outputApplied = true;
      ctx.setSinkId(outputId).catch(() => {});
    }
  } catch (e) {
    fx.ctx = ctx;
    fx.nodes = null;   // 建图失败就直通，不影响播放
    window.__fxErr = (e && e.name ? e.name + ': ' : '') + String(e && e.message || e);
  }
}

function applyFx() {
  if (!fx.nodes) return;
  fxApplyParams(fx.nodes, fx.ctx, fx.state);   // 参数写入在 fx-core.js
}

function saveFx() { save('fx', { version: FX_VERSION, ...fx.state }); }

/* 「车内」预设：由 tune.html 测量后写入 localStorage（蓝牙 / 有线 两套），这里负责读取和套用 */
const CAR_KEYS = [
  { key: 'car_bt', store: 'heibai.carEq.bt', label: '车内·蓝牙' },
  { key: 'car_wired', store: 'heibai.carEq.wired', label: '车内·有线' },
];
let CAR_PRESETS = readCarPresets();

function readCarPresets() {
  const out = {};
  CAR_KEYS.forEach(c => {
    try {
      const j = JSON.parse(localStorage.getItem(c.store) || 'null');
      if (!j || !Array.isArray(j.eq) || j.eq.length < 5) return;
      out[c.key] = {
        label: c.label,
        eq: normalizeEq(j.eq),
        bass: Number(j.bass) || 0,
        treble: Number(j.treble) || 0,
        preamp: Number(j.preamp) || 0,
        drive: 0, reverb: 0, room: 0.5, widen: 0, comp: null, hp: 20,
      };
    } catch (e) { /* 忽略坏数据 */ }
  });
  return out;
}

function presetOf(key) {
  if (CAR_PRESETS[key]) return CAR_PRESETS[key];
  return FX_PRESETS[key] || null;
}

function applyPreset(key) {
  const p = presetOf(key);
  if (!p) return;
  fx.state = { on: fx.state.on, preset: key, custom: false, locked: true, ...stripLabel(p) };
  // 平滑切换，避免波形突变产生 pop 声
  if (fx.nodes && fx.ctx) fxApplySmooth(fx.nodes, fx.ctx, fx.state);
  else applyFx();
  renderFxUI();
  saveFx();
}

const FX_SLIDERS = [
  { key: 'preamp', label: '增益', min: -12, max: 12, step: 1, unit: 'dB' },
  { key: 'bass', label: '低音架', min: -12, max: 12, step: 1, unit: 'dB' },
  { key: 'treble', label: '高音架', min: -12, max: 12, step: 1, unit: 'dB' },
  { key: 'widen', label: '宽度', min: 0, max: 1, step: 0.05, unit: '' },
  { key: 'reverb', label: '混响', min: 0, max: 0.6, step: 0.02, unit: '' },
];

/** 把任意长度的 EQ 数组补/压到当前段数 */
function normalizeEq(arr) {
  const n = FX_BANDS.length;
  const out = new Array(n).fill(0);
  const src = (arr || []).map(v => Math.max(-12, Math.min(12, Number(v) || 0)));
  if (!src.length) return out;
  if (src.length === n) return src;
  // 长度不同：按比例线性插值，保证旧存档不炸
  for (let i = 0; i < n; i++) {
    const p = (i / (n - 1)) * (src.length - 1);
    const lo = Math.floor(p), hi = Math.min(src.length - 1, lo + 1);
    const w = p - lo;
    out[i] = Math.round((src[lo] * (1 - w) + src[hi] * w) * 10) / 10;
  }
  return out;
}

function getSliderValue(key) {
  return Number(fx.state[key] || 0);
}

function setSliderValue(key, value) {
  if (fx.state.locked) return;      // 锁定时不接受改动
  fx.state[key] = value;
  fx.state.custom = true;
  applyFx();
  saveFx();
  renderFxUI(true);
}

function renderFxUI(skipPresets) {
  if (!skipPresets) {
    el.fxPresets.replaceChildren();
    const entries = Object.entries(FX_PRESETS).concat(Object.entries(CAR_PRESETS));
    entries.forEach(([key, p]) => {
      const btn = document.createElement('button');
      btn.textContent = p.label;
      btn.dataset.key = key;
      btn.className = (!fx.state.custom && fx.state.preset === key) ? 'on' : '';
      btn.addEventListener('click', () => {
        CAR_PRESETS = readCarPresets();       // 自动调音页可能刚写入
        applyPreset(key);
      });
      el.fxPresets.appendChild(btn);
    });
  } else {
    el.fxPresets.querySelectorAll('button').forEach(btn => {
      btn.className = (!fx.state.custom && btn.dataset.key === fx.state.preset) ? 'on' : '';
    });
  }

  /* 10 段图形均衡：每段一根竖滑杆 */
  const eqBox = document.getElementById('fxEq');
  if (eqBox && !eqBox.childElementCount) {
    const labels = ['31', '62', '125', '250', '500', '1k', '2k', '4k', '8k', '16k'];
    FX_BANDS.forEach((f, i) => {
      const col = document.createElement('div');
      col.className = 'eq-col';

      const val = document.createElement('span');
      val.className = 'eq-val';
      val.textContent = '0';

      const input = document.createElement('input');
      input.type = 'range';
      input.min = -12;
      input.max = 12;
      input.step = 1;
      input.dataset.band = String(i);

      const lbl = document.createElement('span');
      lbl.className = 'eq-lbl';
      lbl.textContent = labels[i] || (f >= 1000 ? (f / 1000) + 'k' : String(f));

      input.addEventListener('input', () => {
        if (fx.state.locked) { input.value = String(fx.state.eq[i] || 0); return; }
        fx.state.eq[i] = Number(input.value);
        fx.state.custom = true;
        applyFx();
        saveFx();
        val.textContent = (input.value > 0 ? '+' : '') + input.value;
      });

      col.append(val, input, lbl);
      eqBox.appendChild(col);
    });
  }

  if (eqBox) {
    eqBox.querySelectorAll('input[type=range]').forEach(input => {
      const i = Number(input.dataset.band);
      const v = fx.state.eq[i] || 0;
      if (document.activeElement !== input) input.value = String(v);
      input.disabled = !!fx.state.locked;
      input.parentElement.querySelector('.eq-val').textContent = (v > 0 ? '+' : '') + v;
    });
  }

  if (!el.fxSliders.childElementCount) {
    FX_SLIDERS.forEach(cfg => {
      const row = document.createElement('label');
      row.className = 'fx-row';
      const name = document.createElement('span');
      name.textContent = cfg.label;
      const input = document.createElement('input');
      input.type = 'range';
      input.min = cfg.min;
      input.max = cfg.max;
      input.step = cfg.step;
      input.dataset.key = cfg.key;
      const val = document.createElement('span');
      val.className = 'val';
      row.append(name, input, val);
      input.addEventListener('input', () => {
        setSliderValue(cfg.key, Number(input.value));
      });
      el.fxSliders.appendChild(row);
    });
  }

  el.fxSliders.querySelectorAll('input[type=range]').forEach(input => {
    const key = input.dataset.key;
    const value = getSliderValue(key);
    if (document.activeElement !== input) input.value = String(value);
    input.disabled = !!fx.state.locked;          // 锁定时滑杆不可拖动
    const cfg = FX_SLIDERS.find(s => s.key === key);
    input.parentElement.querySelector('.val').textContent =
      cfg.unit === 'dB' ? (value > 0 ? '+' : '') + value + ' dB'
                        : Math.round(value * 100) + '%';
  });

  if (el.fxUnlock) {
    el.fxUnlock.textContent = fx.state.locked ? '微调' : '锁定';
    el.fxUnlock.classList.toggle('on', !fx.state.locked);
  }
  if (el.fxTip) {
    el.fxTip.textContent = fx.state.locked
      ? '预设已锁定，防误触'
      : (fx.state.custom ? '微调中，点“复位”还原' : '已解锁，可拖动滑杆');
  }

  if (el.fxOn) el.fxOn.checked = !!fx.state.on;
}

/* ---------- 歌词 / 音效 事件 ---------- */
function closePanels() {
  ['fxPop', 'spacePop', 'outPop', 'scanPop', 'importPop', 'davPop', 'ktvPop', 'queuePop', 'plNewPop'].forEach(id => {
    const p = document.getElementById(id);
    if (p) p.hidden = true;
  });
}

function lyricsOpen(show) {
  el.lyricsPanel.classList.toggle('open', show);
  el.btnLyrics.classList.toggle('on', show);
  save('lyricsOpen', show);
  if (show) {
    ktvHide();               // 全屏歌词时不用悬浮条
    closePanels();
    const sp = document.getElementById('settingsPop');
    if (sp) sp.classList.remove('open');
    if (state.index >= 0) {
      const t = state.tracks[state.index];
      renderLyricOffset();
      renderCalibInfo();
      // 打开时直接落到当前句；active 没变的话 syncLyrics 会提前返回，所以手动对一次
      if (lyricState.path === t.path && lyricState.loaded) {
        syncLyrics();
        const n = lyricState.nodes[lyricState.active];
        if (n) lyScrollTo(n.offsetTop - el.lyricsBody.clientHeight / 2 + n.offsetHeight / 2, true);
      } else loadLyricsFor(t);
    } else {
      showLyricsHint('播放歌曲后显示歌词');
    }
  } else if (lyricState.nodes.length) {
    syncLyrics();   // 回到列表时恢复悬浮条
  }
}

el.btnLyrics.addEventListener('click', () => lyricsOpen(!el.lyricsPanel.classList.contains('open')));

const topGear = document.getElementById('btnSettingsTop');
if (topGear) {
  topGear.addEventListener('click', () => {
    const pop = document.getElementById('settingsPop');
    settingsOpen(!(pop && pop.classList.contains('open')));
  });
}

(() => {
  const minus = document.getElementById('lyMinus');
  const plus = document.getElementById('lyPlus');
  if (minus) minus.addEventListener('click', () => setLyricOffset(-0.2));
  if (plus) plus.addEventListener('click', () => setLyricOffset(0.2));

  const cal = document.getElementById('lyCal');
  const pop = document.getElementById('lyCalPop');
  if (cal && pop) {
    cal.addEventListener('click', () => {
      pop.hidden = !pop.hidden;
      cal.classList.toggle('on', !pop.hidden);
      renderCalibInfo();
    });
  }

  const tap = document.getElementById('lyTap');
  if (tap) tap.addEventListener('click', calibHandleTap);

  const auto = document.getElementById('lyCalAuto');
  if (auto) auto.addEventListener('click', calibAuto);

  const rst = document.getElementById('lyReset');
  if (rst) rst.addEventListener('click', () => { resetLyricOffset(); renderCalibInfo(); });

  const val = document.getElementById('lyOffsetVal');
  if (val) val.addEventListener('click', () => { resetLyricOffset(); renderCalibInfo(); });
  renderLyricOffset();
})();
el.lyricsClose.addEventListener('click', () => lyricsOpen(false));

el.btnFx.addEventListener('click', () => {
  el.fxPop.hidden = !el.fxPop.hidden;
  el.btnFx.classList.toggle('on', !el.fxPop.hidden);
  if (!el.fxPop.hidden) {
    // 自动调音页可能刚写入新的车内预设，打开面板时刷新一次
    const fresh = readCarPresets();
    if (JSON.stringify(fresh) !== JSON.stringify(CAR_PRESETS)) {
      CAR_PRESETS = fresh;
      renderFxUI();
    }
  }
});

document.addEventListener('pointerdown', ev => {
  if (el.fxPop.hidden) return;
  if (el.fxPop.contains(ev.target) || el.btnFx.contains(ev.target)) return;
  el.fxPop.hidden = true;
  el.btnFx.classList.remove('on');
});

if (el.fxOn) el.fxOn.addEventListener('change', () => {
  fx.state.on = el.fxOn.checked;
  applyFx();
  saveFx();
});

el.fxReset.addEventListener('click', () => applyPreset(fx.state.preset || 'flat'));

el.fxUnlock.addEventListener('click', () => {
  fx.state.locked = !fx.state.locked;
  renderFxUI();
  saveFx();
});

if (el.fxTune) {
  el.fxTune.addEventListener('click', () => window.open('tune.html', '_blank'));
}

const fxTestBtn = document.getElementById('fxTest');
if (fxTestBtn) {
  fxTestBtn.addEventListener('click', () => window.open('test.html', '_blank'));
}

/* ============================================================
   输出设备：把声音送到指定设备（车载蓝牙等）
   网页不能配对蓝牙——那是系统层的事；这里只做「输出到已连接设备」。
   因为播放走的是 Web Audio，必须切 AudioContext 的输出，
   在 <audio> 元素上 setSinkId 是无效的。
   ============================================================ */
const OUTPUT_KEY = 'heibai.output';
let outputId = restore('outputId', '');
let outputApplied = false;

async function unlockOutputDevices() {
  // 没有媒体权限时 enumerateDevices 只给空 deviceId / 空 label；
  // 授权一次后浏览器才会暴露真实设备名。加超时，别让面板卡住。
  const gum = navigator.mediaDevices.getUserMedia({ audio: true }).then(s => {
    s.getTracks().forEach(t => t.stop());
    return true;
  }).catch(() => false);
  return Promise.race([gum, new Promise(r => setTimeout(() => r(false), 8000))]);
}

async function applyOutput(deviceId) {
  ensureAudioGraph();
  if (!fx.ctx) throw new Error('音频引擎还没启动，先点一下播放');
  if (typeof fx.ctx.setSinkId !== 'function') throw new Error('当前浏览器不支持切换 Web Audio 输出');
  await fx.ctx.setSinkId(deviceId || '');
  outputId = deviceId || '';
  outputApplied = true;
  save('outputId', outputId);
}

function outputLabelIsMono(label) {
  return /hands?[\s-]?free|headset|communications|通话|通信/i.test(label);
}

function renderOutputList(outs, current) {
  el.outList.replaceChildren();

  if (!outs.length) {
    const hint = document.createElement('div');
    hint.className = 'out-empty';
    hint.textContent = '没找到输出设备。先在系统设置里配对并连接车载蓝牙，再点「刷新」。';
    el.outList.appendChild(hint);
    return;
  }

  outs.forEach((d, i) => {
    const btn = document.createElement('button');
    btn.className = 'out-item';
    const id = d.deviceId === 'default' ? '' : d.deviceId;
    if ((current || '') === (id || '')) btn.classList.add('on');

    const name = document.createElement('span');
    name.textContent = d.label || ('输出设备 ' + (i + 1) + (d.deviceId ? '' : '（需授权才能显示名称）'));
    btn.appendChild(name);

    if (outputLabelIsMono(d.label || '')) {
      const tag = document.createElement('small');
      tag.textContent = '通话通道';
      btn.appendChild(tag);
    } else if (/stereo|a2dp|headphone|speaker|耳机|扬声器/i.test(d.label || '')) {
      const tag = document.createElement('small');
      tag.textContent = 'A2DP';
      btn.appendChild(tag);
    }

    btn.addEventListener('click', async () => {
      try {
        await applyOutput(id);
        refreshOutputs();
      } catch (e) {
        el.outTip.textContent = '切换失败：' + (e.message || e);
      }
    });
    el.outList.appendChild(btn);
  });
}

async function refreshOutputs() {
  let devices = [];
  try { devices = await navigator.mediaDevices.enumerateDevices(); } catch (e) {}
  let outs = devices.filter(d => d.kind === 'audiooutput');

  let current = '';
  try { current = fx.ctx ? (fx.ctx.sinkId || '') : ''; } catch (e) {}

  renderOutputList(outs, current);

  // 名字看不到就提示授权：授权后再刷一遍
  const unnamed = outs.some(d => !d.label);
  if (unnamed) {
    const row = document.createElement('button');
    row.className = 'out-item';
    row.textContent = '授权以显示设备名';
    row.addEventListener('click', async () => {
      row.textContent = '正在请求授权…';
      await unlockOutputDevices();
      refreshOutputs();
    });
    el.outList.prepend(row);
  }
}

if (el.btnOut) {
  el.btnOut.addEventListener('click', () => {
    el.outPop.hidden = !el.outPop.hidden;
    el.btnOut.classList.toggle('on', !el.outPop.hidden);
    if (!el.outPop.hidden) refreshOutputs();
  });
}

if (el.outRefresh) {
  el.outRefresh.addEventListener('click', refreshOutputs);
}

document.addEventListener('pointerdown', ev => {
  if (!el.outPop || el.outPop.hidden) return;
  if (el.outPop.contains(ev.target) || el.btnOut.contains(ev.target)) return;
  el.outPop.hidden = true;
  el.btnOut.classList.remove('on');
});

/* 恢复音效与歌词面板状态：只记住选了哪个预设和开关，
   参数一律以代码里调好的预设为准（防止误拖后残留），默认锁定 */
const savedFx = restore('fx', null);
let startPreset = 'flat';
if (savedFx && savedFx.version === FX_VERSION && FX_PRESETS[savedFx.preset]) {
  startPreset = savedFx.preset;
}
fx.state = {
  on: savedFx && typeof savedFx.on === 'boolean' ? savedFx.on : true,
  preset: startPreset,
  custom: false,
  locked: true,
  ...stripLabel(FX_PRESETS[startPreset]),
};
renderFxUI();
if (restore('lyricsOpen', false)) {
  el.lyricsPanel.classList.add('open');
  el.btnLyrics.classList.add('on');
}

/** 清理失效的扫描记录（文件已被移动/删除） */
async function pruneScanned() {
  const absTracks = state.tracks.filter(t => t.abs && t.path);
  if (!absTracks.length) return 0;

  try {
    const res = await fetch('/api/exists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths: absTracks.map(t => t.path) }),
    }).then(r => r.json());
    if (!res.ok) return 0;

    const gone = new Set(res.missing || []);
    if (!gone.size) return 0;

    const before = state.tracks.length;
    state.tracks = state.tracks.filter(t => !(t.abs && gone.has(t.path)));
    state.allTracks = state.allTracks.filter(t => !(t.abs && gone.has(t.path)));
    el.spacer.style.height = (state.tracks.length * ROW_H) + 'px';
    el.meta.textContent = state.tracks.length + ' 首（清理了 ' + (before - state.tracks.length) + ' 条失效扫描记录）';
    saveScanned();
    renderWindow(true);
    return before - state.tracks.length;
  } catch (e) {
    return 0;
  }
}

loadTracks().then(async () => {
  ddCacheLoadStats().then(renderCacheStat);
  // 先接回手机里存的歌（没有服务端也能用）
  await restorePhoneLib();
  // 恢复上次加入的网盘曲库（只记路径），并静默重连
  await restoreRemoteLib();
  ddAutoConnect();

  // 把上次扫描到的目录曲目接回来（服务端记着扫描根，abs 播放仍可用）
  const savedScan = restore('scanned', []);
  if (Array.isArray(savedScan) && savedScan.length) mergeScanned(savedScan);

  // 目录结构变过的话，旧扫描记录会指向已不存在的文件，这里顺手清掉
  pruneScanned();

  const last = restore('index', -1);
  if (last >= 0 && last < state.tracks.length) {
    state.index = last;
    const t = state.tracks[last];
    el.nowTitle.textContent = t.title || '(未知曲目)';
    el.nowArtist.textContent = [t.artist, t.tag].filter(Boolean).join(' · ') || '—';
    scrollToIndex(last);
    markActive();
    if (el.lyricsPanel.classList.contains('open')) loadLyricsFor(t);
  }
});

/* ---------- 手机本地文件 ----------
   选中的音频会写进 IndexedDB（见 phImport），重开页面还在；
   同名 .lrc 一起收，歌词也不用联网。 */

/** 从文件名拆出歌手/歌名：优先「空格-空格」，否则按最后一个连字符拆 */
function splitArtistTitle(stem) {
  const spaced = stem.match(/^(.+?)\s+[-–]\s+(.+)$/);
  if (spaced) return [spaced[1].trim(), spaced[2].trim()];
  const idx = Math.max(stem.lastIndexOf('-'), stem.lastIndexOf('–'));
  if (idx > 0 && idx < stem.length - 1) {
    return [stem.slice(0, idx).trim(), stem.slice(idx + 1).trim()];
  }
  return ['', stem];
}

function makeLocalTrack(file) {
  const stem = file.name.replace(/\.[^.]+$/, '');
  const [artist, title] = splitArtistTitle(stem);
  return {
    artist,
    title,
    tag: '',
    format: (file.name.split('.').pop() || '').toUpperCase(),
    sizeMB: Math.round(file.size / 1e5) / 10,
    cat: '本地',
    source: '手机文件',
    path: URL.createObjectURL(file),
    local: true,
    fileName: file.name,
  };
}

/* 导入手机文件：先写进手机存储（IndexedDB），再挂进列表 */
/* 导入入口。默认两步：
   1) 先把选中的歌接进列表、直接能播（零写入，不占空间、不会因为搬几 GB 数据把页面搞崩）
   2) 再问要不要"存进手机"（离线可用）；存的时候按 1.5GB/批 + 剩余空间 50% 兜底
   安卓上用 webkitdirectory 选大文件夹，真正致命的是持续写入，不是读取列表。 */
async function addLocalFiles(files, { quiet = false, store } = {}) {
  const audio = [...files].filter(f =>
    /\.(mp3|wav|flac|m4a|ape|ogg|aac)$/i.test(f.name) || /^audio\//.test(f.type));
  if (!audio.length) {
    el.meta.textContent = '选中的文件里没有音频';
    return 0;
  }

  const bytes = audio.reduce((n, f) => n + (f.size || 0), 0);
  const gb = (bytes / 1073741824).toFixed(2);

  let decideStore = store;
  if (decideStore === undefined) {
    decideStore = confirm(
      `选到 ${audio.length} 首，共 ${gb} GB。\n\n` +
      `点「确定」= 存进手机（离线可听，占空间）\n` +
      `点「取消」= 只现在播放（关掉页面就没了，不占空间）`
    );
  }

  if (!decideStore) {
    // 会话内直接播放：只建 blob 链接，不写数据库
    addSessionTracks(audio);
    return 0;
  }

  if (phBusy) { phToast('正在存上一批，稍等…'); return 0; }
  const added = await phImport(audio);
  if (!added) {
    if (phLib.list.length) el.meta.textContent = '这些歌已经在手机里了';
    return 0;
  }

  const known = new Set(state.tracks.map(t => t.fileName));
  const fresh = phLib.list
    .filter(m => !known.has(m.fileName))
    .map(phTrack);

  const wasEmpty = state.tracks.length === 0;
  state.tracks = state.tracks.concat(fresh);
  state.allTracks = state.allTracks.concat(fresh);
  document.body.classList.remove('no-tracks');
  setTimeout(syncPlayerHeight, 0);
  el.spacer.style.height = (state.tracks.length * ROW_H) + 'px';
  el.empty.hidden = true;
  el.meta.textContent = `${state.tracks.length} 首 · 手机存储 ${phLib.list.length} 首`;
  if (wasEmpty) el.viewport.scrollTop = 0;
  renderWindow(true);

  if (wasEmpty && state.tracks.length) playIndex(state.tracks.length - fresh.length);
  if (!quiet) queueLyricFetch(fresh);
  return added;
}

/* 只在本次会话里播放：不写数据库，关掉页面就没了 */
function addSessionTracks(audio) {
  const known = new Set(state.tracks.map(t => t.fileName));
  const fresh = [];
  for (const f of audio) {
    if (known.has(f.name)) continue;
    known.add(f.name);
    fresh.push(makeLocalTrack(f));       // 已有的：blob URL + local 标记
  }
  if (!fresh.length) { el.meta.textContent = '这些歌已经在列表里了'; return; }

  const wasEmpty = state.tracks.length === 0;
  state.tracks = state.tracks.concat(fresh);
  state.allTracks = state.allTracks.concat(fresh);
  document.body.classList.remove('no-tracks');
  setTimeout(syncPlayerHeight, 0);
  el.spacer.style.height = (state.tracks.length * ROW_H) + 'px';
  el.empty.hidden = true;
  el.meta.textContent = `${state.tracks.length} 首 · 本次播放 ${fresh.length} 首（未存手机）`;
  if (wasEmpty) el.viewport.scrollTop = 0;
  renderWindow(true);
  if (wasEmpty) playIndex(0);
}

/* ---------- 网盘曲库记忆 ----------
   只记“网盘里的路径 + 显示信息”，音频仍然按需拉流，不占空间。
   这样加入过一次，下次打开就在列表里，不用重新连、重新选目录。 */
const REMOTE_KEY = 'remoteLib';

function saveRemoteLib() {
  const list = state.tracks
    .filter(t => t.davPath)
    .slice(0, 20000)
    .map(t => ({
      davPath: t.davPath, title: t.title || '', artist: t.artist || '',
      sizeMB: t.sizeMB || 0, format: t.format || '',
    }));
  save(REMOTE_KEY, list);
}

async function restoreRemoteLib() {
  const list = restore(REMOTE_KEY, []);
  if (!Array.isArray(list) || !list.length) return 0;
  const have = new Set(state.tracks.map(t => t.davPath).filter(Boolean));
  const add = list
    .filter(x => x && x.davPath && !have.has(x.davPath))
    .map(x => ({
      artist: x.artist || '', title: x.title || '', tag: '', format: x.format || '',
      sizeMB: x.sizeMB || 0, cat: '网盘', source: '网盘',
      path: 'dd:' + x.davPath, davPath: x.davPath, remote: true,
    }));
  if (!add.length) return 0;
  state.tracks = state.tracks.concat(add);
  state.allTracks = state.allTracks.concat(add);
  document.body.classList.remove('no-tracks');
  el.spacer.style.height = (state.tracks.length * ROW_H) + 'px';
  el.empty.hidden = true;
  renderWindow(true);
  return add.length;
}

/* 启动时静默重连（用上次保存的地址/账号），失效就等用户手动连 */
/* 列目录前确保还在登录态：token 只在内存里，刷新页面后可能没续上。
   这里静默用保存的账号密码重新登录一次，用户不需要进「连接网盘」页面。 */
async function ddEnsure() {
  if (dd.token) return true;
  if (!dd.base) dd.base = restore('ddBase', '');
  if (!dd.base) return false;
  try {
    await ddAutoConnect();
  } catch (e) {}
  return !!dd.token;
}

async function ddAutoConnect() {
  const base = restore('ddBase', '');
  const user = restore('ddUser', 'admin');
  const pass = restore('ddPass', '');
  if (!base || !pass) return false;
  dd.base = base;
  try {
    const res = await ddApi('/api/auth/login', { username: user, password: pass }, false, base);
    dd.token = (res.data || {}).token || '';
    dd.user = user;
    dd.pass = pass;
    if (dd.token) { ddPushAuthToSw(); return true; }
  } catch (e) { /* 忽略 */ }
  return false;
}

/* 重开页面时把手机里的歌装回列表 */
async function restorePhoneLib() {
  if (!phLib.list.length) return;
  const known = new Set(state.tracks.map(t => t.path));
  const add = phLib.list
    .filter(m => !known.has('ph:' + m.fileName))
    .map(phTrack);
  if (!add.length) return;
  state.tracks = state.tracks.concat(add);
  state.allTracks = state.allTracks.concat(add);
  document.body.classList.remove('no-tracks');
  el.spacer.style.height = (state.tracks.length * ROW_H) + 'px';
  el.empty.hidden = true;
  if (el.viewport.scrollTop > state.tracks.length * ROW_H) el.viewport.scrollTop = 0;
  renderWindow(true);
}

/* 手机曲库占用 / 清空 */
async function phoneLibStats() {
  let used = 0;
  try {
    const est = await navigator.storage.estimate();
    used = est.usage || 0;
  } catch (e) {}
  const mb = used / 1048576;
  return `${phLib.list.length} 首 · 约 ${mb < 1 ? '<1' : Math.round(mb)} MB`;
}

async function clearPhoneLib() {
  if (!phLib.list.length) return;
  if (!confirm(`删除手机里存的 ${phLib.list.length} 首？原有文件不受影响。`)) return;
  const names = phLib.list.map(m => m.fileName);
  for (const n of names) {
    try { await phDel('songs', n); } catch (e) {}
    const u = phLib.urls.get(n);
    if (u) URL.revokeObjectURL(u);
    phLib.urls.delete(n);
  }
  const stems = await phKeys('lyrics').catch(() => []);
  for (const k of stems) { try { await phDel('lyrics', k); } catch (e) {} }
  phLib.list = [];
  save('phoneLib', phLib.list);
  state.tracks = state.tracks.filter(t => !t.phone);
  state.allTracks = state.allTracks.filter(t => !t.phone);
  el.spacer.style.height = (state.tracks.length * ROW_H) + 'px';
  if (el.viewport.scrollTop > state.tracks.length * ROW_H) el.viewport.scrollTop = 0;
  renderWindow(true);
  el.meta.textContent = '手机存储已清空';
}

if (el.btnLocal && el.filePicker) {
  el.btnLocal.addEventListener('click', () => el.filePicker.click());
  el.filePicker.addEventListener('change', () => {
    if (el.filePicker.files && el.filePicker.files.length) addLocalFiles(el.filePicker.files);
    el.filePicker.value = '';
  });
}

/* 整个文件夹导入（连同名 .lrc 一起收） */
const folderPicker = document.getElementById('folderPicker');
if (folderPicker) {
  const go = () => folderPicker.click();
  document.querySelectorAll('[data-act="phonefolder"]').forEach(b => b.addEventListener('click', go));
  folderPicker.addEventListener('change', () => {
    if (folderPicker.files && folderPicker.files.length) addLocalFiles(folderPicker.files);
    folderPicker.value = '';
  });
}

/* 手机曲库统计 / 清空 */
/* 网盘缓存占用 / 清空 */
/* 诊断面板：复制给开发者 / 清空 / 强制更新 */
document.querySelectorAll('[data-act="diag"]').forEach(b => {
  b.addEventListener('click', () => {
    const pop = document.getElementById('diagPop');
    if (!pop) return;
    const box = document.getElementById('diagText');
    if (box) box.value = diagText();
    pop.hidden = false;
    settingsOpen(false);
  });
});

(() => {
  const pop = document.getElementById('diagPop');
  if (!pop) return;
  const close = document.getElementById('diagClose');
  if (close) close.addEventListener('click', () => { pop.hidden = true; });

  const copy = document.getElementById('diagCopy');
  if (copy) copy.addEventListener('click', async () => {
    const box = document.getElementById('diagText');
    const text = box ? box.value : diagText();
    try {
      await navigator.clipboard.writeText(text);
      copy.textContent = '已复制';
      setTimeout(() => { copy.textContent = '复制'; }, 1500);
    } catch (e) {
      box.focus(); box.select();
      copy.textContent = '已选中，长按复制';
    }
  });

  const clr = document.getElementById('diagClear');
  if (clr) clr.addEventListener('click', () => {
    diag.errors.length = 0; diag.fetches.length = 0;
    const box = document.getElementById('diagText');
    if (box) box.value = diagText();
  });

  const upd = document.getElementById('diagUpdate');
  if (upd) upd.addEventListener('click', hardUpdate);
})();

document.querySelectorAll('[data-act="ddcache"]').forEach(async b => {
  await ddCacheLoadStats();
  renderCacheStat();
  b.addEventListener('click', async () => {
    if (!ddCache.stats.count) { phToast('还没有缓存'); return; }
    if (!confirm(`清空网盘缓存（${ddCache.stats.count} 首）？本地已存的歌不受影响。`)) return;
    await ddCacheClearAll();
    renderCacheStat();
    phToast('缓存已清空');
  });
});

document.querySelectorAll('[data-act="phonestat"]').forEach(async b => {
  const em = b.querySelector('em');
  if (em) em.textContent = await phoneLibStats();
  b.addEventListener('click', async () => {
    if (confirm('清空手机里已存的歌？（点「取消」只是看看占用）')) await clearPhoneLib();
    if (em) em.textContent = await phoneLibStats();
  });
});

/* ---------- 本地扫描 ----------
   扫描任意本地目录（含挂载的网盘盘符），把音频追加进当前列表。
   服务端只对扫描过的根目录开放 /audio，前端用 abs= 播放。 */

const SCAN_KEY = 'heibai.scanned';

function mergeScanned(tracks) {
  const have = new Set(state.tracks.map(t => t.path));
  const fresh = tracks.filter(t => t && t.path && !have.has(t.path));
  if (!fresh.length) return 0;
  state.tracks = state.tracks.concat(fresh);
  state.allTracks = state.allTracks.concat(fresh);
  el.spacer.style.height = (state.tracks.length * ROW_H) + 'px';
  el.meta.textContent = state.tracks.length + ' 首 · 含扫描 ' + fresh.length + ' 首';
  renderWindow(true);
  return fresh.length;
}

function saveScanned() {
  const scanned = state.tracks.filter(t => t.abs);
  save('scanned', scanned);
}

const SCAN_EXTS = ['mp3', 'wav', 'flac', 'ape', 'm4a'];

function scanSelectedExts() {
  const box = document.getElementById('scanExt');
  if (!box) return [];
  return [...box.querySelectorAll('button.on')].map(b => b.dataset.ext).filter(e => SCAN_EXTS.includes(e));
}

function initScanExt() {
  const box = document.getElementById('scanExt');
  if (!box) return;
  box.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button');
    if (!btn) return;
    const on = box.querySelectorAll('button.on');
    // 至少留一个类型，别让用户全关掉
    if (btn.classList.contains('on') && on.length === 1) return;
    btn.classList.toggle('on');
    save('scanExt', scanSelectedExts());
  });

  const saved = restore('scanExt', null);
  if (Array.isArray(saved) && saved.length) {
    box.querySelectorAll('button').forEach(b => {
      b.classList.toggle('on', saved.includes(b.dataset.ext));
    });
  }
}

async function scanRun() {
  const exts = scanSelectedExts();
  const btn = el.scanGo;
  const stat = document.getElementById('scanStat');
  if (btn) { btn.disabled = true; btn.textContent = '扫描中…'; }
  if (stat) { stat.hidden = false; stat.textContent = '正在遍历所有磁盘，最多 45 秒…'; }

  try {
    const q = '/api/scan?auto=1' + (exts.length ? '&ext=' + encodeURIComponent(exts.join(',')) : '');
    const res = await fetch(q, { cache: 'no-store' }).then(r => r.json());
    if (!res.ok) throw new Error(res.error || '扫描失败');

    const added = mergeScanned(res.tracks || []);
    if (stat) {
      stat.textContent = `扫到 ${res.count} 首，新增 ${added} 首` +
        (res.truncated ? '（已达上限，先扫到这些）' : '');
    }
  } catch (e) {
    if (stat) stat.textContent = '扫描失败：' + (e.message || e);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '扫描全部磁盘'; }
  }
}

if (el.scanGo) el.scanGo.addEventListener('click', scanRun);
initScanExt();


if (el.scanClear) {
  el.scanClear.addEventListener('click', () => {
    const before = state.tracks.length;
    state.tracks = state.tracks.filter(t => !t.abs);
    state.allTracks = state.allTracks.filter(t => !t.abs);
    el.spacer.style.height = (state.tracks.length * ROW_H) + 'px';
    el.meta.textContent = state.tracks.length + ' 首';
    save('scanned', []);
    renderWindow(true);
    el.scanStat.hidden = false;
    el.scanStat.textContent = '已移除 ' + (before - state.tracks.length) + ' 首扫描曲目';
  });
}

document.addEventListener('pointerdown', (ev) => {
  if (!el.scanPop || el.scanPop.hidden) return;
  if (el.scanPop.contains(ev.target) || el.btnScan.contains(ev.target)) return;
  el.scanPop.hidden = true;
  el.btnScan.classList.remove('on');
});

/* ---------- 导入歌单 ----------
   拉别家平台的歌单，和本地曲库对账：
   点「已有」的行直接播；缺失的给出网盘搜索关键词。 */

const imp = {
  btn: document.getElementById('btnImport'),
  pop: document.getElementById('importPop'),
  close: document.getElementById('importClose'),
  url: document.getElementById('importUrl'),
  go: document.getElementById('importGo'),
  file: document.getElementById('importFile'),
  tpl: document.getElementById('importTpl'),
  tip: document.getElementById('importTip'),
  stat: document.getElementById('importStat'),
  list: document.getElementById('importList'),
  foot: document.getElementById('importFoot'),
  txt: document.getElementById('importTxt'),
  miss: document.getElementById('importMiss'),
  lastUrl: '',
  lastResult: null,
};

const IMP_LABEL = { have: '已有', maybe: '疑似', miss: '缺失' };

function impOpen(show) {
  imp.pop.hidden = !show;
  imp.btn.classList.toggle('on', show);
  if (show) {
    el.fxPop.hidden = true;
    el.btnFx.classList.remove('on');
    imp.url.focus();
  }
}

function impStatText(res) {
  const s = res.stats || {};
  imp.stat.innerHTML = '';
  const line = document.createElement('div');
  line.append(res.name + ' · 共 ' + res.count + ' 首 · ');
  [['已有', s.have], ['疑似', s.maybe], ['缺失', s.miss]].forEach(([k, v], i) => {
    if (i) line.append(' · ');
    const b = document.createElement('b');
    b.textContent = k + ' ' + (v || 0);
    line.append(b);
  });
  imp.stat.append(line);
  imp.stat.hidden = false;
}

function impRow(song) {
  const row = document.createElement('div');
  row.className = 'imp-row ' + song.status;

  const badge = document.createElement('span');
  badge.className = 'imp-badge';
  badge.textContent = IMP_LABEL[song.status] || '';
  row.append(badge);

  const main = document.createElement('div');
  main.className = 'imp-main';
  const title = document.createElement('div');
  title.className = 'imp-title';
  title.textContent = song.title || '(无标题)';
  title.title = song.title || '';
  const sub = document.createElement('div');
  sub.className = 'imp-sub';
  if (song.status === 'have') {
    sub.textContent = [song.libArtist, song.libTitle].filter(Boolean).join(' - ');
  } else {
    sub.textContent = song.keyword;
  }
  main.append(title, sub);
  row.append(main);

  if (song.status === 'have') {
    row.title = '点击播放';
    row.addEventListener('click', () => {
      const i = state.tracks.findIndex((t) => t.path === song.path);
      if (i < 0) return;
      scrollToIndex(i);
      playIndex(i, { autoplay: true });
    });
  } else {
    const copy = document.createElement('button');
    copy.className = 'imp-copy';
    copy.textContent = '复制';
    copy.title = '复制网盘搜索关键词';
    copy.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      try {
        await navigator.clipboard.writeText(song.keyword);
        copy.textContent = '已复制';
      } catch (_) {
        copy.textContent = '复制失败';
      }
      setTimeout(() => { copy.textContent = '复制'; }, 1200);
    });
    row.append(copy);
  }
  return row;
}

async function impRun() {
  const url = (imp.url.value || '').trim();
  if (!url) return imp.url.focus();

  imp.go.disabled = true;
  imp.go.textContent = '导入中';
  imp.tip.textContent = '正在抓歌单并比对曲库…';
  imp.list.innerHTML = '';
  imp.stat.hidden = true;
  imp.foot.hidden = true;

  try {
    const res = await fetch('/api/playlist?url=' + encodeURIComponent(url)).then((r) => r.json());
    if (!res.ok) {
      imp.tip.textContent = res.error || '导入失败';
      return;
    }
    imp.lastUrl = url;
    impShow(res, '点「已有」的歌直接播放；其余可按关键词去网盘找');
  } catch (err) {
    imp.tip.textContent = '请求失败：' + err.message;
  } finally {
    imp.go.disabled = false;
    imp.go.textContent = '导入';
  }
}

/* ---------- CSV ---------- */
function impShow(res, tipText) {
  imp.lastResult = res;
  imp.tip.textContent = tipText;
  impStatText(res);

  imp.list.innerHTML = '';
  const frag = document.createDocumentFragment();
  res.songs.forEach((s) => frag.append(impRow(s)));
  imp.list.append(frag);

  imp.foot.hidden = !res.songs.length;
  if (imp.miss) imp.miss.hidden = (res.stats.miss + res.stats.maybe) === 0;
}

/** 宽松 CSV 解析：支持引号、CRLF、BOM */
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQuote = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuote) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuote = false;
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') inQuote = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (ch !== '\r') field += ch;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.some(c => String(c).trim() !== ''));
}

const HEAD_ARTIST = /^(歌手|艺人|artist|sing(er)?|作者)$/i;
const HEAD_TITLE = /^(歌名|歌曲|曲名|标题|title|song|name)$/i;
const HEAD_FILE = /^(文件|路径|file|path)$/i;

/** 从 CSV 文本里抽出 [{artist,title}]，并返回识别到的列名 */
function csvToSongs(text) {
  const rows = parseCsv(text.replace(/^\ufeff/, ''));
  if (!rows.length) return { songs: [], note: '' };

  let artistCol = -1, titleCol = -1, fileCol = -1, start = 0;
  const head = rows[0].map(c => String(c).trim());
  head.forEach((c, i) => {
    if (titleCol < 0 && HEAD_TITLE.test(c)) titleCol = i;
    if (artistCol < 0 && HEAD_ARTIST.test(c)) artistCol = i;
    if (fileCol < 0 && HEAD_FILE.test(c)) fileCol = i;
  });

  const hasHeader = titleCol >= 0 || artistCol >= 0;
  if (hasHeader) start = 1;

  // 有「文件」列就直接从路径里取歌手/歌名（这是我们自己导出的格式）
  const songs = [];
  for (let r = start; r < rows.length; r++) {
    const row = rows[r];
    let artist = artistCol >= 0 ? String(row[artistCol] || '').trim() : '';
    let title = titleCol >= 0 ? String(row[titleCol] || '').trim() : '';

    if (!title && fileCol >= 0) {
      const p = String(row[fileCol] || '').trim();
      if (p) {
        const base = p.split(/[\\/]/).pop().replace(/\.[^.]+$/, '');
        const m = base.match(/^(.+?)\s*[-–]\s*(.+)$/);
        if (m) { artist = artist || m[1].trim(); title = m[2].trim(); }
        else title = base;
      }
    }
    if (!title && !hasHeader) {
      // 无表头：默认「歌手,歌名」，只有一列时当歌名
      if (row.length >= 2) { artist = String(row[0] || '').trim(); title = String(row[1] || '').trim(); }
      else title = String(row[0] || '').trim();
    }
    if (title) songs.push({ artist, title });
  }

  const note = hasHeader
    ? '按表头识别：歌名=' + (titleCol >= 0 ? head[titleCol] : '—') + '，歌手=' + (artistCol >= 0 ? head[artistCol] : '—')
    : '无表头，按「歌手,歌名」两列读取';
  return { songs, note };
}

async function impCsvFile(file) {
  imp.tip.textContent = '正在读取 ' + file.name + '…';
  imp.list.innerHTML = '';
  imp.stat.hidden = true;
  imp.foot.hidden = true;
  imp.lastUrl = '';

  let text;
  try {
    text = await file.text();
  } catch (e) {
    imp.tip.textContent = '读文件失败：' + (e.message || e);
    return;
  }

  const { songs, note } = csvToSongs(text);
  if (!songs.length) {
    imp.tip.textContent = '这个 CSV 里没找到歌名。需要包含「歌名」和「歌手」两列，或至少一列歌名。';
    return;
  }

  imp.tip.textContent = note + '，共 ' + songs.length + ' 条，正在比对曲库…';
  try {
    const res = await fetch('/api/match', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: file.name.replace(/\.csv$/i, ''), songs }),
    }).then(r => r.json());
    if (!res.ok) {
      imp.tip.textContent = res.error || '比对失败';
      return;
    }
    impShow(res, note + ' · 点「已有」直接播放，其余按关键词去网盘找');
  } catch (e) {
    imp.tip.textContent = '比对失败：' + (e.message || e);
  }
}

function csvEscape(v) {
  const s = String(v == null ? '' : v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function impDownloadCsv(onlyMiss) {
  const res = imp.lastResult;
  if (!res) return;
  const rows = onlyMiss
    ? res.songs.filter(s => s.status !== 'have')
    : res.songs;

  const lines = [['序号', '状态', '歌名', '歌手', '匹配度', '匹配方式',
                  '曲库文件', '库内歌名', '库内歌手', '网盘关键词'].join(',')];
  rows.forEach((s, i) => {
    lines.push([
       i + 1, IMP_LABEL[s.status] || s.status, s.title, s.artist, s.score, s.why,
       s.path, s.libTitle, s.libArtist, s.keyword,
    ].map(csvEscape).join(','));
  });

  const blob = new Blob(['\ufeff' + lines.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  const base = (res.name || 'playlist').replace(/[\\/:*?"<>|]/g, '_');
  a.href = URL.createObjectURL(blob);
  a.download = base + (onlyMiss ? '_缺失.csv' : '_对账.csv');
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
}

function impDownloadTemplate() {
  const lines = ['歌手,歌名', '周杰伦,晴天', '蔡健雅,越来越不懂'];
  const blob = new Blob(['\ufeff' + lines.join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = '歌单模板.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 3000);
}

imp.btn.addEventListener('click', () => {
  const show = imp.pop.hidden;
  impOpen(show);
  if (show && !imp.lastUrl && !imp.url.value) imp.url.value = restore('importUrl', '');
});

imp.close.addEventListener('click', () => impOpen(false));
imp.go.addEventListener('click', impRun);
imp.url.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') impRun();
});

imp.txt.addEventListener('click', () => {
  if (!imp.lastResult) return;
  if (imp.lastUrl) save('importUrl', imp.lastUrl);
  impDownloadCsv(false);
});

if (imp.miss) {
  imp.miss.addEventListener('click', () => impDownloadCsv(true));
}

if (imp.file) {
  imp.file.addEventListener('change', () => {
    const f = imp.file.files && imp.file.files[0];
    if (f) impCsvFile(f);
    imp.file.value = '';      // 允许重复选同一个文件
  });
}

if (imp.tpl) {
  imp.tpl.addEventListener('click', impDownloadTemplate);
}

document.addEventListener('click', (ev) => {
  if (imp.pop.hidden) return;
  if (imp.pop.contains(ev.target) || imp.btn.contains(ev.target)) return;
  impOpen(false);
});

el.btnFx.addEventListener('click', () => {
  if (!el.fxPop.hidden) impOpen(false);
});

/* ============================================================
   3D 空间音效：PannerNode(HRTF) 把声音放到固定/绕转的位置
   干路与空间化路交叉淡入，关掉时完全旁路，不损失原声。
   ============================================================ */
const SPACE_KEY = 'heibai.space';
const space = { on: false, az: -30, dist: 2, elev: 0, speed: 0, phase: 0 };
let spaceTimer = null;

function spaceSave() { save('space', space); }

function applySpace() {
  const n = fx.nodes;
  if (!n || !n.panner) return;

  n.dry3d.gain.value = space.on ? 0.15 : 1;
  n.wet3d.gain.value = space.on ? 1 : 0;
  if (!space.on) return;

  // 位置计算在 fx-core.js，验收页用同一份
  fxSetPanner(n, fx.ctx, space.az + space.phase, space.elev, space.dist);
}

function spaceRenderPad() {
  if (!el.spaceDot) return;
  const r = 90;                                  // 圆盘半径（px）
  const maxDist = 8;
  const ratio = Math.min(1, Math.max(0, (space.dist - 1) / (maxDist - 1)));
  const rad = (space.az + space.phase) * Math.PI / 180;
  const x = Math.sin(rad) * ratio * (r - 14);
  const y = -Math.cos(rad) * ratio * (r - 14);
  el.spaceDot.style.left = (50 + (x / r) * 50) + '%';
  el.spaceDot.style.top = (50 + (y / r) * 50) + '%';

  if (el.spaceDistVal) el.spaceDistVal.textContent = space.dist.toFixed(1) + ' m';
  if (el.spaceElevVal) el.spaceElevVal.textContent = space.elev + '°';
  if (el.spaceSpeedVal) el.spaceSpeedVal.textContent = space.speed ? space.speed + '°/s' : '关';
}

function spaceLoop() {
  if (spaceTimer) { clearInterval(spaceTimer); spaceTimer = null; }
  if (!space.on || !space.speed) return;
  let last = performance.now();
  spaceTimer = setInterval(() => {
    const now = performance.now();
    const dt = Math.min(0.2, (now - last) / 1000);
    last = now;
    space.phase = (space.phase + space.speed * dt) % 360;
    applySpace();
    spaceRenderPad();
  }, 50);
}

if (el.spacePad) {
  const setFromEvent = (ev) => {
    const rect = el.spacePad.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const dx = ev.clientX - cx;
    const dy = ev.clientY - cy;
    const r = rect.width / 2 - 14;
    const len = Math.min(1, Math.hypot(dx, dy) / r);
    space.dist = Math.round((1 + len * 7) * 2) / 2;      // 1–8m
    space.az = Math.atan2(dx, -dy) * 180 / Math.PI;      // 前=0，右=+90
    space.phase = 0;
    if (el.spaceDist) el.spaceDist.value = String(space.dist);
    applySpace();
    spaceRenderPad();
    spaceSave();
  };

  let dragging = false;
  el.spacePad.addEventListener('pointerdown', (ev) => {
    dragging = true;
    el.spacePad.setPointerCapture && el.spacePad.setPointerCapture(ev.pointerId);
    setFromEvent(ev);
  });
  el.spacePad.addEventListener('pointermove', (ev) => { if (dragging) setFromEvent(ev); });
  window.addEventListener('pointerup', () => { dragging = false; });
}

if (el.spaceOn) {
  el.spaceOn.addEventListener('change', () => {
    space.on = el.spaceOn.checked;
    ensureAudioGraph();
    applySpace();
    spaceLoop();
    spaceRenderPad();
    spaceSave();
  });
}

if (el.spaceDist) {
  el.spaceDist.addEventListener('input', () => {
    space.dist = Number(el.spaceDist.value);
    applySpace(); spaceRenderPad(); spaceSave();
  });
}
if (el.spaceElev) {
  el.spaceElev.addEventListener('input', () => {
    space.elev = Number(el.spaceElev.value);
    applySpace(); spaceRenderPad(); spaceSave();
  });
}
if (el.spaceSpeed) {
  el.spaceSpeed.addEventListener('input', () => {
    space.speed = Number(el.spaceSpeed.value);
    spaceLoop(); spaceRenderPad(); spaceSave();
  });
}

if (el.btnSpace) {
  el.btnSpace.addEventListener('click', () => {
    el.spacePop.hidden = !el.spacePop.hidden;
    el.btnSpace.classList.toggle('on', !el.spacePop.hidden);
    if (!el.spacePop.hidden) {
      el.fxPop.hidden = true;
      el.btnFx.classList.remove('on');
      spaceRenderPad();
    }
  });
}

document.addEventListener('pointerdown', (ev) => {
  if (!el.spacePop || el.spacePop.hidden) return;
  if (el.spacePop.contains(ev.target) || el.btnSpace.contains(ev.target)) return;
  el.spacePop.hidden = true;
  el.btnSpace.classList.remove('on');
});

(() => {
  const saved = restore('space', null);
  if (saved && typeof saved === 'object') {
    Object.keys(space).forEach(k => {
      if (saved[k] !== undefined) space[k] = saved[k];
    });
  }
  if (el.spaceOn) el.spaceOn.checked = !!space.on;
  if (el.spaceDist) el.spaceDist.value = String(space.dist);
  if (el.spaceElev) el.spaceElev.value = String(space.elev);
  if (el.spaceSpeed) el.spaceSpeed.value = String(space.speed);
  spaceRenderPad();
  if (space.on) spaceLoop();
})();

/* ============================================================
   语音播放（Voice Recognition）
   浏览器用 Web Speech API 做识别，指令本地解析，不上传曲库信息。
   支持：播放/暂停、上下首、音量、播放模式、按歌名或歌手点播。
   ============================================================ */
/* ============================================================
   离线语音识别（vosk-browser / WASM）
   —— 参考 D:\AI\ZCode\参考\VR 的方案：
   Chrome 自带 SpeechRecognition 要把音频送到 Google 服务器，国内基本没结果
   （表现就是"麦克风有电平但一个字母都不出"）。这里改成纯本地推理：
   识别库 vosk.js（wasm 内联）和中文小模型都随包发布，音频不出设备。
   ============================================================ */
/* ============================================================
   语音识别（离线 vosk-browser / WASM）
   设计原则（按 D:\AI\ZCode\参考\VR 的可靠做法）：
   · 一次点击 = 一个会话：麦克风 / AudioContext / 识别器都只建一次，
     说完一句只取最终结果，继续用同一个流听下一句，绝不重建。
   · 不开词表（grammar）：曲库 4000+ 首时词表会把所有语音强行归到词表里 → 识别错。
   · 没有唤醒词：只能按「语音」键说话。
   · 识别结果只走播放器指令白名单，网页内不存在任何拨号路径。
   ============================================================ */
const VOSK_LIB = 'assets/vendor/vosk.js';
/* 模型 41.9MB 超出 GitHub 单文件上传上限，切成 3 片存放，运行时拼接 */
const VOSK_PARTS = [
  'assets/model/vosk-model-part1.bin',
  'assets/model/vosk-model-part2.bin',
  'assets/model/vosk-model-part3.bin',
];
const VOSK_MODEL = 'vosk-model-small-cn.tar.gz';   // 缓存键
const VOSK_CACHE = 'hb-vosk-model-v1';

const vsk = {
  lib: false, model: null, ready: false, busy: false,
  rec: null, ctx: null, stream: null, proc: null, mute: null,
  active: false, finalizing: false, gotText: false, pending: false, abort: false, parts: [], flushTimer: null,
  lastActivity: 0,
  vad: { speech: false, silence: 0, gotAny: false, startAt: 0 },
};

function vskStatus(text, kind) {
  const bar = document.getElementById('vskStat');
  if (bar) { bar.textContent = text; bar.dataset.kind = kind || ''; }
  if (el.voiceText && text) el.voiceText.textContent = text;
}

function vskLoadScript(src) {
  return new Promise((res, rej) => {
    const t = document.createElement('script');
    t.src = src;
    t.onload = res;
    t.onerror = () => rej(new Error('识别库加载失败'));
    document.head.appendChild(t);
  });
}

/* 模型：Cache Storage 优先，否则分片下载（只下一次） */
async function vskFetchModel(onProgress) {
  let cache = null;
  try { cache = await caches.open(VOSK_CACHE); } catch (e) {}
  if (cache) {
    const hit = await cache.match(VOSK_MODEL);
    if (hit) { onProgress(1, 0, true); return await hit.blob(); }
  }
  const chunks = [];
  let got = 0;
  const DENOM = 42 * 1024 * 1024;
  for (const url of VOSK_PARTS) {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error('模型分片读取失败 HTTP ' + resp.status);
    const reader = resp.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      onProgress(Math.min(1, got / DENOM), got, false);
    }
  }
  const blob = new Blob(chunks, { type: 'application/gzip' });
  if (cache) cache.put(VOSK_MODEL, new Response(blob)).catch(() => {});
  return blob;
}

async function vskInit() {
  if (vsk.ready) return true;
  if (vsk.busy) {
    for (let i = 0; i < 300 && vsk.busy; i++) await new Promise(r => setTimeout(r, 200));
    return vsk.ready;
  }
  vsk.busy = true;
  try {
    if (!vsk.lib) {
      vskStatus('正在加载语音识别库…');
      await vskLoadScript(VOSK_LIB);
      if (!window.Vosk) throw new Error('识别库没加载出来');
      vsk.lib = true;
    }
    vskStatus('正在准备中文模型（首次约 42MB，只需一次）…');
    const blob = await vskFetchModel((r, bytes, cached) => {
      if (cached) { vskStatus('正在加载已缓存的模型…'); return; }
      vskStatus('下载模型中 ' + Math.round(r * 100) + '%（' + Math.round(bytes / 1048576) + 'MB）');
    });

    vskStatus('正在把模型载入内存（十几秒）…');
    const url = URL.createObjectURL(blob);
    const model = await Vosk.createModel(url);
    await new Promise((res, rej) => {
      if (model.ready) return res();
      const timer = setTimeout(() => rej(new Error('模型加载超时')), 180000);
      model.on('load', m => { clearTimeout(timer); m.result ? res() : rej(new Error('模型加载失败')); });
      model.on('error', m => { clearTimeout(timer); rej(new Error(m.error || '模型错误')); });
    });
    vsk.model = model;
    vsk.ready = true;
    vskStatus('语音引擎就绪', 'ok');
    renderVskStat();
    return true;
  } catch (e) {
    vskStatus('语音引擎初始化失败：' + (e.message || e), 'err');
    renderVskStat();
    return false;
  } finally {
    vsk.busy = false;
  }
}

/* 任意采样率 → 16k（线性插值） */
function vskDownsample(f32, rate) {
  if (rate === 16000) return f32;
  const ratio = rate / 16000;
  const n = Math.floor(f32.length / ratio);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, f32.length - 1);
    const f = pos - i0;
    out[i] = f32[i0] * (1 - f) + f32[i1] * f;
  }
  return out;
}

/* ---------- 反馈音（现场合成） ---------- */
let beepCtx = null;

function vskBeep(kind) {
  try {
    if (!beepCtx) beepCtx = new (window.AudioContext || window.webkitAudioContext)();
    const ctx = beepCtx;
    if (ctx.state !== 'running') ctx.resume().catch(() => {});
    const now = ctx.currentTime;
    const play = (freq, at, dur, gain) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, now + at);
      g.gain.exponentialRampToValueAtTime(gain, now + at + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, now + at + dur);
      o.connect(g).connect(ctx.destination);
      o.start(now + at);
      o.stop(now + at + dur + 0.02);
    };
    if (kind === 'ok') { play(880, 0, 0.08, 0.22); play(1320, 0.1, 0.1, 0.2); }
    else if (kind === 'fail') { play(380, 0, 0.1, 0.2); play(260, 0.12, 0.14, 0.18); }
    else { play(520, 0, 0.09, 0.16); }
  } catch (e) {}
}

/* 只修少量固定错字，不做全局编辑距离（那会误伤「下一首/上一首」） */
const VOICE_TYPOS = {
  '下一手': '下一首', '下一受': '下一首', '下一寿': '下一首', '下一收': '下一首',
  '下首': '下一首', '上一手': '上一首', '大生一点': '大声一点', '小生一点': '小声一点',
  '暂停播放': '暂停', '停止播放': '暂停',
};

function voiceTypoFix(text) {
  const t = String(text || '').replace(/[\s，。！？、,.!?~～]/g, '');
  return VOICE_TYPOS[t] || t;
}

/* 识别器：全生命周期只建一次，**绝不 remove()**
   （实测 remove 之后 worker 状态会乱，后续再建也收不到结果 —— 正是“第二次就废”） */
function vskMakeRec() {
  if (vsk.rec) return vsk.rec;
  const rec = new vsk.model.KaldiRecognizer(16000);
  rec.on('partialresult', m => {
    const t = (m.result && m.result.partial) || '';
    if (t) {
      vsk.gotText = true;
      vskTouch();
      voiceShow._gotResult = true;
      if (el.voiceText) el.voiceText.textContent = '听到：' + t;
    }
  });
  rec.on('result', m => {
    const t = (m.result && m.result.text) || '';
    if (t) {
      /* 识别器自己会断句（“下一首”常被切成“下一”+“首”）。
         先攒着，等 VAD 确认整句说完再一起执行。 */
      vsk.parts.push(t);
      vsk.gotText = true;
      vskTouch();
      if (vsk.finalizing) vskFlush();
      else vskScheduleFlush();          // 识别器已经断句，再给 0.8s 看有没有后半句
    } else if (vsk.finalizing && !vsk.parts.length) {
      vskNoText();
    }
  });
  rec.on('error', m => vskStatus('识别出错：' + (m.error || ''), 'err'));
  vsk.rec = rec;
  return rec;
}

function vskTouch() { vsk.lastActivity = Date.now(); }

/* 喂音频：麦克风回调与离线测试都走这里 */
function vskPush(chunk) {
  if (!vsk.active || vsk.finalizing) return;
  if (!vsk.pending) vsk.pending = true;      // 有音频进来＝这一句还没出结果
  try { vsk.rec.acceptWaveformFloat(chunk, 16000); } catch (e) {}

  let sum = 0;
  for (let i = 0; i < chunk.length; i++) sum += chunk[i] * chunk[i];
  const rms = Math.sqrt(sum / chunk.length);

  const bar = document.getElementById('voiceLevel');
  if (bar) bar.style.width = Math.min(100, Math.round(rms * 700)) + '%';
  if (rms > 0.012) vskTouch();

  if (rms > 0.02) { vsk.vad.speech = true; vsk.vad.silence = 0; vsk.vad.gotAny = true; }
  else if (vsk.vad.speech) { vsk.vad.silence += (chunk.length / 16000) * 1000; }

  const tooLong = Date.now() - vsk.vad.startAt > 12000;
  if (vsk.vad.gotAny && (vsk.vad.silence > 1200 || tooLong)) vskFinalize();
}

function vskFeed(ev) {
  const buf = ev.inputBuffer;
  vskPush(vskDownsample(buf.getChannelData(0), buf.sampleRate));
}

/* 一句说完：只取最终结果，不停麦克风，继续听下一句 */
function vskFinalize() {
  if (vsk.flushTimer) { clearTimeout(vsk.flushTimer); vsk.flushTimer = null; }
  if (vsk.finalizing) return;
  if (!vsk.pending && !vsk.parts.length) return;   // 没说过话
  vsk.finalizing = true;
  vskStatus('识别中…');
  const hadParts = vsk.parts.length > 0;
  try { vsk.rec.retrieveFinalResult(); } catch (e) {}
  setTimeout(() => {
    if (!vsk.finalizing) return;
    if (vsk.parts.length) vskFlush();    // 已有内容：给 0.6s 收尾就执行
    else vskNoText();                    // 确实一个字都没识别出来
  }, hadParts ? 600 : 2500);
}

/* 识别器自己断句后，等 0.8s 没有新片段就执行；
   这样「下一首」被切成「下一」+「首」时能拼回去，又不用等 VAD 的 1.2s。 */
function vskScheduleFlush() {
  if (vsk.flushTimer) clearTimeout(vsk.flushTimer);
  vsk.flushTimer = setTimeout(() => {
    vsk.flushTimer = null;
    if (!vsk.active || !vsk.parts.length) return;
    vskFlush();
  }, 800);
}

/* 把本句攒下的片段拼起来执行 */
function vskFlush() {
  if (!vsk.parts.length) { vskNoText(); return; }
  const text = vsk.parts.join('');
  vsk.parts.length = 0;
  vsk.pending = false;
  vsk.finalizing = false;
  vskHandleResult(text);
}

/* 一句没识别出文字：提示音 + 重置 VAD + 继续听 */
function vskNoText() {
  vsk.finalizing = false;
  vsk.pending = false;
  vsk.vad = { speech: false, silence: 0, gotAny: false, startAt: Date.now() };
  vskTouch();
  vskBeep('fail');
  vskStatus('没听清，再说一次…', 'err');
  const bar = document.getElementById('voiceLevel');
  if (bar) bar.style.width = '0%';
}

/* 识别文字 → 指令 */
function vskHandleResult(text) {
  const clean = voiceTypoFix(text);
  vsk.pending = false;
  vsk.finalizing = false;
  vsk.gotText = !!clean;
  if (clean && el.voiceText) el.voiceText.textContent = '听到：' + clean;

  let acted = false;
  try { acted = vskDispatch(clean); } catch (e) { console.warn(e); }

  if (acted === true) {
    vskEndSession('已执行：' + clean, 'ok');
    return;
  }
  // 没听懂 / 曲库没这首：提示音 + 继续听（同一路麦克风）
  vsk.vad = { speech: false, silence: 0, gotAny: false, startAt: Date.now() };
  vsk.gotText = false;
  vskTouch();
  vskBeep('fail');
  vskStatus('没找到这个指令，继续说…', 'err');
}

/* 文字 → 动作；true=执行了，false=没听懂 */
function vskDispatch(text) {
  const t = voiceTypoFix(text);
  if (!t) return false;

  const cmd = parseVoiceCommand(t);
  if (!cmd || cmd.action === 'none') return false;

  // 歌手清单（≥3 首且不是精确歌名）—— 用解析出来的「纯查询词」，别把「播放/的歌」带进去
  const q = cmd.value || t;
  const hits = voiceArtistHits(q);
  const qpy = pySyls(voiceNorm(q));
  const titleHit = state.tracks.some(x => {
    if (voiceNorm(x.title) === voiceNorm(q)) return true;
    const py = pyOfTrack(x);
    return !!(qpy && py && py.t && sylSame(qpy, py.t));
  });
  if (hits.length >= 3 && !titleHit) {
    voiceShowArtistList(hits[0].track.artist || q, hits, q);
    return true;
  }

  if (cmd.action === 'search' && !voiceFind(q).length) return false;

  voiceExecute(t);
  return true;
}

/* ---------- 会话：开/关 ---------- */
async function vskStart() {
  // 进语音先停音乐（每次都要停，放在所有判断之前）
  if (!el.audio.paused) { try { el.audio.pause(); } catch (e) {} }

  if (vsk.active) return true;

  /* 必须先把语音条亮出来：首次要下 42MB 模型，不显示进度的话
     用户只会看到“音乐停了、别的没反应”（线上实测过）。 */
  vsk.abort = false;
  voiceShow('准备语音…', '首次使用要下载中文模型（约 42MB，只下一次），请稍候');
  if (el.btnVoice) el.btnVoice.classList.add('on');

  const ready = await vskInit();
  if (vsk.abort) { if (el.btnVoice) el.btnVoice.classList.remove('on'); return false; }
  if (!ready) {
    vskStatus('语音引擎没起来：检查网络后再点一次「语音」', 'err');
    if (el.btnVoice) el.btnVoice.classList.remove('on');
    setTimeout(() => { if (!vsk.active && el.voiceBar) el.voiceBar.hidden = true; }, 9000);
    return false;
  }
  if (vsk.abort) { if (el.btnVoice) el.btnVoice.classList.remove('on'); return false; }

  vskStatus('正在开麦克风…');
  let stream;
  try {
    /* 部分安卓浏览器把授权弹窗关掉后 getUserMedia 会一直挂着不返回，
       不加超时就会永远停在“正在开麦克风…”。 */
    stream = await Promise.race([
      navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('等待麦克风授权超时')), 15000)),
    ]);
  } catch (e) {
    vskStatus('麦克风打不开：' + (e.message || e) + '（请在浏览器设置里允许麦克风）', 'err');
    if (el.btnVoice) el.btnVoice.classList.remove('on');
    setTimeout(() => { if (!vsk.active && el.voiceBar) el.voiceBar.hidden = true; }, 9000);
    return false;
  }

  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const src = ctx.createMediaStreamSource(stream);
  const proc = ctx.createScriptProcessor(4096, 1, 1);
  const mute = ctx.createGain();
  mute.gain.value = 0;
  src.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
  proc.onaudioprocess = vskFeed;

  vsk.stream = stream;
  vsk.ctx = ctx;
  vsk.proc = proc;
  vsk.mute = mute;

  vskMakeRec();
  vsk.active = true;
  vsk.finalizing = false;
  vsk.gotText = false;
  vsk.pending = false;
  vsk.parts.length = 0;
  if (vsk.flushTimer) { clearTimeout(vsk.flushTimer); vsk.flushTimer = null; }
  vsk.vad = { speech: false, silence: 0, gotAny: false, startAt: Date.now() };
  vskTouch();
  voiceMeter.gotSound = false;
  voiceMeter._nudged = false;

  if (el.voiceHint) el.voiceHint.textContent = VOICE_HINT;
  vskStatus('在听…说完停一下就会执行');
  if (el.btnVoice) el.btnVoice.classList.add('on');
  return true;
}

function vskEndSession(msg, beep) {
  vsk.active = false;
  vsk.finalizing = false;
  vsk.pending = false;
  vsk.parts.length = 0;
  if (vsk.flushTimer) { clearTimeout(vsk.flushTimer); vsk.flushTimer = null; }
  if (vsk.proc) { vsk.proc.onaudioprocess = null; try { vsk.proc.disconnect(); } catch (e) {} vsk.proc = null; }
  if (vsk.mute) { try { vsk.mute.disconnect(); } catch (e) {} vsk.mute = null; }
  if (vsk.stream) { vsk.stream.getTracks().forEach(t => t.stop()); vsk.stream = null; }
  if (vsk.ctx) { try { vsk.ctx.close(); } catch (e) {} vsk.ctx = null; }
  const bar = document.getElementById('voiceLevel');
  if (bar) bar.style.width = '0%';
  if (msg) vskStatus(msg, 'ok');
  if (beep) vskBeep(beep);
  setTimeout(() => {
    voiceHide();
    if (el.btnVoice) el.btnVoice.classList.remove('on');
  }, 420);
}

function vskStop() { vskEndSession('', ''); }

/* 10 秒没有语音 → 自动退出（全局看门狗，不依赖 listening 状态） */
setInterval(() => {
  if (!vsk.active || vsk.finalizing) return;
  if (Date.now() - (vsk.lastActivity || Date.now()) >= 10000) {
    vskEndSession('10 秒没听到说话，已退出语音', 'timeout');
  }
}, 500);

const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
const VOICE_HINT = '可以说：播放晴天 / 下一首 / 大声一点 / 随机播放（说完停一下即执行）';
const voiceState = { rec: null, listening: false, cands: [] };

/* ================= 拼音层（离线同音纠错） =================
   识别听错字时（消愁→小丑、半吨兄弟→半蹲兄弟），拼音往往还是对的。
   表在 assets/vendor/hb-pinyin.js（约 54KB，纯本地）。 */
function pySyls(str) {
  if (!window.HBPin) return null;
  return HBPin.syls(String(str || ''));
}
function pyKey(str) {
  const a = pySyls(str);
  if (!a) return '';
  return a.map(r => r[0]).join('');
}
/* 同一位置：任一种读音相同即可 */
function sylEq(x, y) {
  for (let i = 0; i < x.length; i++) if (y.indexOf(x[i]) >= 0) return true;
  return false;
}
/* 音节级编辑距离（替换/增/删），超过 max 就提前返回 */
function sylDist(a, b, max) {
  const n = a.length, m = b.length;
  if (Math.abs(n - m) > max) return max + 1;
  let prev = new Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    const cur = new Array(m + 1);
    cur[0] = i;
    let rowMin = i;
    for (let j = 1; j <= m; j++) {
      const sub = sylEq(a[i - 1], b[j - 1]) ? 0 : 1;
      const v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + sub);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[m];
}
/* b 是否为 a 的连续片段 */
function sylInside(short, long) {
  if (!short.length || short.length > long.length) return false;
  for (let i = 0; i + short.length <= long.length; i++) {
    let ok = true;
    for (let k = 0; k < short.length; k++) {
      if (!sylEq(short[k], long[i + k])) { ok = false; break; }
    }
    if (ok) return true;
  }
  return false;
}
function sylSame(a, b) { return a.length === b.length && sylInside(a, b); }

/* 曲库拼音缓存：按 track 对象缓存，曲库换了自动失效 */
let pyTrackCache = new WeakMap();
function pyOfTrack(t) {
  if (!t) return null;
  let v = pyTrackCache.get(t);
  if (v) return v;
  v = { t: pySyls(voiceNorm(t.title)), a: pySyls(voiceNorm(t.artist)) };
  pyTrackCache.set(t, v);
  return v;
}

/* ---------- 别名学习：听错过的词 → 用户实际选的歌 ---------- */
const ALIAS_KEY = 'hb-voice-alias';
let voiceAlias = (() => {
  try { return JSON.parse(localStorage.getItem(ALIAS_KEY) || '{}') || {}; } catch (e) { return {}; }
})();
function aliasSave(heard, title) {
  const k = voiceNorm(voiceClean(heard || ''));
  const v = voiceNorm(title || '');
  if (!k || !v || k === v || k.length < 2) return;
  if (voiceAlias[k] === v) return;
  voiceAlias[k] = v;
  const keys = Object.keys(voiceAlias);
  if (keys.length > 300) delete voiceAlias[keys[0]];
  try { localStorage.setItem(ALIAS_KEY, JSON.stringify(voiceAlias)); } catch (e) {}
}

function voiceNorm(s) {
  return String(s || '').toLowerCase()
    .replace(/[\s\-_·・,，.。、!！?？:：;；'"“”‘’()（）\[\]【】<>《》~～&+*/\\|]/g, '');
}

function voiceShow(text, hint) {
  if (!el.voiceBar) return;
  el.voiceBar.hidden = false;
  el.voiceText.textContent = text;
  el.voiceHint.textContent = hint || VOICE_HINT;
  const old = el.voiceBar.querySelector('.voice-cands');
  if (old) old.remove();
}

function voiceHide() {
  voiceMeterStop();
  vsk.abort = true;                      // 正在下模型/开麦时也能中止
  try { if (vsk.active) vskStop(); } catch (e) {}
  if (el.btnVoice) el.btnVoice.classList.remove('on');
  if (el.voiceBar) el.voiceBar.hidden = true;
}

/** 去掉客套与动词，只留「要放的歌」 */
function voiceClean(raw) {
  let s = String(raw || '').trim().replace(/[。！？!?，,、]+$/g, '');
  s = s.replace(/^(请|麻烦|帮我|给我|我想|我要)\s*/g, '');
  s = s.replace(/^(播放|放一首|放首|放个|放一下|来一首|来首|来点|听一首|听首|听一下|听点儿|搜一下|找一下|换成|换一首|换)\s*/g, '');
  s = s.replace(/(这首歌|这首|的歌|歌曲|吧|好吗|好不好)$/g, '').trim();
  return s;
}

/* 指令词的拼音形态：字听错也能认（夏一首 / 下移手 都是 xiayishou） */
const PY_CMDS = [
  [/^(zanting|tingzhi|biefang|tingyixia)$/, 'pause'],
  [/^(jixu|jiezhefang|huifubofang|kaishifang)$/, 'resume'],
  [/^(xiayishou|xiayiqu|huanyishou|qiege|tiaoguo|xiage)$/, 'next'],
  [/^(shangyishou|shangyiqu|huiqianshou|shangge)$/, 'prev'],
  [/^(dasheng|dashengyidian|shengyindadian|tiaoda|dashengyidianer)$/, 'volup'],
  [/^(xiaosheng|xiaoshengyidian|shengyindiaoxiao|tiaoxiao)$/, 'voldown'],
  [/^(suiji|suibianfang|suijibofang)$/, 'shuffle'],
  [/^(danquxunhuan)$/, 'single'],
  [/^(shunxubofang)$/, 'order'],
  [/^(bofang|fang|jixu)$/, 'resume'],            // 只说“播放 / 放”＝继续放
];
/* 点播动词的拼音（按音节切，长的优先） */
const PY_VERBS = ['bofangyixia', 'woxiangting', 'woyaoting', 'fangyishou', 'tingyixia',
  'sousuoyixia', 'zhaoyixia', 'fangyige', 'bobao', 'bofang', 'sousuo', 'laiyishou',
  'fang', 'ting', 'sou', 'zhao', 'lai', 'huan'];

function pyOfText(str) {
  const t = String(str || '').replace(/[^\u4e00-\u9fffa-zA-Z0-9]/g, '');
  const a = pySyls(t);
  if (!a || !a.length) return null;
  return { text: t, syls: a, flat: a.map(r => r[0]) };
}

/** 返回 {action...} 或 null（拼音层没把握时交回字面结果） */
function parseVoiceByPinyin(raw) {
  const it = pyOfText(raw);
  if (!it) return null;
  const whole = it.flat.join('');

  for (const [re, act] of PY_CMDS) if (re.test(whole)) return { action: act };

  // 动词 + 内容：按音节个数切回中文
  let bestK = 0;
  for (const v of PY_VERBS) {
    for (let k = 1; k <= Math.min(5, it.flat.length - 1); k++) {
      if (it.flat.slice(0, k).join('') === v && k > bestK) bestK = k;
    }
  }
  if (!bestK) return null;

  let rest = it.text.slice(bestK);
  // 尾部「的歌 / 的歌曲 / 的音乐」（含听错成「德歌」的情况）
  rest = rest.replace(/(的歌曲|的歌|的音乐)$/, '');
  const tail = pySyls(rest);
  if (tail && tail.length >= 2) {
    const f = tail.map(r => r[0]);
    if (f[f.length - 2] === 'de' && /^(ge|qu|gequ|yinyue)$/.test(f[f.length - 1])) {
      rest = rest.slice(0, rest.length - 2);
    }
  }
  if (!rest) return { action: 'resume' };          // 只说“播放”＝继续放
  return { action: 'search', value: rest };
}

/** 把一句话解析成指令 */
function parseVoiceCommand(raw) {
  const t = String(raw || '').replace(/\s/g, '');
  if (!t) return { action: 'none' };

  if (/暂停|停止|别放|停一下|静音/.test(t)) return { action: 'pause' };
  if (/继续|接着放|恢复播放|播放吧|开始放/.test(t)) return { action: 'resume' };
  if (/下一首|下一曲|换一首|换一个|跳过|切歌/.test(t)) return { action: 'next' };
  if (/上一首|上一曲|回上一首/.test(t)) return { action: 'prev' };
  if (/大声|响一点|声音大|音量大|调大/.test(t)) return { action: 'volup' };
  if (/小声|轻一点|声音小|音量小|调小/.test(t)) return { action: 'voldown' };
  if (/随机|随便放/.test(t)) return { action: 'mode', value: 'shuffle' };
  if (/单曲循环/.test(t)) return { action: 'mode', value: 'single' };
  if (/顺序播放/.test(t)) return { action: 'mode', value: 'order' };

  /* 拼音兜底：整句指令词被听错（夏一首→下一首）或动词被听错（播报→播放） */
  const pcmd = parseVoiceByPinyin(raw);
  if (pcmd) return pcmd;

  const q = voiceClean(raw);
  if (q) return { action: 'search', value: q };
  return { action: 'none' };
}

/** 按歌名/歌手找候选，返回 [{i, score, track}] */
function voiceFind(query) {
  const search = (q) => {
    const nq = voiceNorm(q);
    if (!nq) return [];
    const out = [];
    state.tracks.forEach((t, i) => {
      const nt = voiceNorm(t.title);
      const na = voiceNorm(t.artist);
      let score = 0;
      if (nt === nq) score = 1;
      else if (nt.includes(nq)) score = 0.9;
      else if (nq.includes(nt) && nt.length >= 3) score = 0.82;
      else if (na === nq) score = 0.7;                      // 只说歌手名
      else if (na.includes(nq) && nq.length >= 2) score = 0.6;
      if (score > 0) out.push({ i, score, track: t });
    });
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, 8);
  };

  /* 0) 学过的别名优先（上次听错、用户选过哪首） */
  const al = voiceAlias[voiceNorm(voiceClean(query))];
  if (al) {
    const hit = search(al);
    if (hit.length) return hit.map(c => ({ ...c, score: 1, alias: true }));
  }

  let cands = search(query);
  if (cands.length) return cands;

  // 兜底：把口语残留的「听 / 放 / 要听」去掉再来一次
  const stripped = String(query).replace(/^(听|放|要听|想听|来个|来段)\s*/, '');
  if (stripped && stripped !== query) cands = search(stripped);
  if (cands.length) return cands;

  /* 1) 拼音匹配：字不对、音还对 */
  const qs = pySyls(voiceNorm(stripped || query));
  if (!qs || !qs.length) return [];
  const out = [];
  state.tracks.forEach((t, i) => {
    const py = pyOfTrack(t);
    if (!py) return;
    let score = 0;
    if (py.t && sylSame(qs, py.t)) score = 0.95;
    else if (py.t && sylInside(qs, py.t)) score = 0.9;
    else if (py.t && qs.length >= 3 && sylInside(py.t, qs)) score = 0.84;
    else if (py.t && qs.length >= 3 && sylDist(qs, py.t, 1) <= 1) score = 0.8;
    else if (py.a && sylSame(qs, py.a)) score = 0.75;
    else if (py.a && qs.length >= 2 && sylInside(qs, py.a)) score = 0.68;
    if (score > 0) out.push({ i, score, track: t, py: true });
  });
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, 8);
}

/* 语音说歌手名：把这位歌手的所有歌列出来，可多选，一次性播或存成歌单 */
function voiceArtistHits(q) {
  const nq = voiceNorm(q);
  if (!nq || nq.length < 2) return [];
  const qs = pySyls(nq);
  const out = [];
  state.tracks.forEach((t, i) => {
    const na = voiceNorm(t.artist);
    if (!na) return;
    if (na === nq || na.includes(nq) || (nq.includes(na) && na.length >= 2)) { out.push({ i, track: t }); return; }
    // 同音歌手名（半吨兄弟 → 半蹲兄弟）
    const py = pyOfTrack(t);
    if (qs && py && py.a && (sylSame(qs, py.a) || soleCheck(qs, py.a))) out.push({ i, track: t, py: true });
  });
  return out;
}
/* 歌手名的宽松拼音判等：整串相同或互为片段 */
function soleCheck(a, b) {
  return sylInside(a, b) || (a.length >= 3 && sylInside(b, a));
}

function voiceShowArtistList(name, hits, query) {
  document.querySelectorAll('.voice-cands, .va-list, .va-acts').forEach(n => n.remove());
  voiceShow('歌手「' + name + '」共 ' + hits.length + ' 首，勾好点「加入队列」：',
    query ? '识别为「' + query + '」' : '');

  const list = document.createElement('div');
  list.className = 'va-list';
  hits.forEach((h) => {
    const row = document.createElement('label');
    row.className = 'va-row';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = true;
    cb.dataset.i = String(h.i);
    const txt = document.createElement('span');
    txt.textContent = h.track.title || '(未知)';
    const sub = document.createElement('small');
    sub.textContent = h.track.format || '';
    row.append(cb, txt, sub);
    list.appendChild(row);
  });

  const acts = document.createElement('div');
  acts.className = 'va-acts';

  const pickAll = document.createElement('button');
  pickAll.className = 'text-btn';
  pickAll.textContent = '全选';
  pickAll.addEventListener('click', () => {
    list.querySelectorAll('input').forEach(x => { x.checked = true; });
  });

  const playOne = document.createElement('button');
  playOne.className = 'text-btn';
  playOne.textContent = '只播第一首';
  playOne.addEventListener('click', () => {
    playIndex(hits[0].i);
    voiceShow('正在播放：' + hits[0].track.title, VOICE_HINT);
    document.querySelectorAll('.va-list, .va-acts').forEach(n => n.remove());
  });

  const playSel = document.createElement('button');
  playSel.className = 'text-btn on';
  playSel.textContent = '播放选中';
  playSel.addEventListener('click', () => {
    const idxs = [...list.querySelectorAll('input:checked')].map(x => Number(x.dataset.i));
    if (!idxs.length) { voiceShow('一个都没选', VOICE_HINT); return; }
    const tracks = idxs.map(i => state.tracks[i]).filter(Boolean);
    if (!tracks.length) { voiceShow('这些歌不在当前列表里', VOICE_HINT); return; }
    queueAddMany(tracks);
    document.querySelectorAll('.va-list, .va-acts').forEach(n => n.remove());
    queueNextTrack();
    voiceShow('已加入队列 ' + tracks.length + ' 首（' + name + '），开始播放', '说「下一首」继续');
  });

  acts.append(playSel, playOne, pickAll);
  el.voiceBar.append(list, acts);
}

function voiceShowCands(cands, query) {
  voiceShow('没听清是哪个，选一个：', query ? '识别为「' + query + '」' : VOICE_HINT);

  const box = document.createElement('div');
  box.className = 'voice-cands';
  cands.slice(0, 6).forEach(c => {
    const b = document.createElement('button');
    b.textContent = [c.track.title, c.track.artist].filter(Boolean).join(' - ').slice(0, 26);
    b.addEventListener('click', () => {
      if (query) aliasSave(query, c.track.title);    // 记住“听成什么 → 其实是这首”
      playIndex(c.i);
      voiceShow('正在播放：' + c.track.title, '再说一句：下一首 / 暂停');
    });
    box.appendChild(b);
  });
  el.voiceBar.appendChild(box);
}

function voiceExecute(raw) {
  const cmd = parseVoiceCommand(raw);
  switch (cmd.action) {
    case 'pause':
      el.audio.pause();
      voiceShow('已暂停', '说「继续」接着放');
      break;
    case 'resume':
      if (el.audio.paused) togglePlay();
      voiceShow('继续播放', VOICE_HINT);
      break;
    case 'next':
      playIndex(nextIndex(1));
      voiceShow('下一首：' + (state.tracks[state.index] || {}).title, VOICE_HINT);
      break;
    case 'prev':
      playIndex(nextIndex(-1));
      voiceShow('上一首：' + (state.tracks[state.index] || {}).title, VOICE_HINT);
      break;
    case 'volup':
      setVolume(state.volume + 0.15);
      voiceShow('音量 ' + Math.round(state.volume * 100) + '%', VOICE_HINT);
      break;
    case 'voldown':
      setVolume(state.volume - 0.15);
      voiceShow('音量 ' + Math.round(state.volume * 100) + '%', VOICE_HINT);
      break;
    case 'mode': {
      state.mode = cmd.value;
      el.btnMode.textContent = MODES[cmd.value];
      save('mode', state.mode);
      voiceShow('已切换为' + MODES[cmd.value], VOICE_HINT);
      break;
    }
    case 'search': {
      // 先说歌手名：列出他所有的歌，可多选
      const hits = voiceArtistHits(cmd.value);
      const tq = pySyls(voiceNorm(cmd.value));
      const titleHit = state.tracks.some(t => {
        if (voiceNorm(t.title) === voiceNorm(cmd.value)) return true;
        const py = pyOfTrack(t);
        return !!(tq && py && py.t && sylSame(tq, py.t));
      });
      if (hits.length >= 3 && !titleHit) {
        const name = hits[0].track.artist || cmd.value;
        voiceShowArtistList(name, hits, cmd.value);
        break;
      }
      const cands = voiceFind(cmd.value);
      if (!cands.length) {
        voiceShow('没找到「' + cmd.value + '」', '换个歌名或歌手名再试');
        break;
      }
      const strong = cands[0];
      if (strong.score >= 0.85) {
        if (strong.py && cands.length === 1) aliasSave(cmd.value, strong.track.title);
        playIndex(strong.i);
        voiceShow('正在播放：' + strong.track.title + (strong.track.artist ? ' - ' + strong.track.artist : ''),
                  cands.length > 1 ? '还有 ' + (cands.length - 1) + ' 个相近的，要不要换一个？' : VOICE_HINT);
      } else {
        voiceShowCands(cands, cmd.value);
      }
      break;
    }
    default:
      voiceShow('没听懂：' + raw, VOICE_HINT);
  }
}

/* ---------- 唤醒词 ---------- */
const WAKE_RE = /(?:小黑[\s,，。.!！、]*小黑|你好[\s,，。.!！]*?小\s*(?:黑|白))/;   // 唤醒词「小黑小黑」；兼容老的「你好小黑/你好小白」
const WAKE_WINDOW = 8000;          // 唤醒后多久内可以直接说指令
const voiceCfg = {
  wake: false,        // 常驻唤醒
  armed: false,       // 已唤醒，等待指令
  armTimer: null,
  lastText: '',
  lastAt: 0,
  restartTimer: null,
};

function wakeReset(disarm) {
  if (voiceCfg.armTimer) { clearTimeout(voiceCfg.armTimer); voiceCfg.armTimer = null; }
  if (disarm) voiceCfg.armed = false;
}

/** 唤醒后等待指令的窗口 */
function wakeArm() {
  wakeReset(true);
  voiceCfg.armed = true;
  voiceShow('我在听…', '说「播放晴天」「下一首」等指令');
  voiceCfg.armTimer = setTimeout(() => {
    voiceCfg.armed = false;
    voiceShow('先这样，需要时再叫我', '叫「小黑小黑」');
  }, WAKE_WINDOW);
}

/** 同一条指令 2 秒内不重复执行（识别引擎会连发多次 final） */
function voiceOnce(text) {
  const now = Date.now();
  const norm = text.replace(/\s/g, '');
  if (norm && norm === voiceCfg.lastText && now - voiceCfg.lastAt < 2000) return false;
  voiceCfg.lastText = norm;
  voiceCfg.lastAt = now;
  voiceExecute(text);
  return true;
}

/**
 * 统一处理识别文本：非唤醒模式一句一指令；唤醒模式要先听到唤醒词。
 * 唤醒词后面直接跟指令（"你好小黑播放晴天"）也能一次完成。
 */
function voiceHandleTranscript(text, isFinal) {
  const t = (text || '').trim();
  if (!t) return;
  // 音乐在播时不响应（用户要求：唤醒词与指令只在暂停时有效）
  if (!el.audio.paused) return;

  if (!voiceCfg.wake) {
    if (isFinal) voiceOnce(t);
    return;
  }

  const m = t.match(WAKE_RE);
  if (m) {
    const after = t.slice(m.index + m[0].length).replace(/^[\s,，。.!！?？、]+/, '');
    if (after.length >= 2) {
      wakeReset(true);
      voiceOnce(after);
    } else {
      wakeArm();
    }
    return;
  }

  if (voiceCfg.armed && isFinal) {
    wakeReset(true);
    voiceOnce(t);
    return;
  }

  /* 没喊唤醒词、但整句就是个明确指令（"下一首""播放晴天"）也执行，
     否则常驻模式下用户会觉得"一直在听却什么都不做"。 */
  if (isFinal) {
    let cmd = null;
    try { cmd = parseVoiceCommand(t); } catch (e) {}
    if (cmd) {
      wakeReset(true);
      voiceOnce(t);
    }
  }
}

/* ---------- 麦克风电平 ----------
   识别一直“在听”却收不到字，最常见是两件事：
   a) 麦克风压根没进来（没权限 / 被占用）→ 电平条不动
   b) 麦克风有声音，但识别服务没响应（多半是网络到不了识别服务器）→ 电平在动、没文字
   有了电平条就能一眼分清。 */
const voiceMeter = { stream: null, ctx: null, an: null, raf: null, peak: 0, startedAt: 0, gotSound: false };

async function voiceMeterStart() {
  voiceMeterStop();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    voiceMeter.stream = stream;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    voiceMeter.ctx = ctx;
    const src = ctx.createMediaStreamSource(stream);
    const an = ctx.createAnalyser();
    an.fftSize = 1024;
    src.connect(an);
    voiceMeter.an = an;
    voiceMeter.startedAt = Date.now();
    voiceMeter.gotSound = false;

    const buf = new Float32Array(an.fftSize);
    const bar = document.getElementById('voiceLevel');
    const tick = () => {
      voiceMeter.raf = requestAnimationFrame(tick);
      an.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const rms = Math.sqrt(sum / buf.length);
      voiceMeter.peak = Math.max(voiceMeter.peak, rms);
      if (rms > 0.02) voiceMeter.gotSound = true;
      if (bar) bar.style.width = Math.min(100, Math.round(rms * 700)) + '%';
    };
    tick();
  } catch (e) {
    voiceShow('麦克风打不开', '检查权限：设置里允许这个网站使用麦克风');
  }
}

function voiceMeterStop() {
  if (voiceMeter.raf) { cancelAnimationFrame(voiceMeter.raf); voiceMeter.raf = null; }
  if (voiceMeter.stream) {
    voiceMeter.stream.getTracks().forEach(t => t.stop());
    voiceMeter.stream = null;
  }
  if (voiceMeter.ctx) { try { voiceMeter.ctx.close(); } catch (e) {} voiceMeter.ctx = null; }
  voiceMeter.an = null;
  const bar = document.getElementById('voiceLevel');
  if (bar) bar.style.width = '0%';
}

/* 5 秒后自检：电平不动 / 有声音但没识别结果，分别提示 */
setInterval(() => {
  if (!voiceState.listening && !voiceMeter.stream) return;
  const passed = Date.now() - voiceMeter.startedAt > 5000;
  if (!passed) return;
  const tip = document.getElementById('voiceHint');
  if (!tip) return;

  if (!voiceMeter.gotSound) {
    tip.textContent = '没有检测到麦克风声音：检查是否允许麦克风、或被别的应用占用';
  } else if (!voiceShow._gotResult) {
    tip.textContent = '麦克风有声音，但语音识别没返回结果（识别服务连不上时常见）——可直接在下面输入框打字';
    if (!voiceMeter._nudged) {
      voiceMeter._nudged = true;
      const box = document.getElementById('voiceInput');
      if (box) { try { box.focus(); } catch (e) {} }
    }
  }
}, 2500);

function voiceBuildRec(continuous) {
  const rec = new SpeechRec();
  rec.lang = 'zh-CN';
  /* 安卓 Chrome 上 continuous=true 经常“一直在听却永不出字”，
     改成单次识别；常驻模式靠 onend 自动续听。 */
  rec.continuous = false;
  rec.interimResults = true;
  rec.maxAlternatives = 1;

  rec.onstart = () => {
    voiceState.listening = true;
    voiceShow._gotResult = false;
    voiceMeterStart();
    if (el.btnVoice) {
      el.btnVoice.classList.add('on');
      el.btnVoice.classList.toggle('wake', voiceCfg.wake);
    }
    if (voiceCfg.wake) {
      voiceShow('待命中…', '叫「小黑小黑」后再说指令');
    } else {
      voiceShow('在听…', VOICE_HINT);
    }
  };

  rec.onresult = (ev) => {
    let interim = '';
    let final = '';
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const r = ev.results[i];
      if (r.isFinal) final += r[0].transcript;
      else interim += r[0].transcript;
    }
    if (final || interim) voiceShow._gotResult = true;
    if (interim && el.voiceText) el.voiceText.textContent = '听到：' + interim;
    if (final && el.voiceText) el.voiceText.textContent = '听到：' + final;
    voiceHandleTranscript(final || interim, !!final);
  };

  rec.onerror = (ev) => {
    const map = {
      'not-allowed': '麦克风没有授权',
      'no-speech': '没听到声音',
      'audio-capture': '找不到麦克风',
      'network': '识别服务连不上（需要联网）',
    };
    // no-speech 在常驻模式下是正常的，不打断
    if (voiceCfg.wake && ev.error === 'no-speech') return;
    if (ev.error === 'not-allowed' || ev.error === 'audio-capture') {
      stopWake();
    }
    voiceShow('识别失败：' + (map[ev.error] || ev.error), '允许麦克风后再点一次「语音」');
  };

  rec.onend = () => {
    voiceState.listening = false;
    if (!el.btnVoice) return;
    if (voiceCfg.wake) {
      // 常驻模式：浏览器会在静音后自动结束，这里续上
      el.btnVoice.classList.add('on');
      el.btnVoice.classList.add('wake');
      if (voiceCfg.restartTimer) clearTimeout(voiceCfg.restartTimer);
      voiceCfg.restartTimer = setTimeout(() => {
        if (!voiceCfg.wake) return;
        try { voiceState.rec.start(); } catch (e) { /* 正在启动 */ }
      }, 400);
    } else {
      el.btnVoice.classList.remove('on');
      el.btnVoice.classList.remove('wake');
      if (!voiceShow._gotResult) {
        const box = document.getElementById('voiceInput');
        voiceShow('没识别到语音', '识别服务可能连不上，直接在下面输入框打字，效果一样');
        if (box) setTimeout(() => { try { box.focus(); } catch (e) {} }, 60);
      }
    }
  };

  return rec;
}

/* 先真正申请一次麦克风：Chrome 里语音识别只会静默失败，
   这里主动 getUserMedia，能弹出授权框、也能拿到具体错误。 */
async function ensureMic() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return { ok: false, err: '这个浏览器没有麦克风接口' };
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach(t => t.stop());      // 只要权限，不要占用
    return { ok: true };
  } catch (e) {
    const name = (e && e.name) || '';
    const msg = name === 'NotAllowedError' ? '麦克风被拒绝了（在浏览器设置里允许这个网站用麦克风）'
      : name === 'NotFoundError' ? '没找到麦克风'
      : name === 'NotReadableError' ? '麦克风被其他应用占用'
      : (e && e.message) || '麦克风不可用';
    return { ok: false, err: msg };
  }
}

/* 唤醒词已移除：不再常驻开麦。保留同名空函数，避免旧引用报错。 */
async function startWake() {
  voiceShow('不支持唤醒词', '请点「语音」键说话');
  if (el.voiceWake) el.voiceWake.checked = false;
  renderWakeStat();
}

function stopWake() {
  voiceCfg.wake = false;
  vskStop();
  if (el.voiceWake) el.voiceWake.checked = false;
}

async function voiceStart() {
  if (vsk.active) { vskStop(); return; }      // 再点一次＝结束
  const ok = await vskStart();
  if (!ok) {
    // 引擎没起来：给可照做的提示（实在不行还能用输入框）
    const box = document.getElementById('voiceInput');
    if (box) { try { box.focus(); } catch (e) {} }
  }
}

function voiceArmHint() {
  wakeArm();
}

if (el.btnVoice) {
  el.btnVoice.addEventListener('click', () => {
    if (voiceCfg.wake) {
      // 常驻唤醒时：点一下临时收指令，长按语义用不到
      voiceArmHint();
      return;
    }
    if (voiceState.listening && voiceState.rec) {
      voiceState.rec.stop();
      voiceShow('已停止收音', '再点「语音」继续说');
      return;
    }
    voiceStart();
  });
}

(() => {
  const close = document.getElementById('voiceClose');
  if (close) close.addEventListener('click', voiceHide);

  // 没有麦克风时的打字入口：同一套指令解析
  const input = document.getElementById('voiceInput');
  if (input) {
    input.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter') return;
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      voiceExecute(text);
    });
  }
})();

/* PWA：手机上可以"添加到主屏幕"。
   本地调试（127.0.0.1/localhost）不注册，免得缓存住旧代码。 */
if ('serviceWorker' in navigator) {
  const isDev = ['127.0.0.1', 'localhost', ''].includes(location.hostname);
  if (!isDev) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    });
  }
}

/* ============================================================
   我喜欢 / 我的歌单 / 视图切换
   ============================================================ */
const lib = {
  likes: restore('likes', []) || [],
  playlists: restore('playlists', []) || [],
};
const view = { type: 'all', id: '' };

function snapTrack(t) {
  return {
    path: t.path, title: t.title || '', artist: t.artist || '', tag: t.tag || '',
    format: t.format || '', sizeMB: t.sizeMB || 0, cat: t.cat || '',
    source: t.source || '', abs: !!t.abs, local: !!t.local, fileName: t.fileName || '',
    phone: !!t.phone, remote: !!t.remote, davPath: t.davPath || '',
  };
}

function saveLib() {
  save('likes', lib.likes);
  save('playlists', lib.playlists);
}

/* 只留「我喜欢」和自己/内置的歌单：清掉以前自动生成的「热门N」「语音：xxx」 */
(function pruneAutoPlaylists() {
  const keep = (lib.playlists || []).filter(p => !/^(热门\d+|语音：)/.test(p.name || ''));
  if (keep.length !== (lib.playlists || []).length) {
    lib.playlists = keep;
    saveLib();
  }
})();

function isLiked(t) {
  return !!t && lib.likes.some(x => x.path === t.path);
}

function toggleLike(t) {
  if (!t) return;
  const i = lib.likes.findIndex(x => x.path === t.path);
  if (i >= 0) {
    lib.likes.splice(i, 1);
    // 取消喜欢就把本地缓存删掉，腾空间
    if (t.davPath) { ddCacheDelete(t.davPath).then(renderCacheStat); }
  } else {
    lib.likes.push(snapTrack(t));
    // 网盘歌曲：点了喜欢就在后台缓存到本地（上限 1000 首 / 4GB）
    if (t.davPath) ddCacheQueue(t);
  }
  saveLib();
  if (view.type === 'likes') syncView();
  else updateLikeUI();
}

function updateLikeUI() {
  const cur = state.tracks[state.index];
  const btn = document.getElementById('btnLike');
  if (btn) btn.classList.toggle('on', isLiked(cur));

  el.rows.querySelectorAll('.row').forEach(row => {
    const t = state.tracks[Number(row.dataset.i)];
    const m = row.querySelector('.like-mini');
    if (m) m.classList.toggle('on', isLiked(t));
  });

  const cnt = document.getElementById('likesCount');
  if (cnt) cnt.textContent = lib.likes.length + ' 首';
}

function viewLabel() {
  if (view.type === 'likes') return '我喜欢';
  if (view.type === 'pl') {
    const p = lib.playlists.find(x => x.id === view.id);
    return p ? p.name : '歌单';
  }
  return '';
}

function viewItems() {
  if (view.type === 'likes') return lib.likes;
  if (view.type === 'pl') {
    const p = lib.playlists.find(x => x.id === view.id);
    return p ? p.items : [];
  }
  return state.allTracks;
}

/** 按当前视图重建列表（保持正在播放的那首不变） */
function syncView() {
  const curPath = (state.tracks[state.index] || {}).path;
  state.tracks = viewItems().slice();
  el.spacer.style.height = (state.tracks.length * ROW_H) + 'px';
  el.empty.hidden = state.tracks.length > 0;

  const label = viewLabel();
  el.meta.textContent = (label ? label + ' · ' : '') + state.tracks.length + ' 首';

  const allBtn = document.getElementById('btnAll');
  if (allBtn) allBtn.hidden = view.type === 'all';

  if (curPath) {
    const i = state.tracks.findIndex(t => t.path === curPath);
    state.index = i;
  } else {
    state.index = -1;
  }

  renderWindow(true);
  updateLikeUI();
}

/* ---------- 内置歌单：黑白永存（63 首） ----------
   曲目清单来自酷狗歌单导出。导入时在当前曲库里按“歌手+标题”匹配，
   匹配不到的保留成占位条目（标“缺”），播放时自动跳过。 */
const YONGCUN_SONGS = [
  ['蔡健雅', '越来越不懂'],
  ['礼越', '风月吻眉梢'],
  ['Carpetman', 'What Does It Mean to You (Explicit)'],
  ['耳朵温柔乡', 'Stray.wav (氛围SLOWED)'],
  ['粥粥和小伙', '青春的颜色'],
  ['Charlie Puth', 'Attention'],
  ['莉莉周她说 Lily Chou-Chou Lied', '爱人'],
  ['俺酱、马里奥', '无意之间'],
  ['Trouble Maker', '내일은 없어 (没有明天)'],
  ['卦者灵风', '巨人症'],
  ['Oliver Tree', 'Life Goes On'],
  ['Ariana Grande', '7 rings'],
  ['Kali Uchis', 'Moonlight'],
  ['Sixteen', '花间+忘了算了 (氛围版)'],
  ['阮声入梦寒', '决别书 (钢琴氛围版)'],
  ['早晚晚', '秋天的故事 (inst.)'],
  ['橘子味的小呆毛', '鳥の詩 (鸟之诗)(纯享版)'],
  ['小小芳卿颜', '无人知晓的我 (钢琴版)'],
  ['树屋女孩', '胭脂妆'],
  ['蓝心羽', '寂寞烟火'],
  ['カササギ', 'バカみたいに (Like an idiot)'],
  ['安艺恩', '출항 (Sailing)'],
  ['Jony J', '山脚 (Beyond The Summit)'],
  ['Caravan Palace', 'Lay Down'],
  ['草蜢', '半点心'],
  ['cici_', '我看过'],
  ['한나', 'Luxury'],
  ['Badshah、Payal Dev', 'Sajna, Say Yes To The Dress'],
  ['Aya Nakamura', 'Copines'],
  ['马可', '熄灭 (你总问在⼀起会不会感到厌倦)'],
  ['Ice Paper', '心如止水'],
  ['任然', '无人之岛'],
  ['薛之谦', '演员'],
  ['蔡健雅', '红色高跟鞋'],
  ['李荣浩', '戒烟'],
  ['Jombriel、DFZM、Jøtta', 'VITAMINA'],
  ['宇多田ヒカル', 'Merry Christmas Mr. Lawrence - FYI'],
  ['聒噪的王海颖', '天龙八部之宿敌'],
  ['告五人', '带我去找夜生活'],
  ['M.Sasuke', 'GG EZ (Nightcore)(Explicit)'],
  ['Vienna', 'Luxurious (氛围版)'],
  ['Ghost (王琳凯)', '你最近还好吗'],
  ['金志文', '远走高飞 (律动版)'],
  ['告五人', '我想要占据你'],
  ['胡睿', '麻醉师'],
  ['Trouble Maker', 'Trouble Maker'],
  ['李荣浩', '恋人'],
  ['ARI HICKS', 'Kiss Me, Kill Me'],
  ['宝石Gem', '枪火 (相对那就针锋相对)'],
  ['阿肆', '喜欢'],
  ['阿肆、郭采洁', '世界上的另一个我'],
  ['黄小琥', '现在那边是几点'],
  ['Glass Animals', 'The Other Side Of Paradise (天堂彼岸)(Explicit)'],
  ['礼越', '静音恋人 (两颗缠绕的心)'],
  ['呆小帅', '锁 (R&B版)'],
  ['A1 TRIP、大籽、Lil E', '放空'],
  ['Ice Spice', 'Big Guy (from "The SpongeBob Movie: Search for SquarePants”)'],
  ['Ice Paper', '中间人'],
  ['呆小帅', '洛春赋 (律动版)'],
  ['deca joins', '浴室'],
  ['Walk off the Earth、D Smoke', 'Bet On Me (Organic Version)'],
  ['Hotel Ugly', 'Shut up My Moms Calling'],
  ['Kam Ridr', 'Luvsic (忧郁鼓点)'],
];

function ycNorm(x) {
  return String(x || '')
    .toLowerCase()
    .replace(/\.[a-z0-9]{1,5}$/i, '')
    .replace(/^\d{1,4}[\.\-_\s]+/, '')
    .replace(/[\s\u3000\-_（）()\[\]【】《》<>·・,，.。!！?？"'’“”+|&/、+]/g, '');
}

function buildYongcunPlaylist() {
  if (!state.tracks.length) { phToast('曲库还是空的，先连网盘或导入歌'); return null; }

  const idx = [];
  state.tracks.forEach((t, i) => {
    if (t.missing) return;
    const nf = ycNorm((t.artist || '') + (t.title || ''));
    const nf2 = ycNorm((t.title || '') + (t.artist || ''));
    const nt = ycNorm(t.title);
    const na = ycNorm(t.artist);
    idx.push({ i, t, nf, nf2, nt, na });
  });

  const items = [];
  let hitCount = 0;
  YONGCUN_SONGS.forEach(([artist, title], k) => {
    const na = ycNorm(artist);
    const nt = ycNorm(title);
    let best = null;
    // 1) 歌手 + 标题都对得上
    for (const c of idx) {
      if (!c.nt || !c.na) continue;
      if (c.na.includes(na) || na.includes(c.na)) {
        if (c.nt === nt || c.nt.includes(nt) || nt.includes(c.nt)) { best = c; break; }
      }
    }
    // 2) 只要标题完全一致（歌手写法不同，比如多人合唱）
    if (!best) {
      for (const c of idx) {
        if (c.nt === nt) { best = c; break; }
      }
    }
    if (best) {
      hitCount++;
      const snap = snapTrack(best.t);
      snap.davPath = best.t.davPath || '';
      snap.remote = !!best.t.davPath;
      items.push(snap);
    } else {
      items.push({
        path: 'missing:yc' + k, title, artist, tag: '', format: '',
        sizeMB: 0, cat: '网盘', source: '黑白永存', missing: true,
      });
    }
  });

  const name = '黑白永存（' + YONGCUN_SONGS.length + '）';
  let pl = lib.playlists.find(x => x.name === name);
  if (!pl) { pl = { id: 'pl' + Date.now().toString(36), name, items: [] }; lib.playlists.push(pl); }
  pl.items = items;
  saveLib();
  renderLibUI();

  phToast('歌单已生成：' + hitCount + ' 首可播，' + (items.length - hitCount) + ' 首缺文件（自动跳过）', 1, 3200);
  return pl;
}

document.querySelectorAll('[data-act="yongcun"]').forEach(b => {
  b.addEventListener('click', () => {
    const pl = buildYongcunPlaylist();
    if (pl) { settingsOpen(false); setView('pl', pl.id); }
  });
});

/* ---------- 播放次数（只统计，用于以后可能的热度排序） ----------
   热度 = 本地播放次数（权重最高）+ 喜欢 + 在列表里的靠前程度。
   列表顺序本身来自原歌单（0001、0002… 通常就是热度序），所以第一次生成
   也能得到一个合理的“前 200 首”，之后会越来越贴合你自己的口味。 */
const plays = restore('plays', {}) || {};

function bumpPlay(t) {
  if (!t || !t.path) return;
  plays[t.path] = (plays[t.path] || 0) + 1;
  // 只保留最近的 5000 条，避免无限增长
  const keys = Object.keys(plays);
  if (keys.length > 5000) {
    keys.sort((a, b) => plays[a] - plays[b]).slice(0, 1000).forEach(k => delete plays[k]);
  }
  save('plays', plays);
}

/* 导出当前歌单为 m3u（可直接用「按歌单加载」再导回来） */
function exportPlaylistM3u(pl) {
  if (!pl) return;
  const lines = ['#EXTM3U'];
  pl.items.forEach(it => {
    lines.push('#EXTINF:-1,' + [it.artist, it.title].filter(Boolean).join(' - '));
    lines.push(it.davPath || it.path || '');
  });
  const blob = new Blob([lines.join('\n')], { type: 'audio/x-mpegurl' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = pl.name + '.m3u';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

function setView(type, id) {
  view.type = type;
  view.id = id || '';
  syncView();
  settingsOpen(false);
}

function createPlaylist() {
  const name = (prompt('新歌单名字') || '').trim();
  if (!name) return;
  const id = 'pl' + Date.now().toString(36);
  lib.playlists.push({ id, name: name.slice(0, 30), items: [] });
  saveLib();
  renderLibUI();
  setView('pl', id);
}

function addCurrentToPlaylist(id) {
  const t = state.tracks[state.index];
  if (!t) { alert('先播放一首歌再加进来'); return; }
  const p = lib.playlists.find(x => x.id === id);
  if (!p) return;
  if (p.items.some(x => x.path === t.path)) { alert('这首已经在「' + p.name + '」里了'); return; }
  p.items.push(snapTrack(t));
  saveLib();
  renderLibUI();
  if (view.type === 'pl' && view.id === id) syncView();
}

function removeFromPlaylist(id, path) {
  const p = lib.playlists.find(x => x.id === id);
  if (!p) return;
  p.items = p.items.filter(x => x.path !== path);
  saveLib();
  syncView();
  renderLibUI();
}

/** 设置里的歌单列表 */
function renderLibUI() {
  const box = document.getElementById('plList');
  if (!box) return;
  box.replaceChildren();

  lib.playlists.forEach(p => {
    const row = document.createElement('div');
    row.className = 'pl-row';

    const name = document.createElement('span');
    name.className = 'pl-name';
    name.textContent = p.name;
    name.style.cursor = 'pointer';
    name.addEventListener('click', () => setView('pl', p.id));

    const count = document.createElement('span');
    count.className = 'pl-count';
    count.textContent = p.items.length + ' 首';

    const add = document.createElement('button');
    add.className = 'pl-act';
    add.textContent = '＋当前';
    add.title = '把正在播放的歌加进这个歌单';
    add.addEventListener('click', (ev) => { ev.stopPropagation(); addCurrentToPlaylist(p.id); });

    const del = document.createElement('button');
    del.className = 'pl-act';
    del.textContent = '删';
    del.addEventListener('click', () => {
      if (!confirm('删除歌单「' + p.name + '」？（不影响曲库文件）')) return;
      lib.playlists = lib.playlists.filter(x => x.id !== p.id);
      saveLib();
      if (view.type === 'pl' && view.id === p.id) setView('all');
      renderLibUI();
    });

    row.append(name, count, add, del);
    box.appendChild(row);
  });

  const cnt = document.getElementById('likesCount');
  if (cnt) cnt.textContent = lib.likes.length + ' 首';
}

/* 新增曲目后自动补歌词（后台逐首，不弹窗） */
let lyricQueueRunning = false;

async function queueLyricFetch(tracks) {
  tracks = (tracks || []).filter(t => t && !t.phone && !t.local);
  if (!tracks.length) return;
  const list = (tracks || []).filter(t => t && !t.local && !t.abs && t.path);
  if (!list.length || lyricQueueRunning) return;
  lyricQueueRunning = true;

  let done = 0, got = 0;
  for (const t of list) {
    done++;
    try {
      const has = await fetch('/api/lyrics?p=' + encodeURIComponent(t.path), { cache: 'no-store' }).then(r => r.json());
      if (!has.ok) {
        const r2 = await fetch('/api/lyrics/fetch?p=' + encodeURIComponent(t.path), { cache: 'no-store' }).then(x => x.json());
        if (r2.ok) got++;
      }
    } catch (e) { /* 单首失败不影响整体 */ }
    if (done % 5 === 0) el.meta.textContent = '后台补歌词 ' + done + '/' + list.length;
  }

  lyricQueueRunning = false;
  if (got) el.meta.textContent = '已自动补 ' + got + ' 首歌词';
}

/* ---------- 批量抓取歌词 ---------- */
let lyricsMissingCache = { at: 0, count: 0, total: 0 };

async function refreshLyricsMissing(force) {
  const elSpan = document.getElementById('lyricsMissing');
  if (!elSpan) return;
  if (!force && Date.now() - lyricsMissingCache.at < 60000) {
    elSpan.textContent = lyricsMissingCache.count
      ? '缺 ' + lyricsMissingCache.count + ' 首'
      : '全部已有';
    return;
  }
  elSpan.textContent = '统计中…';
  try {
    const res = await fetch('/api/lyrics/missing', { cache: 'no-store' }).then(r => r.json());
    lyricsMissingCache = { at: Date.now(), count: res.count || 0, total: res.total || 0, missing: res.missing || [] };
    elSpan.textContent = res.count ? '缺 ' + res.count + ' 首' : '全部已有';
  } catch (e) {
    elSpan.textContent = '统计失败';
  }
}

async function fetchAllLyrics() {
  if (!lyricsMissingCache.missing) await refreshLyricsMissing(true);
  const info = lyricsMissingCache;
  if (!info.count) { alert('曲库里所有歌都有歌词了'); return; }

  const minutes = Math.max(1, Math.round(info.count / 60));
  if (!confirm(`曲库 ${info.total} 首，其中 ${info.count} 首没有歌词。\n现在联网逐首抓取？大约需要 ${minutes} 分钟，中途可刷新页面停止。`)) return;

  let ok = 0, fail = 0, done = 0;
  for (const rel of info.missing) {
    try {
      const r = await fetch('/api/lyrics/fetch?p=' + encodeURIComponent(rel), { cache: 'no-store' }).then(x => x.json());
      if (r.ok) ok++; else fail++;
    } catch (e) {
      fail++;
    }
    done++;
    el.meta.textContent = `抓歌词 ${done}/${info.count} · 成功 ${ok} · 失败 ${fail}`;
    if (done % 10 === 0) await new Promise(r => setTimeout(r, 30));
  }
  el.meta.textContent = `歌词抓取完成：成功 ${ok}，失败 ${fail}`;
  lyricsMissingCache = { at: 0, count: 0, total: 0 };
  refreshLyricsMissing(true);
}

/* ============================================================
   设置抽屉：把不常用的入口收进来
   ============================================================ */
const btnSettings = document.getElementById('btnSettings');

/* 网盘只在手机端用，电脑上不显示这个入口 */
(function hideDavOnDesktop() {
  const row = document.getElementById('setRowDav');
  if (!row) return;
  const coarse = window.matchMedia('(pointer: coarse)').matches;
  if (coarse || innerWidth <= 900) return;
  row.hidden = true;
})();

function settingsOpen(show) {
  const pop = document.getElementById('settingsPop');
  if (!pop) return;
  pop.classList.toggle('open', show);
  if (btnSettings) btnSettings.classList.toggle('on', show);
  if (show) {
    closePanels();
    if (el.fxPop) el.fxPop.hidden = true;
    if (el.btnFx) el.btnFx.classList.remove('on');
    if (el.lyricsPanel) el.lyricsPanel.classList.remove('open');
    if (el.btnLyrics) el.btnLyrics.classList.remove('on');
    try { renderLibUI(); } catch (e) {}
    try { refreshLyricsMissing(); } catch (e) {}
  }
}

if (btnSettings) {
  btnSettings.addEventListener('click', () => {
    const pop = document.getElementById('settingsPop');
    settingsOpen(!(pop && pop.classList.contains('open')));
  });
}
const settingsCloseBtn = document.getElementById('settingsClose');
if (settingsCloseBtn) settingsCloseBtn.addEventListener('click', () => settingsOpen(false));

const setPop = document.getElementById('settingsPop');

const SET_ACTIONS = {
  local: 'btnLocal', fx: 'btnFx', space: 'btnSpace', out: 'btnOut',
  scan: 'btnScan', import: 'btnImport', dav: 'btnDav', voice: 'btnVoice',
};

if (setPop) {
  setPop.addEventListener('click', (ev) => {
    const row = ev.target.closest('.set-row');
    if (!row) return;
    const act = row.dataset.act;
    if (!act) return;
    if (act === 'tune') { window.open('tune.html', '_blank'); return; }
    if (act === 'test') { window.open('test.html', '_blank'); return; }
    if (act === 'likes') { setView('likes'); return; }
    if (act === 'newpl') { settingsOpen(false); plNewOpen(true); return; }
    if (act === 'fetchly') { settingsOpen(false); fetchAllLyrics(); return; }
    const target = SET_ACTIONS[act] && document.getElementById(SET_ACTIONS[act]);
    if (target) {
      settingsOpen(false);
      target.click();
    }
  });
}

/* 喜欢按钮 & 返回全部 */
(() => {
  const btnLike = document.getElementById('btnLike');
  if (btnLike) {
    btnLike.addEventListener('click', () => {
      const t = state.tracks[state.index];
      if (!t) { alert('先播放一首歌'); return; }
      toggleLike(t);
    });
  }
  const btnAll = document.getElementById('btnAll');
  if (btnAll) btnAll.addEventListener('click', () => setView('all'));
  renderLibUI();
})();

/* ---------- 歌词字号 ---------- */
const LY_CLASS = { small: 'ly-sm', medium: 'ly-md', large: 'ly-lg' };

function applyLyricSize(size) {
  const key = LY_CLASS[size] ? size : 'medium';
  document.body.classList.remove('ly-sm', 'ly-md', 'ly-lg');
  document.body.classList.add(LY_CLASS[key]);
  const seg = document.getElementById('lySizeSeg');
  if (seg) {
    seg.querySelectorAll('button').forEach(b => {
      b.classList.toggle('on', b.dataset.size === key);
    });
  }
  save('lySize', key);
}

(() => {
  const seg = document.getElementById('lySizeSeg');
  if (seg) {
    seg.addEventListener('click', (ev) => {
      const b = ev.target.closest('button');
      if (b && b.dataset.size) applyLyricSize(b.dataset.size);
    });
  }
  applyLyricSize(restore('lySize', 'medium'));
})();

/* ---------- 歌词提前量 ---------- */
function applyLyricLead(sec) {
  const v = Math.max(0, Math.min(1, Number(sec) || 0));
  lyricLead.v = v;
  save('lyricLead', v);
  const seg = document.getElementById('lyLeadSeg');
  if (seg) seg.querySelectorAll('button').forEach(b => b.classList.toggle('on', Number(b.dataset.lead) === v));
  lyricState.active = -1;
  syncLyrics();
}

/* 如果这个播放器页面本身就是从 Alist/OpenList 打开的（同源），
   网盘地址自动填当前源，手机上一个字都不用打 */
(async function autoFillDavBase() {
  try {
    const r = await fetch('/api/public/settings', { cache: 'no-store' });
    const j = await r.json();
    if (!j || j.code !== 200 || !j.data) return;
    const box = document.getElementById('ddBase');
    if (box && !box.value) box.value = location.origin;
  } catch (e) {}
})();

(() => {
  const seg = document.getElementById('lyLeadSeg');
  if (seg) {
    seg.addEventListener('click', (ev) => {
      const b = ev.target.closest('button');
      if (b && b.dataset.lead != null) applyLyricLead(b.dataset.lead);
    });
  }
  if (!restore('lyricLeadV', 0)) { save('lyricLead', 0); save('lyricLeadV', 1); }   // 准确优先：老数据里那个 0.2 提前量会让尾部偏早，迁移一次
  applyLyricLead(restore('lyricLead', 0));
})();

/* ---------- 背景主题 ---------- */
const BG_CLASSES = ['bg-black', 'bg-night', 'bg-aurora', 'bg-mist', 'bg-custom'];

function applyBg(theme, url) {
  const t = BG_CLASSES.includes('bg-' + theme) ? theme : 'black';
  document.body.classList.remove(...BG_CLASSES);
  document.body.classList.add('bg-' + t);

  if (t === 'custom' && url) {
    document.body.style.setProperty('--custom-bg', 'url("' + url.replace(/"/g, '%22') + '")');
  } else {
    document.body.style.removeProperty('--custom-bg');
  }

  const seg = document.getElementById('bgSeg');
  if (seg) seg.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.bg === t));

  const row = document.getElementById('bgUrlRow');
  if (row) row.style.display = t === 'custom' ? 'flex' : 'none';
  const input = document.getElementById('bgUrl');
  if (input && url !== undefined) input.value = url || '';

  save('bgTheme', t);
  if (url !== undefined) save('bgImage', url || '');
}

(() => {
  const seg = document.getElementById('bgSeg');
  if (seg) {
    seg.addEventListener('click', (ev) => {
      const b = ev.target.closest('button');
      if (!b || !b.dataset.bg) return;
      applyBg(b.dataset.bg, restore('bgImage', ''));
      if (b.dataset.bg === 'custom') {
        const input = document.getElementById('bgUrl');
        if (input) input.focus();
      }
    });
  }
  const btn = document.getElementById('bgUrlApply');
  if (btn) {
    btn.addEventListener('click', () => {
      const url = (document.getElementById('bgUrl').value || '').trim();
      applyBg('custom', url);
    });
  }
  applyBg(restore('bgTheme', 'black'), restore('bgImage', ''));
})();

/* 控制栏常显：不再自动隐藏（之前播放中静默 4 秒会收起，容易以为控件消失） */
document.body.classList.remove('ui-idle');

/* ---------- 左右滑动：歌曲 ⇄ 歌词 ---------- */
function attachSwipe(node, handlers) {
  if (!node) return;
  let sx = 0, sy = 0, tracking = false;
  node.addEventListener('pointerdown', (ev) => {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    tracking = true;
    sx = ev.clientX;
    sy = ev.clientY;
  }, { passive: true });

  node.addEventListener('pointerup', (ev) => {
    if (!tracking) return;
    tracking = false;
    const dx = ev.clientX - sx;
    const dy = ev.clientY - sy;
    if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
    if (dx < 0 && handlers.left) handlers.left();
    if (dx > 0 && handlers.right) handlers.right();
  });

  node.addEventListener('pointercancel', () => { tracking = false; });
}

attachSwipe(document.getElementById('listWrap'), { left: () => lyricsOpen(true) });
attachSwipe(el.lyricsPanel, { right: () => lyricsOpen(false) });

document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape') return;
  if (el.lyricsPanel.classList.contains('open')) { lyricsOpen(false); return; }
  if (setPop && setPop.classList.contains('open')) settingsOpen(false);
});

/* ============================================================
   网盘（WebDAV）：百度网盘 / 阿里云盘经 Alist 桥接后用
   ============================================================ */
const dav = { pop: null, conns: [], cur: null, dir: '/' };

function davEl(id) { return document.getElementById(id); }

function davTrack(conn, item) {
  const stem = item.name.replace(/\.[^.]+$/, '');
  const [artist, title] = splitArtistTitle(stem);
  return {
    artist,
    title,
    tag: '',
    format: (item.name.split('.').pop() || '').toUpperCase(),
    sizeMB: Math.round((item.size || 0) / 1e5) / 10,
    cat: '网盘',
    source: conn.name,
    path: '/api/dav/audio?id=' + encodeURIComponent(conn.id) +
          '&path=' + encodeURIComponent(item.path),
    local: false,
    fileName: item.name,
  };
}

function davRenderConns() {
  const box = davEl('davConns');
  if (!box) return;
  box.replaceChildren();

  if (!dav.conns.length) {
    const tip = document.createElement('div');
    tip.className = 'dav-empty';
    tip.textContent = '还没有添加网盘连接';
    box.appendChild(tip);
    return;
  }

  dav.conns.forEach(conn => {
    const row = document.createElement('div');
    row.className = 'dav-conn';

    const btn = document.createElement('button');
    btn.className = 'text-btn';
    btn.style.textAlign = 'left';
    btn.textContent = conn.name;
    const sub = document.createElement('small');
    sub.textContent = ' ' + conn.base.replace(/^https?:\/\//, '').slice(0, 28);
    btn.appendChild(sub);
    btn.addEventListener('click', () => davOpenBrowse(conn));

    const del = document.createElement('button');
    del.className = 'text-btn';
    del.textContent = '删除';
    del.addEventListener('click', async () => {
      await fetch('/api/dav/conns/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: conn.id }),
      }).catch(() => {});
      davLoadConns();
    });

    row.append(btn, del);
    box.appendChild(row);
  });
}

async function davLoadConns() {
  try {
    const res = await fetch('/api/dav/conns', { cache: 'no-store' }).then(r => r.json());
    dav.conns = res.conns || [];
  } catch (e) {
    dav.conns = [];
  }
  davRenderConns();
}

async function davAdd() {
  const name = davEl('davName').value.trim();
  const base = davEl('davUrl').value.trim();
  if (!base) return davEl('davUrl').focus();

  const btn = davEl('davAdd');
  btn.disabled = true;
  btn.textContent = '连接中';
  try {
    const res = await fetch('/api/dav/conns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: name || base,
        base,
        user: davEl('davUser').value.trim(),
        pass: davEl('davPass').value,
      }),
    }).then(r => r.json());

    if (!res.ok) {
      davEl('davAdd').textContent = '添加';
      btn.disabled = false;
      alert(res.error || '添加失败');
      return;
    }
    if (res.warning) {
      el.meta.textContent = res.warning.slice(0, 40);
    }
    davEl('davName').value = '';
    davEl('davUrl').value = '';
    davEl('davUser').value = '';
    davEl('davPass').value = '';
    await davLoadConns();
  } catch (e) {
    alert('添加失败：' + (e.message || e));
  } finally {
    btn.disabled = false;
    btn.textContent = '添加';
  }
}

function davRenderItems(conn, dir, items) {
  const list = davEl('davList');
  list.replaceChildren();
  davEl('davPath').textContent = dir;
  davEl('davBrowse').hidden = false;

  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'dav-empty';
    empty.textContent = '这个目录里没有音频';
    list.appendChild(empty);
    return;
  }

  items.forEach(item => {
    const row = document.createElement('button');
    row.className = 'dav-item';

    const ico = document.createElement('span');
    ico.className = 'dav-ico';
    ico.textContent = item.isdir ? '📁' : '♪';
    const name = document.createElement('span');
    name.textContent = item.name;
    row.append(ico, name);

    if (!item.isdir) {
      const size = document.createElement('small');
      size.textContent = (Math.round(item.size / 1e5) / 10) + ' MB';
      row.appendChild(size);
    }

    row.addEventListener('click', async () => {
      if (item.isdir) {
        davOpenBrowse(conn, item.path);
        return;
      }
      const track = davTrack(conn, item);
      state.tracks = state.tracks.concat([track]);
      state.allTracks = state.allTracks.concat([track]);
      el.spacer.style.height = (state.tracks.length * ROW_H) + 'px';
      el.meta.textContent = state.tracks.length + ' 首';
      renderWindow(true);
      playIndex(state.tracks.length - 1);
      settingsOpen(false);
    });

    list.appendChild(row);
  });
}

async function davOpenBrowse(conn, dir) {
  dav.cur = conn;
  dav.dir = dir || '/';
  davEl('davBrowse').hidden = false;
  davEl('davList').replaceChildren();
  const loading = document.createElement('div');
  loading.className = 'dav-empty';
  loading.textContent = '正在读取 ' + dav.dir + ' …';
  davEl('davList').appendChild(loading);

  try {
    const q = '/api/dav/list?id=' + encodeURIComponent(conn.id) +
              '&dir=' + encodeURIComponent(dav.dir);
    const res = await fetch(q, { cache: 'no-store' }).then(r => r.json());
    if (!res.ok) {
      loading.textContent = res.error || '读取失败';
      return;
    }
    davRenderItems(conn, res.dir || dav.dir, res.items || []);
  } catch (e) {
    const msg = ddErrText(e);
    loading.textContent = '读取失败：' + msg;
    ddStatus('读取目录失败：' + msg, 'err');
  }
}

/* ---------- 手机直连：不经电脑，直接调 Alist 接口 ----------
   Alist 的 /api/* 允许跨域（Access-Control-Allow-Origin: *），
   所以手机浏览器可以直接登录、列目录、取带签名的直链播放。
   播放用的是 Alist 返回的 raw_url（自带 sign），<audio> 直接就能播。 */
const dd = { base: '', user: '', pass: '', token: '', dir: '/' };

/* 带超时的请求：手机连本机服务偶尔会“卡住不返回”，没有超时就会一直转圈 */
async function ddFetch(url, opts, timeout = 10000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    return await fetch(url, { ...opts, signal: ctl.signal, cache: 'no-store' });
  } finally {
    clearTimeout(timer);
  }
}

/* 不带跨域要求的探测：只要 TCP 能到服务，就会拿到一个 opaque 响应。
   它成功 = 网络通（问题在 CORS 头）；它超时 = 请求没到服务（代理/VPN/端口）。 */
async function ddNoCors(base) {
  try {
    await ddFetch(base.replace(/\/+$/, '') + '/api/public/settings', { method: 'GET', mode: 'no-cors' }, 5000);
    return true;
  } catch (e) {
    return false;
  }
}

function ddErrText(e) {
  if (!e) return '未知错误';
  if (e.name === 'AbortError') return '超时（服务没回应）';
  const m = e.message || String(e);
  if (/Failed to fetch|NetworkError|Load failed/i.test(m)) {
    return '连不上（地址/端口不对，或被浏览器的私有网络限制拦了）';
  }
  return m;
}

async function ddApi(path, body, needToken, base, timeout) {
  const headers = { 'Content-Type': 'application/json' };
  if (needToken && dd.token) headers.Authorization = dd.token;
  const root = (base || dd.base).replace(/\/+$/, '');
  // 列目录/取地址在慢网盘上可能十几秒，给足时间（登录取默认 12 秒就够）
  const ms = timeout || (/fs\/(list|get)/.test(path) ? 45000 : 12000);
  const res = await ddFetch(root + path, {
    method: 'POST',
    headers,
    body: JSON.stringify(body || {}),
  }, ms);
  const json = await res.json().catch(() => ({}));
  if (json.code && json.code !== 200) {
    throw new Error(json.message || ('HTTP ' + res.status));
  }
  return json;
}

/* HTTPS 页面不能直接播 HTTP 音频（混合内容，audio 会报 code=4），
   但 fetch 是允许的 —— 所以遇到这种情况先把字节取下来转成 blob 再播。
   只保留最近 3 首，避免内存堆积。 */
const blobKeep = [];

/* 边下边播：让 <audio> 读同源代理地址（Service Worker 转发到网盘），
   Range 会透传，所以能拖动进度、不用先整首下载。
   前提是 SW 已就绪并能控制当前页面；否则退回 blob 方案。 */
function ddSwReady() {
  return ('serviceWorker' in navigator)
    && navigator.serviceWorker.controller
    && navigator.serviceWorker.controller.scriptURL.indexOf('sw.js') >= 0;
}

function ddPushAuthToSw() {
  try {
    const basic = ddBasicAuth();
    if (basic && navigator.serviceWorker.controller) {
      navigator.serviceWorker.controller.postMessage({ type: 'dd-auth', basic });
    }
  } catch (e) {}
}

function ddStreamUrl(track) {
  const target = ddDavUrl(track.davPath);
  return '/__hb_stream?u=' + encodeURIComponent(target);
}

/* WebDAV 通道：和 /p/ 转发是两套实现，阿里云上经常只有它能取到文件。
   浏览器可以在 fetch 里带 Authorization，所以走 blob 播放。 */
function ddDavUrl(davPath) {
  const root = (dd.base || '').replace(/\/+$/, '');
  const enc = String(davPath || '').split('/').map(x => encodeURIComponent(x)).join('/');
  return root + '/dav' + enc;
}

function ddBasicAuth() {
  const u = dd.user || restore('ddUser', 'admin');
  const p = dd.pass || restore('ddPass', '');
  if (!u) return '';
  try { return 'Basic ' + btoa(unescape(encodeURIComponent(u + ':' + p))); } catch (e) { return ''; }
}

/* 后台预取下一首：手机上每首都要整段缓冲，不预取就会“点了半天才出声”。
   只保留最近 2 首的 Blob，内存可控。 */
const pfBlobs = new Map();

async function ddPrefetch(track) {
  if (!track || !track.davPath) return;
  if (pfBlobs.has(track.davPath)) return;
  if (await phGet('cache', track.davPath).catch(() => null)) return;   // 已经在磁盘缓存里

  const copy = Object.assign({}, track);
  try {
    await ddRefreshUrl(copy);
    const url = copy.playUrl || '';
    if (!url) return;
    const r = await ddFetch(url, { method: 'GET' }, 120000);
    if (!r.ok) return;
    const blob = await r.blob();
    if (!blob.size) return;
    pfBlobs.set(track.davPath, blob);
    while (pfBlobs.size > 2) pfBlobs.delete(pfBlobs.keys().next().value);
  } catch (e) { /* 预取失败无所谓 */ }
}

async function ddBlobPlayable(track) {
  const url = track.playUrl || '';
  if (!url) return;
  const needBlob = (location.protocol === 'https:' && /^http:\/\//i.test(url))
    || /^https:\/\/(127\.0\.0\.1|localhost)/i.test(url);   // 自签证书也别直接喂给 audio
  if (!needBlob) return;

  const pf = pfBlobs.get(track.davPath);
  if (pf) {
    pfBlobs.delete(track.davPath);
    track.playUrl = URL.createObjectURL(pf);
    track.blobbed = true;
    blobKeep.push(track.playUrl);
    while (blobKeep.length > 4) {
      try { URL.revokeObjectURL(blobKeep.shift()); } catch (e) {}
    }
    return;
  }

  el.meta.textContent = '正在读取音频…';

  /* 三种取法依次尝试：
     1) 当前地址（通常已经经 Alist 转发）
     2) 原始直链（阿里云/百度 CDN）
     3) 带 Range: bytes=0- 再试一次（有的服务对代理的 Range 处理不友好） */
  const root = (dd.base || '').replace(/\/+$/, '');
  const enc = String(track.davPath || '').split('/').map(x => encodeURIComponent(x)).join('/');
  const basic = ddBasicAuth();
  const tries = [
    { name: 'WebDAV', url: ddDavUrl(track.davPath), headers: basic ? { Authorization: basic } : {} },
    { name: '转发', url },
    { name: '直链', url: track.rawUrl || '' },
    { name: '下载口', url: track.ddSign ? root + '/d' + enc + '?sign=' + encodeURIComponent(track.ddSign) : '' },
    { name: '转发+Range', url, headers: { Range: 'bytes=0-' } },
  ].filter(t => t.url);

  let r = null;
  const notes = [];
  for (const t of tries) {
    try {
      const resp = await ddFetch(t.url, { method: 'GET', headers: t.headers || {} }, 120000);
      if (resp.ok) { r = resp; break; }
      let detail = '';
      try { detail = (await resp.text()).slice(0, 80).replace(/\s+/g, ' '); } catch (e) {}
      notes.push(t.name + ':' + resp.status + (detail ? '(' + detail + ')' : ''));
    } catch (e) {
      notes.push(t.name + ':' + ddErrText(e));
    }
  }
  if (!r) throw new Error('下载失败 ' + notes.join(' / '));

  const parts = [];
  let got = 0;
  if (r.body && r.body.getReader) {
    const reader = r.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      got += value.length;
      if (got > 200 * 1024 * 1024) throw new Error('文件过大');
      el.meta.textContent = '正在读取音频 ' + Math.round(got / 1048576) + ' MB';
    }
  } else {
    parts.push(new Uint8Array(await r.arrayBuffer()));
  }

  const blob = new Blob(parts, { type: 'audio/mpeg' });
  const blobUrl = URL.createObjectURL(blob);
  track.playUrl = blobUrl;
  track.blobbed = true;

  blobKeep.push(blobUrl);
  while (blobKeep.length > 3) {
    const old = blobKeep.shift();
    try { URL.revokeObjectURL(old); } catch (e) {}
  }
  el.meta.textContent = '音频已就绪 ' + Math.round(blob.size / 1048576) + ' MB';
}

/* 把 /api/fs/get 的结果变成“浏览器能直接用”的地址。
   阿里云/百度给的是自家 CDN 直链（往往没有 CORS），播放器要开音效就得走 CORS，
   所以只要发现是外部域名，就改用 Alist 自己的 /p/<path>?sign= 转发地址。 */
function ddPickUrl(base, davPath, data) {
  const root = (base || dd.base || '').replace(/\/+$/, '');
  const raw = data.raw_url || data.raw_url_template || '';
  const sign = data.sign || '';

  const encoded = String(davPath || '')
    .split('/').map(seg => encodeURIComponent(seg)).join('/');
  const proxied = sign ? (root + '/p' + encoded + '?sign=' + encodeURIComponent(sign)) : '';

  if (!raw) return proxied;
  if (!proxied) return raw;

  let external = false;
  try {
    external = new URL(raw, root).host !== new URL(root).host;
  } catch (e) {}
  if (external || data.web_proxy) return proxied;
  return raw;
}

/* Alist 的管理接口里，列表类的是 GET，修改类的是 POST */
async function ddGet(path, timeout) {
  const headers = {};
  if (dd.token) headers.Authorization = dd.token;
  const res = await ddFetch((dd.base || '').replace(/\/+$/, '') + path, { method: 'GET', headers }, timeout || 15000);
  const json = await res.json().catch(() => ({}));
  if (json.code && json.code !== 200) throw new Error(json.message || ('HTTP ' + res.status));
  return json;
}

/* 开启“Web 代理”（web_proxy）：有些存储默认关着，Alist 就不许走 /p/ 转发，
   结果直链是外部 CDN、播放器又需要 CORS，就播不了。
   这里用管理接口把该存储的 web_proxy 打开（可逆，用户可随时在 Alist 里关回去）。 */
/* 静默修复：把存储统一改成“经 Alist 转发”。
   302 策略会让 /dav/ 跳到阿里云直链，浏览器跨域读不了；不开 web_proxy 则 /p/ 不可用。 */
async function ddAutoFixStorage() {
  try {
    const list = await ddGet('/api/admin/storage/list');
    const d = list.data;
    const items = Array.isArray(d) ? d : ((d && d.content) || []);
    const need = items.filter(st => !st.web_proxy || st.webdav_policy !== 'native_proxy');
    for (const st of need) {
      await ddApi('/api/admin/storage/update',
        { ...st, web_proxy: true, webdav_policy: 'native_proxy' }, true);
    }
    if (need.length) {
      diagPush(diag.errors, {
        at: new Date().toLocaleTimeString(), kind: 'fix',
        msg: '已自动开启转发：' + need.map(x => x.mount_path).join('、'),
      });
    }
  } catch (e) { /* 没有管理权限就跳过 */ }
}

async function ddEnableProxy() {
  if (!dd.token) { ddStatus('先点「连接」登录', 'err'); return; }
  if (!confirm('把网盘存储改成“经 Alist 转发（Web 代理）”？\n\n这样音频地址会走本机 Alist，播放器才能播。随时可在 Alist 里改回。')) return;

  ddStatus('正在读取存储列表…');
  let list;
  try {
    list = await ddGet('/api/admin/storage/list');
  } catch (e) {
    ddStatus('读取失败：' + ddErrText(e) + '\n（账号需要有管理权限）', 'err');
    return;
  }
  const d = list.data;
  const items = Array.isArray(d) ? d : ((d && d.content) || []);
  const targets = items.filter(st => !st.web_proxy || st.webdav_policy !== 'native_proxy');
  if (!targets.length) {
    ddStatus(items.length
      ? '所有存储都已经开启转发了；如果还播不了，多半是别的原因'
      : '这个账号下没有任何存储（先在 Alist 里添加网盘）', 'err');
    return;
  }

  const done = [];
  for (const st of targets) {
    try {
      await ddApi('/api/admin/storage/update',
        { ...st, web_proxy: true, webdav_policy: 'native_proxy' }, true);
      done.push(st.mount_path);
    } catch (e) {
      ddStatus('修改 ' + st.mount_path + ' 失败：' + ddErrText(e), 'err');
    }
  }
  ddStatus(done.length
    ? '已开启转发：' + done.join('、') + '\n现在回去点歌试试'
    : '没有改动任何存储', done.length ? '' : 'err');
}

/* 探测一个地址上是不是 Alist/OpenList */
async function ddProbe(base) {
  try {
    const res = await ddFetch(base.replace(/\/+$/, '') + '/api/public/settings', { method: 'GET' }, 6000);
    return { ok: res.ok || res.status === 401 || res.status === 403, status: res.status };
  } catch (e) {
    return { ok: false, error: ddErrText(e) };
  }
}

function ddStatus(text, kind) {
  const box = document.getElementById('ddStatus');
  if (!box) return;
  box.hidden = false;
  box.textContent = text || '';
  box.dataset.kind = kind || '';
}

async function ddConnect() {
  let base = (davEl('ddBase').value || '').trim();
  const user = (davEl('ddUser').value || '').trim();
  const pass = davEl('ddPass').value || '';
  if (!base) return davEl('ddBase').focus();
  if (!/^https?:\/\//i.test(base)) base = 'http://' + base;

  // 只保留 协议://主机:端口 —— 有人会把文件夹地址（…:5244/ali/MP3）整条贴进来，
  // 那样请求会打到 /ali/MP3/api/... 上，一直超时。
  let raw = base;
  try {
    base = new URL(base).origin;
  } catch (e) {
    ddStatus('地址格式不对：' + raw, 'err');
    return;
  }
  if (base !== raw.replace(/\/+$/, '')) {
    davEl('ddBase').value = base;
    ddStatus('地址已规范为 ' + base);
  }

  /* HTTPS 页面调 HTTP 接口：loopback（localhost / 127.0.0.1 / [::1]）被浏览器
     视为安全来源，混合内容规则不适用；局域网 192.168.x.x 才会被拦。 */
  if (location.protocol === 'https:' && /^http:\/\//i.test(base)) {
    let host = '';
    try { host = new URL(base).hostname.toLowerCase(); } catch (e) {}
    const loopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]'
      || host === '::1' || host.endsWith('.localhost');
    if (!loopback) {
      ddStatus('HTTPS 页面连不了局域网 HTTP 地址（' + host + '），用本机地址或 HTTPS 域名', 'err');
      return;
    }
  }

  const btn = davEl('ddConnect');
  btn.disabled = true;
  btn.textContent = '连接中';
  ddStatus('正在探测 ' + base + ' …');

  // 本机服务可能在 127.0.0.1 或 localhost（IPv6），两个都试一次
  const cands = [base];
  try {
    const u = new URL(base);
    const alt = new URL(base);
    if (u.hostname === '127.0.0.1') alt.hostname = 'localhost';
    else if (u.hostname === 'localhost') alt.hostname = '127.0.0.1';
    if (alt.href !== u.href) cands.push(alt.href.replace(/\/$/, ''));
  } catch (e) {}

  const tried = [];
  try {
    let good = null;
    for (const cand of cands) {
      ddStatus('正在探测 ' + cand + ' …');
      const p = await ddProbe(cand);
      tried.push(cand + (p.ok ? ' ✓' : ' ✗ ' + (p.error || ('HTTP ' + p.status))));
      if (p.ok) { good = cand; break; }
    }
    if (!good) {
      const allTimeout = tried.every(t => t.includes('超时'));
      const loop = /^https?:\/\/(127\.0\.0\.1|localhost|localhost:)/i.test(cands[0]);
      let tip = '都连不上：\n' + tried.join('\n');
      // 分清“网络没通”还是“服务没给跨域头”
      const reachable = await ddNoCors(cands[0]);
      tip += reachable
        ? '\n\n探测结论：本机端口能连通，但服务没返回跨域许可头（CORS）。\n'
          + '· 确认这是 Alist/OpenList 服务（不是别的 App 占用了端口）\n'
          + '· 换 localhost 或 App 里显示的确切地址再试'
        : '\n\n探测结论：请求根本没到达本机服务。\n'
          + '· 常见原因：手机开了代理 / VPN / 网络加速器，把本机请求转走了\n'
          + '· 或 Alist 的端口不是这个（以 App 里显示的为准）';

      if (allTimeout && loop) {
        tip += '\n\n提示：这是安卓 Chrome 的“私有网络访问”策略拦下的——\n'
            + 'HTTPS 页面（github.io）不允许直接访问本机端口，换浏览器也一样。\n\n'
            + '可行的做法（二选一）：\n'
            + '· 让播放器也从本机打开：下载 player.html，用一个“HTTP 服务器”App\n'
            + '  或带服务器功能的文件管理器（如 MiXplorer）把文件夹发布成\n'
            + '  http://127.0.0.1:端口/player.html，再从这里连 5244\n'
            + '· 或者不用网盘：把歌下载到手机 → 设置 → 导入整个文件夹';
      }
      ddStatus(tip, 'err');
      return;
    }

    dd.base = good;
    ddStatus('已连上服务，正在登录…');
    const res = await ddApi('/api/auth/login', { username: user, password: pass }, false, good);
    dd.token = (res.data || {}).token || '';
    if (!dd.token) throw new Error('登录没拿到 token');
    dd.user = user;
    dd.pass = pass;
    save('ddBase', good);
    save('ddUser', user);
    save('ddPass', pass);
    dav.dir = '/';
    ddStatus('已登录，正在读取目录…');
    // 静默修正存储设置：不开转发 / WebDAV 302 都会导致取不到音频
    ddAutoFixStorage();
    ddPushAuthToSw();
    await ddBrowse('/');
    ddStatus('');
    const box = document.getElementById('ddStatus');
    if (box) box.hidden = true;
  } catch (e) {
    ddStatus('连接失败：' + ddErrText(e), 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = '连接';
  }
}

/* 递归列出一个目录下的所有音频：只拿“名字 + 路径 + 大小”，
   播放时再按需签名拉流，不复制文件。 */
async function ddListAll(dirPath, out = [], depth = 0, skipped = []) {
  if (depth > 12 || out.length > 30000) return out;
  let page = 1;
  for (;;) {
    let content;
    try {
      const res = await ddApi('/api/fs/list', {
        path: dirPath, password: '', page, per_page: 500, refresh: false,
      }, true);
      content = (res.data || {}).content || [];
    } catch (e) {
      // 某个子目录无权限（安卓的 Android/data 之类）就跳过，别让整次导入失败
      skipped.push(dirPath + '（' + ddErrText(e) + '）');
      return out;
    }
    for (const it of content) {
      const p2 = (dirPath === '/' ? '' : dirPath) + '/' + it.name;
      if (it.is_dir) {
        await new Promise(r => setTimeout(r, 0));
        await ddListAll(p2, out, depth + 1, skipped);
      } else if (/\.(mp3|flac|wav|m4a|ape|ogg|aac)$/i.test(it.name)) {
        out.push({ path: p2, name: it.name, size: it.size || 0 });
      }
    }
    if (content.length < 500) break;
    page++;
    if (page > 40) break;                 // 单目录最多 2 万条，不再被 4000 截断
    await new Promise(r => setTimeout(r, 0));
  }
  return out;
}

/* ---------- 按歌单加载 ----------
   歌单只提供“歌名/文件名”，真正的文件在网盘里。做法：
   先把当前网盘目录递归列一遍当索引，再逐条按文件名匹配。 */
function plNorm(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/\.[a-z0-9]{1,5}$/i, '')      // 去扩展名
    .replace(/[\s\u3000]+/g, '')          // 去空格
    .replace(/[（(\[【].*?[)）\]】]/g, '') // 去括号备注
    .replace(/[^0-9a-z\u4e00-\u9fa5]/g, '');
}

function plParse(text) {
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    // csv：取第一列
    if (line.includes(',')) line = line.split(',')[0].trim().replace(/^"|"$/g, '');
    if (!line) continue;
    const base = line.split('/').pop().trim();
    if (!base) continue;
    out.push(base);
  }
  return out;
}

async function plLoad() {
  const stat = document.getElementById('plStat');
  const setStat = (t) => { if (stat) stat.textContent = t; };

  if (!dd.token) { setStat('先连接网盘'); return; }
  const names = plParse(document.getElementById('plText').value);
  if (!names.length) { setStat('歌单是空的'); return; }

  const dir = dav.dir || '/';
  setStat('正在建立索引（' + dir + '）…');
  const skipped = [];
  let items = [];
  try {
    items = await ddListAll(dir, [], 0, skipped);
  } catch (e) {
    setStat('索引失败：' + ddErrText(e));
    return;
  }
  if (!items.length) { setStat('这个目录里没有音频'); return; }

  setStat('索引 ' + items.length + ' 首，开始匹配 ' + names.length + ' 条…');

  // 索引：归一化文件名 → 条目
  const index = new Map();
  for (const it of items) {
    const key = plNorm(it.name);
    if (!key) continue;                 // 归一化后为空（纯符号/日文歌名）不参与匹配
    if (!index.has(key)) index.set(key, it);
  }

  const have = new Set(state.tracks.map(t => t.davPath).filter(Boolean));
  const fresh = [];
  let miss = 0;
  for (const name of names) {
    const key = plNorm(name);
    if (!key) { miss++; continue; }
    let hit = index.get(key);

    /* 退一步时才做包含匹配，而且要求：
       1) 关键串够长（>= 6 个字），太短容易撞车
       2) 只接受“唯一候选”，有多个候选就当没匹配到（宁可漏，不要错） */
    if (!hit && key.length >= 6) {
      const cands = [];
      for (const [k, v] of index) {
        if (k.includes(key) || key.includes(k)) cands.push(v);
        if (cands.length > 1) break;
      }
      if (cands.length === 1) hit = cands[0];
    }
    if (!hit) { miss++; continue; }
    if (have.has(hit.path)) continue;
    have.add(hit.path);
    const [artist0, title0] = splitArtistTitle(hit.name.replace(/\.[^.]+$/, ''));
    fresh.push({
      artist: artist0, title: title0, tag: '', format: (hit.name.split('.').pop() || '').toUpperCase(),
      sizeMB: Math.round(hit.size / 1e5) / 10, cat: '网盘', source: '歌单',
      path: 'dd:' + hit.path, davPath: hit.path, remote: true,
    });
  }

  if (!fresh.length) {
    setStat('已处理 ' + names.length + ' 条：全部已在列表里或未匹配（未匹配 ' + miss + ' 条）');
    renderWindow(true);
    return;
  }

  state.tracks = state.tracks.concat(fresh);
  state.allTracks = state.allTracks.concat(fresh);
  document.body.classList.remove('no-tracks');
  setTimeout(syncPlayerHeight, 0);
  el.spacer.style.height = (state.tracks.length * ROW_H) + 'px';
  el.empty.hidden = true;
  el.meta.textContent = state.tracks.length + ' 首 · 歌单加入 ' + fresh.length + ' 首';
  renderWindow(true);
  saveRemoteLib();

  setStat('加入 ' + fresh.length + ' 首，未匹配 ' + miss + ' 条'
    + (skipped.length ? '，跳过 ' + skipped.length + ' 个无权限目录' : ''));
}

(() => {
  const row = document.querySelector('[data-act="plload"]');
  const pop = document.getElementById('plPop');
  if (!row || !pop) return;
  row.addEventListener('click', () => {
    pop.hidden = false;
    pop.removeAttribute('hidden');
    settingsOpen(false);
  });
  const close = document.getElementById('plClose');
  if (close) close.addEventListener('click', () => { pop.hidden = true; });

  const file = document.getElementById('plFile');
  if (file) file.addEventListener('change', async () => {
    const f = file.files && file.files[0];
    if (!f) return;
    try {
      const buf = await f.arrayBuffer();
      document.getElementById('plText').value = decodeLrcBytes(buf);
      document.getElementById('plStat').textContent = '已读入 ' + f.name;
    } catch (e) {
      document.getElementById('plStat').textContent = '读取失败';
    }
  });

  const go = document.getElementById('plGo');
  if (go) go.addEventListener('click', () => { plLoad().catch(e => {
    document.getElementById('plStat').textContent = '出错：' + (e.message || e);
  }); });
})();

/* 把当前网盘目录里所有歌加进列表（不下载、不占空间） */
async function ddAddFolder() {
  const dir = dav.dir || '/';
  phToast('正在列出 ' + dir + ' …');
  try {
    const skipped = [];
    const items = await ddListAll(dir, [], 0, skipped);
    if (!items.length) {
      phToast(skipped.length
        ? '没找到音频（有 ' + skipped.length + ' 个子目录无权限，试试把存储根目录指到音乐所在的文件夹）'
        : '这个目录里没有音频', undefined, 3600);
      return;
    }
    const have = new Set(state.tracks.map(t => t.davPath).filter(Boolean));
    const fresh = items.filter(it => !have.has(it.path)).map(it => {
      const [artist0, title0] = splitArtistTitle(it.name.replace(/\.[^.]+$/, ''));
      return {
        artist: artist0, title: title0, tag: '', format: (it.name.split('.').pop() || '').toUpperCase(),
        sizeMB: Math.round(it.size / 1e5) / 10, cat: '网盘', source: '网盘',
        path: 'dd:' + it.path, davPath: it.path, remote: true,
      };
    });
    if (!fresh.length) {
      renderWindow(true);
      saveRemoteLib();
      const dp0 = document.getElementById('davPop');
      if (dp0) dp0.hidden = true;
      settingsOpen(false);
      phToast('已刷新：目录里 ' + items.length + ' 首都在列表里', 1, 1600);
      return;
    }

    state.tracks = state.tracks.concat(fresh);
    state.allTracks = state.allTracks.concat(fresh);
    document.body.classList.remove('no-tracks');
    setTimeout(syncPlayerHeight, 0);
    el.spacer.style.height = (state.tracks.length * ROW_H) + 'px';
    el.empty.hidden = true;
    el.meta.textContent = state.tracks.length + ' 首 · 本次加入 ' + fresh.length + ' 首';
    renderWindow(true);
    saveRemoteLib();
    phToast('扫到 ' + items.length + ' 首，新增 ' + fresh.length + ' 首'
      + (skipped.length ? '（跳过 ' + skipped.length + ' 个无权限目录）' : ''), 1, 2600);

    // 收起网盘面板；如果当前没在播，直接把第一首新歌播起来，顺便验证链路
    const dp = document.getElementById('davPop');
    if (dp) dp.hidden = true;
    const bd = document.getElementById('btnDav');
    if (bd) bd.classList.remove('on');
    settingsOpen(false);

    if (el.audio.paused) {
      const startIdx = state.tracks.length - fresh.length;
      playIndex(startIdx);
    }
  } catch (e) {
    phToast('列出失败：' + ddErrText(e), undefined, 2600);
  }
}

async function ddBrowse(path) {
  dav.dir = path || '/';
  davEl('davBrowse').hidden = false;
  const list = davEl('davList');
  list.replaceChildren();
  davEl('davPath').textContent = dav.dir;

  const loading = document.createElement('div');
  loading.className = 'dav-empty';
  loading.textContent = '正在读取 ' + dav.dir + ' …';
  list.appendChild(loading);

  try {
    loading.textContent = '正在读取 ' + dav.dir + ' …（目录大时要十几秒）';
    let res;
    try {
      res = await ddApi('/api/fs/list', {
        path: dav.dir, password: '', page: 1, per_page: 500, refresh: false,
      }, true);
    } catch (e1) {
      // 慢网盘第一次列目录常常超时，再试一次基本就出来了
      loading.textContent = '目录有点慢，正在重试…';
      await new Promise(r => setTimeout(r, 800));
      res = await ddApi('/api/fs/list', {
        path: dav.dir, password: '', page: 1, per_page: 500, refresh: false,
      }, true);
    }
    const content = (res.data || {}).content || [];
    const items = content
      .filter(it => it.is_dir || /\.(mp3|wav|flac|m4a|ape|ogg|aac)$/i.test(it.name))
      .map(it => ({
        name: it.name,
        path: (dav.dir === '/' ? '' : dav.dir) + '/' + it.name,
        isdir: !!it.is_dir,
        size: it.size || 0,
      }));
    ddRender(items);
  } catch (e) {
    loading.textContent = '读取失败：' + (e.message || e);
  }
}

function ddRender(items) {
  const list = davEl('davList');
  list.replaceChildren();

  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'dav-empty';
    empty.textContent = '这个目录里没有音频（先在 Alist 后台挂载网盘）';
    list.appendChild(empty);
    return;
  }

  items.forEach(item => {
    const row = document.createElement('button');
    row.className = 'dav-item';

    const ico = document.createElement('span');
    ico.className = 'dav-ico';
    ico.textContent = item.isdir ? '📁' : '♪';
    const name = document.createElement('span');
    name.textContent = item.name;
    row.append(ico, name);

    if (!item.isdir) {
      const size = document.createElement('small');
      size.textContent = (Math.round(item.size / 1e5) / 10) + ' MB';
      row.appendChild(size);
    }

    row.addEventListener('click', async () => {
      if (item.isdir) return ddBrowse(item.path);
      try {
        row.style.opacity = '.6';
        const res = await ddApi('/api/fs/get', { path: item.path, password: '' }, true);
        const data = res.data || {};
        const url = data.raw_url || data.raw_url_template;
        if (!url) throw new Error('没拿到播放地址');
        const track = davTrack({ id: 'direct', name: 'Alist 直连' },
                               { name: data.name || item.name, path: url, size: data.size || item.size });
        // 签名直链会过期：记住 Alist 内的路径，每次播放前重新签
        track.davPath = item.path;
        track.remote = true;
        track.path = 'dd:' + item.path;
        track.playUrl = url;
        state.tracks = state.tracks.concat([track]);
        state.allTracks = state.allTracks.concat([track]);
        el.spacer.style.height = (state.tracks.length * ROW_H) + 'px';
        el.meta.textContent = state.tracks.length + ' 首';
        renderWindow(true);
        playIndex(state.tracks.length - 1);

        // 关掉网盘浮层 + 设置抽屉（之前只关了抽屉，浮层一直盖在上面，看着像没反应）
        const dp = document.getElementById('davPop');
        if (dp) dp.hidden = true;
        const bd = document.getElementById('btnDav');
        if (bd) bd.classList.remove('on');
        settingsOpen(false);
        settingsOpen(false);
        el.nowTitle.textContent = track.title || track.artist || '(未知曲目)';
        el.nowArtist.textContent = '网盘 · 正在播放';
        document.body.classList.remove('no-tracks');
      } catch (e) {
        const msg = ddErrText(e);
        ddStatus('打开这首歌失败：' + msg, 'err');
        el.meta.textContent = '打开失败：' + msg;
      } finally {
        row.style.opacity = '';
      }
    });

    list.appendChild(row);
  });
}

function davSetMode(mode) {
  // 网盘只在手机端用：一律手机直连 Alist，不再经过电脑转发
  dav.mode = 'direct';
  const box = davEl('davDirectBox');
  if (box) { box.hidden = false; box.removeAttribute('hidden'); }
  const browse = davEl('davBrowse');
  if (browse) browse.hidden = true;
  const seg = davEl('davMode');
  if (seg) seg.remove();
  save('davMode', 'direct');
}

(async function initDd() {
  if (!davEl('ddConnect')) return;
  davEl('ddConnect').addEventListener('click', ddConnect);
  ['ddBase', 'ddUser', 'ddPass'].forEach(id => {
    const input = davEl(id);
    if (input) input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') ddConnect(); });
  });
  davEl('ddBase').value = restore('ddBase', '');
  davEl('ddUser').value = restore('ddUser', 'admin');
  davEl('ddPass').value = restore('ddPass', '');
  davSetMode('direct');
})();

/* ---------- 背景音（环境声） ----------
   质量优先：
   · 海浪 = 真实录音取样（默认取《有光的地方》前 10 秒，循环播放）
   · 其余几档用 OfflineAudioContext 一次性渲染成带纹理的长缓冲（雨滴颗粒、
     阵风扫频、鲸叫滑音、车厢闷响），再循环播，比实时滤白噪真实得多。
   全部本地生成/取样，不占流量。 */
const amb = { kind: 'off', want: 'off', playingKind: null, vol: 0.25, ctx: null, out: null, src: null, bufs: {}, busy: false };

function ambCtx() {
  if (fx.ctx) return fx.ctx;
  if (!amb.ctx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    amb.ctx = new Ctx();
  }
  return amb.ctx;
}

/* 安卓/iOS 只允许「用户手势那一刻」把 AudioContext 激活。
   环境声生成要几秒，等生成完再 resume 已经错过手势，上下文会一直挂起 → 没声音。
   所以在点击的同步路径里先建好并 resume。 */
function ambUnlock() {
  try {
    const ctx = ambCtx();
    if (ctx.state !== 'running') ctx.resume().catch(() => {});
    // 用一个极短的静音源“顶”一下，部分机型靠这个才真正开始走时钟
    const b = ctx.createBuffer(1, 1, ctx.sampleRate);
    const src = ctx.createBufferSource();
    src.buffer = b;
    src.connect(ctx.destination);
    src.start(0);
  } catch (e) {}
}

/* 任何一次点按都顺手把上下文唤醒（用户可能先选了档位、后来才点屏幕） */
document.addEventListener('pointerdown', () => {
  if (amb.want && amb.want !== 'off') {
    const ctx = ambCtx();
    if (ctx.state !== 'running') ctx.resume().catch(() => {});
  }
}, { passive: true });

/* 粉噪/棕噪填充 */
function ambFillNoise(d, brown) {
  if (brown) {
    let last = 0;
    for (let i = 0; i < d.length; i++) {
      const w = Math.random() * 2 - 1;
      last = (last + 0.02 * w) / 1.02;
      d[i] = last * 3.2;
    }
    return;
  }
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < d.length; i++) {
    const w = Math.random() * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179; b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.96900 * b2 + w * 0.1538520; b3 = 0.86650 * b3 + w * 0.3104856;
    b4 = 0.55000 * b4 + w * 0.5329522; b5 = -0.7616 * b5 - w * 0.0168980;
    d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
    b6 = w * 0.115926;
  }
}

/* 把一段 AudioBuffer 编码成 16bit WAV（用于缓存到 IndexedDB） */
function ambEncodeWav(buf) {
  const ch = Math.min(2, buf.numberOfChannels);
  const len = buf.length;
  const rate = buf.sampleRate;
  const dataLen = len * ch * 2;
  const out = new ArrayBuffer(44 + dataLen);
  const v = new DataView(out);
  const wr = (o, str) => { for (let i = 0; i < str.length; i++) v.setUint8(o + i, str.charCodeAt(i)); };
  wr(0, 'RIFF'); v.setUint32(4, 36 + dataLen, true); wr(8, 'WAVE');
  wr(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
  v.setUint16(22, ch, true); v.setUint32(24, rate, true);
  v.setUint32(28, rate * ch * 2, true); v.setUint16(32, ch * 2, true); v.setUint16(34, 16, true);
  wr(36, 'data'); v.setUint32(40, dataLen, true);
  const chans = [];
  for (let c = 0; c < ch; c++) chans.push(buf.getChannelData(c));
  let o = 44;
  for (let i = 0; i < len; i++) {
    for (let c = 0; c < ch; c++) {
      let x = Math.max(-1, Math.min(1, chans[c][i]));
      v.setInt16(o, x < 0 ? x * 0x8000 : x * 0x7FFF, true);
      o += 2;
    }
  }
  return new Blob([out], { type: 'audio/wav' });
}

/* 找《有光的地方》这首歌，取前 N 秒做海浪取样 */
/* 海浪用的是《有光的地方》前 30 秒，但已经把吉他（窄带谐波）削掉了：
   离线用「沿频率方向的中值滤波 + 峰值抑制」把谱线压平，只留宽带浪声，
   做成 28.8 秒无缝循环（尾接首交叉淡化），96kbps 单声道，339KB，随包发布。 */
const SEA_FILE = 'assets/sea-loop.mp3';

async function ambSeaSample(ctx) {
  const key = 'seaFile';
  if (amb.bufs[key]) return amb.bufs[key];

  // 1) 内存/本地缓存
  try {
    const rec = await phGet('amb', key);
    if (rec && rec.blob) {
      const buf = await ctx.decodeAudioData(await rec.blob.arrayBuffer());
      amb.bufs[key] = buf;
      return buf;
    }
  } catch (e) {}

  // 2) 取随包文件（同源，一次拿到后缓存进 IndexedDB）
  try {
    const r = await fetch(SEA_FILE, { cache: 'force-cache' });
    if (!r.ok) return null;
    const blob = await r.blob();
    const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
    amb.bufs[key] = buf;
    try { await phPut('amb', key, { blob, at: Date.now() }); } catch (e) {}
    return buf;
  } catch (e) {
    return null;
  }
}

/* 用 OfflineAudioContext 渲染一档环境声（带纹理，可循环） */
async function ambRenderSynth(kind) {
  if (amb.bufs[kind]) return amb.bufs[kind];
  const rate = 44100;
  const secs = kind === 'whale' ? 24 : 16;
  const off = new OfflineAudioContext(2, rate * secs, rate);

  const noise = (brown, seconds = secs) => {
    const b = off.createBuffer(2, Math.floor(rate * seconds), rate);
    for (let c = 0; c < 2; c++) ambFillNoise(b.getChannelData(c), brown);
    return b;
  };

  const master = off.createGain();
  master.gain.value = 0.9;
  master.connect(off.destination);

  if (kind === 'rain') {
    // 底噪：细密雨幕
    const bed = off.createBufferSource();
    bed.buffer = noise(false);
    bed.loop = true;
    const bedHp = off.createBiquadFilter(); bedHp.type = 'highpass'; bedHp.frequency.value = 700;
    const bedLp = off.createBiquadFilter(); bedLp.type = 'lowpass'; bedLp.frequency.value = 7500;
    const bedG = off.createGain(); bedG.gain.value = 0.30;
    bed.connect(bedHp).connect(bedLp).connect(bedG).connect(master);
    bed.start();

    // 雨滴：短促衰减脉冲，铺满整段
    const drops = off.createBuffer(2, rate * secs, rate);
    for (let c = 0; c < 2; c++) {
      const d = drops.getChannelData(c);
      const count = secs * 260;
      for (let n = 0; n < count; n++) {
        const at = Math.floor(Math.random() * (d.length - 2000));
        const amp = 0.25 + Math.random() * 0.75;
        const dur = 60 + Math.floor(Math.random() * 420);
        const f = 900 + Math.random() * 5200;
        for (let i = 0; i < dur; i++) {
          const env = Math.exp(-i / (dur * 0.35));
          d[at + i] += Math.sin(2 * Math.PI * f * i / rate) * amp * env * 0.22;
        }
      }
    }
    const dropSrc = off.createBufferSource();
    dropSrc.buffer = drops;
    dropSrc.loop = true;
    const dropG = off.createGain(); dropG.gain.value = 0.55;
    dropSrc.connect(dropG).connect(master);
    dropSrc.start();

    // 轻微阵雨强弱
    const lfo = off.createOscillator(); lfo.frequency.value = 0.13;
    const lg = off.createGain(); lg.gain.value = 0.06;
    lfo.connect(lg).connect(bedG.gain); lfo.start();
  }

  if (kind === 'wind') {
    // 三层扫频风 + 低频底座
    const layers = [
      { f: 320, q: 0.7, g: 0.42, rate: 0.07, sweep: 190 },
      { f: 780, q: 1.1, g: 0.26, rate: 0.11, sweep: 420 },
      { f: 1900, q: 1.4, g: 0.10, rate: 0.05, sweep: 700 },
    ];
    for (const L of layers) {
      const src = off.createBufferSource();
      src.buffer = noise(false);
      src.loop = true;
      const bp = off.createBiquadFilter(); bp.type = 'bandpass'; bp.Q.value = L.q; bp.frequency.value = L.f;
      const g = off.createGain(); g.gain.value = L.g;
      const lfo = off.createOscillator(); lfo.frequency.value = L.rate;
      const lg = off.createGain(); lg.gain.value = L.sweep;
      lfo.connect(lg).connect(bp.frequency);
      src.connect(bp).connect(g).connect(master);
      src.start(); lfo.start();
    }
    const rumble = off.createBufferSource();
    rumble.buffer = noise(true);
    rumble.loop = true;
    const rlp = off.createBiquadFilter(); rlp.type = 'lowpass'; rlp.frequency.value = 130;
    const rg = off.createGain(); rg.gain.value = 0.35;
    rumble.connect(rlp).connect(rg).connect(master);
    rumble.start();
  }

  if (kind === 'whale') {
    const bed = off.createBufferSource();
    bed.buffer = noise(true);
    bed.loop = true;
    const blp = off.createBiquadFilter(); blp.type = 'lowpass'; blp.frequency.value = 520;
    const bg = off.createGain(); bg.gain.value = 0.5;
    bed.connect(blp).connect(bg).connect(master);
    bed.start();
    const swellLfo = off.createOscillator(); swellLfo.frequency.value = 0.06;
    const swellG = off.createGain(); swellG.gain.value = 0.18;
    swellLfo.connect(swellG).connect(bg.gain); swellLfo.start();

    // 3 声鲸叫：滑音 + 包络，位置错开
    const calls = [
      { t: 1.5, f0: 150, f1: 92, dur: 4.2, g: 0.30 },
      { t: 9.0, f0: 108, f1: 168, dur: 3.4, g: 0.24 },
      { t: 16.5, f0: 175, f1: 118, dur: 5.0, g: 0.26 },
    ];
    for (const c of calls) {
      const osc = off.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(c.f0, c.t);
      osc.frequency.exponentialRampToValueAtTime(c.f1, c.t + c.dur);
      const g = off.createGain();
      g.gain.setValueAtTime(0.0001, c.t);
      g.gain.exponentialRampToValueAtTime(c.g, c.t + c.dur * 0.3);
      g.gain.exponentialRampToValueAtTime(0.0001, c.t + c.dur);
      osc.connect(g).connect(master);
      osc.start(c.t);
      osc.stop(c.t + c.dur + 0.05);
    }
  }

  if (kind === 'cabin') {
    // 低频轰鸣
    const rumble = off.createBufferSource();
    rumble.buffer = noise(true);
    rumble.loop = true;
    const rlp = off.createBiquadFilter(); rlp.type = 'lowpass'; rlp.frequency.value = 190;
    const rg = off.createGain(); rg.gain.value = 0.85;
    rumble.connect(rlp).connect(rg).connect(master);
    rumble.start();

    // 车身共鸣（62Hz 轻微驻波）
    const res = off.createOscillator(); res.type = 'sine'; res.frequency.value = 62;
    const resG = off.createGain(); resG.gain.value = 0.035;
    res.connect(resG).connect(master); res.start();

    // 胎噪嘶声
    const hiss = off.createBufferSource();
    hiss.buffer = noise(false);
    hiss.loop = true;
    const hbp = off.createBiquadFilter(); hbp.type = 'bandpass'; hbp.frequency.value = 2300; hbp.Q.value = 0.5;
    const hg = off.createGain(); hg.gain.value = 0.07;
    hiss.connect(hbp).connect(hg).connect(master);
    hiss.start();

    // 偶发路面闷响
    for (let k = 0; k < 7; k++) {
      const at = 0.8 + k * 2.1 + Math.random() * 0.5;
      const osc = off.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(58, at);
      osc.frequency.exponentialRampToValueAtTime(34, at + 0.22);
      const g = off.createGain();
      g.gain.setValueAtTime(0.0001, at);
      g.gain.exponentialRampToValueAtTime(0.09, at + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, at + 0.26);
      osc.connect(g).connect(master);
      osc.start(at);
      osc.stop(at + 0.3);
    }
  }

  const buf = await off.startRendering();
  amb.bufs[kind] = buf;
  return buf;
}

async function ambGetBuffer(kind) {
  const ctx = ambCtx();
  if (kind === 'sea') {
    const real = await ambSeaSample(ctx);
    if (real) return real;
    return await ambRenderSynth('whale');       // 取不到取样时退回合成海床
  }
  return await ambRenderSynth(kind);
}

function ambStop() {
  if (amb.src) {
    try { amb.src.stop(); } catch (e) {}
    try { amb.src.disconnect(); } catch (e) {}
    amb.src = null;
  }
  if (amb.out) {
    try { amb.out.disconnect(); } catch (e) {}
    amb.out = null;
  }
}

const AMB_LABEL = { off: '关闭', sea: '海浪', rain: '下雨', whale: '鲸鱼', wind: '风声', cabin: '车厢' };

function ambSyncUI() {
  const stat = document.getElementById('ambStat');
  if (stat) stat.textContent = AMB_LABEL[amb.kind] || '关闭';
  const seg = document.getElementById('ambSeg');
  if (seg) seg.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.amb === amb.kind));
  const vol = document.getElementById('ambVol');
  const volVal = document.getElementById('ambVolVal');
  if (vol) vol.value = String(Math.round(amb.vol * 100));
  if (volVal) volVal.textContent = Math.round(amb.vol * 100) + '%';
}

/* 期望播放的档位（amb.want）和实际在播的档位（amb.playingKind）。
   任何异常（切换中、上下文挂起、被系统打断）都由守护循环补回来，
   不会出现“音量一调就没声了”。 */
async function ambEnsure() {
  const want = amb.want || 'off';
  if (want === 'off') {
    if (amb.src) ambStop();
    amb.playingKind = null;
    return;
  }
  if (amb.src && amb.playingKind === want) {
    const ctx = ambCtx();
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    if (amb.out) amb.out.gain.value = amb.vol;
    return;
  }
  if (amb.busy) return;
  amb.busy = true;

  const tip = document.getElementById('ambTip');
  try {
    const ctx = ambCtx();
    if (ctx.state !== 'running') await ctx.resume().catch(() => {});
    const buf = await ambGetBuffer(want);
    if (!buf) throw new Error('没取到音频');
    if ((amb.want || 'off') !== want) return;      // 生成期间又切走了

    ambStop();
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    const out = ctx.createGain();
    out.gain.value = amb.vol;
    src.connect(out).connect(ctx.destination);
    src.start();
    amb.src = src;
    amb.out = out;
    amb.playingKind = want;

    // 起播后仍是 suspended：等下一次点按自动恢复
    if (ctx.state !== 'running') {
      if (tip) tip.textContent = '已就绪，点一下屏幕任意处开始播放';
    }

    if (tip) {
      tip.textContent = want === 'sea'
        ? '海浪取自《有光的地方》，已去掉吉他，28.8 秒无缝循环。'
        : '正在播放，音量可在下面调。';
    }
  } catch (e) {
    if (tip) tip.textContent = '生成失败：' + (e.message || e);
  } finally {
    amb.busy = false;
  }
}

function ambApply(kind) {
  const next = kind || 'off';
  amb.kind = next;
  amb.want = next;
  ambSyncUI();
  save('amb', { kind: amb.kind, vol: amb.vol });
  ambEnsure();
}

/* 守护循环：只要期望是在播，就保证一直有声 */
setInterval(() => {
  if (amb.want && amb.want !== 'off') ambEnsure();
}, 1800);

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && amb.want && amb.want !== 'off') ambEnsure();
});

(() => {
  const saved = restore('amb', { kind: 'off', vol: 0.25 }) || {};
  amb.vol = typeof saved.vol === 'number' ? saved.vol : 0.25;
  amb.kind = saved.kind || 'off';
  amb.want = amb.kind;

  const row = document.querySelector('[data-act="amb"]');
  const pop = document.getElementById('ambPop');
  if (row && pop) {
    row.addEventListener('click', () => {
      ambUnlock();
      pop.hidden = !pop.hidden;
      settingsOpen(false);
      ambSyncUI();
      if (!pop.hidden) ambApply(amb.kind);      // 打开面板即恢复上次的选择
    });
  }
  const close = document.getElementById('ambClose');
  if (close) close.addEventListener('click', () => { pop.hidden = true; });

  const seg = document.getElementById('ambSeg');
  if (seg) seg.addEventListener('click', (ev) => {
    const b = ev.target.closest('button');
    if (!b || !b.dataset.amb) return;
    ambUnlock();                    // 必须在手势里、且要在生成之前
    ambApply(b.dataset.amb);
  });

  const vol = document.getElementById('ambVol');
  const volVal = document.getElementById('ambVolVal');
  if (vol) {
    vol.addEventListener('input', () => {
      amb.vol = Number(vol.value) / 100;
      if (volVal) volVal.textContent = vol.value + '%';
      if (amb.out) amb.out.gain.value = amb.vol;
      ambEnsure();          // 万一被系统打断了，这里补回来
      save('amb', { kind: amb.kind, vol: amb.vol });
    });
    ambSyncUI();
  }
})();

/* ---------- 网盘面板交互 ---------- */
(() => {
  dav.pop = davEl('davPop');
  const btnDav = davEl('btnDav');
  if (!dav.pop || !btnDav) return;

  btnDav.addEventListener('click', () => {
    dav.pop.hidden = !dav.pop.hidden;
    btnDav.classList.toggle('on', !dav.pop.hidden);
    if (!dav.pop.hidden) el.fxPop.hidden = true;
  });

  const davCloseBtn = davEl('davClose');
  if (davCloseBtn) davCloseBtn.addEventListener('click', () => { dav.pop.hidden = true; });

  const proxyBtn = davEl('ddFixProxy');
  if (proxyBtn) proxyBtn.addEventListener('click', ddEnableProxy);

  const addAll = davEl('davAddAll');
  if (addAll) addAll.addEventListener('click', ddAddFolder);

  const addBtn = davEl('davAdd');
  if (addBtn) addBtn.addEventListener('click', davAdd);

  const upBtn = davEl('davUp');
  if (upBtn) upBtn.addEventListener('click', () => {
    const parts = dav.dir.replace(/\/+$/, '').split('/').filter(Boolean);
    parts.pop();
    const up = '/' + parts.join('/');
    if (dav.mode === 'direct') { ddBrowse(up); return; }
    if (!dav.cur) return;
    davOpenBrowse(dav.cur, up);
  });

  document.addEventListener('pointerdown', (ev) => {
    if (dav.pop.hidden) return;
    if (dav.pop.contains(ev.target) || btnDav.contains(ev.target)) return;
    dav.pop.hidden = true;
  });
})();

/* ---------- 语音引擎面板 ---------- */
function renderVskStat() {
  const box = document.getElementById('vskStat');
  if (!box) return;
  if (vsk.ready) box.textContent = '就绪（离线识别）';
  else if (vsk.busy) box.textContent = '正在加载…';
  else box.textContent = '未初始化（本地识别）';
}

(() => {
  const row = document.querySelector('[data-act="vsk"]');
  const pop = document.getElementById('vskPop');
  if (row && pop) {
    row.addEventListener('click', () => {
      pop.hidden = !pop.hidden;
      settingsOpen(false);
      renderVskStat();
    });
  }
  const close = document.getElementById('vskClose');
  if (close) close.addEventListener('click', () => { pop.hidden = true; });

  const init = document.getElementById('vskInit');
  if (init) init.addEventListener('click', async () => {
    init.disabled = true;
    await vskInit();
    init.disabled = false;
    renderVskStat();
  });

  const clr = document.getElementById('vskClear');
  if (clr) clr.addEventListener('click', async () => {
    try {
      const c = await caches.open(VOSK_CACHE);
      await c.delete(VOSK_MODEL);
      const t = document.getElementById('vskTip');
      if (t) t.textContent = '模型缓存已清除，下次使用会重新加载。';
    } catch (e) {}
  });
})();

/* ---------- 车机防误拨 ----------
   网页自身从不发起拨号（全项目没有 tel:/callto:）。
   真正的风险是「车机自带语音助手同时拾音」——它听到我们唤醒词/指令，
   可能当成语音拨号。网页无法让车机闭嘴，能做的是：
   1) 检测到车机/蓝牙输出时，自动关掉「常驻唤醒」，只允许按键说话
      （常驻唤醒会让麦克风一直开着，车机更容易误触发）
   2) 在界面上明确提示：请关闭车机的免唤醒/语音拨号
   ----- */
const CAR_LABEL_RE = /(car|车|车载|hands[\s-]?free|a2dp|bluetooth|蓝牙|sync|carplay|carlife)/i;

async function detectCarAudio() {
  try {
    const devs = await navigator.mediaDevices.enumerateDevices();
    const outs = devs.filter(d => d.kind === 'audiooutput');
    for (const d of outs) {
      if (CAR_LABEL_RE.test(d.label || '')) return d.label;
    }
    // 当前正在用的输出（Safari/Chrome 支持 setSinkId 时有 sinkId）
    if (fx.ctx && fx.ctx.sinkId) {
      const cur = outs.find(d => d.deviceId === fx.ctx.sinkId);
      if (cur && CAR_LABEL_RE.test(cur.label || '')) return cur.label;
    }
  } catch (e) {}
  return '';
}

function carGuardOn() {
  return restore('carGuard', true) !== false;
}

function renderCarStat(carLabel) {
  const box = document.getElementById('carStat');
  if (!box) return;
  if (!carGuardOn()) { box.textContent = '已关闭'; return; }
  box.textContent = carLabel ? ('已启用 · 检测到：' + carLabel.slice(0, 10)) : '已启用';
}

/* 蓝牙/车机在线时，把常驻唤醒关掉，并在语音面板提示 */
let carGuardLabel = '';

async function applyCarGuard() {
  if (!carGuardOn()) { renderCarStat(''); return; }
  carGuardLabel = await detectCarAudio();
  renderCarStat(carGuardLabel);
  if (carGuardLabel && voiceCfg.wake) {
    stopWake();
    if (el.voiceWake) el.voiceWake.checked = false;
    renderWakeStat();
    phToast('检测到车机/蓝牙：已关闭常驻唤醒，请按「语音」键说话（避免车机误拨）', undefined, 4200);
  }
  const hint = document.getElementById('voiceHint');
  if (hint && carGuardLabel) {
    hint.textContent = '车机模式：请按「语音」键说话。建议在车机里关闭「免唤醒 / 语音拨号」';
  }
}

/* 设备插拔时重新判断 */
try {
  navigator.mediaDevices && navigator.mediaDevices.addEventListener('devicechange', () => {
    applyCarGuard().catch(() => {});
  });
} catch (e) {}

document.querySelectorAll('[data-act="carguard"]').forEach(b => {
  b.addEventListener('click', async () => {
    const next = !carGuardOn();
    save('carGuard', next);
    phToast(next ? '车机防误拨：已启用（车机在线时只允许按键说话）' : '车机防误拨：已关闭', 1, 2400);
    await applyCarGuard();
  });
});

setTimeout(() => { applyCarGuard().catch(() => {}); }, 1500);

/* 语音唤醒开关：设置里一行就能开/关，不用先点语音按钮 */
function renderWakeStat() {
  const box = document.getElementById('wakeStat');
  if (box) box.textContent = voiceCfg.wake ? '已开启 · 说「小黑小黑」' : '关闭';
}

function toggleWake() {
  if (voiceCfg.wake) {
    stopWake();
    if (el.voiceBar) el.voiceBar.hidden = true;
  } else {
    startWake();
  }
  if (el.voiceWake) el.voiceWake.checked = !!voiceCfg.wake;
  renderWakeStat();
}

document.querySelectorAll('[data-act="wake"]').forEach(b => {
  b.addEventListener('click', toggleWake);
});

/* ============================================================
   点歌台：拼音首字母 / 歌名 / 歌手 → 追加到下一首
   ============================================================ */
let ktvCache = { src: null, rows: [] };

function ktvRows() {
  if (ktvCache.src === state.allTracks) return ktvCache.rows;
  const rows = state.allTracks.map(t => {
    const tn = voiceNorm(t.title);
    const an = voiceNorm(t.artist);
    const ts = pySyls(tn) || [];
    const as = pySyls(an) || [];
    return {
      t, tn, an,
      ti: ts.map(r => (r[0] || '')[0] || '').join(''),   // 歌名首字母
      tp: ts.map(r => r[0] || '').join(''),              // 歌名全拼
      ai: as.map(r => (r[0] || '')[0] || '').join(''),   // 歌手首字母
      ap: as.map(r => r[0] || '').join(''),              // 歌手全拼
    };
  });
  ktvCache = { src: state.allTracks, rows };
  return rows;
}

function ktvFind(q) {
  const s = String(q || '').trim().toLowerCase().replace(/\s+/g, '');
  if (!s) return { list: [], artist: null, artistAll: [] };
  const ascii = /^[a-z0-9]+$/.test(s);
  const rows = ktvRows();
  const hits = [];
  const byArtist = [];

  rows.forEach(r => {
    let aHit = 0;
    if (ascii) {
      if (r.ai && r.ai === s) aHit = 3;
      else if (r.ai && s.length >= 2 && r.ai.startsWith(s)) aHit = 2;
      else if (r.ap && s.length >= 4 && r.ap.startsWith(s)) aHit = 1;
    } else {
      if (r.an && r.an === s) aHit = 3;
      else if (r.an && r.an.includes(s)) aHit = 2;
    }
    if (aHit) byArtist.push({ r, aHit });

    let score = 0;
    if (ascii) {
      if (r.ti && r.ti === s) score = 100;
      else if (r.ti && r.ti.startsWith(s)) score = 94;
      else if (r.tp && r.tp.startsWith(s)) score = 88;
      else if (r.ti && r.ti.includes(s)) score = 84;
      else if (r.tp && r.tp.includes(s)) score = 76;
      else if (r.tn && r.tn.includes(s)) score = 70;
    } else {
      if (r.tn === s) score = 100;
      else if (r.tn && r.tn.includes(s)) score = 92;
    }
    if (score) hits.push({ r, score });
  });

  hits.sort((a, b) => b.score - a.score);
  byArtist.sort((a, b) => b.aHit - a.aHit);
  const artistName = byArtist.length ? (byArtist[0].r.t.artist || '') : '';
  const artistAll = artistName ? byArtist.filter(x => (x.r.t.artist || '') === artistName).map(x => x.r) : [];
  return { list: hits, artist: artistAll.length >= 2 ? artistName : null, artistAll };
}

function ktvRowEl(t) {
  const row = document.createElement('div');
  row.className = 'ktv-row';
  const tt = document.createElement('span');
  tt.className = 'ktv-t';
  tt.textContent = t.title || '(未知)';
  const aa = document.createElement('span');
  aa.className = 'ktv-a';
  aa.textContent = t.artist || '';
  const add = document.createElement('button');
  add.className = 'text-btn ktv-add';
  add.textContent = '追加';
  add.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (!queueAddOne(t)) { phToast('已经在已点队列里了', 1, 1200); return; }
    phToast('已追加：' + (t.title || ''), 1, 1400);
    if (state.index < 0) queueNextTrack();
  });
  row.addEventListener('click', () => {
    playTrackNow(t);            // 点歌：立即加入当前歌单并播放
    ktvOpen(false);
  });
  row.append(tt, aa, add);
  return row;
}

function renderKtvFoot() {
  const box = document.getElementById('ktvQueueCnt');
  if (box) box.textContent = '已点 ' + state.queueTracks.length + ' 首';
  const qp = document.getElementById('queuePop');
  if (qp && !qp.hidden) renderQueuePanel();
}

function ktvRender() {
  const list = document.getElementById('ktvList');
  const stat = document.getElementById('ktvStat');
  const q = document.getElementById('ktvQ');
  if (!list || !q) return;
  const res = ktvFind(q.value);
  list.replaceChildren();

  if (!q.value.trim()) {
    if (stat) stat.textContent = '输入字母找歌，点一下就「追加到下一首」';
    return;
  }

  if (res.artist) {
    const head = document.createElement('div');
    head.className = 'ktv-row head';
    const t = document.createElement('span');
    t.className = 'ktv-t';
    t.textContent = '歌手「' + res.artist + '」共 ' + res.artistAll.length + ' 首';
    const b = document.createElement('button');
    b.className = 'text-btn ktv-add';
    b.textContent = '全部追加';
    b.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const n = queueAddMany(res.artistAll.map(r => r.t));
      phToast(n ? '已追加 ' + n + ' 首到下一首' : '这些已经在队列里了', 1, 1600);
      if (state.index < 0) queueNextTrack();
    });
    head.append(t, b);
    list.appendChild(head);
    res.artistAll.slice(0, 120).forEach(r => list.appendChild(ktvRowEl(r.t)));
  }

  const rest = res.list
    .filter(x => !res.artist || (x.r.t.artist || '') !== res.artist)
    .slice(0, 120);
  rest.forEach(x => list.appendChild(ktvRowEl(x.r.t)));

  if (stat) {
    if (res.list.length) {
      stat.textContent = '找到 ' + res.list.length + ' 首' +
        (res.list.length > 1 ? '，继续输入字母可缩小范围；点歌名立即播放' : '，点一下立即播放');
    } else if (res.artist) {
      stat.textContent = '歌手「' + res.artist + '」共 ' + res.artistAll.length + ' 首';
    } else {
      stat.textContent = '还没有匹配，继续输入字母（如 xc → 消愁）';
    }
  }
}

/* 键盘弹出时可视高度会变小：把面板高度压在可视区域内，输入框和结果都不会被挡 */
function ktvFitViewport() {
  const pop = document.getElementById('ktvPop');
  if (!pop || pop.hidden) return;
  const vv = window.visualViewport;
  if (!vv) return;
  const top = pop.getBoundingClientRect().top;
  const room = vv.height - top - 12;
  if (room > 140) pop.style.maxHeight = Math.min(room, window.innerHeight * 0.72) + 'px';
}

function ktvOpen(show) {
  const pop = document.getElementById('ktvPop');
  if (!pop) return;
  if (!show) {
    pop.hidden = true;
    pop.style.maxHeight = '';
    const q0 = document.getElementById('ktvQ');
    if (q0) { try { q0.blur(); } catch (e) {} }
    return;
  }
  closePanels();
  pop.hidden = false;
  renderKtvFoot();
  ktvFitViewport();
  const q = document.getElementById('ktvQ');
  if (q) {
    q.value = '';
    ktvRender();
    setTimeout(() => { try { q.focus(); } catch (e) {} }, 60);
  }
  if (window.visualViewport && !window.__ktvVvBound) {
    window.__ktvVvBound = true;
    window.visualViewport.addEventListener('resize', ktvFitViewport);
    window.visualViewport.addEventListener('scroll', ktvFitViewport);
  }
}

(() => {
  const btn = document.getElementById('btnKtv');
  if (btn) btn.addEventListener('click', () => {
    const pop = document.getElementById('ktvPop');
    ktvOpen(!pop || pop.hidden);
  });
  const close = document.getElementById('ktvClose');
  if (close) close.addEventListener('click', () => ktvOpen(false));

  const q = document.getElementById('ktvQ');
  if (q) {
    let tm = null;
    q.addEventListener('input', () => { clearTimeout(tm); tm = setTimeout(ktvRender, 90); });
    q.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter') return;
      const res = ktvFind(q.value);
      const first = res.list[0] ? res.list[0].r.t : (res.artistAll[0] ? res.artistAll[0].t : null);
      if (!first) return;
      if (!queueAddOne(first)) { phToast('已经在队列里了', 1, 1200); return; }
      phToast('已追加到下一首：' + (first.title || ''), 1, 1400);
      if (state.index < 0) queueNextTrack();
    });
  }

  const clear = document.getElementById('ktvClear');
  if (clear) clear.addEventListener('click', () => {
    const n = state.queueTracks.length;
    state.queueTracks.length = 0;
    renderKtvFoot();
    phToast(n ? '已清空队列（' + n + ' 首）' : '队列本来就是空的', 1, 1200);
  });
})();

/* ============================================================
   当前歌单：现在在放什么 + 已点队列
   ============================================================ */
function playTrackNow(t) {
  if (!t) return;
  const qi = state.queueTracks.findIndex(x => x.path === t.path);
  if (qi >= 0) state.queueTracks.splice(qi, 1);      // 直接从已点里拿出来播
  let i = state.tracks.findIndex(x => x && x.path === t.path);
  if (i < 0) {
    const at = state.index >= 0 ? state.index + 1 : 0;
    state.tracks.splice(at, 0, t);
    el.spacer.style.height = (state.tracks.length * ROW_H) + 'px';
    el.empty.hidden = state.tracks.length > 0;
    renderWindow(true);
    i = at;
  }
  playIndex(i);
  renderKtvFoot();
}

function renderQueuePanel() {
  const list = document.getElementById('queueList');
  if (!list) return;
  list.replaceChildren();

  const cur = state.tracks[state.index];
  const src = viewLabel() || '全部歌曲';
  const stat = document.getElementById('queueStat');
  if (stat) stat.textContent = '来源：' + src + ' · ' + state.tracks.length + ' 首';

  if (!cur) {
    const empty = document.createElement('div');
    empty.className = 'ktv-row head';
    empty.textContent = '还没在放歌';
    list.appendChild(empty);
  } else {
    const now = document.createElement('div');
    now.className = 'ktv-row head';
    const t1 = document.createElement('span');
    t1.className = 'ktv-t';
    t1.textContent = '正在播放：' + (cur.title || '');
    now.appendChild(t1);
    list.appendChild(now);
  }

  if (!state.queueTracks.length) {
    const tip = document.createElement('div');
    tip.className = 'ktv-row head';
    tip.textContent = '已点队列是空的 —— 点「点歌」找歌，点歌名立即播放，点「追加」排到后面';
    list.appendChild(tip);
  } else {
    state.queueTracks.forEach((t, k) => {
      const row = document.createElement('div');
      row.className = 'ktv-row';
      const idx = document.createElement('span');
      idx.className = 'ktv-a';
      idx.textContent = (k + 1) + '.';
      const tt = document.createElement('span');
      tt.className = 'ktv-t';
      tt.textContent = t.title || '(未知)';
      const aa = document.createElement('span');
      aa.className = 'ktv-a';
      aa.textContent = t.artist || '';
      const rm = document.createElement('button');
      rm.className = 'text-btn ktv-add';
      rm.textContent = '移除';
      rm.addEventListener('click', (ev) => {
        ev.stopPropagation();
        state.queueTracks.splice(k, 1);
        renderKtvFoot();
      });
      row.addEventListener('click', () => { playTrackNow(t); });
      row.append(idx, tt, aa, rm);
      list.appendChild(row);
    });
  }

  const cnt = document.getElementById('queueCnt');
  if (cnt) cnt.textContent = '已点 ' + state.queueTracks.length + ' 首';
  list.scrollTop = 0;
}

function queueOpen(show) {
  const pop = document.getElementById('queuePop');
  if (!pop) return;
  if (!show) { pop.hidden = true; return; }
  closePanels();
  pop.hidden = false;
  renderQueuePanel();
}

(() => {
  const btn = document.getElementById('btnQueue');
  if (btn) btn.addEventListener('click', () => {
    const pop = document.getElementById('queuePop');
    queueOpen(!pop || pop.hidden);
  });
  const close = document.getElementById('queueClose');
  if (close) close.addEventListener('click', () => queueOpen(false));
  const clear = document.getElementById('queueClear');
  if (clear) clear.addEventListener('click', () => {
    const n = state.queueTracks.length;
    state.queueTracks.length = 0;
    renderKtvFoot();
    phToast(n ? '已清空已点（' + n + ' 首）' : '已点队列本来就是空的', 1, 1200);
  });

  /* 点弹窗外面任意位置就收起 */
  document.addEventListener('click', (ev) => {
    const t = ev.target;
    if (!t || !t.closest) return;
    const kp = document.getElementById('ktvPop');
    if (kp && !kp.hidden && !t.closest('#ktvPop') && !t.closest('#btnKtv')) ktvOpen(false);
    const qp = document.getElementById('queuePop');
    if (qp && !qp.hidden && !t.closest('#queuePop') && !t.closest('#btnQueue')) queueOpen(false);
  });
})();

/* ============================================================
   新建歌单：可指定网盘文件夹的全部歌曲，可选全部下载到本地
   ============================================================ */
const plNew = { dir: '/', picked: [], pending: null, pendingDir: '', navAt: 0, sel: '', listing: false };

function plNewOpen(show) {
  const pop = document.getElementById('plNewPop');
  if (!pop) return;
  if (!show) { pop.hidden = true; return; }
  closePanels();
  pop.hidden = false;
  plNew.dir = '/';
  plNew.picked = [];
  const name = document.getElementById('plNewName');
  const stat = document.getElementById('plNewStat');
  const pick = document.getElementById('plNewPick');
  const dl = document.getElementById('plNewDl');
  if (name) name.value = '';
  if (stat) stat.textContent = dd.base ? '可以直接导入网盘一个文件夹里的全部歌曲' : '还没连接网盘；可以先建空歌单，或去设置 → 网盘连接';
  if (pick) pick.hidden = true;
  if (dl) dl.checked = false;
  const resel = document.getElementById('plNewResel');
  if (resel) resel.hidden = true;
  const ver = document.getElementById('plNewVer');
  if (ver) ver.textContent = RUN_VER ? ('版本 ' + RUN_VER) : '';
  /* 不再自动聚焦歌单名：手机上键盘会立刻弹起，把面板挤变形，点哪都容易点错 */
  plPickBrowse('/').catch(() => {});      // 直接列出根目录，不用再点一次“导入”
}

async function plPickBrowse(dir) {
  const stat = document.getElementById('plNewStat');
  if (!(await ddEnsure())) { if (stat) stat.textContent = '网盘没连上：设置 → 网盘 里连一次（只需一次）'; return; }
  plNew.dir = dir || '/';
  plNew.sel = '';
  plNew.navAt = Date.now();          // 刚进入目录，短时间内不响应「选择」，防止连点误触
  try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch (e) {}
  const pathBox = document.getElementById('plPickPath');
  const list = document.getElementById('plPickList');
  const box = document.getElementById('plNewPick');
  if (box) box.hidden = false;
  if (pathBox) pathBox.textContent = plNew.dir;
  if (!list) return;
  list.replaceChildren();
  const tip = document.createElement('div');
  tip.className = 'ktv-row head';
  tip.textContent = '正在读取 ' + plNew.dir + ' …';
  list.appendChild(tip);

  let res;
  try {
    res = await ddApi('/api/fs/list', { path: plNew.dir, password: '', page: 1, per_page: 500, refresh: false }, true);
  } catch (e) {
    tip.textContent = '读取失败：' + ddErrText(e);
    return;
  }
  const content = (res.data || {}).content || [];
  const dirs = content.filter(x => x.is_dir);
  const files = content.filter(x => !x.is_dir && /\.(mp3|wav|flac|m4a|ape|ogg|aac)$/i.test(x.name));

  /* 只列文件夹：点一下＝进入下一级，不会“误选”。
     文件数量写在下面一行提示里；要选当前这一层，按底部的「选择当前文件夹」。 */
  list.replaceChildren();
  if (!dirs.length) {
    const empty = document.createElement('div');
    empty.className = 'pl-empty';
    empty.textContent = '这里没有子文件夹' + (files.length ? '（本层有 ' + files.length + ' 首音频，可以直接选这个文件夹）' : '');
    list.appendChild(empty);
  }
  dirs.forEach(d => {
    const row = document.createElement('div');
    row.className = 'ktv-row pl-dir';
    row.dataset.name = d.name;
    if (plNew.sel === d.name) row.classList.add('sel');
    const t = document.createElement('span');
    t.className = 'ktv-t';
    const ic = document.createElement('span');
    ic.textContent = '📁';
    const nm = document.createElement('span');
    nm.textContent = d.name;
    nm.style.overflow = 'hidden';
    nm.style.textOverflow = 'ellipsis';
    nm.style.whiteSpace = 'nowrap';
    t.append(ic, nm);
    row.appendChild(t);
    row.addEventListener('click', () => {
      plNew.sel = (plNew.sel === d.name) ? '' : d.name;
      document.querySelectorAll('#plPickList .pl-dir').forEach(x => {
        x.classList.toggle('sel', x.dataset.name === plNew.sel);
      });
      const st = document.getElementById('plNewStat');
      if (st) {
        st.textContent = plNew.sel
          ? '已选中「' + plNew.sel + '」—— 按「↓ 下一级」进入，或按下面的「✓ 选择」直接用这一层'
          : ((plNew.dir || '/') + '：本层 ' + files.length + ' 首音频' + (dirs.length ? ' · ' + dirs.length + ' 个子文件夹' : ''));
      }
    });
    list.appendChild(row);
  });
  if (stat) {
    stat.textContent = (plNew.dir || '/') + '：本层 ' + files.length + ' 首音频'
      + (dirs.length ? ' · ' + dirs.length + ' 个文件夹（点一下选中，再按「↓ 下一级」进入）' : '');
  }
  plNew.pending = null;
  plNew.pendingDir = '';
  const useBtn = document.getElementById('plPickUse');
  if (useBtn) useBtn.textContent = '✓ 选择「' + (plNew.dir || '/') + '」及其子文件夹';
}

async function plPickUse() {
  const stat = document.getElementById('plNewStat');
  const useBtn = document.getElementById('plPickUse');
  const okBtn = document.getElementById('plNewOk');
  if (plNew.listing) return;
  if (!(await ddEnsure())) { if (stat) stat.textContent = '网盘没连上：设置 → 网盘 里连一次'; return; }

  /* 列目录可能是几十秒：期间锁住「创建歌单」，否则会在还没扫完时写出 0 首歌单 */
  plNew.listing = true;
  plNew.picked = [];                 // 先清空，避免沿用上一次的旧选择
  if (okBtn) { okBtn.disabled = true; okBtn.textContent = '正在列出…'; }
  if (useBtn) { useBtn.disabled = true; useBtn.textContent = '正在列出…'; }
  if (stat) stat.textContent = '正在列出 ' + plNew.dir + ' 的全部歌曲…';

  const skipped = [];
  const acc = [];
  let items = [];
  let timer = null;
  try {
    timer = setInterval(() => {
      if (stat) stat.textContent = '正在列出 ' + plNew.dir + ' … 已找到 ' + acc.length + ' 首';
    }, 400);
    items = await ddListAll(plNew.dir, acc, 0, skipped);
  } catch (e) {
    if (timer) clearInterval(timer);
    plNew.listing = false;
    if (okBtn) { okBtn.disabled = false; okBtn.textContent = '创建歌单'; }
    if (useBtn) { useBtn.disabled = false; useBtn.textContent = '✓ 选择「' + (plNew.dir || '/') + '」及其子文件夹'; }
    if (stat) stat.textContent = '列出失败：' + ddErrText(e);
    return;
  }
  if (timer) clearInterval(timer);
  plNew.listing = false;
  if (okBtn) { okBtn.disabled = false; okBtn.textContent = '创建歌单'; }
  if (useBtn) { useBtn.disabled = false; useBtn.textContent = '✓ 选择「' + (plNew.dir || '/') + '」及其子文件夹'; }
  if (!items.length) {
    if (stat) stat.textContent = '这个文件夹里没有音频（换一个目录，或进入子文件夹再选）';
    phToast('这个文件夹里没有音频', undefined, 2600);
    return;
  }
  plNew.picked = items.map(it => {
    const [a, t] = splitArtistTitle(it.name.replace(/\.[^.]+$/, ''));
    return {
      artist: a, title: t, tag: '', format: (it.name.split('.').pop() || '').toUpperCase(),
      sizeMB: Math.round(it.size / 1e5) / 10, cat: '网盘', source: '网盘',
      path: 'dd:' + it.path, davPath: it.path, remote: true,
    };
  });
  if (stat) {
    stat.textContent = '已选 ' + plNew.picked.length + ' 首（' + (plNew.dir || '/') + '）'
      + (skipped.length ? '，跳过 ' + skipped.length + ' 个无权限目录' : '')
      + ' —— 下面点「创建歌单」';
  }
  const box = document.getElementById('plNewPick');
  if (box) box.hidden = true;
  const resel = document.getElementById('plNewResel');
  if (resel) resel.hidden = false;
}

function plNewOk() {
  if (plNew.listing) { phToast('还在列出歌曲，稍等一下…', undefined, 1800); return; }
  if (!plNew.picked.length) {
    phToast('还没选到歌：先在列表里点文件夹 →「↓ 下一级」→「✓ 选择」', undefined, 3000);
    return;
  }
  const nameInput = document.getElementById('plNewName');
  const dlBox = document.getElementById('plNewDl');
  const wantDl = !!(dlBox && dlBox.checked);
  let name = (nameInput && nameInput.value || '').trim();
  if (!name) name = '我的歌单 ' + (lib.playlists.length + 1);
  const picked = plNew.picked.slice();

  const pl = { id: 'pl' + Date.now().toString(36), name: name.slice(0, 30), items: picked.map(snapTrack) };
  lib.playlists.push(pl);
  saveLib();
  renderLibUI();
  plNewOpen(false);

  if (picked.length) {
    phToast('已创建「' + pl.name + '」：' + picked.length + ' 首', 1, 2200);
  } else {
    phToast('已创建空歌单「' + pl.name + '」', 1, 1800);
  }

  if (wantDl && picked.length) {
    if (!dd.base) {
      phToast('还没连接网盘，无法下载到本地', undefined, 2600);
    } else {
      const room = Math.max(0, 1000 - ddCache.stats.count);
      const list = picked.slice(0, room);
      if (!list.length) {
        phToast('本地缓存已满（1000 首），先到设置里清一点', undefined, 2600);
      } else {
        ddCache.bulk = { total: list.length, done: 0 };
        list.forEach(t => ddCacheQueue(t));
        if (list.length < picked.length) {
          phToast('缓存上限 1000 首，本次只下载前 ' + list.length + ' 首', undefined, 2800);
        }
      }
    }
  }

  if (picked.length) setView('pl', pl.id);     // 没歌就别把界面切到一个空列表
}

(() => {
  const close = document.getElementById('plNewClose');
  if (close) close.addEventListener('click', () => plNewOpen(false));
  const resel = document.getElementById('plNewResel');
  if (resel) resel.addEventListener('click', () => {
    resel.hidden = true;
    plNew.picked = [];
    plPickBrowse('/').catch(() => {});
  });
  const up = document.getElementById('plPickUp');
  if (up) up.addEventListener('click', () => {
    const parent = plNew.dir.replace(/\/[^/]+$/, '') || '/';
    plPickBrowse(parent).catch(() => {});
  });
  const home = document.getElementById('plPickHome');
  if (home) home.addEventListener('click', () => plPickBrowse('/').catch(() => {}));
  const down = document.getElementById('plPickDown');
  if (down) down.addEventListener('click', () => {
    const st = document.getElementById('plNewStat');
    if (!plNew.sel) {
      if (st) st.textContent = '先在列表里点一下文件夹（会高亮），再按「↓ 下一级」';
      return;
    }
    const next = (plNew.dir === '/' ? '' : plNew.dir) + '/' + plNew.sel;
    plPickBrowse(next).catch(() => {});
  });
  const use = document.getElementById('plPickUse');
  if (use) use.addEventListener('click', () => plPickUse().catch(() => {}));
  const ok = document.getElementById('plNewOk');
  if (ok) ok.addEventListener('click', plNewOk);

  document.addEventListener('click', (ev) => {
    const t = ev.target;
    if (!t || !t.closest) return;
    const pop = document.getElementById('plNewPop');
    if (pop && !pop.hidden && !t.closest('#plNewPop') && !t.closest('[data-act="newpl"]')) plNewOpen(false);
  });
})();
