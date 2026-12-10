/* VendorFriendly service worker — versioned cache, offline-first shell. */
const CACHE = "vendorfriendly-pwa-v22";
const OCR_CACHE = "vendorfriendly-ocr-v1"; // scanner library from jsdelivr; survives app cache bumps
const PRICES_CACHE = "vendorfriendly-prices-v1"; // prices/*.json: network-first, last copy kept for offline
const ASSETS = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./favicon-16.png",
  "./favicon-32.png",
  "./favicon.png",
  "./apple-touch-icon.png",
  "./icon-192.png",
  "./icon-512.png",
  "./icon-192-maskable.png",
  "./icon-512-maskable.png",
];

function isIndexRequest(url) {
  const path = url.pathname;
  return path === "/" || path.endsWith("/") || /\/index\.html$/i.test(path);
}

function putInCache(req, res) {
  if (!res || !res.ok) return;
  const copy = res.clone();
  caches.open(CACHE).then((cache) => cache.put(req, copy)).catch(() => {});
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((key) => key !== CACHE && key !== OCR_CACHE && key !== PRICES_CACHE).map((key) => caches.delete(key)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  // Account sign-in, sync and the Ask chat (/functions/v1) talk to Supabase: never cached, never answered by the worker (the app handles offline itself).
  if (/\.supabase\.(co|in)$/.test(url.hostname) || /\/(auth|rest|functions)\/v1\//.test(url.pathname)) return;
  // The card scanner library (tesseract.js + wasm + English data) comes from jsdelivr at pinned
  // versions: cache-first, so scanning keeps working offline after the first use.
  if (url.hostname === "cdn.jsdelivr.net") {
    event.respondWith(
      caches.open(OCR_CACHE).then((cache) =>
        cache.match(req).then((hit) => {
          if (hit) return hit;
          return fetch(req).then((res) => {
            if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
            return res;
          });
        })
      )
    );
    return;
  }
  // Everything else cross-origin (pokemontcg.io, card images) stays on the network only.
  if (url.origin !== location.origin) return;

  // Daily TCGplayer price files: always try the network first so prices are fresh, keep the last copy for offline.
  if (/\/prices\/[A-Za-z0-9_-]+\.json$/.test(url.pathname)) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) { const copy = res.clone(); caches.open(PRICES_CACHE).then((c) => c.put(req, copy)).catch(() => {}); }
          return res;
        })
        .catch(() => caches.open(PRICES_CACHE).then((c) => c.match(req)).then((hit) => hit || Response.error()))
    );
    return;
  }

  // v21: SEO files and the static About page are always fetched fresh from the network (offline: last copy if any).
  // They never touch the cached app shell.
  if (/\/(robots\.txt|sitemap\.xml|about\.html|og-image\.png)$/i.test(url.pathname)) {
    event.respondWith(
      fetch(req)
        .then((res) => { putInCache(req, res); return res; })
        .catch(() => caches.match(req, { ignoreSearch: true }).then((hit) => hit || Response.error()))
    );
    return;
  }

  // Navigations: network-first, fall back to the cached app shell.
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          putInCache(req, res);
          // v21: only the app itself refreshes the cached shell (not about.html or other pages).
          if (res && res.ok && isIndexRequest(url)) putInCache("./index.html", res);
          return res;
        })
        .catch(() =>
          caches.match("./index.html").then((hit) => hit || caches.match("./") || caches.match(req))
        )
    );
    return;
  }

  // index.html: stale-while-revalidate so a published update shows on the next load.
  if (isIndexRequest(url)) {
    event.respondWith(
      caches.match(req).then((hit) => {
        const fresh = fetch(req)
          .then((res) => {
            putInCache(req, res);
            if (res && res.ok) putInCache("./index.html", res);
            return res;
          })
          .catch(() => hit);
        return hit || fresh;
      })
    );
    return;
  }

  // Other same-origin GET (manifest, icons): cache-first.
  event.respondWith(
    caches.match(req).then((hit) => {
      if (hit) return hit;
      return fetch(req).then((res) => {
        putInCache(req, res);
        return res;
      });
    })
  );
});
/* v19: show re-price reminders (Web Push). */
self.addEventListener("push", (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { body: event.data ? event.data.text() : "" }; }
  const title = data.title || "VendorFriendly";
  event.waitUntil(self.registration.showNotification(title, {
    body: data.body || "",
    icon: "./icon-192.png",
    badge: "./icon-192.png",
    tag: data.tag || "vf-reminder",
    data: { url: data.url || "./index.html#/stock" },
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL((event.notification.data && event.notification.data.url) || "./index.html#/stock", self.registration.scope).href;
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of all) {
      if (c.url.startsWith(self.registration.scope)) {
        await c.focus();
        if ("navigate" in c) { try { await c.navigate(target); } catch {} }
        return;
      }
    }
    await self.clients.openWindow(target);
  })());
});
