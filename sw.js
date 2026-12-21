/**
 * Offline-First Service Worker for Hockey Motion 1-Tap PWA.
 * Precaches app shell, Web Worker, and bundled Pro templates (~320KB total),
 * and caches MediaPipe WASM + .task model bundles on first fetch for full rink/park offline use.
 */
const APP_CACHE = "hockey-motion-pwa-v1";
const MODEL_CACHE = "hockey-motion-models-v1";

const PRECACHE_URLS = [
  "./",
  "./index.html",
  "./styles.css",
  "./manifest.webmanifest",
  "./js/app.js",
  "./js/analysis-core.js",
  "./js/pose-engine.js",
  "./js/db.js",
  "./js/demo-data.js",
  "./workers/analyzer-worker.js",
  "./templates/pro/pro_handling_front_01.json",
  "./templates/pro/pro_stride_side_01.json",
  "./templates/pro/pro_crossover_front_01.json",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/icon.svg",
];

const MODEL_HOSTS = [
  "cdn.jsdelivr.net",
  "storage.googleapis.com",
  "huggingface.co",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(APP_CACHE).then((cache) => cache.addAll(PRECACHE_URLS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((k) => k !== APP_CACHE && k !== MODEL_CACHE)
          .map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // Cache-first for MediaPipe WASM / .task models so rink/park usage works 100% offline
  if (MODEL_HOSTS.some((h) => url.hostname.includes(h))) {
    event.respondWith(
      caches.open(MODEL_CACHE).then(async (cache) => {
        const hit = await cache.match(req);
        if (hit) return hit;
        const resp = await fetch(req);
        if (resp && resp.ok) {
          cache.put(req, resp.clone());
        }
        return resp;
      })
    );
    return;
  }

  // Same-origin app shell: network-first with instant cache fallback for offline resilience
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(req)
        .then((resp) => {
          if (resp && resp.ok) {
            const copy = resp.clone();
            caches.open(APP_CACHE).then((c) => c.put(req, copy));
          }
          return resp;
        })
        .catch(() => caches.match(req).then((hit) => hit || caches.match("./index.html")))
    );
  }
});
