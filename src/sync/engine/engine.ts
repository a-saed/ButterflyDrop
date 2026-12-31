import { randomB64url } from "../core/encoding";
import type { FolderDb } from "./folderDb";
import { FolderRunner, type FolderStatus } from "./folderRunner";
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
  FOLDER_ACCEPT: true,
  FOLDER_DECLINE: true,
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
  /** What replaced and ended sessions and folders are still finishing. */
  private readonly endingSessions = new Set<Promise<void>>();
  private readonly endingRunners = new Map<string, Promise<void>>();
  private state: "new" | "running" | "stopped" = "new";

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
      isRunning: () => this.state === "running",
      reload: () => this.reloadFolders(),
      sessions: this.sessions,
    });
  }

  async start(): Promise<void> {
    if (this.state !== "new") return;
    this.state = "running";
    await this.reloadFolders();
    for (const session of this.sessions.values()) this.greet(session);
    this.publish();
  }

  /** Resolves when nothing writes to the database or the stores any more. */
  async stop(): Promise<void> {
    if (this.state === "stopped") return;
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
      sharingFrame: (peerId, f) => this.sharing.receive(peerId, f),
      sessionClosed: (session) => this.sessionClosed(session),
    };
    const session = new PeerSession(link, host, previous);
    this.sessions.set(link.peerId, session);
    if (this.state !== "running") return;
    session.announce();
    this.greet(session);
    for (const runner of this.runners.values()) if (runner.storeFailed) void runner.scan();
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
    await this.o.db.updateFolder(folderId, () => ({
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

  /** Looks for changes in the folder. If that fails, the folder's status says so. */
  async scan(folderId: string): Promise<void> {
    await this.runner(folderId).scan();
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
      const records = new Map((await this.o.db.listFolders()).map((r) => [r.folderId, r]));
      if (this.state !== "running") return;
      // First, without waiting for anything: who may no longer get what.
      for (const [folderId, runner] of [...this.runners]) {
        const record = records.get(folderId);
        if (record && this.isActive(record) && record.epoch === runner.record.epoch) runner.setRecord(record);
        else this.endRunner(runner);
      }
      this.setOffers([...records.values()]);
      try {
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
        this.announce();
        this.changed();
      }
    });
  }

  private isActive(record: FolderRecord): boolean {
    return record.status === "active" && isActiveMember(record, this.o.me);
  }

  private setOffers(records: FolderRecord[]): void {
    const offers = records
      .filter((r) => r.status === "offered")
      .map(({ folderId, name, offeredBy }) => ({ folderId, name, from: offeredBy ?? "" }));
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
      this.reloadFolders().catch((error: unknown) => console.error("[sync] reading the folders failed", error));
    });
    this.endingRunners.set(folderId, ended);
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
      storagePaused: () => this.storageTimer !== undefined,
    });
    this.runners.set(record.folderId, runner);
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
