// Keeps Route Check working with no signal: the app's own files and the last
// road and weather data are saved on the phone, and used when the network
// can't be reached. With a connection, everything is fetched fresh first.
// "?v=dev" is replaced with a fingerprint of the app's files on publish, so each update gets its own cache.

const VERSION = "?v=dev";
const CACHE = `route-check-${VERSION.slice(3)}`;
const SHELL = [
  "./", "index.html", "manifest.webmanifest", `styles.css${VERSION}`,
  ...["app", "roads", "weather", "sun", "sheet", "legbuild", "facts"].map((f) => `js/${f}.js${VERSION}`),
  ...["towns", "routes", "legs", "rules", "places", "depots"].map((f) => `data/${f}.json`),
  "icons/icon-192.png", "icons/icon-512.png",
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith("route-check-") && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  const ours = url.origin === self.location.origin;
  const weather = url.hostname === "api.weather.gov";
  if (!ours && !weather) return;            // camera pictures, maps: always live
  // "which version is live?" must never be answered from a saved copy: an old
  // answer on weak signal made the app offer an update that wasn't there
  if (ours && url.pathname.endsWith("/data/status.json")) return;
  // network first; keep a copy; fall back to the copy with no signal
  e.respondWith(
    // opening the app always asks for the newest page, not the browser's 10-minute copy
    (req.mode === "navigate" ? fetch(req, { cache: "no-cache" }) : fetch(req)).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
      return res;
    }).catch(() => caches.match(req, { ignoreSearch: !ours || url.pathname.endsWith(".json") })
      .then((hit) => hit || (req.mode === "navigate" ? caches.match("index.html") : Response.error()))),
  );
});
