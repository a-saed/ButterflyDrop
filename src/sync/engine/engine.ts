import { randomB64url } from "../core/encoding";
import type { FolderDb } from "./folderDb";
import { FolderRunner, notStartedStatus, type FolderStatus } from "./folderRunner";
import { Lane } from "./lane";
import { isActiveMember } from "./membership";
import type { EngineFrame } from "./protocol";
import { PeerSession, type SessionHost } from "./session";
import { deviceName, folderName, Sharing, type Invitee } from "./sharing";
import type { ChunkCache, LocalStore } from "./store";
import type { PeerLink } from "./transfer";
import type { DeviceId, FolderRecord, Hash } from "./types";

export type { FolderStatus } from "./folderRunner";

const SNAPSHOT_MS = 250;
/** After a chunk could not be saved, for example on a full disk. */
const STORAGE_PAUSE_MS = 60_000;

const FRAME_TYPES: Record<EngineFrame["t"], true> = {
  HELLO: true,
  FOLDER_OFFER: true,
  FOLDER_META: true,
  INDEX_REQ: true,
  INDEX: true,
  CHUNK_REQ: true,
  CHUNK_ERR: true,
  CANCEL: true,
  SYNCED: true,
};

export interface FolderOffer {
  folderId: string;
  name: string;
  from: DeviceId;
}

export interface EngineOptions {
  me: DeviceId;
  self: () => { name: string; publicKey: string };
  db: FolderDb;
  cache: ChunkCache;
  /** Resolves only after files that a crash left half-written are repaired; see `LocalStore`. */
  openStore: (folderId: string) => Promise<LocalStore>;
  now?: () => number;
  settle?: (ms: number) => Promise<void>;
}

/** Keeps this device's folders in step with every connected member's. The caller owns `db` and the links. */
export class SyncEngine {
  private readonly o: EngineOptions;
  private readonly now: () => number;
  private readonly settle: (ms: number) => Promise<void>;
  /** The active folders. */
  private readonly runners = new Map<string, FolderRunner>();
  /** Each peer's latest link; an ended session stays, so that its late frames are recognised. */
  private readonly sessions = new Map<DeviceId, PeerSession>();
  private readonly reloads = new Lane();
  private readonly sharing: Sharing;
  /** Active folders without a runner, and why, once a reload has looked at them. */
  private readonly notStarted = new Map<string, { record: FolderRecord; why?: "failed" | "old runner" }>();
  private readonly offered = new Map<string, FolderRecord>();
  /** `start` has read the folders. */
  private started = false;
  /** What replaced and ended sessions and folders are still finishing. */
  private readonly endingSessions = new Set<Promise<void>>();
  private readonly endingRunners = new Map<string, Promise<void>>();
  private state: "new" | "running" | "stopped" = "new";
  private starting: Promise<void> | undefined;
  private stopping: Promise<void> | undefined;

  private storageTimer: ReturnType<typeof setTimeout> | undefined;
  private snapshot: FolderStatus[] = [];
  private snapshotJson = "[]";
  private offers: FolderOffer[] = [];
  private offersChanged = false;
  private snapshotAt = -Infinity;
  private snapshotTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly listeners = new Set<() => void>();

  constructor(o: EngineOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.settle = o.settle ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.sharing = new Sharing({
      me: o.me,
      now: this.now,
      db: o.db,
      isRunning: () => this.isRunning(),
      write: (folderId, fn) => this.writeFolder(folderId, fn),
      reload: () => this.reloadFolders(),
      sessions: this.sessions,
    });
  }

  /** If it fails, nothing is running, and it can be called again. */
  start(): Promise<void> {
    if (this.state === "stopped") return Promise.resolve();
    if (this.state === "new") this.starting = this.startNow();
    return this.starting!;
  }

  private async startNow(): Promise<void> {
    this.state = "running";
    try {
      await this.reloadFolders();
    } catch (error) {
      if (this.isRunning()) this.undoStart();
      throw error;
    }
    if (!this.isRunning()) return;
    this.started = true;
    for (const session of this.sessions.values()) {
      this.greet(session);
      session.releaseHeld();
    }
    this.publish();
  }

  private undoStart(): void {
    for (const runner of [...this.runners.values()]) this.endRunner(runner);
    this.notStarted.clear();
    this.offered.clear();
    this.setOffers();
    // Peers that have heard of a folder already must take note when it is announced again.
    this.announce();
    this.state = "new";
    this.publish();
  }

  /** Resolves when nothing writes to the database or the stores any more. */
  stop(): Promise<void> {
    this.stopping ??= this.stopNow();
    return this.stopping;
  }

  private async stopNow(): Promise<void> {
    this.state = "stopped";
    for (const session of [...this.sessions.values()]) session.close();
    await Promise.all([
      ...this.endingSessions,
      ...this.endingRunners.values(),
      ...[...this.runners.values()].map((r) => r.stop()),
      this.reloads.run(async () => {}),
      this.sharing.drained(),
    ]);
    clearTimeout(this.storageTimer);
    this.storageTimer = undefined;
    this.publish();
  }

  private isRunning(): boolean {
    return this.state === "running";
  }

  /** The link's channel must be open. */
  peerUp(link: PeerLink): void {
    if (this.state === "stopped" || link.channel.readyState !== "open") return;
    const previous = this.sessions.get(link.peerId);
    previous?.close();
    const host: SessionHost = {
      me: this.o.me,
      now: this.now,
      db: this.o.db,
      cache: {
        get: (h) => this.o.cache.get(h),
        put: (h, data) => this.o.cache.put(h, data),
        delete: (h) => this.o.cache.delete(h),
        has: (h) => this.isFetched(h),
      },
      runners: this.runners,
      chunkSaved: (hash, received) => this.chunkSaved(hash, received),
      hasStarted: () => this.started,
      sharingFrame: (peerId, f) => this.sharing.receive(peerId, f),
      sessionClosed: (session) => this.sessionClosed(session),
    };
    const session = new PeerSession(link, host, previous);
    this.sessions.set(link.peerId, session);
    if (this.state !== "running") return;
    session.announce();
    this.greet(session);
    for (const runner of this.runners.values()) if (runner.storeFailed) void runner.scan();
    if (this.notStarted.size) this.reloadLater();
  }

  /**
   * An open channel means that a new link has replaced the one that went down. A session also ends by itself
   * when its channel closes, so ignoring the call loses nothing.
   */
  peerDown(peerId: DeviceId): void {
    const session = this.sessions.get(peerId);
    if (session && session.link.channel.readyState !== "open") session.close();
  }

  /** false if it is not a frame of the engine's. */
  onFrame(peerId: DeviceId, raw: { t: string } & Record<string, unknown>): boolean {
    if (!Object.hasOwn(FRAME_TYPES, raw.t)) return false;
    this.sessions.get(peerId)?.onFrame(raw);
    return true;
  }

  /** false if it does not answer a request of the engine's. */
  onChunk(peerId: DeviceId, streamId: number, data: Uint8Array): boolean {
    return this.sessions.get(peerId)?.onChunk(streamId, data) ?? false;
  }

  async createFolder(name: string): Promise<string> {
    const trimmed = folderName(name);
    const folderId = randomB64url(16);
    const { me } = this.o;
    const at = this.now();
    const self = this.o.self();
    const us = { deviceId: me, name: deviceName(self.name), publicKey: self.publicKey };
    await this.writeFolder(folderId, () => ({
      folderId,
      name: trimmed,
      nameUpdatedAt: at,
      nameUpdatedBy: me,
      createdBy: me,
      createdAt: at,
      members: [{ ...us, addedBy: me, addedAt: at, acceptedAt: at, updatedAt: at, updatedBy: me }],
      epoch: randomB64url(16),
      headSeq: 0,
      lastStamp: 0,
      scannedSeq: 0,
      status: "active",
    }));
    await this.reloadFolders();
    return folderId;
  }

  /** Invites a device. The offer reaches it from any member it is connected to. */
  offerFolder(folderId: string, to: Invitee): Promise<void> {
    return this.sharing.offer(folderId, to);
  }

  /** The folders that others want to share with us. Stays the same array until it changes; see `subscribe`. */
  listOffers(): FolderOffer[] {
    return this.offers;
  }

  /** Files that are in the folder's store already are merged with the others'. */
  acceptFolder(folderId: string): Promise<void> {
    return this.sharing.accept(folderId);
  }

  declineFolder(folderId: string): Promise<void> {
    return this.sharing.decline(folderId);
  }

  renameFolder(folderId: string, name: string): Promise<void> {
    return this.sharing.rename(folderId, name);
  }

  /** The device keeps the files it has, but gets nothing more. Also withdraws an offer. */
  removeMember(folderId: string, deviceId: DeviceId): Promise<void> {
    return this.sharing.remove(folderId, deviceId);
  }

  /** The files stay here. */
  leaveFolder(folderId: string): Promise<void> {
    return this.sharing.leave(folderId);
  }

  /**
   * Looks for changes in the folder, and tries again to write what could not be written. If the scan fails, the
   * folder's status says so.
   */
  async scan(folderId: string): Promise<void> {
    if (this.notStarted.has(folderId)) {
      await this.reloadFolders();
      if (this.notStarted.has(folderId)) return;
    }
    await this.runner(folderId).scan(true);
  }

  /** The files missing from a folder in attention "emptied" were deleted on purpose. */
  async confirmEmptied(folderId: string): Promise<void> {
    await this.runner(folderId).confirmEmptied();
  }

  /**
   * Call after folder records were written to the database. Once it resolves, nothing goes to former members any
   * more and the peers have been told what is shared. A folder that was left and joined again starts later, when
   * its old runner has finished.
   */
  reloadFolders(): Promise<void> {
    return this.reloads.run(async () => {
      if (this.state !== "running") return;
      try {
        const records = new Map((await this.o.db.listFolders()).map((r) => [r.folderId, r]));
        if (this.state !== "running") return;
        // First, without waiting for anything: who may no longer get what.
        for (const [folderId, runner] of [...this.runners]) if (!records.has(folderId)) this.endRunner(runner);
        this.notStarted.clear();
        this.offered.clear();
        for (const record of records.values()) this.enact(record);
        for (const [folderId, listed] of records) {
          if (this.endingRunners.has(folderId)) continue;
          let record: FolderRecord | null = listed;
          if (listed.stale || (listed.status !== "active" && listed.headSeq > 0)) {
            try {
              await this.o.db.deleteFolderData(folderId);
            } catch (error) {
              // The other folders go on; the next reload tries this one again.
              console.error(`[sync] deleting the old index of folder ${folderId} failed`, error);
              continue;
            }
            record = await this.o.db.getFolder(folderId);
            if (this.state !== "running") return;
          }
          if (!record || !this.isActive(record)) continue;
          await (this.runners.get(folderId) ?? this.addRunner(record)).forgetFormerMembers();
          if (this.state !== "running") return;
        }
      } finally {
        for (const [folderId, waiting] of this.notStarted) {
          waiting.why = this.endingRunners.has(folderId) ? "old runner" : "failed";
        }
        this.setOffers();
        this.announce();
        this.changed();
      }
    });
  }

  /**
   * Writes a folder's record and puts it into effect in one step, so that who was removed gets nothing more even if
   * the folders can't be read afterwards. No reload can come in between with an older record.
   */
  private writeFolder(folderId: string, fn: (f: FolderRecord | null) => FolderRecord): Promise<FolderRecord> {
    return this.reloads.run(async () => {
      const record = await this.o.db.updateFolder(folderId, fn);
      if (this.state === "running") this.enact(record);
      return record;
    });
  }

  /** What can be done about a record at once. Starting its runner is left to `reloadFolders`. */
  private enact(record: FolderRecord): void {
    const { folderId } = record;
    const runner = this.runners.get(folderId);
    const goesOn = this.isActive(record) && runner?.record.epoch === record.epoch;
    if (goesOn) runner.setRecord(record);
    else if (runner) this.endRunner(runner);

    if (this.isActive(record) && !goesOn) this.notStarted.set(folderId, { record });
    else this.notStarted.delete(folderId);
    if (record.status === "offered") this.offered.set(folderId, record);
    else this.offered.delete(folderId);
  }

  private isActive(record: FolderRecord): boolean {
    return record.status === "active" && isActiveMember(record, this.o.me);
  }

  private setOffers(): void {
    const offers = [...this.offered.values()]
      .map(({ folderId, name, offeredBy }) => ({ folderId, name, from: offeredBy ?? "" }))
      .sort((a, b) => (a.folderId < b.folderId ? -1 : 1));
    if (JSON.stringify(offers) === JSON.stringify(this.offers)) return;
    this.offers = offers;
    this.offersChanged = true;
  }

  private greet(session: PeerSession): void {
    this.sharing.greet(session).catch((error: unknown) => {
      if (this.state === "running") console.error("[sync] telling a peer about the folders failed", error);
    });
  }

  /** Stays the same object until something in it changes. */
  getSnapshot(): FolderStatus[] {
    return this.snapshot;
  }

  /** Calls `fn` after a change of the snapshot or of the offers. */
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  /** What is still going on, for tests and diagnostics. Empty when only another event or a retry timer can add work. */
  pendingWork(): string[] {
    const out = [...this.runners.values()].flatMap((r) => r.work());
    for (const [peerId, session] of this.sessions) out.push(...session.work().map((w) => `${peerId}: ${w}`));
    for (const folderId of this.endingRunners.keys()) out.push(`ending ${folderId}`);
    if (this.sharing.busy) out.push("a change of who shares what");
    if (this.snapshotTimer !== undefined) out.push("a snapshot is due");
    return out;
  }

  private runner(folderId: string): FolderRunner {
    const runner = this.runners.get(folderId);
    if (!runner) throw new Error(`unknown folder: ${folderId}`);
    return runner;
  }

  /** Two runners must never work on one folder, so another one is added only when this one has finished. */
  private endRunner(runner: FolderRunner): void {
    const { folderId } = runner;
    this.runners.delete(folderId);
    const ended = runner.stop().then(() => {
      this.endingRunners.delete(folderId);
      this.reloadLater();
    });
    this.endingRunners.set(folderId, ended);
  }

  private reloadLater(): void {
    this.reloadFolders().catch((error: unknown) => console.error("[sync] reading the folders failed", error));
  }

  private addRunner(record: FolderRecord): FolderRunner {
    const { me, db, cache, openStore } = this.o;
    const runner = new FolderRunner(record, {
      me,
      now: this.now,
      settle: this.settle,
      db,
      cache,
      openStore,
      changed: () => this.changed(),
      opened: () => this.announce(),
      storageFailed: () => this.pauseRequests(),
      problemWith: (peerId) => this.sessions.get(peerId)?.problem,
      storagePaused: () => this.storageTimer !== undefined,
    });
    this.runners.set(record.folderId, runner);
    this.notStarted.delete(record.folderId);
    void runner.scan();
    return runner;
  }

  private announce(): void {
    if (this.state === "running") for (const session of this.sessions.values()) session.announce();
  }

  /** Also true for chunks nobody waits for any more: a peer's wish list may be older than the last apply. */
  private async isFetched(hash: Hash): Promise<boolean> {
    if (![...this.runners.values()].some((r) => r.awaits(hash))) return true;
    if (!(await this.o.cache.has(hash))) return false;
    // Saved by a session that had ended by then, so nobody has been told.
    this.chunkSaved(hash, false);
    return true;
  }

  private chunkSaved(hash: Hash, received: boolean): void {
    for (const runner of this.runners.values()) runner.chunkSaved(hash, received);
  }

  private pauseRequests(): void {
    this.storageTimer ??= setTimeout(() => this.resumeRequests(), STORAGE_PAUSE_MS);
  }

  private resumeRequests(): void {
    if (this.storageTimer === undefined) return;
    clearTimeout(this.storageTimer);
    this.storageTimer = undefined;
    for (const runner of this.runners.values()) runner.poke(0, true);
  }

  private sessionClosed(session: PeerSession): void {
    const drained = session.drained().finally(() => this.endingSessions.delete(drained));
    this.endingSessions.add(drained);
    if (![...this.sessions.values()].some((s) => !s.closed)) this.resumeRequests();
    this.changed();
  }

  // ── snapshots ──────────────────────────────────────────────────────────

  private changed(): void {
    if (this.state === "stopped") return;
    const wait = Math.min(SNAPSHOT_MS, Math.max(0, this.snapshotAt + SNAPSHOT_MS - this.now()));
    this.snapshotTimer ??= setTimeout(() => this.publish(), wait);
  }

  private publish(): void {
    clearTimeout(this.snapshotTimer);
    this.snapshotTimer = undefined;
    this.snapshotAt = this.now();
    const next = [...this.runners.values()].map((r) => r.status());
    for (const { record, why } of this.notStarted.values()) {
      if (why) next.push(notStartedStatus(record, this.o.me, why === "failed"));
    }
    // The rate falls without any event.
    if (next.some((f) => f.bytesPerSec > 0)) this.changed();
    const json = JSON.stringify(next);
    if (json === this.snapshotJson && !this.offersChanged) return;
    if (json !== this.snapshotJson) this.snapshot = next;
    this.snapshotJson = json;
    this.offersChanged = false;
    for (const fn of [...this.listeners]) {
      try {
        fn();
      } catch (error) {
        console.error("[sync] a status listener failed", error);
      }
    }
  }
}
