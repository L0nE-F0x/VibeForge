// The page's worker: it opens the page when a buzz is tapped, warm-caches the app shell for true
// offline RambleVibes capture when every computer is off, and keeps each page load atomically on
// either live files or cached files so updates never mix old and new modules.

const COPY = "vibeforge-page";
const WAIT_MS = 4000;
const WHOLE_MS = 20_000;
let copyUntil = 0;
let reopenedUntil = 0;
const loads = new Map();
const LOADS_KEPT = 30;
const replaced = new Map();
const REPLACED_KEPT = 3;
const REPLACED_MS = 60_000;

const APP_SHELL = [
  "/",
  "/app.css",
  "/app.js",
  "/mic-worklet.js",
  "/manifest.webmanifest",
  "/js/address.js",
  "/js/api.js",
  "/js/art.js",
  "/js/buzz.js",
  "/js/call.js",
  "/js/computers.js",
  "/js/desk.js",
  "/js/dom.js",
  "/js/home.js",
  "/js/install.js",
  "/js/keysyms.js",
  "/js/maestro.js",
  "/js/mic.js",
  "/js/nav.js",
  "/js/pages.js",
  "/js/plan-card.js",
  "/js/rambles-db.js",
  "/js/rambles.js",
  "/js/screen.js",
  "/js/session.js",
  "/js/state.js",
  "/js/words.js",
  "/fonts/geist-latin-wght-normal.woff2",
  "/fonts/geist-latin-ext-wght-normal.woff2",
  "/fonts/jetbrains-mono-latin-wght-normal.woff2",
  "/fonts/jetbrains-mono-latin-ext-wght-normal.woff2",
  "/icons/icon.svg",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(COPY)
      .then((copy) => Promise.allSettled(APP_SHELL.map((url) => copy.add(new Request(url, { cache: "no-store" })))))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("message", (event) => {
  if (event.data?.type === "force-live") {
    copyUntil = 0;
    reopenedUntil = 0;
    void self.skipWaiting();
  }
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  // Only the page's own files. What the computers say (/api/) is never kept, here or in the browser.
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;
  const page = request.mode === "navigate";
  event.respondWith(pageFile(request, page ? event.resultingClientId || "" : event.clientId || ""));
});

function remember(client, from) {
  if (!client) return;
  loads.delete(client);
  loads.set(client, from);
  while (loads.size > LOADS_KEPT) loads.delete(loads.keys().next().value);
}

/** Keeps the computer's file in the copy, noting for a live page what it replaced. */
function keep(copy, request, response, old, client) {
  const write = copy.put(request, response);
  if (!client) return;
  const now = Date.now();
  for (const [id, load] of replaced) if (now - load.at > REPLACED_MS) replaced.delete(id);
  let load = replaced.get(client);
  if (!load) {
    load = { at: now, files: new Map(), writes: [] };
    replaced.set(client, load);
    while (replaced.size > REPLACED_KEPT) replaced.delete(replaced.keys().next().value);
  }
  if (!load.files.has(request.url)) load.files.set(request.url, { request, old });
  load.writes.push(write);
}

/** Puts back what a live page's files replaced in the copy. */
async function putBack(copy, client) {
  const load = replaced.get(client);
  replaced.delete(client);
  if (!load) return;
  await Promise.allSettled(load.writes);
  await Promise.allSettled([...load.files.values()].map(({ request, old }) => (old ? copy.put(request, old) : copy.delete(request))));
}

async function pageFile(request, client) {
  const copy = await caches.open(COPY);
  const kept = await copy.match(request, { ignoreSearch: true });
  const page = request.mode === "navigate";
  const from = page ? null : loads.get(client);
  if (kept && !page && (from === "copy" || (!from && Date.now() < copyUntil))) return kept;
  if (kept && page && Date.now() < reopenedUntil) {
    reopenedUntil = 0;
    remember(client, "copy");
    return kept;
  }
  const abort = new AbortController();
  const limit = setTimeout(() => abort.abort(), WAIT_MS);
  let failed = null;
  try {
    const response = await fetch(request, kept ? { signal: abort.signal, cache: "no-store" } : { cache: "no-store" });
    if (response.ok) {
      if (page) {
        copyUntil = 0;
        remember(client, "live");
      }
      keep(copy, request, response.clone(), kept, page || from === "live" ? client : "");
      return response;
    }
    if (!kept || ![502, 503, 504].includes(response.status)) return response;
    failed = response;
  } catch (error) {
    if (!kept) throw error;
  } finally {
    clearTimeout(limit);
  }
  copyUntil = Date.now() + WHOLE_MS;
  if (page) {
    remember(client, "copy");
    return kept;
  }
  if (from === "live") {
    loads.delete(client);
    reopenedUntil = Date.now() + WHOLE_MS;
    await putBack(copy, client);
    void reopen(client);
    return failed ?? Response.error();
  }
  return kept;
}

async function reopen(client) {
  const window = client ? await self.clients.get(client) : null;
  if (window && "navigate" in window) await window.navigate(window.url).catch(() => undefined);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  event.waitUntil(
    (async () => {
      const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const open = data.view || data.ptyId || data.runId ? { type: "open", view: data.view || "", ptyId: data.ptyId || "", runId: data.runId || "" } : null;
      if (all[0]) {
        await all[0].focus();
        if (open) all[0].postMessage(open);
        return;
      }
      await self.clients.openWindow("/");
    })(),
  );
});
