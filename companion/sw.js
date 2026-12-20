// The page's worker: it opens the page when a buzz is tapped, and keeps the phone's own copy of the
// page so the app still opens when the computer it was installed from is off. With several
// computers, that is the moment the other one is wanted.

const COPY = "vibeforge-page";
/** How long the computer has to send a file before the phone's own copy is used instead. */
const WAIT_MS = 4000;
/** After the computer stopped answering, files for a page not known here come from the copy for this long. */
const WHOLE_MS = 20_000;
let copyUntil = 0;
/** Until when a page opened again because the computer stopped answering opens from the copy straight away, so it can't go round and round. */
let reopenedUntil = 0;
/**
 * Where each open page's files come from, by the page (its client id): "live" when the page itself
 * came from the computer, "copy" when it came from the phone's copy. A page's modules never mix the
 * two, or a new page could run with an old module (or the other way round) after an update.
 */
const loads = new Map();
/** At most this many pages remembered; the oldest are gone by then. */
const LOADS_KEPT = 30;
/**
 * What the latest pages from the computer replaced in the copy, file by file, to put back if the
 * computer stops answering halfway: the copy stays one whole version, never half new and half old.
 */
const replaced = new Map();
/** Only the last few loads, and only for a minute: a page has its files by then. */
const REPLACED_KEPT = 3;
const REPLACED_MS = 60_000;

self.addEventListener("install", () => void self.skipWaiting());

self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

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

/**
 * The computer's file when it sends one in time, and that becomes the phone's copy; the copy when
 * it doesn't (off, asleep, VibeForge closed behind Tailscale Serve). The computer always comes
 * first, so an update reaches the phone the next time the page opens. A page that came from the
 * copy takes all its files from the copy; one that came from the computer takes them all from the
 * computer, and is opened again from the copy, as it was, if the computer stops answering halfway.
 */
async function pageFile(request, client) {
  const copy = await caches.open(COPY);
  const kept = await copy.match(request, { ignoreSearch: true });
  const page = request.mode === "navigate";
  const from = page ? null : loads.get(client);
  // A page always asks the computer first. Its files follow where it came from; a file for a page not
  // known here (the worker was restarted) follows the last fallback for a moment.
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
    const response = await fetch(request, kept ? { signal: abort.signal } : {});
    if (response.ok) {
      if (page) {
        copyUntil = 0;
        remember(client, "live");
      }
      keep(copy, request, response.clone(), kept, page || from === "live" ? client : "");
      return response;
    }
    // Tailscale answers for a computer whose VibeForge is closed.
    if (!kept || ![502, 503, 504].includes(response.status)) return response;
    failed = response;
  } catch (error) {
    if (!kept) throw error;
  } finally {
    clearTimeout(limit);
  }
  // The computer stopped answering: the rest of this load comes from the copy.
  copyUntil = Date.now() + WHOLE_MS;
  if (page) {
    remember(client, "copy");
    return kept;
  }
  if (from === "live") {
    // This page came from the computer; an older module from the copy under it would mix two versions.
    // The copy gets back what this page replaced, and the page opens again, whole, from it.
    loads.delete(client);
    reopenedUntil = Date.now() + WHOLE_MS;
    await putBack(copy, client);
    void reopen(client);
    return failed ?? Response.error();
  }
  return kept;
}

/** Opens a page again, so it loads whole from the copy. */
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
      const open = data.ptyId || data.runId ? { type: "open", ptyId: data.ptyId || "", runId: data.runId || "" } : null;
      if (all[0]) {
        await all[0].focus();
        if (open) all[0].postMessage(open);
        return;
      }
      await self.clients.openWindow("/");
    })(),
  );
});
