import type { ApplyResult } from "./applier";
import { FAILURE_MEMORY_MS, isFailureOver, type ChunkFailure } from "./transfer";
import type { ChunkRef, DeviceId, Hash, PendingRow } from "./types";

const RATE_WINDOW_MS = 2000;

export type Missing = ApplyResult["missing"];

/** A file that waits for chunks, as one peer offers it. */
interface WaitingFile {
  key: string;
  path: string;
  peerId: DeviceId;
  chunksLeft: number;
}

export const keyOf = ({ peerId, entry }: PendingRow) => `${peerId}:${entry.path}`;

/** Which chunks one folder still waits for, who failed to supply them, and how fast they come. */
export class ChunkNeeds {
  private readonly now: () => number;
  private readonly onRetry: () => void;
  private files: WaitingFile[] = [];
  private readonly waiting = new Map<Hash, { size: number; files: WaitingFile[] }>();
  private readonly failures = new Map<Hash, Map<DeviceId, { at: number; reason: ChunkFailure }>>();
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private received: { at: number; bytes: number }[] = [];

  /** `onRetry` is called when a peer may be asked again for what it failed to supply. */
  constructor(now: () => number, onRetry: () => void) {
    this.now = now;
    this.onRetry = onRetry;
  }

  get none(): boolean {
    return this.waiting.size === 0;
  }

  get filesRemaining(): number {
    return new Set(this.files.map((f) => f.path)).size;
  }

  get bytesRemaining(): number {
    let bytes = 0;
    for (const { size } of this.waiting.values()) bytes += size;
    return bytes;
  }

  get bytesPerSec(): number {
    const since = this.now() - RATE_WINDOW_MS;
    this.received = this.none ? [] : this.received.filter(({ at }) => at > since);
    return this.received.reduce((sum, { bytes }) => sum + bytes, 0) / (RATE_WINDOW_MS / 1000);
  }

  has(hash: Hash): boolean {
    return this.waiting.has(hash);
  }

  /** Takes over what an apply reports, except the chunks in `saved`. Returns how many files lack nothing any more. */
  replace(missing: Missing, saved: ReadonlySet<Hash>): number {
    this.waiting.clear();
    this.files = [];
    let complete = 0;
    for (const { row, chunks } of missing) {
      const left = chunks.filter((c) => !saved.has(c.hash));
      const file = { key: keyOf(row), path: row.entry.path, peerId: row.peerId, chunksLeft: left.length };
      this.files.push(file);
      if (!left.length) complete++;
      for (const { hash, size } of left) {
        const chunk = this.waiting.get(hash);
        if (chunk) chunk.files.push(file);
        else this.waiting.set(hash, { size, files: [file] });
      }
    }
    for (const hash of this.failures.keys()) if (!this.waiting.has(hash)) this.failures.delete(hash);
    return complete;
  }

  /** Returns how many files it completes, or null if nobody waited for it. */
  saved(hash: Hash, received: boolean): number | null {
    this.failures.delete(hash);
    const chunk = this.waiting.get(hash);
    if (!chunk) return null;
    this.waiting.delete(hash);
    if (received) this.received.push({ at: this.now(), bytes: chunk.size });
    let complete = 0;
    for (const file of chunk.files) if (--file.chunksLeft === 0) complete++;
    return complete;
  }

  failed(hash: Hash, peerId: DeviceId, reason: ChunkFailure): void {
    const byPeer = this.failures.get(hash) ?? new Map();
    this.failures.set(hash, byPeer.set(peerId, { at: this.now(), reason }));
    this.scheduleRetry();
  }

  /** The files with a chunk that every peer in `connected` offering it has failed to supply. */
  unavailable(connected: { has(peerId: DeviceId): boolean }): { key: string; message: string }[] {
    const out: { key: string; message: string }[] = [];
    for (const [hash, byPeer] of this.failures) {
      const files = (this.waiting.get(hash)?.files ?? []).filter((f) => connected.has(f.peerId));
      if (!files.every((f) => byPeer.has(f.peerId))) continue;
      for (const { key, peerId } of files) {
        const damaged = byPeer.get(peerId)?.reason === "corrupt";
        out.push({
          key,
          message: damaged ? "The file arrives damaged" : "The other device can't provide this file right now",
        });
      }
    }
    return out;
  }

  /**
   * What to ask each peer for. Every peer gets all it offers, but starts at another place, so that a fast one is
   * not held up by a slow one and few chunks are fetched twice.
   */
  wants(missing: Missing, peers: Iterable<DeviceId>): Map<DeviceId, ChunkRef[]> {
    const refs = new Map([...peers].map((p) => [p, new Map<Hash, ChunkRef>()]));
    for (const { row, chunks } of missing) {
      const wanted = refs.get(row.peerId);
      if (wanted) for (const ref of chunks) if (this.has(ref.hash)) wanted.set(ref.hash, ref);
    }
    const offering = [...refs.values()].filter((wanted) => wanted.size > 0);
    return new Map(
      [...refs].map(([peerId, wanted]) => {
        const list = [...wanted.values()];
        const start = list.length ? Math.floor((offering.indexOf(wanted) * list.length) / offering.length) : 0;
        return [peerId, [...list.slice(start), ...list.slice(0, start)]];
      }),
    );
  }

  /** Call when the peers are asked again, or can't be for now: gives the failures that are due another turn. */
  renewRetries(): void {
    const now = this.now();
    // The downloader has forgotten these too by now.
    for (const byPeer of this.failures.values()) {
      for (const f of byPeer.values()) if (isFailureOver(f.at, now)) f.at = now;
    }
    this.scheduleRetry();
  }

  dropPeer(peerId: DeviceId): void {
    for (const [hash, byPeer] of this.failures) {
      byPeer.delete(peerId);
      if (!byPeer.size) this.failures.delete(hash);
    }
    this.scheduleRetry();
  }

  /** Nothing is wanted any more. */
  clear(): void {
    this.waiting.clear();
    this.files = [];
    this.failures.clear();
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    clearTimeout(this.retryTimer);
    let oldest = Infinity;
    for (const byPeer of this.failures.values()) for (const { at } of byPeer.values()) oldest = Math.min(oldest, at);
    if (oldest === Infinity) return;
    // `now` may be a wall clock that was changed.
    const wait = Math.min(FAILURE_MEMORY_MS, Math.max(1000, oldest + FAILURE_MEMORY_MS - this.now()));
    this.retryTimer = setTimeout(this.onRetry, wait);
  }
}
