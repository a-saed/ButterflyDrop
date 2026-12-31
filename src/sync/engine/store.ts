import type { Hash, Observed } from "./types";

/**
 * Every method resolves names as `stat` does, on case-insensitive disks too, where the disk itself would open
 * `a.txt` for `A.txt`: a peer that renames one to the other would otherwise lose the file here, and another
 * peer's `A.txt` would replace our `a.txt`.
 *
 * Errors are instances of the classes below where one is named, also those that come from a worker or began as a
 * DOMException. Any other error means that the change is tried again later.
 *
 * Whoever opens a store must first repair what a crash left half-written, so that nothing sees it.
 */
export interface LocalStore {
  list(): AsyncIterable<{ path: string; kind: "file" | "dir" } & Observed>;
  /**
   * null unless the stored name matches exactly, case included, though an NFC `path` still finds a name
   * stored as NFD. Also null, not a rejection, when a parent segment is now a file.
   */
  stat(path: string): Promise<({ kind: "file" | "dir" } & Observed) | null>;
  /** Rejects with NotFoundError. */
  read(path: string): Promise<ReadableStream<Uint8Array>>;
  /** Rejects with NotFoundError. */
  readRange(path: string, offset: number, size: number): Promise<Uint8Array>;
  /**
   * Atomic, and resolves only once the bytes are flushed to disk, as the index is written next.
   * expected: undefined = don't check, null = must not exist (else ChangedError). Creates parent dirs.
   * Rejects with a plain Error when `path` is a dir or lies under a file, and when it would open an entry under
   * another name: one that differs only by case, in a parent segment too. The write succeeds once that is gone.
   */
  write(path: string, chunks: AsyncIterable<Uint8Array>, expected?: Observed | null): Promise<Observed>;
  /** Creates parent dirs. Rejects with a plain Error for a file, or an entry under another name as in `write`. */
  mkdir(path: string): Promise<void>;
  /**
   * Move a file to the trash, or remove an empty dir. Rejects with ChangedError or NotEmptyError. A missing
   * path is a ChangedError if `expected` is given, else a NotFoundError.
   */
  trash(path: string, expected?: Observed): Promise<void>;
  watch?(cb: () => void): () => void;
}

export interface ChunkCache {
  has(h: Hash): Promise<boolean>;
  get(h: Hash): Promise<Uint8Array | null>;
  put(h: Hash, data: Uint8Array): Promise<void>;
  delete(h: Hash): Promise<void>;
}

export class NotFoundError extends Error {
  override name = "NotFoundError";
}

export class ChangedError extends Error {
  override name = "ChangedError";
}

export class NotEmptyError extends Error {
  override name = "NotEmptyError";
}
