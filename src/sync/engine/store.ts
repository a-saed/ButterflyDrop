import type { Hash, Observed } from "./types";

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
   * Atomic. expected: undefined = don't check, null = must not exist (else ChangedError). Creates parent dirs.
   * Rejects with a plain Error when `path` is a dir or lies under a file.
   */
  write(path: string, chunks: AsyncIterable<Uint8Array>, expected?: Observed | null): Promise<Observed>;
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
