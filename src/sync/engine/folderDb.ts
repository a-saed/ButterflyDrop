import { req } from "../core/db";
import { randomB64url } from "../core/encoding";
import { compareVv } from "./versions";
import type { Cursor, DeviceId, Entry, FolderRecord, Hash, LocalRow, Observed, PendingRow } from "./types";

export type RowChange = {
  entry: Entry;
  observed: Observed | null;
  /** The store was not changed: keep the row's contentSeq. */
  sameContent?: boolean;
};

export interface FolderDb {
  listFolders(): Promise<FolderRecord[]>;
  getFolder(id: string): Promise<FolderRecord | null>;
  /** Read-modify-write in one transaction. Never touches headSeq, lastStamp or scannedSeq. */
  updateFolder(id: string, fn: (f: FolderRecord | null) => FolderRecord): Promise<FolderRecord>;
  /** Keeps the record and lastStamp; the journal restarts under a new epoch. */
  deleteFolderData(id: string): Promise<void>;
  getRow(id: string, path: string): Promise<LocalRow | null>;
  allRows(id: string): Promise<Map<string, LocalRow>>;
  hasLiveChild(id: string, dir: string): Promise<boolean>;
  /** One transaction. Returns the new headSeq. */
  commit(
    id: string,
    rows: RowChange[],
    o?: { lastStamp?: number; scanDone?: boolean; pendingDone?: PendingRow[] },
  ): Promise<number>;
  setObserved(id: string, path: string, o: Observed): Promise<void>;
  journal(id: string, afterSeq: number, limit: number): Promise<LocalRow[]>;
  /** One transaction. false (nothing written) unless epoch matches and fromSeq === receivedUpTo + 1. */
  receive(
    id: string,
    peerId: DeviceId,
    epoch: string,
    fromSeq: number,
    toSeq: number,
    entries: Entry[],
  ): Promise<boolean>;
  listPending(id: string): Promise<PendingRow[]>;
  dropPending(row: PendingRow): Promise<void>;
  setPendingError(row: PendingRow, error: string | undefined): Promise<void>;
  getCursor(id: string, peerId: DeviceId): Promise<Cursor>;
  resetCursor(id: string, peerId: DeviceId, epoch: string): Promise<void>;
  setAck(id: string, peerId: DeviceId, epoch: string, seq: number): Promise<void>;
  /** Whether a live file has the chunk by the index. */
  hasChunk(id: string, hash: Hash): Promise<boolean>;
  findChunk(id: string, hash: Hash): Promise<{ path: string; offset: number; size: number }[]>;
  pruneTombstones(id: string, me: DeviceId, now: number): Promise<number>;
  close(): void;
}

// path is a column because it is part of the key; chunkKeys feeds the byChunk index.
type StoredRow = LocalRow & { path: string; chunkKeys: string[] };
type StoredCursor = Cursor & { folderId: string; peerId: DeviceId };

const STORES = ["folders", "entries", "pending", "cursors"] as const;
type StoreName = (typeof STORES)[number];

/** How many chunks `findChunk` remembers the places of, over all files. */
const MAX_PLACES = 200_000;

const TOMBSTONE_TTL = 90 * 24 * 60 * 60 * 1000;

// Arrays sort after strings, so this covers every key that starts with `prefix`.
const under = (...prefix: string[]) => IDBKeyRange.bound(prefix, [...prefix, []]);

const chunkKey = (id: string, hash: Hash) => `${id}:${hash}`;

const toStored = (
  folderId: string,
  { entry, observed }: RowChange,
  localSeq: number,
  contentSeq: number,
): StoredRow => ({
  folderId,
  path: entry.path,
  entry,
  localSeq,
  contentSeq,
  observed,
  chunkKeys: entry.deleted ? [] : [...new Set(entry.chunks.map((c) => chunkKey(folderId, c.hash)))],
});

const toRow = ({ folderId, entry, localSeq, contentSeq, observed }: StoredRow): LocalRow => ({
  folderId,
  entry,
  localSeq,
  contentSeq,
  observed,
});

async function readCursor(tx: IDBTransaction, id: string, peerId: DeviceId): Promise<Cursor> {
  const stored = (await req(tx.objectStore("cursors").get([id, peerId]))) as StoredCursor | undefined;
  return {
    epoch: stored?.epoch ?? "",
    receivedUpTo: stored?.receivedUpTo ?? 0,
    ackEpoch: stored?.ackEpoch ?? "",
    ackedUpTo: stored?.ackedUpTo ?? 0,
  };
}

const writeCursor = (tx: IDBTransaction, folderId: string, peerId: DeviceId, cursor: Cursor) =>
  void tx.objectStore("cursors").put({ folderId, peerId, ...cursor });

/** The stored row, unless `receive` has replaced it with another version since `row` was read. */
async function samePending(tx: IDBTransaction, row: PendingRow): Promise<PendingRow | null> {
  const key = [row.folderId, row.peerId, row.entry.path];
  const stored = (await req(tx.objectStore("pending").get(key))) as PendingRow | undefined;
  return stored && compareVv(stored.entry.vv, row.entry.vv) === "equal" ? stored : null;
}

async function removePending(tx: IDBTransaction, row: PendingRow): Promise<void> {
  if (await samePending(tx, row)) tx.objectStore("pending").delete([row.folderId, row.peerId, row.entry.path]);
}

type Place = { offset: number; size: number };

/**
 * Where the chunks are in the files looked at last. Reading a row clones its whole chunk list, which takes too long
 * to do for every chunk of a large file.
 */
class ChunkPlaces {
  /** By folder and path, least recently used first. */
  private readonly files = new Map<string, { epoch: string; localSeq: number; places: Map<Hash, Place[]> }>();
  private count = 0;

  /**
   * In the file at `path`, which must exist in the folder's index of `epoch`. What is remembered counts only while the
   * path still has the same localSeq: every new version gets another, also from another connection to the database.
   */
  async find(tx: IDBTransaction, epoch: string, [id, path]: [string, string], hash: Hash): Promise<Place[]> {
    const entries = tx.objectStore("entries");
    const key = JSON.stringify([id, path]);
    const known = this.files.get(key);
    if (known?.epoch === epoch) {
      const at = (await req(entries.index("bySeq").getKey([id, known.localSeq]))) as string[] | undefined;
      if (at?.[1] === path) {
        if (this.files.get(key) === known) {
          this.files.delete(key);
          this.files.set(key, known);
        }
        return known.places.get(hash) ?? [];
      }
    }
    const row = (await req(entries.get([id, path]))) as StoredRow;
    const places = new Map<Hash, Place[]>();
    let offset = 0;
    for (const { hash: h, size } of row.entry.chunks) {
      const place = { offset, size };
      const same = places.get(h);
      if (same) same.push(place);
      else places.set(h, [place]);
      offset += size;
    }
    this.forget(key);
    this.files.set(key, { epoch, localSeq: row.localSeq, places });
    this.count += places.size;
    for (const oldest of this.files.keys()) {
      if (this.count <= MAX_PLACES || oldest === key) break;
      this.forget(oldest);
    }
    return places.get(hash) ?? [];
  }

  private forget(key: string): void {
    this.count -= this.files.get(key)?.places.size ?? 0;
    this.files.delete(key);
  }
}

function createStores(db: IDBDatabase): void {
  db.createObjectStore("folders", { keyPath: "folderId" });
  const entries = db.createObjectStore("entries", { keyPath: ["folderId", "path"] });
  entries.createIndex("bySeq", ["folderId", "localSeq"]);
  entries.createIndex("byChunk", "chunkKeys", { multiEntry: true });
  db.createObjectStore("pending", { keyPath: ["folderId", "peerId", "entry.path"] });
  db.createObjectStore("cursors", { keyPath: ["folderId", "peerId"] });
}

function openDatabase(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(name, 1);
    open.onupgradeneeded = () => createStores(open.result);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

export async function openFolderDb(name = "butterfly-sync-folders"): Promise<FolderDb> {
  const db = await openDatabase(name);
  const places = new ChunkPlaces();

  /**
   * Resolves only once the transaction commits. `body` must await nothing but IndexedDB requests.
   * "durable" is readwrite that is on disk before it commits: peers keep positions in our journal, so a
   * headSeq, cursor or epoch that went back after a power loss would make them skip entries for good.
   */
  async function transact<T>(
    mode: IDBTransactionMode | "durable",
    stores: readonly StoreName[],
    body: (tx: IDBTransaction) => Promise<T>,
  ): Promise<T> {
    const tx =
      mode === "durable"
        ? db.transaction([...stores], "readwrite", { durability: "strict" })
        : db.transaction([...stores], mode);
    const committed = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new DOMException("transaction aborted", "AbortError"));
    });
    // Handled below; this only stops an early abort from counting as unhandled.
    committed.catch(() => {});
    let result: T;
    try {
      result = await body(tx);
    } catch (error) {
      // Set only if a request failed, and then it is the cause: `error` may be just the AbortError
      // of a request queued behind it.
      const cause = tx.error ?? error;
      try {
        tx.abort();
      } catch {
        // A failed request has aborted it already.
      }
      throw cause;
    }
    await committed;
    return result;
  }

  const read = <T>(store: StoreName, request: (s: IDBObjectStore) => IDBRequest) =>
    transact("readonly", [store], (tx) => req(request(tx.objectStore(store)) as IDBRequest<T>));

  return {
    listFolders: () => read<FolderRecord[]>("folders", (s) => s.getAll()),

    getFolder: async (id) => (await read<FolderRecord | undefined>("folders", (s) => s.get(id))) ?? null,

    updateFolder: (id, fn) =>
      transact("durable", ["folders"], async (tx) => {
        const folders = tx.objectStore("folders");
        const old = (await req(folders.get(id))) as FolderRecord | undefined;
        // Taken before fn runs, which may mutate the record it is given.
        const counters = {
          headSeq: old?.headSeq ?? 0,
          lastStamp: old?.lastStamp ?? 0,
          scannedSeq: old?.scannedSeq ?? 0,
        };
        const record: FolderRecord = { ...fn(old ?? null), folderId: id, ...counters };
        folders.put(record);
        return record;
      }),

    deleteFolderData: (id) =>
      transact("durable", STORES, async (tx) => {
        tx.objectStore("entries").delete(under(id));
        tx.objectStore("pending").delete(under(id));
        tx.objectStore("cursors").delete(under(id));
        const folders = tx.objectStore("folders");
        const folder = (await req(folders.get(id))) as FolderRecord | undefined;
        if (!folder) return;
        delete folder.emptied;
        delete folder.stale;
        folders.put({ ...folder, headSeq: 0, scannedSeq: 0, epoch: randomB64url(16) });
      }),

    getRow: async (id, path) => {
      const row = await read<StoredRow | undefined>("entries", (s) => s.get([id, path]));
      return row ? toRow(row) : null;
    },

    allRows: async (id) => {
      const rows = await read<StoredRow[]>("entries", (s) => s.getAll(under(id)));
      return new Map(rows.map((r) => [r.path, toRow(r)]));
    },

    hasLiveChild: (id, dir) =>
      transact("readonly", ["entries"], async (tx) => {
        // "0" is the character after "/", so the range is exactly the paths starting `dir/`.
        const range = IDBKeyRange.bound([id, `${dir}/`], [id, `${dir}0`], false, true);
        const request = tx.objectStore("entries").openCursor(range);
        for (let cursor = await req(request); cursor; cursor = await req(request)) {
          if (!(cursor.value as StoredRow).entry.deleted) return true;
          cursor.continue();
        }
        return false;
      }),

    commit: (id, rows, o = {}) =>
      transact("durable", ["folders", "entries", "pending"], async (tx) => {
        const folders = tx.objectStore("folders");
        const folder = (await req(folders.get(id))) as FolderRecord | undefined;
        if (!folder) throw new Error(`unknown folder: ${id}`);

        const entries = tx.objectStore("entries");
        let headSeq = folder.headSeq;
        for (const row of rows) {
          const old = row.sameContent
            ? ((await req(entries.get([id, row.entry.path]))) as StoredRow | undefined)
            : undefined;
          headSeq++;
          entries.put(toStored(id, row, headSeq, old?.contentSeq ?? headSeq));
        }
        for (const row of o.pendingDone ?? []) await removePending(tx, row);
        folders.put({
          ...folder,
          headSeq,
          lastStamp: Math.max(folder.lastStamp, o.lastStamp ?? 0),
          scannedSeq: o.scanDone ? headSeq : folder.scannedSeq,
        });
        return headSeq;
      }),

    setObserved: (id, path, observed) =>
      transact("readwrite", ["entries"], async (tx) => {
        const entries = tx.objectStore("entries");
        const row = (await req(entries.get([id, path]))) as StoredRow | undefined;
        if (row) entries.put({ ...row, observed });
      }),

    journal: async (id, afterSeq, limit) => {
      // getAll reads a count of 0 as "no limit".
      if (limit <= 0) return [];
      const range = IDBKeyRange.bound([id, afterSeq], [id, Infinity], true);
      const rows = await transact("readonly", ["entries"], (tx) =>
        req(tx.objectStore("entries").index("bySeq").getAll(range, limit)),
      );
      return (rows as StoredRow[]).map(toRow);
    },

    receive: (id, peerId, epoch, fromSeq, toSeq, incoming) =>
      transact("durable", ["cursors", "pending"], async (tx) => {
        const cursor = await readCursor(tx, id, peerId);
        // A missing cursor reads as epoch "".
        if (!epoch || epoch !== cursor.epoch || fromSeq !== cursor.receivedUpTo + 1 || toSeq < fromSeq) return false;
        writeCursor(tx, id, peerId, { ...cursor, receivedUpTo: toSeq });
        const pending = tx.objectStore("pending");
        for (const entry of incoming) pending.put({ folderId: id, peerId, entry });
        return true;
      }),

    listPending: (id) => read<PendingRow[]>("pending", (s) => s.getAll(under(id))),

    dropPending: (row) => transact("readwrite", ["pending"], (tx) => removePending(tx, row)),

    setPendingError: (row, error) =>
      transact("readwrite", ["pending"], async (tx) => {
        const stored = await samePending(tx, row);
        if (!stored) return;
        const { folderId, peerId, entry } = stored;
        const next: PendingRow = { folderId, peerId, entry };
        if (error !== undefined) next.error = error;
        tx.objectStore("pending").put(next);
      }),

    getCursor: (id, peerId) => transact("readonly", ["cursors"], (tx) => readCursor(tx, id, peerId)),

    resetCursor: (id, peerId, epoch) =>
      transact("durable", ["cursors", "pending"], async (tx) => {
        const cursor = await readCursor(tx, id, peerId);
        writeCursor(tx, id, peerId, { ...cursor, epoch, receivedUpTo: 0 });
        tx.objectStore("pending").delete(under(id, peerId));
      }),

    setAck: (id, peerId, epoch, seq) =>
      transact("readwrite", ["cursors"], async (tx) => {
        const cursor = await readCursor(tx, id, peerId);
        const ackedUpTo = cursor.ackEpoch === epoch ? Math.max(cursor.ackedUpTo, seq) : seq;
        writeCursor(tx, id, peerId, { ...cursor, ackEpoch: epoch, ackedUpTo });
      }),

    hasChunk: (id, hash) =>
      transact("readonly", ["entries"], async (tx) => {
        const key = await req(tx.objectStore("entries").index("byChunk").getKey(chunkKey(id, hash)));
        return key !== undefined;
      }),

    findChunk: (id, hash) =>
      transact("readonly", ["folders", "entries"], async (tx) => {
        const keys = (await req(
          tx.objectStore("entries").index("byChunk").getAllKeys(chunkKey(id, hash)),
        )) as [string, string][];
        if (!keys.length) return [];
        const folder = (await req(tx.objectStore("folders").get(id))) as FolderRecord | undefined;
        const found: { path: string; offset: number; size: number }[] = [];
        for (const key of keys) {
          for (const place of await places.find(tx, folder?.epoch ?? "", key, hash)) found.push({ path: key[1], ...place });
        }
        return found;
      }),

    pruneTombstones: (id, me, now) =>
      transact("durable", ["folders", "entries", "cursors"], async (tx) => {
        const folder = (await req(tx.objectStore("folders").get(id))) as FolderRecord | undefined;
        if (!folder) return 0;
        // The position every other active or invited member has acknowledged.
        let acked = Infinity;
        for (const member of folder.members) {
          if (member.deviceId === me || member.removedAt !== undefined) continue;
          const cursor = await readCursor(tx, id, member.deviceId);
          acked = Math.min(acked, cursor.ackEpoch === folder.epoch ? cursor.ackedUpTo : 0);
        }

        const entries = tx.objectStore("entries");
        const rows = (await req(entries.getAll(under(id)))) as StoredRow[];
        const expired = rows.filter(
          ({ entry, localSeq }) =>
            entry.deleted && now - (entry.deletedAt ?? now) > TOMBSTONE_TTL && localSeq <= acked,
        );
        for (const row of expired) entries.delete([id, row.path]);
        return expired.length;
      }),

    close: () => db.close(),
  };
}
