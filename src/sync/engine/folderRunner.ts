import { applyPending } from "./applier";
import { ChunkNeeds, keyOf, type Missing } from "./chunkNeeds";
import type { Exchange } from "./exchange";
import type { FolderDb } from "./folderDb";
import { Lane } from "./lane";
import { isActiveMember } from "./membership";
import { countMissingFiles, EMPTIED_MIN_FILES, scanFolder } from "./scanner";
import type { ChunkCache, LocalStore } from "./store";
import type { ChunkFailure } from "./transfer";
import type { DeviceId, FolderRecord, Hash, PendingRow } from "./types";
import { WriteFailures } from "./writeFailures";

const MAX_RESCANS = 3;
/** An apply looks at every pending row, so it waits for news about this share of them, or for the timer. */
const APPLY_SHARE = 1 / 4;
const APPLY_MIN_WAIT_MS = 1000;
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
  /** Files here that the last scan could not read, or whose names can't be synced. They don't change `state`. */
  skipped: string[];
  conflicts: string[];
  peers: {
    deviceId: DeviceId;
    state: "disconnected" | "exchanging-index" | "transferring" | "up-to-date";
    /** Why nothing is exchanged although there may be a link: what the peer did, as in "Phone sent something…". */
    problem?: string;
  }[];
}

/** Of a folder without a runner: it `failed` to start, or only waits for its last runner to finish. */
export function notStartedStatus({ folderId, name, members }: FolderRecord, me: DeviceId, failed: boolean): FolderStatus {
  return {
    folderId,
    name,
    ...(failed ? { state: "attention", attention: "store" } : { state: "syncing" }),
    filesRemaining: 0,
    bytesRemaining: 0,
    bytesPerSec: 0,
    errors: [],
    skipped: [],
    conflicts: [],
    peers: members
      .filter((m) => m.deviceId !== me && m.acceptedAt !== undefined && m.removedAt === undefined)
      .map(({ deviceId }) => ({ deviceId, state: "disconnected" })),
  };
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
  /** For the status of the peer. */
  problemWith(peerId: DeviceId): string | undefined;
}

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
  /** How often each device became or ceased to be a member here. */
  private readonly membershipChanges = new Map<DeviceId, number>();
  private readonly exchanges = new Map<DeviceId, Exchange>();
  private readonly lane = new Lane();
  private jobs = 0;
  private stopped = false;
  private readonly whenStopped: Promise<never>;
  private setStopped!: (reason: StoppedError) => void;
  /** Since this runner started; before that, the index says nothing about the store. */
  private scanned = false;
  private queuedScan: Promise<void> | undefined;
  /** The queued scan is to be followed by another try at what could not be written. */
  private retryWrites = false;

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
  /** Our position in a peer's journal has advanced since the rows were last listed. */
  private unreviewed = false;
  private readonly needs: ChunkNeeds;
  private readonly writeFailures: WriteFailures;
  private markQueued = false;
  private storageFull = false;
  private readonly conflicts = new Set<string>();
  private skipped: string[] = [];

  constructor(record: FolderRecord, host: RunnerHost) {
    this.record = record;
    this.host = host;
    this.needs = new ChunkNeeds(host.now, () => this.poke(0, true));
    this.writeFailures = new WriteFailures(host.now, () => this.poke(0, true));
    this.whenStopped = new Promise((_, reject) => (this.setStopped = reject));
    this.whenStopped.catch(() => {});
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
    return this.store !== null && this.hasMember(peerId);
  }

  /** Whether we and `peerId` are both active members. */
  hasMember(peerId: DeviceId): boolean {
    const { record } = this;
    return (
      !this.stopped &&
      record.status === "active" &&
      isActiveMember(record, this.host.me) &&
      isActiveMember(record, peerId)
    );
  }

  /** Another number than before means that `hasMember(peerId)` has changed, even if it has changed back. */
  membershipOf(peerId: DeviceId): number {
    return this.membershipChanges.get(peerId) ?? 0;
  }

  /** Whether a chunk still has to be fetched for this folder. */
  awaits(hash: Hash): boolean {
    return this.needs.has(hash);
  }

  /** Takes over a record written outside this runner, and at once ends the exchanges it no longer allows. */
  setRecord(record: FolderRecord): void {
    const { headSeq, lastStamp } = this.record;
    const ids = new Set([...this.record.members, ...record.members].map((m) => m.deviceId));
    const members = [...ids].filter((id) => this.hasMember(id));
    this.record = {
      ...record,
      // A commit may have finished after `record` was read.
      headSeq: Math.max(headSeq, record.headSeq),
      lastStamp: Math.max(lastStamp, record.lastStamp),
      emptied: this.record.emptied,
    };
    for (const id of ids) {
      if (members.includes(id) !== this.hasMember(id)) this.membershipChanges.set(id, this.membershipOf(id) + 1);
    }
    this.endExchanges();
    this.changed();
  }

  private endExchanges(): void {
    for (const x of [...this.exchanges.values()]) if (!this.sharesWith(x.peerId)) x.end();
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

  /**
   * Resolves once a scan that began after the call is done. A failure shows in the status. `retryWrites`: files that
   * could not be written are then tried again, without waiting for the minute to pass.
   */
  scan(retryWrites = false): Promise<void> {
    this.retryWrites ||= retryWrites;
    this.queuedScan ??= this.job(async () => {
      this.queuedScan = undefined;
      // Not at the call: an apply that was still running then could add failures.
      if (this.retryWrites) this.writeFailures.clear();
      this.retryWrites = false;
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
    void this.scan(true);
  }

  detach(x: Exchange): void {
    if (this.exchanges.get(x.peerId) !== x) return;
    this.exchanges.delete(x.peerId);
    this.needs.dropPeer(x.peerId);
    if (this.exchanges.size === 0) this.storageFull = false;
    // Also in place of an apply that was waiting for more to arrive.
    this.poke(0, true);
    this.changed();
  }

  /** A peer's index has brought `rows` pending rows, or just a new position. */
  indexReceived(rows: number): void {
    this.unreviewed = true;
    this.poke(rows);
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
      const wait = Math.min(APPLY_MAX_WAIT_MS, Math.max(APPLY_MIN_WAIT_MS, this.rows.size * APPLY_MS_PER_ROW));
      this.applyTimer ??= setTimeout(() => this.queueApply(), wait);
    }
  }

  /** A chunk is in the cache. `received`: it has just come from a peer. */
  chunkSaved(hash: Hash, received: boolean): void {
    if (this.applying) this.savedMeanwhile.add(hash);
    const completed = this.needs.saved(hash, received);
    if (completed === null) return;
    this.storageFull = false;
    if (completed) this.poke(completed, this.needs.none);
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
    this.needs.failed(hash, peerId, reason);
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

  /** Resolves when nothing writes to the store or the index any more. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.setStopped(new StoppedError());
    this.endExchanges();
    clearTimeout(this.applyTimer);
    this.applyTimer = undefined;
    this.needs.clear();
    await this.lane.run(async () => {});
    this.writeFailures.clear();
  }

  status(): FolderStatus {
    const { record } = this;
    const errors = new Map<string, string>();
    for (const { entry, error } of this.rows.values()) if (error !== undefined) errors.set(entry.path, error);

    const peers: FolderStatus["peers"] = record.members
      .filter(({ deviceId }) => deviceId !== this.host.me && isActiveMember(record, deviceId))
      .map(({ deviceId }) => {
        const problem = this.host.problemWith(deviceId);
        return { deviceId, state: this.peerState(deviceId), ...(problem !== undefined && { problem }) };
      });
    const connected = peers.filter((p) => p.state !== "disconnected");
    const attention = record.emptied
      ? "emptied"
      : this.storeFailed || this.storageFull
        ? "store"
        : errors.size
          ? "errors"
          : undefined;

    // A row of an absent peer counts too: we know of a file that we don't have.
    const settled = !this.rows.size && !this.unreviewed && connected.every((p) => p.state === "up-to-date");
    const status: FolderStatus = {
      folderId: this.folderId,
      name: record.name,
      state: attention
        ? "attention"
        : !connected.length
          ? "offline"
          : settled
            ? "up-to-date"
            : "syncing",
      filesRemaining: this.needs.filesRemaining,
      bytesRemaining: this.needs.bytesRemaining,
      bytesPerSec: this.exchanges.size ? this.needs.bytesPerSec : 0,
      errors: [...errors].map(([path, message]) => ({ path, message })),
      skipped: [...this.skipped],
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
        const opened = await Promise.race([this.host.openStore(this.folderId), this.whenStopped]);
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
      if (!result.emptied) this.skipped = result.skipped;
      if (result.emptied !== !!this.record.emptied) await this.setEmptied(result.emptied);
      this.scanned = true;
      this.storeFailed = false;
    } catch (error) {
      if (this.stopped) return;
      console.error(`[sync] scanning folder ${this.folderId} failed`, error);
      this.storeFailed = true;
    }
  }

  /**
   * Hashing a large folder, or writing a large file, takes minutes; this ends it soon after `stop`. Without `keys`,
   * no method works any more then.
   */
  private untilStopped<T extends object>(target: T, keys?: (keyof T)[]): T {
    return new Proxy(target, {
      get: (target, key) => {
        const value = Reflect.get(target, key) as unknown;
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (!keys || keys.includes(key as keyof T)) this.checkRunning();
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
    // Also for a position that advanced during the review: the peer waits for our acknowledgement.
    if (this.news || this.applyAgain || (this.unreviewed && this.mayApply)) this.poke(0, this.applyAgain);
  }

  private get mayApply(): boolean {
    return !this.stopped && this.scanned && !this.storeFailed && !this.record.emptied;
  }

  /** null if the folder is paused. */
  private async applyRounds(): Promise<Missing | null> {
    const { me, now, settle } = this.host;
    // Only what supplies the content chunk by chunk, so that a write that got all of it is still journaled. Cut off
    // before that, the file would look like the user's at the next start.
    const cache = this.untilStopped(this.host.cache, ["get"]);
    for (let rescans = 0; ; rescans++) {
      if (!this.mayApply) return null;
      const before = rescans === MAX_RESCANS ? await this.db.listPending(this.folderId) : [];
      const store = this.untilStopped(this.store!, ["readRange"]);
      const { db, writeFailures } = this;
      const deps = { db, store, me, now, settle, cache, writeFailures };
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
  private async markBusy(before: PendingRow[], missing: Missing): Promise<void> {
    const waiting = new Set(missing.map(({ row }) => keyOf(row)));
    const known = new Set(before.map(keyOf));
    for (const row of await this.db.listPending(this.folderId)) {
      const key = keyOf(row);
      if (row.error !== undefined || waiting.has(key) || !known.has(key)) continue;
      await this.db.setPendingError(row, "The file on this device can't be read or is busy");
    }
  }

  /** After an apply: what is left, what peers may be told, and what to ask them for. */
  private async review(missing: Missing): Promise<void> {
    // Read before the rows: what arrives in between must not be acknowledged.
    const upTo = new Map([...this.exchanges.values()].map((x) => [x, x.received]));
    this.unreviewed = false;
    const rows = await this.db.listPending(this.folderId);
    this.rows = new Map(rows.map((r) => [keyOf(r), r]));
    this.news += this.needs.replace(missing, this.savedMeanwhile);
    if (this.needs.none) this.storageFull = false;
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
    this.needs.renewRetries();
    if (this.host.storagePaused()) return;
    for (const [peerId, refs] of this.needs.wants(missing, this.exchanges.keys())) {
      this.exchanges.get(peerId)!.downloader.want(this.folderId, refs);
    }
  }

  /** Puts an error on the files that no connected peer can supply. */
  private async markUnavailable(): Promise<void> {
    const marked: PendingRow[] = [];
    for (const { key, message } of this.needs.unavailable(this.exchanges)) {
      const row = this.rows.get(key);
      if (!row || row.error !== undefined) continue;
      row.error = message;
      marked.push(row);
    }
    for (const row of marked) await this.db.setPendingError(row, row.error);
  }
}
