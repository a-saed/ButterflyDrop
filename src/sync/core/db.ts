import type { Identity, Platform } from "./identity";

export interface TrustedDevice {
  deviceId: string;
  publicKeySpki: string;
  name: string;
  platform: Platform;
  trustedAt: number;
  lastSeenAt: number | null;
}

export interface SyncDb {
  getIdentity(): Promise<Identity | null>;
  putIdentity(i: Identity): Promise<void>;
  listTrusted(): Promise<TrustedDevice[]>;
  putTrusted(d: TrustedDevice): Promise<void>;
  removeTrusted(id: string): Promise<void>;
}

export function createMemorySyncDb(): SyncDb {
  let identity: Identity | null = null;
  const trusted = new Map<string, TrustedDevice>();
  return {
    getIdentity: async () => identity,
    putIdentity: async (i) => {
      identity = i;
    },
    listTrusted: async () => [...trusted.values()].map((d) => ({ ...d })),
    putTrusted: async (d) => {
      trusted.set(d.deviceId, { ...d });
    },
    removeTrusted: async (id) => {
      trusted.delete(id);
    },
  };
}

const DB_NAME = "butterfly-sync";

export function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export function openIdbSyncDb(): Promise<SyncDb> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB_NAME, 1);
    open.onupgradeneeded = () => {
      const db = open.result;
      db.createObjectStore("meta");
      db.createObjectStore("trusted", { keyPath: "deviceId" });
    };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const write = async (store: string, fn: (s: IDBObjectStore) => void) => {
        const tx = db.transaction(store, "readwrite");
        fn(tx.objectStore(store));
        await done(tx);
      };
      resolve({
        getIdentity: async () =>
          ((await req(db.transaction("meta").objectStore("meta").get("identity"))) as Identity | undefined) ?? null,
        putIdentity: (i) => write("meta", (s) => void s.put(i, "identity")),
        listTrusted: async () =>
          (await req(db.transaction("trusted").objectStore("trusted").getAll())) as TrustedDevice[],
        putTrusted: (d) => write("trusted", (s) => void s.put(d)),
        removeTrusted: (id) => write("trusted", (s) => void s.delete(id)),
      });
    };
  });
}
