import { fromB64url } from "../core/encoding";
import { Chunker } from "./fastcdc";
import type { FolderDb } from "./folderDb";
import { hashFile, sha256, verifyChunk } from "./hasher";
import { ChangedError, type ChunkCache, type LocalStore } from "./store";
import type { ChunkRef, Entry, Hash, LocalRow, Observed, PendingRow } from "./types";

type StoredItem = { kind: "file" | "dir" } & Observed;

export class MissingChunkError extends Error {
  override name = "MissingChunkError";
}

/** A scan is needed, but may well change nothing, so the user has to hear of it too. */
export class StuckError extends Error {
  override name = "StuckError";
}

/** Whether the store still holds at this path what the index says; if not, a scan must run first. */
export function isAsIndexed(row: LocalRow | null, found: StoredItem | null): boolean {
  if (!row || row.entry.deleted) return found === null;
  if (found?.kind !== row.entry.kind) return false;
  const { observed } = row;
  return found.kind === "dir" || (observed?.size === found.size && observed.mtime === found.mtime);
}

export async function hashAt(store: LocalStore, path: string): Promise<Hash> {
  return (await hashFile(await store.read(path))).hash;
}

/**
 * Writes `entry`'s content from `source` and checks what was saved. `source` must throw rather than end if
 * its data isn't that content: the store then keeps what it had.
 */
export async function writeContent(
  store: LocalStore,
  entry: Entry,
  source: AsyncIterable<Uint8Array>,
  expected: Observed | null,
): Promise<Observed> {
  // Kept because a store may replace an error thrown by its input with one of its own.
  let failure: { error: unknown } | undefined;
  const feed = async function* () {
    try {
      yield* source;
    } catch (error) {
      failure = { error };
      throw error;
    }
  };
  let written: Observed;
  try {
    written = await store.write(entry.path, feed(), expected);
  } catch (error) {
    throw failure ? failure.error : error;
  }
  if ((await hashAt(store, entry.path)) !== entry.hash) {
    // Left in place, the next scan would send it to every device as an edit. ChangedError if it is one.
    await store.trash(entry.path, written);
    throw new Error("the saved file does not match what was written");
  }
  return written;
}

/** The content the index has for a file, read from the store. Throws if that is no longer there. */
export async function* storedContent(store: LocalStore, row: LocalRow): AsyncGenerator<Uint8Array> {
  const { path, chunks } = row.entry;
  let offset = 0;
  for (const ref of chunks) {
    const data = await store.readRange(path, offset, ref.size);
    if (!(await verifyChunk(data, ref))) {
      // A scan goes by size and time, so it does not see this change.
      if (isAsIndexed(row, await store.stat(path))) throw new StuckError(`${path} changed without a new date`);
      throw new ChangedError(path);
    }
    offset += ref.size;
    yield data;
  }
}

async function hashOfChunks(chunks: ChunkRef[]): Promise<Hash> {
  const all = new Uint8Array(chunks.length * 32);
  chunks.forEach((c, i) => all.set(fromB64url(c.hash), i * 32));
  return sha256(all);
}

const uniqueChunks = (chunks: ChunkRef[]) => [...new Map(chunks.map((c) => [c.hash, c])).values()];

/** Chunks already on this device: cached ones, and parts of the folder's files. */
export class ChunkSource {
  /** A file no longer holds a chunk that the index says it has. */
  stale = false;
  private readonly folderId: string;
  private readonly d: { db: FolderDb; store: LocalStore; cache: ChunkCache };
  /** How many unfinished pending rows list each chunk. */
  private readonly wanted = new Map<Hash, number>();

  constructor(folderId: string, d: { db: FolderDb; store: LocalStore; cache: ChunkCache }, pending: PendingRow[]) {
    this.folderId = folderId;
    this.d = d;
    for (const { entry } of pending) {
      for (const { hash } of uniqueChunks(entry.chunks)) this.wanted.set(hash, (this.wanted.get(hash) ?? 0) + 1);
    }
  }

  /** Goes by the index alone: reading the files on every call would be slow, and `content` checks each chunk. */
  async missing(chunks: ChunkRef[]): Promise<ChunkRef[]> {
    const out: ChunkRef[] = [];
    for (const ref of uniqueChunks(chunks)) {
      if (await this.d.cache.has(ref.hash)) continue;
      if ((await this.d.db.findChunk(this.folderId, ref.hash)).length === 0) out.push(ref);
    }
    return out;
  }

  /** Like `missing`, but reads and verifies every chunk. */
  async unreadable(chunks: ChunkRef[]): Promise<ChunkRef[]> {
    const out: ChunkRef[] = [];
    for (const ref of uniqueChunks(chunks)) if (!(await this.fetch(ref))) out.push(ref);
    return out;
  }

  async *content({ hash, chunks }: Entry): AsyncGenerator<Uint8Array> {
    if ((await hashOfChunks(chunks)) !== hash) throw new Error("the file's hash does not match its chunks");
    const chunker = new Chunker();
    const sizes: number[] = [];
    for (const ref of chunks) {
      const data = await this.fetch(ref);
      if (!data) throw new MissingChunkError(ref.hash);
      sizes.push(...chunker.push(data).map((c) => c.length));
      yield data;
    }
    const last = chunker.finish();
    if (last) sizes.push(last.length);
    // Cut any other way, the same bytes would get another hash here and look like an edit.
    if (sizes.length !== chunks.length || sizes.some((size, i) => size !== chunks[i].size)) {
      throw new Error("the file is not cut into chunks as it should be");
    }
  }

  /** Call before `from` leaves the store: caches the chunks other pending rows want and `next` won't hold. */
  async rescue(from: Entry, next: Entry): Promise<void> {
    const kept = new Set(next.chunks.map((c) => c.hash));
    for (const ref of uniqueChunks(from.chunks)) {
      if (!this.wanted.has(ref.hash) || kept.has(ref.hash) || (await this.d.cache.has(ref.hash))) continue;
      const data = await this.fetch(ref);
      // Only saves a download, so a full cache must not stop the change that may free space.
      if (data) await this.d.cache.put(ref.hash, data).catch(() => {});
    }
  }

  /** Call when a pending row is finished: drops the cached chunks that no other row wants. */
  async release({ entry }: PendingRow): Promise<void> {
    for (const { hash } of uniqueChunks(entry.chunks)) {
      const left = (this.wanted.get(hash) ?? 1) - 1;
      if (left > 0) {
        this.wanted.set(hash, left);
        continue;
      }
      this.wanted.delete(hash);
      // The row is done either way; what stays behind only takes space.
      await this.d.cache.delete(hash).catch(() => {});
    }
  }

  /** null if no intact copy is here. Rejects if `ref` has the wrong size for its hash. */
  private async fetch(ref: ChunkRef): Promise<Uint8Array | null> {
    const checkSize = (size: number) => {
      if (size !== ref.size) throw new Error("a chunk's size does not match its hash");
    };
    const cached = await this.d.cache.get(ref.hash);
    if (cached) {
      if ((await sha256(cached)) === ref.hash) {
        checkSize(cached.length);
        return cached;
      }
      await this.d.cache.delete(ref.hash);
    }
    for (const { path, offset, size } of await this.d.db.findChunk(this.folderId, ref.hash)) {
      checkSize(size);
      const data = await this.d.store.readRange(path, offset, size).catch(() => null);
      if (data && (await verifyChunk(data, ref))) return data;
      this.stale = true;
    }
    return null;
  }
}
