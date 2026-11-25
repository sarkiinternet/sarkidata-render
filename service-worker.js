const CACHE_NAME = "sarki-app-shell-v6";
const APP_SHELL = [
    "/",
    "/manifest.webmanifest",
    "/sarki-logo.jpg",
    "/pwa-icon-192.png?v=2",
    "/pwa-icon-512.png?v=2",
    "/pwa-screenshot-mobile.png",
];

self.addEventListener("install", (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then((cache) => cache.addAll(APP_SHELL))
            .then(() => self.skipWaiting()),
    );
});

self.addEventListener("activate", (event) => {
    event.waitUntil(
        caches.keys()
            .then((cacheNames) => Promise.all(
                cacheNames
                    .filter((cacheName) => cacheName.startsWith("sarki-app-shell-") && cacheName !== CACHE_NAME)
                    .map((cacheName) => caches.delete(cacheName)),
            ))
            .then(() => self.clients.claim()),
    );
});

self.addEventListener("fetch", (event) => {
    const request = event.request;
    const requestUrl = new URL(request.url);

    if (
        request.method !== "GET"
        || requestUrl.origin !== self.location.origin
        || requestUrl.pathname.startsWith("/api/")
    ) {
        return;
    }

    if (request.mode === "navigate") {
        const appShellUrl = new URL("/", self.registration.scope).href;
        event.respondWith(
            fetch(request)
                .then(async (response) => {
                    if (response.ok) {
                        try {
                            const cache = await caches.open(CACHE_NAME);
                            await cache.put(appShellUrl, response.clone());
                        } catch {
                            // Keep the network response usable if the browser cannot update its cache.
                        }
                    }
                    return response;
                })
                .catch(async () => (await caches.match(appShellUrl)) || Response.error()),
        );
        return;
    }

    if (
        requestUrl.pathname === "/manifest.webmanifest"
        || requestUrl.pathname === "/sarki-logo.jpg"
        || requestUrl.pathname === "/pwa-icon-192.png"
        || requestUrl.pathname === "/pwa-icon-512.png"
        || requestUrl.pathname === "/pwa-screenshot-mobile.png"
    ) {
        event.respondWith(
            caches.match(request)
                .then((cachedResponse) => cachedResponse || fetch(request)),
        );
    }
});
