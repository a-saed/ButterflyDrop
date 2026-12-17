/**
 * Client-side bridge for the Share Target API.
 *
 * The service worker (src/sw.ts) intercepts POST /share from the OS share
 * sheet, stashes the shared files in IndexedDB, and redirects to /?share=1.
 * On page load, App.tsx calls consumeSharedPayload() to read and clear them.
 */

const SHARE_DB_NAME = "bdp-share-target";
const SHARE_STORE = "incoming";
const LATEST_KEY = "latest";

export interface SharedPayload {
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
      // Match the schema the service worker creates.
      req.result.createObjectStore(SHARE_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/**
 * True if the current URL has the share marker set by the service worker.
 * Lives in a query param so hash-based routing stays untouched.
 */
export function hasPendingShare(): boolean {
  if (typeof window === "undefined") return false;
  return new URLSearchParams(window.location.search).has("share");
}

/**
 * Removes the ?share=1 marker from the URL without triggering a navigation.
 * Call after consuming the payload so a refresh doesn't re-trigger.
 */
export function clearShareMarker(): void {
  if (typeof window === "undefined") return;
  const url = new URL(window.location.href);
  url.searchParams.delete("share");
  window.history.replaceState({}, "", url.toString());
}

/**
 * Reads the latest shared payload from IndexedDB and deletes it in the same
 * transaction, so it's consumed exactly once.
 */
export async function consumeSharedPayload(): Promise<SharedPayload | null> {
  if (!("indexedDB" in window)) return null;

  let db: IDBDatabase;
  try {
    db = await openShareDB();
  } catch (error) {
    console.warn("[Share] Failed to open share DB:", error);
    return null;
  }

  try {
    return await new Promise<SharedPayload | null>((resolve, reject) => {
      const tx = db.transaction(SHARE_STORE, "readwrite");
      const store = tx.objectStore(SHARE_STORE);

      const getReq = store.get(LATEST_KEY);
      getReq.onsuccess = () => {
        const payload = getReq.result as SharedPayload | undefined;
        if (payload) {
          store.delete(LATEST_KEY);
        }
        resolve(payload ?? null);
      };
      getReq.onerror = () => reject(getReq.error);
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
