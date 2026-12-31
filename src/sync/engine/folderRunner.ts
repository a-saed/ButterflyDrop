import { applyPending, type ApplyResult } from "./applier";
import type { Exchange } from "./exchange";
import type { FolderDb } from "./folderDb";
import { Lane } from "./lane";
import { isActiveMember } from "./membership";
import { countMissingFiles, EMPTIED_MIN_FILES, scanFolder } from "./scanner";
import type { ChunkCache, LocalStore } from "./store";
import { FAILURE_MEMORY_MS, type ChunkFailure } from "./transfer";
import type { ChunkRef, DeviceId, FolderRecord, Hash, PendingRow } from "./types";

const MAX_RESCANS = 3;
const RATE_WINDOW_MS = 2000;
/** An apply looks at every pending row, so it waits for news about this share of them, or for the timer. */
const APPLY_SHARE = 1 / 4;
const APPLY_MS_PER_ROW = 2;
const APPLY_MAX_WAIT_MS = 10_000;

export interface FolderStatus {
  folderId: string;
  name: string;
  /** "offline": no other member is connected. */
  state: "offline" | "syncing" | "up-to-date" | "attention";
  attention?: "emptied" | "errors" | "store";
  filesRemaining: number;
  bytesRemaining: number;
  bytesPerSec: number;
  errors: { path: string; message: string }[];
  conflicts: string[];
  peers: { deviceId: DeviceId; state: "disconnected" | "exchanging-index" | "transferring" | "up-to-date" }[];
}

export interface RunnerHost {
  me: DeviceId;
  now: () => number;
  settle: (ms: number) => Promise<void>;
  db: FolderDb;
  cache: ChunkCache;
  openStore: (folderId: string) => Promise<LocalStore>;
  /** The status may have changed. */
  changed(): void;
  /** The store is open, so the folder can be announced to peers. */
  opened(): void;
  /** A chunk could not be saved: ask no peer for more for a while. */
  storageFailed(): void;
  storagePaused(): boolean;
}

/** A file that waits for chunks, as one peer offers it. */
interface WaitingFile {
  key: string;
  path: string;
  peerId: DeviceId;
  chunksLeft: number;
}

const keyOf = ({ peerId, entry }: PendingRow) => `${peerId}:${entry.path}`;

class StoppedError extends Error {
  override name = "StoppedError";
}

/** Keeps one folder in step: its scans and applies, one at a time, and what it needs from its peers. */
export class FolderRunner {
  record: FolderRecord;
  store: LocalStore | null = null;
  /** The last scan, or an apply, failed as a whole: the folder can't be read or its index can't be written. */
  storeFailed = false;

  private readonly host: RunnerHost;
  private readonly db: FolderDb;
  private readonly exchanges = new Map<DeviceId, Exchange>();
  private readonly lane = new Lane();
  private jobs = 0;
  private stopped = false;
  /** Since this runner started; before that, the index says nothing about the store. */
  private scanned = false;
  private queuedScan: Promise<void> | undefined;

  private applying = false;
  private applyQueued = false;
  private applyTimer: ReturnType<typeof setTimeout> | undefined;
  /** Rows received and files completed since the last apply began. */
  private news = 0;
  /** An apply was asked for while one was running. */
  private applyAgain = false;
  /** Chunks saved since the running apply began: it may still report them as missing. */
  private savedMeanwhile = new Set<Hash>();

  /** As the last apply left them. */
  private rows = new Map<string, PendingRow>();
  private waitingFiles: WaitingFile[] = [];
  private readonly waiting = new Map<Hash, { size: number; files: WaitingFile[] }>();
  private readonly failures = new Map<Hash, Map<DeviceId, { at: number; reason: ChunkFailure }>>();
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private markQueued = false;
  private storageFull = false;
  private readonly conflicts = new Set<string>();
  private received: { at: number; bytes: number }[] = [];

  constructor(record: FolderRecord, host: RunnerHost) {
    this.record = record;
    this.host = host;
    const { db } = host;
    this.db = {
      ...db,
      commit: async (id, rows, o) => {
        const headSeq = await db.commit(id, rows, o);
        this.committed(headSeq, o?.lastStamp ?? 0);
        return headSeq;
      },
      // The applier starts each row with getRow, and records there with setPendingError that it threw.
      getRow: async (id, path) => {
        this.checkRunning();
        return db.getRow(id, path);
      },
      setPendingError: async (row, error) => {
        this.checkRunning();
        return db.setPendingError(row, error);
      },
    };
  }

  get folderId(): string {
    return this.record.folderId;
  }

  /** Whether folder frames may go to and from `peerId`. Not before the store is open: we could serve nothing. */
  sharesWith(peerId: DeviceId): boolean {
    const { record } = this;
    return (
      !this.stopped &&
      this.store !== null &&
      record.status === "active" &&
      isActiveMember(record, this.host.me) &&
      isActiveMember(record, peerId)
    );
  }

  /** Whether a chunk still has to be fetched for this folder. */
  awaits(hash: Hash): boolean {
    return this.waiting.has(hash);
  }

  /** Takes over a record written outside this runner. */
  async setRecord(record: FolderRecord): Promise<void> {
    const { headSeq, lastStamp } = this.record;
    this.record = {
      ...record,
      // A commit may have finished after `record` was read.
      headSeq: Math.max(headSeq, record.headSeq),
      lastStamp: Math.max(lastStamp, record.lastStamp),
      emptied: this.record.emptied,
    };
    await this.forgetFormerMembers();
    this.changed();
  }

  /** What a former member offered can no longer be fetched and must not hold the folder back. */
  async forgetFormerMembers(): Promise<void> {
    for (const { deviceId } of this.record.members) {
      if (deviceId === this.host.me || isActiveMember(this.record, deviceId)) continue;
      const { epoch } = await this.db.getCursor(this.folderId, deviceId);
      if (!epoch) continue;
      await this.db.resetCursor(this.folderId, deviceId, "");
      this.poke(0, true);
    }
  }

  /** Resolves once a scan that began after the call is done. A failure shows in the status. */
  scan(): Promise<void> {
    this.queuedScan ??= this.job(async () => {
      this.queuedScan = undefined;
      await this.scanNow();
      this.scanDone();
    });
    return this.queuedScan;
  }

  /** The user says the missing files are really deleted. */
  confirmEmptied(): Promise<void> {
    return this.job(async () => {
      if (!this.record.emptied) return;
      await this.scanNow(true);
      this.scanDone();
    });
  }

  attach(x: Exchange): void {
    this.exchanges.set(x.peerId, x);
    this.changed();
    // Asks for the peer's index and applies, which also retries what failed before.
    void this.scan();
  }

  detach(x: Exchange): void {
    if (this.exchanges.get(x.peerId) !== x) return;
    this.exchanges.delete(x.peerId);
    for (const byPeer of this.failures.values()) byPeer.delete(x.peerId);
    if (this.exchanges.size === 0) {
      clearTimeout(this.retryTimer);
      this.received = [];
      this.storageFull = false;
    }
    // Also in place of an apply that was waiting for more to arrive.
    this.poke(0, true);
    this.changed();
  }

  /** Something may now be applicable: `news` rows or files, or, with `now`, anything. */
  poke(news: number, now = false): void {
    if (this.stopped) return;
    this.news += news;
    if (this.applying) {
      this.applyAgain ||= now;
      return;
    }
    if (this.applyQueued) return;
    if (now || this.exchanges.size === 0 || this.news >= this.rows.size * APPLY_SHARE) {
      this.queueApply();
    } else {
      const wait = Math.min(APPLY_MAX_WAIT_MS, this.rows.size * APPLY_MS_PER_ROW);
      this.applyTimer ??= setTimeout(() => this.queueApply(), wait);
    }
  }

  /** A chunk is in the cache. `received`: it has just come from a peer. */
  chunkSaved(hash: Hash, received: boolean): void {
    if (this.applying) this.savedMeanwhile.add(hash);
    this.failures.delete(hash);
    const chunk = this.waiting.get(hash);
    if (!chunk) return;
    this.waiting.delete(hash);
    this.storageFull = false;
    if (received) this.received.push({ at: this.host.now(), bytes: chunk.size });
    let completed = 0;
    for (const file of chunk.files) if (--file.chunksLeft === 0) completed++;
    if (completed) this.poke(completed, this.waiting.size === 0);
    this.changed();
  }

  chunkFailed(hash: Hash, peerId: DeviceId, reason: ChunkFailure): void {
    if (!this.exchanges.has(peerId)) return;
    if (reason === "storage") {
      this.storageFull = true;
      this.host.storageFailed();
      this.changed();
      return;
    }
    const byPeer = this.failures.get(hash) ?? new Map();
    this.failures.set(hash, byPeer.set(peerId, { at: this.host.now(), reason }));
    this.scheduleRetry();
    if (this.markQueued) return;
    this.markQueued = true;
    void this.job(() => {
      this.markQueued = false;
      return this.markUnavailable();
    });
  }

  changed(): void {
    this.host.changed();
  }

  /** What is going on now, for `SyncEngine.pendingWork`. */
  work(): string[] {
    const out: string[] = [];
    if (this.jobs) out.push(`${this.jobs} scans or applies of ${this.folderId}`);
    if (this.applyTimer !== undefined) out.push(`an apply of ${this.folderId} is due`);
    return out;
  }

  /** Resolves when nothing touches the store or the index any more. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.applyTimer);
    clearTimeout(this.retryTimer);
    this.applyTimer = undefined;
    this.waiting.clear();
    await this.lane.run(async () => {});
  }

  status(): FolderStatus {
    const { record } = this;
    const errors = new Map<string, string>();
    for (const { entry, error } of this.rows.values()) if (error !== undefined) errors.set(entry.path, error);

    const peers: FolderStatus["peers"] = record.members
      .filter(({ deviceId }) => deviceId !== this.host.me && isActiveMember(record, deviceId))
      .map(({ deviceId }) => ({ deviceId, state: this.peerState(deviceId) }));
    const connected = peers.filter((p) => p.state !== "disconnected");
    const attention = record.emptied
      ? "emptied"
      : this.storeFailed || this.storageFull
        ? "store"
        : errors.size
          ? "errors"
          : undefined;

    let bytesRemaining = 0;
    for (const { size } of this.waiting.values()) bytesRemaining += size;
    const status: FolderStatus = {
      folderId: this.folderId,
      name: record.name,
      state: attention
        ? "attention"
        : !connected.length
          ? "offline"
          : connected.every((p) => p.state === "up-to-date")
            ? "up-to-date"
            : "syncing",
      filesRemaining: new Set(this.waitingFiles.map((f) => f.path)).size,
      bytesRemaining,
      bytesPerSec: this.bytesPerSec(),
      errors: [...errors].map(([path, message]) => ({ path, message })),
      conflicts: [...this.conflicts],
      peers,
    };
    if (attention) status.attention = attention;
    return status;
  }

  private peerState(peerId: DeviceId): FolderStatus["peers"][number]["state"] {
    const x = this.exchanges.get(peerId);
    if (!x) return "disconnected";
    if (!x.indexComplete) return "exchanging-index";
    return x.settled && x.acked >= this.record.headSeq ? "up-to-date" : "transferring";
  }

  private bytesPerSec(): number {
    const since = this.host.now() - RATE_WINDOW_MS;
    this.received = this.waiting.size ? this.received.filter(({ at }) => at > since) : [];
    return this.received.reduce((sum, { bytes }) => sum + bytes, 0) / (RATE_WINDOW_MS / 1000);
  }

  private checkRunning(): void {
    if (this.stopped) throw new StoppedError();
  }

  /** Runs `fn` alone; never rejects. */
  private async job(fn: () => Promise<void>): Promise<void> {
    this.jobs++;
    try {
      await this.lane.run(async () => {
        if (!this.stopped) await fn();
      });
    } catch (error) {
      if (!this.stopped) {
        console.error(`[sync] folder ${this.folderId} is stopped until the next scan`, error);
        this.storeFailed = true;
      }
    } finally {
      this.jobs--;
      this.changed();
    }
  }

  private committed(headSeq: number, lastStamp: number): void {
    this.record = {
      ...this.record,
      headSeq: Math.max(this.record.headSeq, headSeq),
      lastStamp: Math.max(this.record.lastStamp, lastStamp),
    };
    for (const x of this.exchanges.values()) x.wake();
    this.changed();
  }

  // ── scanning ───────────────────────────────────────────────────────────

  private async scanNow(allowEmpty = false): Promise<void> {
    try {
      if (!this.store) {
        const opened = await this.host.openStore(this.folderId);
        this.checkRunning();
        this.store = opened;
        this.host.opened();
      }
      const { store, db, folderId } = this;
      const { me, now, settle } = this.host;
      if (this.record.emptied && !allowEmpty) {
        if ((await countMissingFiles(folderId, { db, store })) >= EMPTIED_MIN_FILES) {
          this.scanned = true;
          this.storeFailed = false;
          return;
        }
        await this.setEmptied(false);
      }
      const result = await scanFolder(folderId, { db, store: this.untilStopped(store), me, now, settle, allowEmpty });
      if (result.emptied !== !!this.record.emptied) await this.setEmptied(result.emptied);
      this.scanned = true;
      this.storeFailed = false;
    } catch (error) {
      if (this.stopped) return;
      console.error(`[sync] scanning folder ${this.folderId} failed`, error);
      this.storeFailed = true;
    }
  }

  /** Hashing a large folder takes minutes; this ends a scan soon after `stop`. */
  private untilStopped(store: LocalStore): LocalStore {
    return new Proxy(store, {
      get: (target, key) => {
        const value = Reflect.get(target, key) as unknown;
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          this.checkRunning();
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
  }

  private async setEmptied(emptied: boolean): Promise<void> {
    await this.db.updateFolder(this.folderId, (f) => {
      if (!f) throw new Error(`unknown folder: ${this.folderId}`);
      return { ...f, emptied };
    });
    this.record = { ...this.record, emptied };
  }

  private scanDone(): void {
    if (this.stopped || this.storeFailed) return;
    for (const x of this.exchanges.values()) x.start();
    this.poke(0, true);
  }

  // ── applying ───────────────────────────────────────────────────────────

  private queueApply(): void {
    clearTimeout(this.applyTimer);
    this.applyTimer = undefined;
    this.applyQueued = true;
    void this.job(() => {
      this.applyQueued = false;
      return this.applyNow();
    });
  }

  private async applyNow(): Promise<void> {
    this.applying = true;
    this.applyAgain = false;
    this.news = 0;
    this.savedMeanwhile.clear();
    try {
      const missing = await this.applyRounds();
      if (missing) await this.review(missing);
    } finally {
      this.applying = false;
    }
    if (this.news || this.applyAgain) this.poke(0, this.applyAgain);
  }

  private get mayApply(): boolean {
    return !this.stopped && this.scanned && !this.storeFailed && !this.record.emptied;
  }

  /** null if the folder is paused. */
  private async applyRounds(): Promise<ApplyResult["missing"] | null> {
    const { me, now, settle, cache } = this.host;
    for (let rescans = 0; ; rescans++) {
      if (!this.mayApply) return null;
      const before = rescans === MAX_RESCANS ? await this.db.listPending(this.folderId) : [];
      const deps = { db: this.db, store: this.store!, me, now, settle, cache };
      const { conflicts, missing, rescan } = await applyPending(this.folderId, deps);
      for (const path of conflicts) this.conflicts.add(path);
      if (!rescan) return missing;
      if (rescans === MAX_RESCANS) {
        await this.markBusy(before, missing);
        return missing;
      }
      await this.scanNow();
    }
  }

  /** Rows that neither scans nor chunks can help. */
  private async markBusy(before: PendingRow[], missing: ApplyResult["missing"]): Promise<void> {
    const waiting = new Set(missing.map(({ row }) => keyOf(row)));
    const known = new Set(before.map(keyOf));
    for (const row of await this.db.listPending(this.folderId)) {
      const key = keyOf(row);
      if (row.error !== undefined || waiting.has(key) || !known.has(key)) continue;
      await this.db.setPendingError(row, "The file on this device can't be read or is busy");
    }
  }

  /** After an apply: what is left, what peers may be told, and what to ask them for. */
  private async review(missing: ApplyResult["missing"]): Promise<void> {
    // Read before the rows: what arrives in between must not be acknowledged.
    const upTo = new Map([...this.exchanges.values()].map((x) => [x, x.received]));
    const rows = await this.db.listPending(this.folderId);
    this.rows = new Map(rows.map((r) => [keyOf(r), r]));
    this.setWaiting(missing);
    await this.markUnavailable();
    for (const path of this.conflicts) {
      const row = await this.db.getRow(this.folderId, path);
      if (!row || row.entry.deleted) this.conflicts.delete(path);
    }

    const pendingFrom = new Set(rows.map((r) => r.peerId));
    for (const [x, seq] of upTo) {
      if (seq === null || pendingFrom.has(x.peerId)) continue;
      x.settled = x.received === seq;
      x.acknowledge(seq);
    }
    if (!this.host.storagePaused()) this.requestChunks(missing);
    this.scheduleRetry();
  }

  private setWaiting(missing: ApplyResult["missing"]): void {
    this.waiting.clear();
    this.waitingFiles = [];
    for (const { row, chunks } of missing) {
      const { peerId, entry } = row;
      const left = chunks.filter((c) => !this.savedMeanwhile.has(c.hash));
      const file: WaitingFile = { key: keyOf(row), path: entry.path, peerId, chunksLeft: left.length };
      this.waitingFiles.push(file);
      if (!left.length) this.news++;
      for (const { hash, size } of left) {
        const chunk = this.waiting.get(hash);
        if (chunk) chunk.files.push(file);
        else this.waiting.set(hash, { size, files: [file] });
      }
    }
    for (const hash of this.failures.keys()) if (!this.waiting.has(hash)) this.failures.delete(hash);
    if (!this.waiting.size) this.storageFull = false;
  }

  private requestChunks(missing: ApplyResult["missing"]): void {
    const wants = new Map<Exchange, Map<Hash, ChunkRef>>();
    for (const x of this.exchanges.values()) wants.set(x, new Map());
    for (const { row, chunks } of missing) {
      const x = this.exchanges.get(row.peerId);
      if (x) for (const ref of chunks) if (this.waiting.has(ref.hash)) wants.get(x)!.set(ref.hash, ref);
    }

    const now = this.host.now();
    for (const byPeer of this.failures.values()) {
      // Forgotten by the downloader too, so it asks for these again now.
      for (const f of byPeer.values()) if (now - f.at >= FAILURE_MEMORY_MS) f.at = now;
    }
    // Every peer gets all it offers, but starts at another place, so that a fast one is not held up by a slow
    // one and few chunks are fetched twice.
    const offering = [...wants.values()].filter((refs) => refs.size > 0);
    for (const [x, refs] of wants) {
      const list = [...refs.values()];
      const start = refs.size ? Math.floor((offering.indexOf(refs) * list.length) / offering.length) : 0;
      x.downloader.want(this.folderId, [...list.slice(start), ...list.slice(0, start)]);
    }
  }

  /** Puts an error on the files with a chunk that every connected peer offering it has failed to supply. */
  private async markUnavailable(): Promise<void> {
    const marked: PendingRow[] = [];
    for (const [hash, byPeer] of [...this.failures]) {
      const files = (this.waiting.get(hash)?.files ?? []).filter((f) => this.exchanges.has(f.peerId));
      if (!files.every((f) => byPeer.has(f.peerId))) continue;
      for (const { key, peerId } of files) {
        const row = this.rows.get(key);
        if (!row || row.error !== undefined) continue;
        const damaged = byPeer.get(peerId)?.reason === "corrupt";
        row.error = damaged ? "The file arrives damaged" : "The other device can't provide this file right now";
        marked.push(row);
      }
    }
    for (const row of marked) await this.db.setPendingError(row, row.error);
  }

  private scheduleRetry(): void {
    clearTimeout(this.retryTimer);
    if (this.stopped || !this.exchanges.size) return;
    let oldest = Infinity;
    for (const byPeer of this.failures.values()) for (const { at } of byPeer.values()) oldest = Math.min(oldest, at);
    if (oldest === Infinity) return;
    // `now` may be a wall clock that was changed.
    const wait = Math.min(FAILURE_MEMORY_MS, Math.max(1000, oldest + FAILURE_MEMORY_MS - this.host.now()));
    this.retryTimer = setTimeout(() => this.poke(0, true), wait);
  }
}
