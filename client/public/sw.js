// Service worker for MuxTerm.
//
// Keeps the interface on the device so it opens at once, and receives Web Push
// for the activity log, so a Claude session that needs you reaches the phone
// with the tab closed.
//
// Only the interface: the API, the socket and the terminals always go to the
// network. A copy is one index.html plus every asset it names, stored whole
// under one cache, so a half-downloaded deploy is never served.

const PREFIX = 'muxterm-ui-';
const PAGES = new Set(['/', '/workspace', '/login', '/sessions']);

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(refresh().catch(() => {}));
});
self.addEventListener('activate', (event) => { event.waitUntil(self.clients.claim()); });

const assetsOf = (html) => [...new Set(html.match(/\/assets\/[\w.-]+/g) || [])];
// Cache names sort by time; the newest is the current copy.
const copies = async () => (await caches.keys()).filter(k => k.startsWith(PREFIX)).sort();

async function currentPage() {
  const names = await copies();
  for (const n of names.reverse()) {
    const hit = await (await caches.open(n)).match('/index.html');
    if (hit) return hit;
  }
  return null;
}

// The server answers unknown paths with index.html and 200: HTML in place of
// a script would break the page for good.
const isAsset = (r) => r && r.ok && !/text\/html/.test(r.headers.get('content-type') || '');

async function store(html) {
  const names = await copies();
  const last = names[names.length - 1];
  if (last) {
    const old = await (await caches.open(last)).match('/index.html');
    if (old && (await old.text()) === html) return false;
  }
  const name = PREFIX + String(Date.now()).padStart(15, '0');
  const cache = await caches.open(name);
  try {
    await Promise.all(assetsOf(html).map(async (path) => {
      const have = await caches.match(path);
      const r = have || await fetch(path);
      if (!isAsset(r)) throw new Error('asset ' + path);
      await cache.put(path, r.clone());
    }));
    // Last: a copy without its page is never served.
    await cache.put('/index.html', new Response(html, { headers: { 'Content-Type': 'text/html; charset=UTF-8' } }));
  } catch (e) {
    await caches.delete(name);
    throw e;
  }
  // The previous copy stays for pages still open on it.
  for (const n of (await copies()).slice(0, -2)) await caches.delete(n);
  return !!last;
}

const isPage = (r, html) => r.ok && /text\/html/.test(r.headers.get('content-type') || '') && html.includes('id="root"') && assetsOf(html).length > 0;

let refreshing = null;
/** Looks for a newer interface; tells the open pages when there is one. */
function refresh() {
  if (!refreshing) refreshing = (async () => {
    const r = await fetch('/index.html', { cache: 'no-store' });
    const html = await r.text();
    if (!isPage(r, html)) return;
    if (await store(html)) {
      const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      pages.forEach(p => p.postMessage({ type: 'muxterm-new-ui' }));
    }
  })().finally(() => { refreshing = null; });
  return refreshing;
}

async function page(event) {
  const req = event.request;
  const cached = await currentPage();
  if (!cached) {
    const r = await fetch(req);
    event.waitUntil(refresh().catch(() => {}));
    return r;
  }
  // A reload asks for what the server has now; opening does not wait for it.
  if (req.cache === 'no-cache' || req.cache === 'reload') {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 4000);
    try {
      const r = await fetch('/index.html', { cache: 'no-store', signal: ctl.signal });
      const html = await r.text();
      if (isPage(r, html)) {
        await store(html);
        return new Response(html, { headers: { 'Content-Type': 'text/html; charset=UTF-8' } });
      }
    } catch (e) { /* out of reach: the copy */ } finally { clearTimeout(timer); }
    return cached;
  }
  event.waitUntil(refresh().catch(() => {}));
  return cached;
}

async function asset(req) {
  const hit = await caches.match(req);
  if (hit) return hit;
  const r = await fetch(req);
  if (isAsset(r)) {
    const names = await copies();
    if (names.length) (await caches.open(names[names.length - 1])).put(req, r.clone()).catch(() => {});
  }
  return r;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.mode === 'navigate' && PAGES.has(url.pathname)) event.respondWith(page(event));
  else if (url.pathname.startsWith('/assets/')) event.respondWith(asset(req));
});

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = { title: 'MuxTerm', body: event.data && event.data.text() }; }
  event.waitUntil((async () => {
    // A page that is open and focused already shows its own notice; a push
    // on top of it would be the same thing twice.
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (clients.some(c => c.focused && c.visibilityState === 'visible')) return;
    await self.registration.showNotification(data.title || 'MuxTerm', {
      body: data.body || '',
      tag: data.tag || 'muxterm',
      renotify: true,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      data: { terminalId: data.terminalId || null, url: data.url || '/workspace' }
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const { terminalId, url } = event.notification.data || {};
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const page = clients.find(c => c.url.includes('/workspace')) || clients[0];
    if (page) {
      await page.focus();
      page.postMessage({ type: 'muxterm-goto', terminalId });
      return;
    }
    const opened = await self.clients.openWindow(url || '/workspace');
    // The fresh page has no listener yet; it reads the hint on load.
    if (opened && terminalId) setTimeout(() => opened.postMessage({ type: 'muxterm-goto', terminalId }), 4000);
  })());
});
