import { canonicalJson } from "../core/canonical";
import { ChunkSource, hashAt, isAsIndexed, MissingChunkError, storedContent, StuckError, writeContent } from "./content";
import type { RowChange } from "./folderDb";
import { conflictPath, isIgnored, normalisePath } from "./paths";
import type { ScanDeps } from "./scanner";
import { ChangedError, NotEmptyError, NotFoundError, type ChunkCache } from "./store";
import type { ChunkRef, Entry, LocalRow, Observed, PendingRow, Vv } from "./types";
import { bumpVv, compareVv, isTooLong, joinVv, resolve, sameContent } from "./versions";
import type { WriteFailures } from "./writeFailures";

export interface ApplyDeps extends ScanDeps {
  cache: ChunkCache;
  /** Kept from call to call. Without it, every call tries to write every row. */
  writeFailures?: WriteFailures;
}

export interface ApplyResult {
  applied: number;
  /** Paths of the copies that keep the losing side of a conflict. */
  conflicts: string[];
  missing: { row: PendingRow; chunks: ChunkRef[] }[];
  /** The store holds changes the index doesn't know; rows they affect wait for a scan. */
  rescan: boolean;
}

/** "waiting": can go on once other rows are done. */
type Outcome = "done" | "waiting" | { missing: ChunkRef[] };
type Update = { row: PendingRow; local: LocalRow | null; vv: Vv };

const SHORT_NAME = 6;

/** Writing the row failed lately; it is not tried yet. */
class PostponedError extends Error {
  override name = "PostponedError";
}

/** Another version, or other content here, is another attempt. The same version from two peers is one. */
const attemptKey = ({ path, kind, deleted, hash, vv }: Entry, local: LocalRow | null) =>
  canonicalJson([path, kind, deleted, hash, vv, local?.contentSeq ?? 0]);

/** The same for all names that a case-insensitive disk could take for one another. */
const foldName = (path: string) => path.toUpperCase().toLowerCase().normalize("NFC");

/** Call before the store is changed: what can't be journaled must not be in it. */
function checkLength(vv: Vv): void {
  if (isTooLong(vv)) throw new Error("too many devices have changed this path");
}

type LiveRow = LocalRow & { entry: { deleted: false } };
const isLive = (row: LocalRow | null): row is LiveRow => row !== null && !row.entry.deleted;
const isLiveFile = (row: LocalRow | null): row is LiveRow => isLive(row) && row.entry.kind === "file";

/** Whether a kept `local` makes `remote` obsolete, rather than only winning against it. */
function supersedes(local: Entry, remote: Entry): boolean {
  const order = compareVv(local.vv, remote.vv);
  return order === "a" || (order === "equal" && sameContent(local, remote));
}

function* parentsOf(path: string): Generator<string> {
  for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1)) yield path.slice(0, at);
}

const total = (vv: Vv) => Object.values(vv).reduce((sum, n) => sum + n, 0);

/** By path, so parents come first; of several versions of one path, none before one that supersedes it. */
function inOrder(rows: PendingRow[]): PendingRow[] {
  return [...rows].sort(({ entry: a }, { entry: b }) =>
    a.path === b.path ? total(b.vv) - total(a.vv) : a.path < b.path ? -1 : 1,
  );
}

/** The caller holds the folder's lane. */
export async function applyPending(folderId: string, d: ApplyDeps): Promise<ApplyResult> {
  const folder = await d.db.getFolder(folderId);
  if (!folder) throw new Error(`unknown folder: ${folderId}`);
  const pending = inOrder(await d.db.listPending(folderId));
  const chunks = new ChunkSource(folderId, d, pending);

  let lastStamp = folder.lastStamp;
  let applied = 0;
  let rescan = false;
  const conflicts = new Set<string>();
  const missing = new Map<PendingRow, ChunkRef[]>();
  /** Paths committed since the rows in `missing` were last looked at. */
  const touched = new Set<string>();
  /** Dirs above a delete that could not be applied yet. */
  const awaitingDeletes = new Set<string>();
  /** Parents known to be dirs, in the store and not files in the index. */
  const knownDirs = new Set<string>();
  /** Rows whose writing failed in this pass, or lately, with their attempt's key. */
  const unwritten = new Map<PendingRow, string>();
  /** The attempt that the current row has started. */
  let attempt: string | undefined;
  /** Dirs with something in them that is never synced; listed when first needed. */
  let unsyncedIn: Set<string> | undefined;

  const bump = (vv: Vv): Vv => {
    const bumped = bumpVv(vv, folder.epoch, d.now(), lastStamp);
    checkLength(bumped.vv);
    lastStamp = bumped.stamp;
    return bumped.vv;
  };

  /**
   * Call before the first change of the store that a row needs, but after the checks that notice a change of the
   * user's: those must not wait.
   */
  function startWriting({ row, local }: Update): void {
    const key = attemptKey(row.entry, local);
    const message = d.writeFailures?.messageFor(key);
    if (message !== undefined) {
      unwritten.set(row, key);
      throw new PostponedError(message);
    }
    attempt = key;
  }

  async function commit(change: RowChange, pendingDone: PendingRow[] = []): Promise<void> {
    await d.db.commit(folderId, [change], { lastStamp, pendingDone });
    touched.add(change.entry.path);
  }

  async function finish(row: PendingRow, change: RowChange): Promise<Outcome> {
    await commit(change, [row]);
    applied++;
    await chunks.release(row);
    return "done";
  }

  /** `basis` is what the dir replaces; its version is newer than `vv`. */
  const dirAt = (basis: Entry, vv: Vv): RowChange => ({
    entry: {
      path: basis.path,
      kind: "dir",
      size: 0,
      mtime: basis.mtime,
      hash: null,
      chunks: [],
      vv: bump(vv),
      modifiedBy: d.me,
      deleted: false,
    },
    observed: null,
  });

  /** Keeps `loser` as a new file next to its path. Once this returns, the copy is committed. */
  async function keepCopy(loser: Entry, source: AsyncIterable<Uint8Array>): Promise<void> {
    const { size, mtime, hash, chunks: refs } = loser;
    for (let n = 1; ; n++) {
      const path = conflictPath(loser, loser.modifiedBy.slice(0, SHORT_NAME), n);
      const row = await d.db.getRow(folderId, path);
      const found = await d.store.stat(path);
      const known = isLive(row) && isAsIndexed(row, found);
      const same = isLiveFile(row) && row.entry.hash === hash;
      // Most likely an earlier copy of this loser that was edited since.
      if (known && !same) continue;

      if (!known) {
        if (isLive(row) && !found) throw new ChangedError(path);
        const vv = same ? row.entry.vv : bump(row?.entry.vv ?? {});
        const entry: Entry = {
          path, kind: "file", size, mtime, hash, chunks: refs, vv, modifiedBy: d.me, deleted: false,
        };
        let observed: Observed;
        if (!found) {
          observed = await writeContent(d.store, entry, source, null);
        } else if (found.kind === "dir" || (await hashAt(d.store, path)) !== hash) {
          throw new ChangedError(path);
        } else {
          // The copy a crash cut off before its commit.
          observed = { size: found.size, mtime: found.mtime };
        }
        if (same) await d.db.setObserved(folderId, path, observed);
        else await commit({ entry, observed });
      }
      conflicts.add(path);
      return;
    }
  }

  /** A file where a parent of `path` must be moves to its conflict path. */
  async function makeParentsDirs(path: string): Promise<void> {
    for (const parent of parentsOf(path)) {
      if (knownDirs.has(parent)) continue;
      const row = await d.db.getRow(folderId, parent);
      const found = await d.store.stat(parent);
      if (found?.kind === "file" || isLiveFile(row)) {
        if (!isLiveFile(row) || !isAsIndexed(row, found)) throw new ChangedError(parent);
        await keepCopy(row.entry, storedContent(d.store, row));
        const change = dirAt(row.entry, row.entry.vv);
        await d.store.trash(parent, row.observed!);
        await d.store.mkdir(parent);
        await commit(change);
      } else if (!found) {
        continue;
      }
      knownDirs.add(parent);
    }
  }

  async function holdsUnsynced(dir: string): Promise<boolean> {
    if (!unsyncedIn) {
      unsyncedIn = new Set();
      for await (const { path } of d.store.list()) {
        if (!isIgnored(path) && normalisePath(path) !== null) continue;
        for (const parent of parentsOf(path)) unsyncedIn.add(parent.normalize("NFC"));
      }
    }
    return unsyncedIn.has(dir);
  }

  /** false if the dir has to stay because of files in it that are never synced. */
  async function removeDir(path: string): Promise<boolean> {
    try {
      await d.store.trash(path);
    } catch (error) {
      if (!(error instanceof NotEmptyError)) throw error;
      if (await holdsUnsynced(path)) return false;
      // Most likely a new file, but a file that no scan can read would keep us here.
      throw new StuckError(`${path} holds files that are not synced yet`);
    }
    knownDirs.delete(path);
    return true;
  }

  async function applyDelete(u: Update): Promise<Outcome> {
    const { row, local, vv } = u;
    const { path } = row.entry;
    if (!isAsIndexed(local, await d.store.stat(path))) throw new ChangedError(path);
    if (isLiveFile(local)) {
      startWriting(u);
      await chunks.rescue(local.entry, row.entry);
      await d.store.trash(path, local.observed!);
    } else if (isLive(local)) {
      const hasChild = await d.db.hasLiveChild(folderId, path);
      if (hasChild && awaitingDeletes.has(path)) return "waiting";
      startWriting(u);
      if (hasChild || !(await removeDir(path))) {
        return finish(row, { ...dirAt(local.entry, vv), sameContent: true });
      }
    }
    return finish(row, { entry: { ...row.entry, vv }, observed: null });
  }

  async function applyDir(u: Update, copyLocal: boolean): Promise<Outcome> {
    const { row, local, vv } = u;
    const { path } = row.entry;
    const found = await d.store.stat(path);
    // A dir without a row is one that was made for a child.
    const madeForChild = !isLive(local) && found?.kind === "dir";
    if (!madeForChild && !isAsIndexed(local, found)) throw new ChangedError(path);
    if (found?.kind !== "dir") startWriting(u);
    if (isLiveFile(local)) {
      if (copyLocal) await keepCopy(local.entry, storedContent(d.store, local));
      else await chunks.rescue(local.entry, row.entry);
      await d.store.trash(path, local.observed!);
    }
    if (found?.kind !== "dir") {
      await makeParentsDirs(path);
      await d.store.mkdir(path);
    }
    const sameContent = isLive(local) && found?.kind === "dir";
    return finish(row, { entry: { ...row.entry, vv }, observed: null, sameContent });
  }

  /** A file for a path where the store has a dir. The dir goes if it is empty; else the file moves aside. */
  async function applyFileOverDir(u: Update, last: boolean): Promise<Outcome> {
    const { row, local, vv } = u;
    const { path } = row.entry;
    // The dir's children may be about to be deleted.
    if (!last) return "waiting";
    const hasChild = await d.db.hasLiveChild(folderId, path);
    if (hasChild && awaitingDeletes.has(path)) return "waiting";
    if (!hasChild && !isLive(local)) throw new ChangedError(path);
    startWriting(u);
    if (hasChild || !(await removeDir(path))) {
      await keepCopy(row.entry, chunks.content(row.entry));
      return finish(row, { ...dirAt(row.entry, vv), sameContent: isLive(local) });
    }
    const observed = await writeContent(d.store, row.entry, chunks.content(row.entry), null);
    return finish(row, { entry: { ...row.entry, vv }, observed });
  }

  async function applyFile(u: Update, copyLocal: boolean, last: boolean): Promise<Outcome> {
    const { row, local, vv } = u;
    const { path, hash } = row.entry;
    if (isLiveFile(local) && local.entry.hash === hash) {
      if (!isAsIndexed(local, await d.store.stat(path))) throw new ChangedError(path);
      // Ours are known to be right; the peer's sizes have not been checked against the content.
      const { size, chunks: refs } = local.entry;
      const entry: Entry = { ...row.entry, size, chunks: refs, vv };
      return finish(row, { entry, observed: local.observed, sameContent: true });
    }

    const lacking = await chunks.missing(row.entry.chunks);
    if (lacking.length > 0) return { missing: lacking };

    const found = await d.store.stat(path);
    if (found?.kind === "dir" && !isLiveFile(local)) return applyFileOverDir(u, last);
    if (!isAsIndexed(local, found)) throw new ChangedError(path);
    startWriting(u);
    if (!isLiveFile(local)) await makeParentsDirs(path);
    else if (copyLocal) await keepCopy(local.entry, storedContent(d.store, local));
    else await chunks.rescue(local.entry, row.entry);

    const expected = isLiveFile(local) ? local.observed : null;
    const observed = await writeContent(d.store, row.entry, chunks.content(row.entry), expected);
    return finish(row, { entry: { ...row.entry, vv }, observed });
  }

  async function applyRow(row: PendingRow, last: boolean): Promise<Outcome> {
    const { entry } = row;
    const local = await d.db.getRow(folderId, entry.path);
    const decision = resolve(local?.entry ?? null, entry);
    if (decision === "keep") {
      // Our version won and stays as it is, but it is journaled again: the peer may have refused it for one it
      // has since replaced or deleted, and without a newer seq it would never look at ours again.
      // vv stays too: joining is only for the side that has saved the loser's copy. Once per pass is enough.
      if (local && !supersedes(local.entry, entry) && !touched.has(entry.path)) {
        // Never announce a file that may be gone.
        const current = !isLive(local) || isAsIndexed(local, await d.store.stat(entry.path));
        if (!current) throw new ChangedError(entry.path);
        await commit({ entry: local.entry, observed: local.observed, sameContent: true }, [row]);
      } else {
        await d.db.dropPending(row);
      }
      await chunks.release(row);
      return "done";
    }
    const update: Update = { row, local, vv: local ? joinVv(local.entry.vv, entry.vv) : entry.vv };
    checkLength(update.vv);
    if (entry.deleted) return applyDelete(update);
    const copyLocal = decision === "take-and-copy-local";
    return entry.kind === "dir" ? applyDir(update, copyLocal) : applyFile(update, copyLocal, last);
  }

  async function setError(row: PendingRow, error: string | undefined): Promise<void> {
    if (row.error === error) return;
    await d.db.setPendingError(row, error);
    row.error = error;
  }

  async function run(row: PendingRow, last: boolean): Promise<Outcome | "failed"> {
    missing.delete(row);
    unwritten.delete(row);
    attempt = undefined;
    try {
      let outcome: Outcome;
      try {
        outcome = await applyRow(row, last);
      } catch (error) {
        if (!(error instanceof MissingChunkError)) throw error;
        const lacking = await chunks.unreadable(row.entry.chunks);
        if (lacking.length === 0) throw new ChangedError(row.entry.path);
        outcome = { missing: lacking };
      }
      if (outcome === "done") return outcome;
      if (outcome !== "waiting") missing.set(row, outcome.missing);
      await setError(row, undefined);
      return outcome;
    } catch (error) {
      const changed = error instanceof ChangedError || error instanceof NotFoundError;
      const needsScan = changed || error instanceof StuckError;
      if (needsScan) rescan = true;
      const message = error instanceof Error ? error.message : String(error);
      await setError(row, changed ? undefined : message);
      if (attempt !== undefined && !needsScan) {
        unwritten.set(row, attempt);
        d.writeFailures?.add(attempt, message);
      }
      return "failed";
    }
  }

  for (const row of pending) if (!row.entry.deleted && row.entry.kind === "dir") await run(row, true);

  const waiting: PendingRow[] = [];
  for (const row of pending) {
    if (row.entry.deleted || row.entry.kind === "dir") continue;
    if ((await run(row, false)) === "waiting") waiting.push(row);
  }

  // Children before their parents. After the files, so that a moved file is still there to copy from.
  const deletes = pending.filter((row) => row.entry.deleted).reverse();
  const deletedNames = new Set<string>();
  for (const row of deletes) {
    if ((await run(row, true)) === "done") {
      if (unwritten.size > 0) deletedNames.add(foldName(row.entry.path));
      continue;
    }
    for (const parent of parentsOf(row.entry.path)) awaitingDeletes.add(parent);
  }
  // Where a rename changes only the case, the new name can't be written before the old one is gone.
  for (const [row, key] of deletedNames.size > 0 ? [...unwritten] : []) {
    const { path, deleted } = row.entry;
    if (deleted || ![path, ...parentsOf(path)].some((name) => deletedNames.has(foldName(name)))) continue;
    d.writeFailures?.delete(key);
    await run(row, true);
  }
  for (const row of waiting) await run(row, true);

  // A later step may have made a row obsolete, or stored its content.
  for (;;) {
    const again = [...missing.keys()].filter((row) => touched.has(row.entry.path));
    if (again.length === 0) break;
    touched.clear();
    for (const row of again) await run(row, true);
  }

  return {
    applied,
    conflicts: [...conflicts],
    missing: [...missing].map(([row, refs]) => ({ row, chunks: refs })),
    rescan: rescan || chunks.stale,
  };
}
