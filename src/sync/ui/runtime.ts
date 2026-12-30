/**
 * The one SyncClient for this tab (R12). Created on first use and never stopped by React:
 * SyncClient.stop() is final, so unmounts, StrictMode and tab switches must not touch it.
 * It is stopped only when the page is really going away.
 */
import { SIGNALING_URL } from "@/lib/signalingConfig";
import { SyncClient } from "../core/client";
import { openIdbSyncDb } from "../core/db";
import { lazySyncDb } from "./lazyDb";
import { notifyReloadGuard, setReloadBlocker } from "./reloadGuard";

let client: SyncClient | null = null;

export function getSyncClient(): SyncClient {
  if (client) return client;
  const c = new SyncClient({
    db: lazySyncDb(openIdbSyncDb),
    signalUrl: SIGNALING_URL,
    origin: window.location.origin,
  });
  client = c;
  // Hold the service-worker auto-reload while a code is shown or a pairing is mid-way.
  setReloadBlocker(() => {
    const p = c.getSnapshot().pairing.phase;
    return p !== "idle" && p !== "done" && p !== "error";
  });
  c.subscribe(notifyReloadGuard);
  window.addEventListener("pagehide", (e) => {
    // A bfcache'd page may come back; keep the engine for it. Otherwise the page is unloading.
    if (!e.persisted) c.stop();
  });
  // Phones freeze background pages and can cut their connections without telling them.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") c.wake();
  });
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) c.wake();
  });
  window.addEventListener("online", () => c.wake());
  if (import.meta.hot) {
    // Dev only: a hot-replaced module would otherwise leave a second engine holding the lock.
    import.meta.hot.dispose(() => {
      c.stop();
      client = null;
    });
  }
  return c;
}

/** Idempotent. A failed start shows up as `status: "error"` in the snapshot. */
export function startSync(): void {
  getSyncClient()
    .start()
    .catch(() => {
      // Already logged by the client; the snapshot carries the error state.
    });
}
