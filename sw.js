// sw.js  (שורש האתר)
// Service Worker: האתר נפתח ועובד גם בלי אינטרנט, ואפשר להתקין אותו כאפליקציה (PWA).
// What it keeps, and how:
//   - the page itself (navigation): network first, so a new version arrives at once; the saved copy
//     when there is no network
//   - our own files (js/ocr/*, icons, manifest): served from the cache, refreshed in the background
//   - pinned CDN files (math.js, Plotly, Transformers.js, the ONNX runtime, fonts): cache first – their
//     URLs carry a version, so a cached copy is never stale. They are fetched with CORS, so the answer's
//     status can be read: only a successful download is kept (never an error page, forever)
//   - the model files from Hugging Face: not touched here. Transformers.js keeps them in its own cache
//     ("transformers-cache"), and they are far too big to copy twice. Only the small .json settings
//     files are kept here too (network first): Transformers.js asks for some of them at "main" even
//     when a revision is pinned, and offline that request would stop the engine from loading.
// VERSION is the site's version (sh tools/bump-version.sh <new>); old caches are deleted on activation.

const VERSION = '20261219b';
const APP = `app-${VERSION}`;
const CDN = 'cdn-v2';                     // versioned URLs: kept across app versions (v1 could hold failed downloads)
const HF_META = 'hf-meta-v1';             // small model settings files (.json) from Hugging Face

// the minimum for the first offline start (the rest is cached the first time it is used)
const PRECACHE = [
  './',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/apple-touch-icon.png',
];
const CDN_PRECACHE = [
  'https://cdn.jsdelivr.net/npm/mathjs@15.3.0/lib/browser/math.js',
  'https://cdn.jsdelivr.net/npm/plotly.js-dist-min@3.7.0/plotly.min.js',
];
const CDN_HOSTS = new Set(['cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com']);

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const app = await caches.open(APP);
    await app.addAll(PRECACHE);
    const cdn = await caches.open(CDN);
    await Promise.all(CDN_PRECACHE.map(async (url) => {
      if (await cdn.match(url)) return;
      try { await fetchToCache(cdn, url); } catch (_) { /* cached on first use */ }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keep = new Set([APP, CDN, HF_META, 'transformers-cache']);
    for (const name of await caches.keys()) if (!keep.has(name)) await caches.delete(name);
    await self.clients.claim();
  })());
});

// the page sends the files it loaded (its scripts, styles, fonts): kept for the next offline start,
// also those that the browser served from its memory cache and so never passed through here
self.addEventListener('message', (event) => {
  const m = event.data || {};
  if (m.type !== 'cache-urls' || !Array.isArray(m.urls)) return;
  event.waitUntil((async () => {
    const app = await caches.open(APP), cdn = await caches.open(CDN);
    for (const u of m.urls.slice(0, 80)) {
      try {
        const url = new URL(u, self.location.href);
        const same = url.origin === self.location.origin;
        if (!same && !CDN_HOSTS.has(url.hostname)) continue;
        const cache = same ? app : cdn;
        if (await cache.match(url.href)) continue;
        if (same) { const res = await fetch(url.href); if (res.ok) await cache.put(url.href, res); }
        else await fetchToCache(cache, url.href);
      } catch (_) { /* next time */ }
    }
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // the error log (js/errors/error-logger.js) talks to Supabase: never cached, never answered from here
  if (url.hostname.endsWith('.supabase.co') || url.hostname.endsWith('.supabase.in')) return;

  // the private admin panel (admin/) is not part of the app: never cached, and never stored as the
  // app's saved page (that would open the panel instead of the calculator offline)
  if (url.origin === self.location.origin && url.pathname.includes('/admin/')) return;

  // the Supabase settings change once (when the owner fills them in): network first, so a new
  // address/key is used at once, and the saved copy only offline
  if (req.mode === 'navigate' && url.origin === self.location.origin) {
    event.respondWith(networkFirst(req));
  } else if (url.origin === self.location.origin && url.pathname.endsWith('/js/errors/config.js')) {
    event.respondWith(networkFirstFile(req));
  } else if (url.origin === self.location.origin) {
    event.respondWith(staleWhileRevalidate(req));
  } else if (CDN_HOSTS.has(url.hostname)) {
    event.respondWith(cacheFirst(req));
  } else if (url.hostname === 'huggingface.co' && url.pathname.endsWith('.json')) {
    event.respondWith(networkFirstJson(req));
  }
  // anything else (Hugging Face model files, a cloud recognizer): straight to the network
});

async function networkFirst(req) {
  const cache = await caches.open(APP);
  try {
    const res = await fetch(req);
    if (res.ok) cache.put('./', res.clone());          // one copy of the page, whatever its URL (?x, index.html)
    return res;
  } catch (err) {
    const saved = await cache.match('./');
    if (saved) return saved;
    throw err;
  }
}

// one of our files that must be fresh (js/errors/config.js): the network, else the saved copy
async function networkFirstFile(req) {
  const cache = await caches.open(APP);
  try {
    const res = await fetch(req, { cache: 'no-cache' });
    if (res.ok) cache.put(req, res.clone());
    return res;
  } catch (err) {
    const saved = await cache.match(req, { ignoreSearch: true });
    if (saved) return saved;
    throw err;
  }
}

async function networkFirstJson(req) {
  const cache = await caches.open(HF_META);
  try {
    const res = await fetch(req);
    if (res.ok) cache.put(req, res.clone());
    return res;
  } catch (err) {
    const saved = await cache.match(req) || await sameFileOtherRevision(cache, req.url);
    if (saved) return saved;
    throw err;
  }
}

// ".../<model>/resolve/main/tokenizer_config.json" offline -> the copy saved for the pinned revision
async function sameFileOtherRevision(cache, url) {
  const m = /^(.*\/resolve\/)[^/]+(\/.*)$/.exec(url);
  if (!m) return null;
  for (const r of await cache.keys()) {
    const k = /^(.*\/resolve\/)[^/]+(\/.*)$/.exec(r.url);
    if (k && k[1] === m[1] && k[2] === m[2]) return cache.match(r);
  }
  return null;
}

async function staleWhileRevalidate(req) {
  const cache = await caches.open(APP);
  const saved = await cache.match(req);
  const fresh = fetch(req).then((res) => {
    if (res.ok) cache.put(req, res.clone());
    return res;
  }).catch(() => null);
  if (saved) return saved;
  const res = await fresh;
  if (res) return res;
  return new Response('', { status: 504, statusText: 'offline' });
}

async function cacheFirst(req) {
  const cache = await caches.open(CDN);
  const saved = await cache.match(req, { ignoreVary: true });
  if (saved) return saved;
  try {
    const res = await fetchToCache(cache, req.url);
    if (res.ok) return res;
  } catch (_) { /* no CORS on this file, or no network: the page's own request below */ }
  return fetch(req);                                  // not kept
}

// A CDN file fetched with CORS (jsDelivr and Google Fonts allow it), so its status can be read even
// when the page asked for it with a plain <script>/<link> (no-cors, whose answers hide the status).
// Kept only when the download succeeded. Returns the response either way.
async function fetchToCache(cache, url) {
  const res = await fetch(url, { mode: 'cors', credentials: 'omit' });
  if (res.ok) await cache.put(url, res.clone());
  return res;
}
