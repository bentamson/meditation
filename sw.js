importScripts("./build-id.js");
const CACHE = `meditation-shell-${globalThis.BUILD_ID}`;
const FILES = ["./", "./index.html", "./build-id.js", "./styles.css", "./manifest.webmanifest", "./src/app.js",
  "./src/engine.js", "./src/store.js", "./src/pack.js", "./src/player.js", "./src/ui/dom.js", "./src/diagnostics.js", "./icons/icon.svg",
  "./icons/icon-192.png", "./icons/icon-512.png"];
self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE).then(cache => Promise.all(FILES.map(async path => {
    const request = new Request(path, { cache: "reload" });
    const response = await fetch(request);
    if (!response.ok) throw new Error(`Failed to precache ${path}: ${response.status}`);
    await cache.put(request, response);
  }))).then(() => self.skipWaiting()));
});
self.addEventListener("activate", event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith("meditation-shell-") && k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET" || new URL(request.url).origin !== self.location.origin) return;
  const isShell = /\.(?:html|css|js|webmanifest|svg|png)$/.test(new URL(request.url).pathname) || new URL(request.url).pathname.endsWith("/");
  if (!isShell) return;
  event.respondWith(fetch(request).then(response => {
    if (response.ok) caches.open(CACHE).then(cache => cache.put(request, response.clone()));
    return response;
  }).catch(async () => await caches.match(request) || await caches.match(new URL(request.url).pathname.endsWith("/") ? "./index.html" : request)));
});
self.addEventListener("message", event => {
  if (event.data === "SKIP_WAITING") self.skipWaiting();
});
