import type { FolderDb, RowChange } from "./folderDb";
import { hashFile, TooManyChunksError } from "./hasher";
import { isIgnored, normalisePath } from "./paths";
import { MAX_CHUNKS, MAX_TIME } from "./protocol";
import type { LocalStore } from "./store";
import type { DeviceId, Entry, LocalRow, Observed } from "./types";
import { bumpVv, isTooLong } from "./versions";

export interface ScanDeps {
  db: FolderDb;
  store: LocalStore;
  me: DeviceId;
  now: () => number;
  settle: (ms: number) => Promise<void>;
  allowEmpty?: boolean;
  /** For tests. */
  batchBytes?: number;
}

export interface ScanResult {
  changed: number;
  emptied: boolean;
  skipped: string[];
}

const SETTLE_MS = 1000;
const BATCH = 200;
/** Hashing these again takes a phone some seconds: about what may be lost when it kills the tab. */
const BATCH_BYTES = 256 * 1024 * 1024;
export const EMPTIED_MIN_FILES = 3;

type Item = { path: string; kind: "file" | "dir" } & Observed;
/** `path` is normalised; `raw` is the name as the store lists it. */
type Listed = Item & { raw: string };
type Content = Pick<Entry, "path" | "kind" | "size" | "mtime" | "hash" | "chunks">;

const isLiveFile = (row: LocalRow) => !row.entry.deleted && row.entry.kind === "file";
const same = (a: Observed, b: Observed) => a.size === b.size && a.mtime === b.mtime;
/** What parseFrame accepts; a journaled time outside it would stall every peer at this entry. */
const wireTime = (ms: number) => Math.min(MAX_TIME, Math.max(0, Math.round(ms) || 0));

async function listStore(store: LocalStore, skipped: string[]): Promise<Map<string, Listed>> {
  const items: Item[] = [];
  for await (const item of store.list()) items.push(item);
  items.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const listed = new Map<string, Listed>();
  for (const item of items) {
    if (isIgnored(item.path)) continue;
    const path = normalisePath(item.path);
    if (path === null) {
      skipped.push(item.path);
      continue;
    }
    const other = listed.get(path);
    // Of two names for one path, the one already normalised wins: it is what a read of `path` opens.
    const replaces = other && item.path === path;
    if (other) skipped.push(replaces ? other.raw : item.path);
    if (!other || replaces) listed.set(path, { ...item, path, raw: item.path });
  }
  return listed;
}

/** null if the path cannot be examined now; that is never evidence that it was deleted. */
async function statAs(store: LocalStore, path: string, kind: "file" | "dir") {
  try {
    const found = await store.stat(path);
    return found?.kind === kind ? found : null;
  } catch {
    return null;
  }
}

/** null if the store cannot read the file or peers would refuse it; any other failure propagates. */
async function hashStored(store: LocalStore, path: string) {
  let unreadable = false;
  const fromStore = <T>(p: Promise<T>) =>
    p.catch((error: unknown) => {
      unreadable = true;
      throw error;
    });
  try {
    const reader = (await fromStore(store.read(path))).getReader();
    const source = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const next = await fromStore(reader.read());
        if (next.done) controller.close();
        else controller.enqueue(next.value);
      },
    });
    return await hashFile(source, MAX_CHUNKS).catch(async (error: unknown) => {
      await reader.cancel().catch(() => {});
      throw error;
    });
  } catch (error) {
    if (unreadable || error instanceof TooManyChunksError) return null;
    throw error;
  }
}

/**
 * Files are missing, and none is left but what the applier wrote into the store after them. Dirs are no
 * evidence either way: writing into an empty store brings back the parents.
 */
function looksEmptied(listed: Map<string, Listed>, rows: Map<string, LocalRow>, scannedSeq: number): boolean {
  let oldest = Infinity;
  for (const { path, kind } of listed.values()) {
    if (kind !== "file") continue;
    const row = rows.get(path);
    if (!row || !isLiveFile(row) || row.contentSeq <= scannedSeq) return false;
    oldest = Math.min(oldest, row.contentSeq);
  }
  // Only what was stored before every file still here can have been lost with the store's old content.
  const lost = [...rows.values()].filter(
    (r) => isLiveFile(r) && listed.get(r.entry.path)?.kind !== "file" && r.contentSeq < oldest,
  );
  return lost.length >= EMPTIED_MIN_FILES;
}

/** How many of the index's live files the store does not list. */
export async function countMissingFiles(folderId: string, d: Pick<ScanDeps, "db" | "store">): Promise<number> {
  const rows = await d.db.allRows(folderId);
  const listed = await listStore(d.store, []);
  return [...rows.values()].filter((r) => isLiveFile(r) && listed.get(r.entry.path)?.kind !== "file").length;
}

/** The caller holds the folder's lane. */
export async function scanFolder(folderId: string, d: ScanDeps): Promise<ScanResult> {
  const folder = await d.db.getFolder(folderId);
  if (!folder) throw new Error(`unknown folder: ${folderId}`);
  const rows = await d.db.allRows(folderId);
  const skipped: string[] = [];
  const listed = await listStore(d.store, skipped);
  const emptied = (listing: Map<string, Listed>) => !d.allowEmpty && looksEmptied(listing, rows, folder.scannedSeq);
  if (emptied(listed)) return { changed: 0, emptied: true, skipped };

  let lastStamp = folder.lastStamp;
  /** null if peers would refuse it. */
  const version = (content: Content, deletedAt?: number): Entry | null => {
    const bumped = bumpVv(rows.get(content.path)?.entry.vv ?? {}, folder.epoch, d.now(), lastStamp);
    if (isTooLong(bumped.vv)) return null;
    lastStamp = bumped.stamp;
    const entry: Entry = { ...content, vv: bumped.vv, modifiedBy: d.me, deleted: deletedAt !== undefined };
    if (deletedAt !== undefined) entry.deletedAt = deletedAt;
    return entry;
  };

  const newDirs: Listed[] = [];
  const changing: { item: Listed; first: Observed }[] = [];
  for (const item of listed.values()) {
    const { path, raw, kind } = item;
    let seen: Observed = item;
    // Peers ask for the normalised path, so a name stored differently must resolve under it.
    if (raw !== path) {
      const found = await statAs(d.store, path, kind);
      if (!found) {
        skipped.push(raw);
        continue;
      }
      seen = found;
    }

    const row = rows.get(path);
    const known = row && !row.entry.deleted && row.entry.kind === kind ? row : undefined;
    if (kind === "dir") {
      if (!known) newDirs.push(item);
    } else if (!known?.observed || !same(known.observed, seen)) {
      const first = await statAs(d.store, path, kind);
      if (first) changing.push({ item, first });
      else skipped.push(raw);
    }
  }

  const missing = [...rows.values()]
    .filter((r) => !r.entry.deleted && !listed.has(r.entry.path))
    .map((r) => r.entry.path);
  if (newDirs.length > 0 || changing.length > 0 || missing.length > 0) await d.settle(SETTLE_MS);

  // One listing can miss a path that is being replaced, so each absence is confirmed.
  const gone: string[] = [];
  for (const path of missing) {
    try {
      if (!(await d.store.stat(path))) gone.push(path);
    } catch {
      skipped.push(path);
    }
  }
  // A wipe during the first listing leaves it looking partly full.
  if (gone.length >= EMPTIED_MIN_FILES && !d.allowEmpty && emptied(await listStore(d.store, []))) {
    return { changed: 0, emptied: true, skipped };
  }

  // Nothing is written above this line.
  let changed = 0;
  let batch: RowChange[] = [];
  /** Of the files in `batch`. */
  let hashedBytes = 0;
  const commit = async (scanDone: boolean) => {
    await d.db.commit(folderId, batch, { lastStamp, scanDone });
    batch = [];
    hashedBytes = 0;
  };
  // A full batch waits for the next change, so that the last commit is hardly ever an empty one.
  const add = async (raw: string, entry: Entry | null, observed: Observed | null) => {
    if (!entry) {
      skipped.push(raw);
      return;
    }
    if (batch.length === BATCH) await commit(false);
    batch.push({ entry, observed });
    hashedBytes += entry.size;
    changed++;
  };

  for (const { path, raw } of newDirs) {
    const found = await statAs(d.store, path, "dir");
    if (!found) {
      skipped.push(raw);
      continue;
    }
    const content: Content = { path, kind: "dir", size: 0, mtime: wireTime(found.mtime), hash: null, chunks: [] };
    await add(raw, version(content), null);
  }

  for (const { item, first } of changing) {
    // Not after hashing the next one, which may be just as large.
    if (hashedBytes >= (d.batchBytes ?? BATCH_BYTES)) await commit(false);
    const { path, raw } = item;
    const before = await statAs(d.store, path, "file");
    const hashed = before && same(first, before) ? await hashStored(d.store, path) : null;
    const after = hashed && (await statAs(d.store, path, "file"));
    if (!hashed || !before || !after || !same(before, after) || hashed.size !== after.size) {
      skipped.push(raw);
      continue;
    }

    const observed = { size: after.size, mtime: after.mtime };
    const row = rows.get(path);
    if (row && isLiveFile(row) && row.entry.hash === hashed.hash) {
      await d.db.setObserved(folderId, path, observed);
    } else {
      const content: Content = { path, kind: "file", mtime: wireTime(after.mtime), ...hashed };
      await add(raw, version(content), observed);
    }
  }

  const deletedAt = d.now();
  // Reverse order puts children before their parents.
  for (const path of gone.sort().reverse()) {
    const { kind, mtime } = rows.get(path)!.entry;
    const content: Content = { path, kind, size: 0, mtime: wireTime(mtime), hash: null, chunks: [] };
    await add(path, version(content, deletedAt), null);
  }

  // An idle scan of an already recorded journal must not cost a durable write.
  if (changed > 0 || folder.scannedSeq !== folder.headSeq) await commit(true);
  return { changed, emptied: false, skipped };
}
