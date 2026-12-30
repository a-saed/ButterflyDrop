import type { FolderDb, RowChange } from "./folderDb";
import { hashFile } from "./hasher";
import { isIgnored, normalisePath } from "./paths";
import type { LocalStore } from "./store";
import type { DeviceId, Entry, LocalRow, Observed } from "./types";
import { bumpVv } from "./versions";

export interface ScanDeps {
  db: FolderDb;
  store: LocalStore;
  me: DeviceId;
  now: () => number;
  settle: (ms: number) => Promise<void>;
  allowEmpty?: boolean;
}

export interface ScanResult {
  changed: number;
  emptied: boolean;
  skipped: string[];
}

const SETTLE_MS = 1000;
const BATCH = 200;
const EMPTIED_MIN_FILES = 3;

type Item = { path: string; kind: "file" | "dir" } & Observed;
/** `path` is normalised; `raw` is the name as the store lists it. */
type Listed = Item & { raw: string };
type Content = Pick<Entry, "path" | "kind" | "size" | "mtime" | "hash" | "chunks">;

const isLiveFile = (row: LocalRow) => !row.entry.deleted && row.entry.kind === "file";
const same = (a: Observed, b: Observed) => a.size === b.size && a.mtime === b.mtime;

async function listStore(store: LocalStore, skipped: string[]): Promise<Map<string, Listed>> {
  const items: Item[] = [];
  for await (const item of store.list()) items.push(item);
  items.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const listed = new Map<string, Listed>();
  for (const item of items) {
    if (isIgnored(item.path)) continue;
    const path = normalisePath(item.path);
    if (path === null || listed.has(path)) skipped.push(item.path);
    else listed.set(path, { ...item, path, raw: item.path });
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

/** The store no longer holds what it held at the last scan, only what was written into it since. */
function looksEmptied(listed: Map<string, Listed>, rows: Map<string, LocalRow>, scannedSeq: number): boolean {
  const files = [...rows.values()].filter(isLiveFile);
  if (listed.size === 0) return files.length >= EMPTIED_MIN_FILES;

  const before = files.filter((r) => r.localSeq <= scannedSeq);
  if (before.length < EMPTIED_MIN_FILES || before.some((r) => listed.has(r.entry.path))) return false;

  const written = (path: string) => {
    const row = rows.get(path);
    return row !== undefined && !row.entry.deleted && row.localSeq > scannedSeq;
  };
  // Writing a file recreates its parent dirs without journaling them again.
  const parents = new Set<string>();
  for (const { path, kind } of listed.values()) {
    if (kind !== "file" || !written(path)) continue;
    for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1)) parents.add(path.slice(0, at));
  }
  return [...listed.values()].every((x) => written(x.path) || (x.kind === "dir" && parents.has(x.path)));
}

/** The caller holds the folder's lane. */
export async function scanFolder(folderId: string, d: ScanDeps): Promise<ScanResult> {
  const folder = await d.db.getFolder(folderId);
  if (!folder) throw new Error(`unknown folder: ${folderId}`);
  const rows = await d.db.allRows(folderId);
  const skipped: string[] = [];
  const listed = await listStore(d.store, skipped);
  if (!d.allowEmpty && looksEmptied(listed, rows, folder.scannedSeq)) {
    return { changed: 0, emptied: true, skipped };
  }

  let lastStamp = folder.lastStamp;
  const version = (content: Content, deletedAt?: number): Entry => {
    const bumped = bumpVv(rows.get(content.path)?.entry.vv ?? {}, d.me, d.now(), lastStamp);
    lastStamp = bumped.stamp;
    const entry: Entry = { ...content, vv: bumped.vv, modifiedBy: d.me, deleted: deletedAt !== undefined };
    if (deletedAt !== undefined) entry.deletedAt = deletedAt;
    return entry;
  };

  const dirs: RowChange[] = [];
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
      if (known) continue;
      const mtime = Math.round(seen.mtime);
      dirs.push({ entry: version({ path, kind, size: 0, mtime, hash: null, chunks: [] }), observed: null });
    } else if (!known?.observed || !same(known.observed, seen)) {
      const first = await statAs(d.store, path, kind);
      if (first) changing.push({ item, first });
      else skipped.push(raw);
    }
  }

  const missing = [...rows.values()]
    .filter((r) => !r.entry.deleted && !listed.has(r.entry.path))
    .map((r) => r.entry.path);
  if (changing.length > 0 || missing.length > 0) await d.settle(SETTLE_MS);

  const files: RowChange[] = [];
  const touched: { path: string; observed: Observed }[] = [];
  for (const { item, first } of changing) {
    const { path, raw } = item;
    const before = await statAs(d.store, path, "file");
    let hashed: Awaited<ReturnType<typeof hashFile>> | null = null;
    if (before && same(first, before)) {
      try {
        hashed = await hashFile(await d.store.read(path));
      } catch {
        // Reported below; the index row stays as it is.
      }
    }
    const after = hashed && (await statAs(d.store, path, "file"));
    if (!hashed || !before || !after || !same(before, after) || hashed.size !== after.size) {
      skipped.push(raw);
      continue;
    }

    const observed = { size: after.size, mtime: after.mtime };
    const row = rows.get(path);
    if (row && isLiveFile(row) && row.entry.hash === hashed.hash) {
      touched.push({ path, observed });
    } else {
      const content: Content = { path, kind: "file", mtime: Math.round(after.mtime), ...hashed };
      files.push({ entry: version(content), observed });
    }
  }

  // One listing can miss a path that is being replaced, so each absence is confirmed.
  const gone: string[] = [];
  for (const path of missing) {
    try {
      if (!(await d.store.stat(path))) gone.push(path);
    } catch {
      skipped.push(path);
    }
  }

  const deletedAt = d.now();
  // Reverse order puts children before their parents.
  const tombstones: RowChange[] = gone
    .sort()
    .reverse()
    .map((path) => {
      const { kind, mtime } = rows.get(path)!.entry;
      const content: Content = { path, kind, size: 0, mtime, hash: null, chunks: [] };
      return { entry: version(content, deletedAt), observed: null };
    });

  for (const { path, observed } of touched) await d.db.setObserved(folderId, path, observed);

  const changes = [...dirs, ...files, ...tombstones];
  // An idle scan of an already recorded journal must not cost a durable write.
  if (changes.length > 0 || folder.scannedSeq !== folder.headSeq) {
    let at = 0;
    do {
      const batch = changes.slice(at, at + BATCH);
      at += BATCH;
      await d.db.commit(folderId, batch, { lastStamp, scanDone: at >= changes.length });
    } while (at < changes.length);
  }
  return { changed: changes.length, emptied: false, skipped };
}
