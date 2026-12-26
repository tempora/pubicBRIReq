/*
 * App-shell service worker (disk cache only — Cache Storage).
 *
 * The deployment serves assets with `must-revalidate`, so without this
 * worker every page load and every worker spawn revalidates ~30 files
 * against the CDN and cold-start timing varies with network state. This
 * worker makes same-origin versioned assets (scripts with ?v=, vendor WASM,
 * fonts) cache-first from disk: repeat loads and worker importScripts are
 * local and deterministic. Unversioned vendor assets use
 * stale-while-revalidate. Navigations always go to the network (fresh HTML
 * per deploy). Same-origin responses get the headers for cross-origin
 * isolation, which js/ash-shared-jobs.js needs for shared memory; the first
 * visit runs without them. Cross-origin ASH datasets are left to the IndexedDB
 * dataset caches in js/ash-toolset.js.
 *
 * Nothing is retained in memory for speed: Cache Storage is disk-backed,
 * the worker process is browser-terminated when idle, and the ASH worker
 * pool in js/ash-worker-pool.js ends two minutes after its last use.
 *
 * Keep APP_ASSET_V in sync with the `?v=` cache-buster on the script tags
 * in index.html; bump both together on every JS/WASM change.
 */
const APP_ASSET_V = "20261226-6";
const APP_CACHE = `mybrir-app-${APP_ASSET_V}`;
// "ash-core-v2" is owned by js/ash-worker-pool.js/js/ash-worker.js (fetch-controlled WASM cache) and
// must survive service-worker updates.
const KEEP_CACHES = [APP_CACHE, "ash-core-v2"];

// Precache the generation-critical shell (all versioned page scripts, the
// ASH worker script, both ash-core WASM variants) at install time so the
// first Generate on a repeat visit never pays network latency. Disk-only:
// Cache Storage entries stream to disk in the SW process, which the
// browser terminates when idle; page heap is unaffected. Per-URL failures
// are tolerated (allSettled) so one missing asset cannot abort install.
const PRECACHE_PATHS = [
  "js/targets-and-state.js", "js/brir-fft-and-parsers.js",
  "js/calculation-engine.js", "js/pipeline-rendering.js", "js/peq-workbench.js",
  "js/graph-rendering.js", "js/ui-wiring.js", "js/main-corrections.js",
  "js/graph-interaction.js", "js/export-handlers.js", "js/audio-engine.js",
  "js/audio-controls.js", "js/live-routing.js",
  "js/briq-worklet.js",
  "js/mushra-loudness-and-generation.js", "js/mushra-audition.js",
  "js/ash-catalog.js", "js/ash-toolset.js", "js/ash-synthesis.js",
  "js/ash-shared-jobs.js", "js/ash-worker-pool.js", "js/ash-webgpu-ahead.js", "js/ash-webgpu.js", "js/room-drawer.js", "js/ui-tabs.js", "js/theme.js",
  "js/undo-redo.js", "js/preset-library.js",
  "js/upmix71.js", "js/upmix71-synth.js", "js/ash-worker.js",
  "vendor/ash-core/ash-core-simd.wasm",
  "vendor/briq/briq-simd.wasm",
  "vendor/app-core/app-core.wasm",
  "css/tailwind.css"
];

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(APP_CACHE);
      await Promise.allSettled(
        PRECACHE_PATHS.map((p) => cache.add(new URL(`${p}?v=${APP_ASSET_V}`, self.location.href).href))
      );
    } catch (_) {}
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((n) => !KEEP_CACHES.includes(n)).map((n) => caches.delete(n)));
    await self.clients.claim();
  })());
});

function isolated(res) {
  if (!res || res.type === "opaqueredirect" || res.type === "error") return res;
  const headers = new Headers(res.headers);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "credentialless");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  let url;
  try { url = new URL(req.url); } catch (_) { return; }
  if (url.origin !== self.location.origin) return;
  if (req.mode === "navigate") {
    event.respondWith(fetch(req).then(isolated));
    return;
  }
  const path = url.pathname;
  if (path === "/sw.js" || path.endsWith("/sw.js")) return;
  const cacheable =
    path.startsWith("/js/") ||
    path.startsWith("/css/") ||
    path.startsWith("/vendor/") ||
    path.startsWith("/fonts/") ||
    path.startsWith("/media/");
  if (!cacheable) return;
  const versioned = url.searchParams.has("v");
  event.respondWith((async () => {
    const cache = await caches.open(APP_CACHE);
    const hit = await cache.match(req);
    if (hit && versioned) return isolated(hit); // ?v= assets are immutable per deploy
    if (hit) {
      // Stale-while-revalidate for unversioned vendor assets.
      const network = fetch(req).then((res) => {
        if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
      }).catch(() => {});
      event.waitUntil(network);
      return isolated(hit);
    }
    const res = await fetch(req);
    if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
    return isolated(res);
  })());
});
