// Offline cache for the saved Web App / PWA.
// - Navigations: network-first, fall back to cached index.html when offline.
// - Install: precache the complete offline set (shell + JS bundle + scene + sidecar + picture + audio + icons)
//   so one online visit is enough for the app to work fully offline (music included).
// - Static assets: cache-first, filled at runtime as an extra safety net.
const CACHE_NAME = "wim-redcar-v5";

// Everything the single-photo Red_car app needs offline. "/assets/..." (hashed JS bundle) is discovered
// from index.html during install, see below.
const PRECACHE = [
  "/index.html",
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/scenes/manifest.json",
  "/scenes/high/Red_car.spz",
  "/scenes/high/Red_car.json",
  "/scenes/light/Red_car.spz",
  "/scenes/light/Red_car.json",
  "/pictures/Red_car.jpg",
  "/audio/TimeMachine.mp3",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const urls = PRECACHE.slice();
      try {
        const res = await fetch("/index.html", { cache: "reload" });
        if (res.ok) {
          const html = await res.clone().text();
          await cache.put("/index.html", res.clone());
          for (const m of html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) urls.push(m[1]);
        }
      } catch {
        // Offline install cannot happen; a later visit will retry.
      }
      await Promise.all(
        urls.map(async (u) => {
          try {
            if (await cache.match(u)) return;
            const r = await fetch(u, { cache: "reload" });
            if (r.ok) await cache.put(u, r);
          } catch {
            // Keep going: a missing optional asset must not abort the install.
          }
        })
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)));
      await self.clients.claim();
    })()
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put("/index.html", copy)).catch(() => {});
          }
          return res;
        })
        .catch(async () => {
          const cached = (await caches.match("/index.html")) || (await caches.match("/"));
          return cached || Response.error();
        })
    );
    return;
  }

  // The manifest decides which scene loads: always try the network first, fall back to cache offline.
  if (url.pathname === "/scenes/manifest.json") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(async () => (await caches.match(req)) || Response.error())
    );
    return;
  }

  event.respondWith(
    caches
      .open(CACHE_NAME)
      .then(async (cache) => {
        const cached = await cache.match(req, { ignoreSearch: true });
        if (cached) return cached;
        const res = await fetch(req);
        if (res && res.ok) {
          cache.put(req, res.clone()).catch(() => {});
        }
        return res;
      })
      .catch(() => Response.error())
  );
});