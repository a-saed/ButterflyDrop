import type { Channel } from "../core/channel";
import type { FolderDb } from "./folderDb";
import { encodePieces, KIND_CHUNK } from "./frames";
import { verifyChunk } from "./hasher";
import type { EngineFrame } from "./protocol";
import type { ChunkCache, LocalStore } from "./store";
import type { ChunkRef, DeviceId, Hash } from "./types";

const MAX_REQUESTS = 8;
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const STUCK_MS = 60_000;
/** How long a failed chunk is not requested again, however often it is wanted. */
export const FAILURE_MEMORY_MS = 60_000;
/** Whether a chunk that failed at `at` may be requested again. A wall clock may have been set back since. */
export const isFailureOver = (at: number, now: number) => now < at || now - at >= FAILURE_MEMORY_MS;
const MAX_QUEUED = 64;
const HIGH_WATER = 1024 * 1024;
const LOW_WATER = 256 * 1024;

export interface PeerLink {
  peerId: DeviceId;
  channel: Channel;
  send(f: EngineFrame): void;
}

/** The peer can't supply the chunk, sent it damaged twice, or it could not be saved here. */
export type ChunkFailure = "unavailable" | "corrupt" | "storage";

type ChunkReq = Extract<EngineFrame, { t: "CHUNK_REQ" }>;

/**
 * Runs `send`; false if the link is gone. If it throws on an open channel, the peer misses something it
 * counts on, so the channel is closed: only a new link puts that right.
 */
export function trySend({ channel }: PeerLink, send: () => void): boolean {
  if (channel.readyState !== "open") return false;
  try {
    send();
    return true;
  } catch (error) {
    if (channel.readyState === "open") {
      console.error("[sync] sending to a peer failed", error);
      channel.close();
    }
    return false;
  }
}

/** Runs a callback of the owner's. If it throws, that is logged and the transfers go on. */
function notify(callback: () => void): void {
  try {
    callback();
  } catch (error) {
    console.error("[sync] a transfer callback failed", error);
  }
}

interface Request {
  folderId: string;
  ref: ChunkRef;
  /** The data is here and being checked and saved. It keeps its slot, so a slow disk slows the peer down. */
  answered: boolean;
}

interface DownloaderOptions {
  link: PeerLink;
  cache: ChunkCache;
  now: () => number;
  /** A chunk was saved in the cache. */
  onChunk: (ref: ChunkRef) => void;
  /** `want` skips the chunk for this folder for FAILURE_MEMORY_MS. */
  onFailed: (folderId: string, hash: Hash, reason: ChunkFailure) => void;
  onStuck: () => void;
}

/** Fetches wanted chunks from one peer. Use one per channel: request ids start at 1. */
export class Downloader {
  private readonly o: DownloaderOptions;
  private readonly wishes = new Map<string, Map<Hash, ChunkRef>>();
  /** When each chunk failed. */
  private readonly failed = new Map<string, Map<Hash, number>>();
  /** Wanted chunks that arrived damaged once. */
  private readonly suspect = new Set<Hash>();
  private readonly active = new Map<number, Request>();
  /** Cancelled requests whose data may still arrive. */
  private readonly cancelled = new Set<number>();
  private nextId = 1;
  private filling = false;
  /** Saving failed, probably for lack of space, and `onFailed` said so: request nothing until `want` is called. */
  private storageFailed = false;
  private closed = false;
  private progressAt = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(o: DownloaderOptions) {
    this.o = o;
  }

  /** Requests that hold a slot, and the sum of their chunks' sizes. */
  get stats(): { outstanding: number; bytes: number } {
    let bytes = 0;
    for (const { ref } of this.active.values()) bytes += ref.size;
    return { outstanding: this.active.size, bytes };
  }

  want(folderId: string, chunks: ChunkRef[]): void {
    if (this.closed) return;
    // Wanting nothing is no reason to go on with the other folders' chunks.
    if (chunks.length) this.storageFailed = false;
    this.dropFailures(folderId, new Set(chunks.map((c) => c.hash)));
    const failed = this.failed.get(folderId);
    const wishes = new Map<Hash, ChunkRef>();
    for (const ref of chunks) if (!failed?.has(ref.hash)) wishes.set(ref.hash, ref);
    if (wishes.size) this.wishes.set(folderId, wishes);
    else this.wishes.delete(folderId);

    for (const hash of this.suspect) if (!this.isWanted(hash)) this.suspect.delete(hash);
    for (const [requestId, { ref, answered }] of [...this.active]) {
      if (answered || this.isWanted(ref.hash)) continue;
      this.active.delete(requestId);
      this.cancelled.add(requestId);
      trySend(this.o.link, () => this.o.link.send({ t: "CANCEL", requestId }));
    }
    this.watch();
    void this.fill();
  }

  onData(requestId: number, data: Uint8Array): boolean {
    if (requestId < 1 || requestId >= this.nextId) return false;
    if (this.closed) return true;
    const request = this.active.get(requestId);
    const awaited = request !== undefined && !request.answered;
    if (awaited || this.cancelled.has(requestId)) this.progressAt = this.o.now();
    // Chunks come in the order of their requests, so older cancelled ones won't come any more.
    for (const id of this.cancelled) if (id <= requestId) this.cancelled.delete(id);
    if (awaited) {
      request.answered = true;
      void this.save(requestId, request, data);
    }
    this.watch();
    return true;
  }

  onError(requestId: number): void {
    this.cancelled.delete(requestId);
    const request = this.active.get(requestId);
    if (!request || request.answered) return;
    // A peer that refuses is not stuck.
    this.progressAt = this.o.now();
    this.fail(requestId, request, "unavailable");
  }

  close(): void {
    this.closed = true;
    this.wishes.clear();
    this.active.clear();
    this.cancelled.clear();
    this.watch();
  }

  /**
   * Those that are over, and those of chunks that `folderId` no longer wants: if it wants one again, for instance
   * after it was left and joined again, it knows nothing of the failure and would never ask a second time.
   */
  private dropFailures(folderId: string, wanted: ReadonlySet<Hash>): void {
    const now = this.o.now();
    for (const [id, failed] of this.failed) {
      for (const [hash, at] of failed) {
        if (isFailureOver(at, now) || (id === folderId && !wanted.has(hash))) failed.delete(hash);
      }
      if (!failed.size) this.failed.delete(id);
    }
  }

  private isWanted(hash: Hash): boolean {
    return [...this.wishes.values()].some((wishes) => wishes.has(hash));
  }

  private async save(requestId: number, request: Request, data: Uint8Array): Promise<void> {
    const { ref } = request;
    const intact = await verifyChunk(data, ref);
    if (this.closed) return;
    if (!this.isWanted(ref.hash)) return this.release(requestId);
    if (!intact) {
      if (this.suspect.has(ref.hash)) return this.fail(requestId, request, "corrupt");
      // Still on the wish list, so it is requested once more.
      this.suspect.add(ref.hash);
      return this.release(requestId);
    }

    try {
      await this.o.cache.put(ref.hash, data);
    } catch {
      if (!this.closed) this.fail(requestId, request, "storage");
      return;
    }
    if (this.closed) return;
    this.forget(ref.hash);
    this.release(requestId);
    notify(() => this.o.onChunk(ref));
  }

  private fail(requestId: number, { folderId, ref }: Request, reason: ChunkFailure): void {
    this.suspect.delete(ref.hash);
    // The peer's answer says nothing about a folder it wasn't asked for, unless both still want the same thing.
    const told = reason === "storage" || this.wishes.get(folderId)?.has(ref.hash)
      ? [...this.wishes].filter(([, wishes]) => wishes.get(ref.hash)?.size === ref.size).map(([id]) => id)
      : [];
    for (const id of told) {
      this.wishes.get(id)?.delete(ref.hash);
      const failed = this.failed.get(id) ?? new Map<Hash, number>();
      this.failed.set(id, failed.set(ref.hash, this.o.now()));
    }
    // Only if someone hears of it: nobody else would call want to go on.
    if (reason === "storage" && told.length) this.storageFailed = true;
    // Before onFailed, which may call want: that would cancel the request.
    this.release(requestId);
    for (const id of told) if (!this.closed) notify(() => this.o.onFailed(id, ref.hash, reason));
  }

  private forget(hash: Hash): void {
    this.suspect.delete(hash);
    for (const wishes of this.wishes.values()) wishes.delete(hash);
  }

  private release(requestId: number): void {
    this.active.delete(requestId);
    this.watch();
    void this.fill();
  }

  /** The next chunk to request, or null if there is none or no room for it. */
  private next(): { folderId: string; ref: ChunkRef } | null {
    const { outstanding, bytes } = this.stats;
    if (this.storageFailed || outstanding >= MAX_REQUESTS) return null;
    const busy = new Set([...this.active.values()].map((r) => r.ref.hash));
    for (const [folderId, wishes] of this.wishes) {
      for (const ref of wishes.values()) {
        if (!busy.has(ref.hash)) return bytes + ref.size <= MAX_REQUEST_BYTES ? { folderId, ref } : null;
      }
    }
    return null;
  }

  private async fill(): Promise<void> {
    if (this.filling) return;
    this.filling = true;
    for (let wish = this.next(); wish; wish = this.next()) {
      const { folderId, ref } = wish;
      const cached = await this.o.cache.has(ref.hash).catch(() => false);
      if (cached) {
        this.forget(ref.hash);
        continue;
      }
      // The list was replaced, or saving another chunk failed, meanwhile.
      if (this.storageFailed || this.wishes.get(folderId)?.get(ref.hash) !== ref) continue;
      if (!this.request(folderId, ref)) break;
    }
    this.filling = false;
  }

  private request(folderId: string, ref: ChunkRef): boolean {
    const requestId = this.nextId++;
    this.active.set(requestId, { folderId, ref, answered: false });
    const { hash, size } = ref;
    const sent = trySend(this.o.link, () => this.o.link.send({ t: "CHUNK_REQ", requestId, folderId, hash, size }));
    if (!sent) this.active.delete(requestId);
    this.watch();
    return sent;
  }

  /** Keeps the timer running exactly while the peer owes us an answer. */
  private watch(): void {
    if (![...this.active.values()].some((r) => !r.answered)) {
      clearTimeout(this.timer);
      this.timer = undefined;
    } else if (this.timer === undefined) {
      this.progressAt = this.o.now();
      this.startTimer(STUCK_MS);
    }
  }

  private startTimer(ms: number): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const left = STUCK_MS - (this.o.now() - this.progressAt);
      // `now` may be a wall clock that was set back.
      if (left > 0) this.startTimer(Math.min(left, STUCK_MS));
      else this.o.onStuck();
    }, ms);
  }
}

interface UploaderOptions {
  link: PeerLink;
  db: FolderDb;
  storeFor: (folderId: string) => LocalStore | null;
  mayRead: (folderId: string) => boolean;
  /** The files no longer hold a chunk that the index says they do. */
  onStale: (folderId: string) => void;
}

/** Answers one peer's chunk requests, in order and one at a time. */
export class Uploader {
  private readonly o: UploaderOptions;
  /** Unanswered requests, the one being served first. Cancelling removes a request, close removes all. */
  private readonly queue = new Set<ChunkReq>();
  private serving = false;
  private closed = false;
  private wake: (() => void) | undefined;

  constructor(o: UploaderOptions) {
    this.o = o;
  }

  request(f: ChunkReq): void {
    if (this.closed) return;
    if (this.queue.size >= MAX_QUEUED) {
      this.refuse(f, "READ_ERROR");
      return;
    }
    this.queue.add(f);
    void this.serveAll();
  }

  /** A chunk already being sent is finished: part of one would block a place in the peer's reassembler. */
  cancel(requestId: number): void {
    for (const f of this.queue) if (f.requestId === requestId) this.queue.delete(f);
  }

  close(): void {
    this.closed = true;
    this.queue.clear();
    this.wake?.();
  }

  private async serveAll(): Promise<void> {
    if (this.serving) return;
    this.serving = true;
    try {
      // A Set's iterator also visits requests added during the loop.
      for (const f of this.queue) {
        try {
          await this.serve(f);
        } catch (error) {
          if (!this.closed) console.error("[sync] answering a chunk request failed", error);
          if (this.queue.has(f)) this.refuse(f, "READ_ERROR");
        } finally {
          this.queue.delete(f);
        }
      }
    } finally {
      this.serving = false;
    }
  }

  private async serve(f: ChunkReq): Promise<void> {
    const { data, stale } = await this.find(f);
    if (data) await this.room();
    if (this.queue.has(f)) {
      if (data && this.o.mayRead(f.folderId)) await this.sendChunk(f.requestId, data);
      else this.refuse(f, "NOT_AVAILABLE");
    }
    if (stale && !this.closed) notify(() => this.o.onStale(f.folderId));
  }

  private async find(f: ChunkReq): Promise<{ data: Uint8Array | null; stale: boolean }> {
    const store = this.o.mayRead(f.folderId) ? this.o.storeFor(f.folderId) : null;
    if (!store) return { data: null, stale: false };
    let stale = false;
    for (const { path, offset, size } of await this.o.db.findChunk(f.folderId, f.hash)) {
      if (!this.queue.has(f)) break;
      if (size !== f.size) continue;
      const data = await store.readRange(path, offset, size).catch(() => null);
      if (data && (await verifyChunk(data, f))) return { data, stale: false };
      stale = true;
    }
    return { data: null, stale };
  }

  private refuse({ requestId }: ChunkReq, code: "NOT_AVAILABLE" | "READ_ERROR"): void {
    const { link } = this.o;
    if (!trySend(link, () => link.send({ t: "CHUNK_ERR", requestId, code }))) this.close();
  }

  private async sendChunk(requestId: number, data: Uint8Array): Promise<void> {
    const { link } = this.o;
    for (const piece of encodePieces(KIND_CHUNK, requestId, data)) {
      await this.room();
      if (this.closed) return;
      if (!trySend(link, () => link.channel.send(piece))) {
        this.close();
        return;
      }
    }
  }

  /** Waits until the channel can take more. Also returns when it, or this uploader, is closed. */
  private async room(): Promise<void> {
    const { channel } = this.o.link;
    while (!this.closed && channel.readyState === "open" && channel.bufferedAmount >= HIGH_WATER) {
      channel.bufferedAmountLowThreshold = LOW_WATER;
      await new Promise<void>((resolve) => {
        const done = () => {
          channel.removeEventListener("bufferedamountlow", done);
          channel.removeEventListener("close", done);
          this.wake = undefined;
          resolve();
        };
        channel.addEventListener("bufferedamountlow", done);
        channel.addEventListener("close", done);
        this.wake = done;
      });
    }
  }
}
