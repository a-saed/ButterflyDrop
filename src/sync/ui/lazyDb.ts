import type { SyncDb } from "../core/db";

/**
 * A SyncDb that opens the real one on first use. Lets the singleton SyncClient be built
 * synchronously; a failed open rejects the engine's first read, which it reports as "error".
 */
export function lazySyncDb(open: () => Promise<SyncDb>): SyncDb {
  let db: Promise<SyncDb> | null = null;
  const get = () => (db ??= open());
  return {
    getIdentity: async () => (await get()).getIdentity(),
    putIdentity: async (i) => (await get()).putIdentity(i),
    listTrusted: async () => (await get()).listTrusted(),
    putTrusted: async (d) => (await get()).putTrusted(d),
    removeTrusted: async (id) => (await get()).removeTrusted(id),
  };
}
