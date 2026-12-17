/// <reference lib="webworker" />

/**
 * Custom service worker for Butterfly Drop.
 *
 * Responsibilities:
 *  1. Precache the built app shell (Workbox manifest injected at build time)
 *  2. Handle POST /share — the Share Target API endpoint. The OS share sheet
 *     sends the shared files here as multipart/form-data. We stash them in
 *     IndexedDB and redirect to /?share=1 so the main app can pick them up.
 *  3. Keep the auto-update behavior from the previous generateSW config
 *     (skipWaiting + clientsClaim so new builds take over immediately).
 */

import { precacheAndRoute, cleanupOutdatedCaches } from "workbox-precaching";
import { clientsClaim } from "workbox-core";

declare const self: ServiceWorkerGlobalScope;

// ─── Standard Workbox lifecycle ─────────────────────────────────────────────

self.skipWaiting();
clientsClaim();

cleanupOutdatedCaches();

// self.__WB_MANIFEST is injected by workbox-build at build time with the
// precache entries matching injectManifest.globPatterns in vite.config.ts.
precacheAndRoute(self.__WB_MANIFEST);

// ─── Share Target handler ───────────────────────────────────────────────────

const SHARE_DB_NAME = "bdp-share-target";
const SHARE_STORE = "incoming";

interface SharedPayload {
  files: File[];
  title?: string;
  text?: string;
  url?: string;
  receivedAt: number;
}

function openShareDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(SHARE_DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(SHARE_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function saveSharedPayload(payload: SharedPayload): Promise<void> {
  const db = await openShareDB();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(SHARE_STORE, "readwrite");
    tx.objectStore(SHARE_STORE).put(payload, "latest");
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
}

self.addEventListener("fetch", (event: FetchEvent) => {
  const url = new URL(event.request.url);

  // Only intercept POSTs to our share action on the same origin.
  if (
    event.request.method !== "POST" ||
    url.pathname !== "/share" ||
    url.origin !== self.location.origin
  ) {
    return;
  }

  event.respondWith(
    (async () => {
      try {
        const formData = await event.request.formData();

        const files: File[] = [];
        for (const entry of formData.getAll("files")) {
          if (entry instanceof File) files.push(entry);
        }

        const payload: SharedPayload = {
          files,
          title: (formData.get("title") as string) ?? undefined,
          text: (formData.get("text") as string) ?? undefined,
          url: (formData.get("url") as string) ?? undefined,
          receivedAt: Date.now(),
        };

        await saveSharedPayload(payload);

        // Redirect to the app with a marker so it knows to read IDB.
        return Response.redirect("/?share=1", 303);
      } catch (error) {
        console.error("[SW] Share handler failed:", error);
        // Fall back to just opening the app so the user isn't stranded
        return Response.redirect("/", 303);
      }
    })(),
  );
});
