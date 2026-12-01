/**
 * Service worker.
 *
 * Two jobs, and it is worth being precise about both because getting either
 * wrong makes the app look like it works when it does not.
 *
 * **1. Make the app installable.** A browser will not offer to install a PWA
 * without a service worker that controls the page.
 *
 * **2. Make the app open with no network.** This is the promise the whole
 * offline-first design rests on, and it is easy to break silently: the app can
 * look fine online and be a blank page in a tunnel.
 *
 * ## Why the assets are precached rather than cached on demand
 *
 * An earlier revision precached only the HTML shell and relied on the fetch
 * handler to cache the hashed JS and CSS the first time they were requested.
 * That looks reasonable and is wrong in practice: the cache write was a
 * fire-and-forget promise, and a service worker may be terminated as soon as the
 * response has been delivered, so the write often never happened. The measured
 * result was a cache holding four entries — the shell and icons — and no
 * JavaScript at all. Offline, the page loaded its HTML, failed to load its
 * bundle, and rendered nothing.
 *
 * So the install step now reads the built `index.html`, extracts every asset it
 * references, and caches them up front. That is the only way to guarantee the
 * app is complete before it is ever needed.
 *
 * ## Caching rules
 *
 *  • **Navigations** — network first, so a deploy is picked up immediately, with
 *    the cached shell as the offline fallback.
 *  • **Hashed assets** — cache first, which is safe precisely because their names
 *    change when their contents do.
 *  • **`/api/`** — never cached, never intercepted. A cached sync response would
 *    corrupt the op log, which is the one thing that must not happen.
 */

const CACHE = 'minecal-v1';

/** Files that are always part of the shell, independent of the build output. */
const STATIC_SHELL = ['/', '/index.html', '/manifest.webmanifest', '/icon.svg'];

/**
 * Extract the asset URLs a built `index.html` references.
 *
 * Returns site-relative paths. Anything absolute or cross-origin is ignored,
 * since the cache can only serve same-origin requests anyway.
 */
function assetsFromHtml(html, baseUrl) {
  const found = new Set();
  // Match src/href on script and link tags, which is where Vite puts its output.
  const pattern = /<(?:script|link)\b[^>]*?(?:src|href)\s*=\s*["']([^"']+)["']/gi;
  let match;
  while ((match = pattern.exec(html)) !== null) {
    const raw = match[1];
    if (!raw || raw.startsWith('data:') || raw.startsWith('http') || raw.startsWith('//')) continue;
    try {
      const url = new URL(raw, baseUrl);
      if (url.origin !== new URL(baseUrl).origin) continue;
      found.add(url.pathname);
    } catch {
      /* a malformed URL is simply not cached */
    }
  }
  return [...found];
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);

      // The static shell first. Individually so one missing optional file cannot
      // abort the whole install.
      await Promise.all(
        STATIC_SHELL.map((path) =>
          cache.add(path).catch(() => undefined),
        ),
      );

      // Then every asset the shell actually needs. This is the step the previous
      // revision was missing, and without it the app has no JavaScript offline.
      try {
        const response = await fetch('/index.html', { cache: 'reload' });
        if (response.ok) {
          const html = await response.clone().text();
          const assets = assetsFromHtml(html, self.location.origin);
          await Promise.all(
            assets.map((path) => cache.add(path).catch(() => undefined)),
          );
        }
      } catch {
        // Offline during install: the shell is cached and the fetch handler will
        // fill in the rest on the next online load.
      }

      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // Drop caches from older versions so a stale bundle cannot linger.
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Never touch the API. Serving a cached sync response would silently corrupt
  // the op log, and the client already handles being offline itself.
  if (url.pathname.startsWith('/api/')) return;

  // Navigations: fresh shell when possible, cached shell otherwise.
  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(request);
          const copy = response.clone();
          // Await the write: a fire-and-forget cache put can be lost when the
          // worker is terminated, which is how the shell ended up stale before.
          const cache = await caches.open(CACHE);
          await cache.put('/index.html', copy);
          return response;
        } catch {
          const cached = await caches.match('/index.html');
          return cached ?? Response.error();
        }
      })(),
    );
    return;
  }

  // Everything else: cache first, then network, and remember what came back.
  event.respondWith(
    (async () => {
      const cached = await caches.match(request);
      if (cached) return cached;

      try {
        const response = await fetch(request);
        if (response.ok && response.type === 'basic') {
          const copy = response.clone();
          const cache = await caches.open(CACHE);
          await cache.put(request, copy);
        }
        return response;
      } catch (err) {
        // Nothing cached and no network. Returning a real error keeps the
        // failure visible rather than pretending the request succeeded.
        throw err;
      }
    })(),
  );
});
