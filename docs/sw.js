// IMAP Crash Tracker service worker: shows phone alerts sent by the alert worker.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { body: e.data ? e.data.text() : "" }; }
  const opts = {
    body: d.body || "A crash was reported on your zone.",
    icon: "icon-192.png",
    badge: "icon-192.png",
    tag: d.tag || undefined,
    renotify: true,
    requireInteraction: true,
    vibrate: d.fatal ? [1000, 200, 1000, 200, 1000, 200, 1000] : d.level === "entrap" ? [700, 250, 700, 250, 700] : [400, 150, 400, 150, 400],
    data: { url: d.url || "./" },
  };
  e.waitUntil((async () => {
    // Keep the incident that came with the alert, so the app can show it immediately (even if it opens later).
    if (d.c && d.c.id) {
      try {
        const cache = await caches.open("pushed");
        const old = await cache.match("crashes").then(r => r ? r.json() : []).catch(() => []);
        const list = [{ ...d.c, at: Date.now() }, ...old.filter(x => x.id !== d.c.id && Date.now() - x.at < 15 * 60000)].slice(0, 20);
        await cache.put("crashes", new Response(JSON.stringify(list), { headers: { "Content-Type": "application/json" } }));
      } catch (_) {}
    }
    // App open on screen? Then the app's own alarm handles it: tell it to check now, and skip the phone alert.
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const open = wins.filter(c => c.visibilityState === "visible");
    if (open.length && !/^test-/.test(d.tag || "")) {
      open.forEach(c => c.postMessage({ type: "push", tag: d.tag, crash: d.c || null }));
      // iPhones require every push to show something, or they turn phone alerts off.
      // So there: show it silently and remove it right away.
      if (/iPhone|iPad|Macintosh/.test(self.navigator.userAgent)) {
        await self.registration.showNotification(d.title || "IMAP Crash Tracker", { ...opts, silent: true, vibrate: [], requireInteraction: false, renotify: false });
        const shown = await self.registration.getNotifications(d.tag ? { tag: d.tag } : undefined);
        shown.forEach(n => n.close());
      }
      return;
    }
    await self.registration.showNotification(d.title || "IMAP Crash Tracker", opts);
  })());
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  // Open the app straight to this incident's alarm.
  const d = e.notification.data || {};
  const id = String(d.id || (e.notification.tag || "").replace(/^(inc|fatal|entrap)-/, ""));
  const url = new URL(d.url || "./", self.location.href);
  if (id && !/^test-/.test(e.notification.tag || "")) url.hash = "alert=" + encodeURIComponent(id);
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
    for (const c of list) {
      if (new URL(c.url).origin === self.location.origin && "navigate" in c) {
        return c.focus().then(() => c.navigate(url.href)).catch(() => c.focus());
      }
    }
    return self.clients.openWindow(url.href);
  }));
});

// Always check GitHub for the newest app files so updates show up right away
// (otherwise phones can keep an old copy for up to 10 minutes).
self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET" || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith(fetch(req, { cache: "no-cache" }).catch(() => fetch(req)));
});
