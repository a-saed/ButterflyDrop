import { fromB64url, toB64url } from "../core/encoding";
import { deviceIdFromSpki } from "../core/identity";
import { Exchange } from "./exchange";
import type { FolderDb } from "./folderDb";
import type { FolderRunner } from "./folderRunner";
import { Lane } from "./lane";
import { findMember } from "./membership";
import { parseFrame, type EngineFrame, type SharedFolder } from "./protocol";
import type { ChunkCache } from "./store";
import { Downloader, trySend, Uploader, type PeerLink } from "./transfer";
import type { DeviceId, Entry, FolderRecord } from "./types";

/** How far ahead of our clock our own version counter may be in a peer's entry. */
const MAX_AHEAD_MS = 24 * 60 * 60 * 1000;

/** Sharing frames kept until the engine has started. */
const MAX_HELD = 1000;

type Claim = { epoch: string; headSeq: number };
export type SharingFrame = Extract<EngineFrame, { t: "FOLDER_OFFER" | "FOLDER_META" }>;
type IndexReq = Extract<EngineFrame, { t: "INDEX_REQ" }>;
type Synced = Extract<EngineFrame, { t: "SYNCED" }>;
/** Void once the runner or the peer's membership is another. */
type Early = { runner: FolderRunner; membership: number; request?: IndexReq; ack?: Synced };

export interface SessionHost {
  me: DeviceId;
  now: () => number;
  db: FolderDb;
  /** As the downloaders see it. */
  cache: ChunkCache;
  runners: ReadonlyMap<string, FolderRunner>;
  chunkSaved(hash: string, received: boolean): void;
  hasStarted(): boolean;
  /** The peer says something about who shares what. The keys in it belong to their members. */
  sharingFrame(peerId: DeviceId, f: SharingFrame): Promise<void>;
  /** The session has ended, by itself or through `close`. Called once. */
  sessionClosed(session: PeerSession): void;
}

const isSharing = (f: EngineFrame): f is SharingFrame => f.t === "FOLDER_OFFER" || f.t === "FOLDER_META";

/** Whether `deviceId` is made from `publicKey`, written in the one way that every device writes it. */
export async function isKeyOf(deviceId: DeviceId, publicKey: string): Promise<boolean> {
  try {
    return toB64url(fromB64url(publicKey)) === publicKey && (await deviceIdFromSpki(publicKey)) === deviceId;
  } catch {
    return false;
  }
}

/** Everything that goes on over one channel to a peer. Once closed it stays closed: a new link is a new session. */
export class PeerSession {
  readonly link: PeerLink;
  closed = false;
  /** Why this session, or the last one that did not work, ended. Gone once the peer's index has arrived on this link. */
  problem: string | undefined;
  private readonly host: SessionHost;
  private readonly downloader: Downloader;
  private readonly uploader: Uploader;
  private readonly queue = new Lane();
  private queued = 0;
  private readonly exchanges = new Map<string, Exchange>();
  /** The folders in the peer's last HELLO. Kept because we may join one of them later. */
  private claims = new Map<string, Claim>();
  /** The last of each kind that came for a folder before its exchange was there. */
  private readonly early = new Map<string, Early>();
  /** Sharing frames that came before the engine had started; the peer says them only once per link. */
  private held: SharingFrame[] = [];
  private readonly onChannelClose = () => this.close();

  /** `previous`: the peer's last session. Its last frame may still be moving the cursors this one starts from. */
  constructor(link: PeerLink, host: SessionHost, previous?: PeerSession) {
    this.link = link;
    this.host = host;
    this.problem = previous?.problem;
    const { peerId, channel } = link;
    this.downloader = new Downloader({
      link,
      cache: host.cache,
      now: host.now,
      onChunk: (ref) => host.chunkSaved(ref.hash, true),
      onFailed: (folderId, hash, reason) => host.runners.get(folderId)?.chunkFailed(hash, peerId, reason),
      onStuck: () => {
        console.error(`[sync] no data from ${peerId} for a minute; closing the link`);
        channel.close();
        this.close();
      },
    });
    this.uploader = new Uploader({
      link,
      db: host.db,
      storeFor: (folderId) => host.runners.get(folderId)?.store ?? null,
      mayRead: (folderId) => host.runners.get(folderId)?.sharesWith(peerId) ?? false,
      onStale: (folderId) => void host.runners.get(folderId)?.scan(),
    });
    channel.addEventListener("close", this.onChannelClose);
    if (previous) {
      // Not through `enqueue`, which skips the wait if this session ends first: the next one relies on it too.
      this.queued++;
      void this.queue.run(() => previous.drained()).finally(() => this.queued--);
    }
  }

  /** What is going on now, for `SyncEngine.pendingWork`. */
  work(): string[] {
    if (this.closed) return [];
    const { outstanding } = this.downloader.stats;
    const out: string[] = [];
    if (this.queued) out.push(`${this.queued} frames queued`);
    if (outstanding) out.push(`${outstanding} chunks requested`);
    for (const [folderId, x] of this.exchanges) if (x.busy) out.push(`sending the index of ${folderId}`);
    return out;
  }

  /** Tells the peer which folders we share with it, and starts or ends exchanges to match. */
  announce(): void {
    if (this.closed) return;
    const folders = [...this.host.runners.values()]
      .filter((r) => r.sharesWith(this.link.peerId))
      .map(({ folderId, record }) => ({ folderId, epoch: record.epoch, headSeq: record.headSeq }));
    this.send({ t: "HELLO", protocol: 2, folders });
    this.enqueue(() => this.updateExchanges());
  }

  send(f: EngineFrame): void {
    if (!this.closed) trySend(this.link, () => this.link.send(f));
  }

  onFrame(raw: { t: string } & Record<string, unknown>): void {
    if (this.closed) return;
    const f = parseFrame(raw);
    if (!f) return this.fail(`malformed ${raw.t} frame`);
    if (isSharing(f) && !this.host.hasStarted()) {
      if (this.held.length < MAX_HELD) this.held.push(f);
      else console.error(`[sync] too many frames from ${this.link.peerId} before the start; dropping ${f.t}`);
      return;
    }
    // Not queued: a chunk must not wait until an index batch is saved.
    if (f.t === "CHUNK_REQ") this.uploader.request(f);
    else if (f.t === "CANCEL") this.uploader.cancel(f.requestId);
    else if (f.t === "CHUNK_ERR") this.downloader.onError(f.requestId);
    else this.enqueue(() => this.handle(f));
  }

  /** Call once the engine has started. */
  releaseHeld(): void {
    for (const f of this.held.splice(0)) this.enqueue(() => this.handle(f));
  }

  onChunk(streamId: number, data: Uint8Array): boolean {
    return this.downloader.onData(streamId, data);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.held = [];
    this.link.channel.removeEventListener("close", this.onChannelClose);
    this.downloader.close();
    this.uploader.close();
    for (const folderId of [...this.exchanges.keys()]) this.endExchange(folderId);
    this.host.sessionClosed(this);
  }

  /** Resolves when the frame being handled now is done with the database. */
  async drained(): Promise<void> {
    await this.queue.run(async () => {});
  }

  /** The peer broke the protocol. The link stays, as it also carries other things. */
  private fail(reason: string): void {
    if (this.closed) return;
    console.error(`[sync] ending the session with ${this.link.peerId}: ${reason}`);
    this.problem = "sent something this version doesn't understand";
    this.close();
  }

  /** Something failed here and a frame is lost; only a new link puts that right. */
  private abort(error: unknown): void {
    if (this.closed) return;
    console.error(`[sync] ending the link to ${this.link.peerId}`, error);
    this.link.channel.close();
    this.close();
  }

  private enqueue(fn: () => Promise<void>): void {
    this.queued++;
    this.queue
      .run(async () => {
        if (!this.closed) await fn();
      })
      .catch((error: unknown) => this.abort(error))
      .finally(() => {
        this.queued--;
      });
  }

  private async handle(f: EngineFrame): Promise<void> {
    if (f.t === "HELLO") {
      this.claims = new Map(f.folders.map(({ folderId, epoch, headSeq }) => [folderId, { epoch, headSeq }]));
      return this.updateExchanges();
    }
    if (isSharing(f)) {
      if (!(await this.hasRightKeys(f.folder))) return this.fail(`a key in its ${f.t} is not the member's`);
      if (!this.closed) await this.host.sharingFrame(this.link.peerId, f);
      return;
    }
    if (f.t !== "INDEX_REQ" && f.t !== "INDEX" && f.t !== "SYNCED") return;
    const x = this.exchanges.get(f.folderId);
    if (!x) {
      if (f.t !== "INDEX") this.keepEarly(f);
      return;
    }
    if (!x.runner.sharesWith(this.link.peerId)) return;
    const { record } = x.runner;

    if (f.t === "INDEX") {
      if (f.entries.some((e) => this.isForged(e, record))) {
        return this.fail("it sent a version of ours that we never made");
      }
      return x.receive(f);
    }
    // About a journal, or a part of it, that we don't have.
    if (f.epoch !== record.epoch) return;
    const seq = f.t === "INDEX_REQ" ? f.sinceSeq : f.withSeq;
    if (seq > record.headSeq) {
      // The index is sent from the database, so the peer may know of a commit before the runner does.
      const stored = await this.host.db.getFolder(f.folderId);
      if (x.closed || stored?.epoch !== f.epoch || seq > stored.headSeq) return;
    }
    if (f.t === "INDEX_REQ") {
      x.serveAfter(seq);
    } else {
      x.acked = Math.max(x.acked, seq);
      x.runner.changed();
      await this.host.db.setAck(f.folderId, this.link.peerId, f.epoch, f.withSeq);
    }
  }

  private async hasRightKeys(folder: SharedFolder): Promise<boolean> {
    const held = await this.host.db.getFolder(folder.folderId);
    for (const { deviceId, publicKey } of folder.members) {
      if (held && findMember(held, deviceId)?.publicKey === publicKey) continue;
      if (!(await isKeyOf(deviceId, publicKey))) return false;
    }
    return true;
  }

  /**
   * Only we issue the component of our own epoch. Taking a huge one over would leave us no higher number for
   * our next edits. The record may be a little behind, hence the clock.
   */
  private isForged({ vv }: Entry, { epoch, lastStamp }: FolderRecord): boolean {
    return Object.hasOwn(vv, epoch) && vv[epoch] > Math.max(lastStamp, this.host.now() + MAX_AHEAD_MS);
  }

  private async updateExchanges(): Promise<void> {
    const { peerId } = this.link;
    const { runners } = this.host;
    for (const [folderId, x] of [...this.exchanges]) {
      const claim = this.claims.get(folderId);
      const current = claim?.epoch === x.epoch && runners.get(folderId) === x.runner && x.runner.sharesWith(peerId);
      if (current) x.head = Math.max(x.head, claim.headSeq);
      else this.endExchange(folderId);
    }

    for (const [folderId, claim] of this.claims) {
      if (this.exchanges.has(folderId)) continue;
      await this.openExchange(folderId, claim);
      if (this.closed) return;
    }
  }

  private async openExchange(folderId: string, { epoch, headSeq }: Claim): Promise<void> {
    const { peerId } = this.link;
    const { runners, db } = this.host;
    const runner = runners.get(folderId);
    // If that changes, the engine announces the folder, which brings us back here.
    const isShared = () => !this.closed && runners.get(folderId) === runner && runner?.sharesWith(peerId);
    if (!runner || !isShared()) return;

    let since: number;
    let membership: number;
    do {
      membership = runner.membershipOf(peerId);
      const cursor = await db.getCursor(folderId, peerId);
      // Past its end: the peer has lost a part of its journal that we had seen.
      const known = cursor.epoch === epoch && cursor.receivedUpTo <= headSeq;
      if (!known) await db.resetCursor(folderId, peerId, epoch);
      if (!isShared()) return;
      since = known ? cursor.receivedUpTo : 0;
      // Removed and added again meanwhile: that has reset the cursor.
    } while (membership !== runner.membershipOf(peerId));

    const x = new Exchange({
      link: this.link,
      db,
      runner,
      downloader: this.downloader,
      epoch,
      head: headSeq,
      since,
      onComplete: () => (this.problem = undefined),
      onBroken: (error) => this.abort(error),
      onEnd: () => this.endExchange(folderId),
    });
    this.exchanges.set(folderId, x);
    runner.attach(x);

    const early = this.early.get(folderId);
    this.early.delete(folderId);
    if (early?.runner !== runner || early.membership !== membership) return;
    for (const f of [early.request, early.ack]) if (f) await this.handle(f);
  }

  /** The peer says these only once per link, so they must not be lost if our side is not ready yet. */
  private keepEarly(f: IndexReq | Synced): void {
    const { peerId } = this.link;
    const runner = this.host.runners.get(f.folderId);
    if (!runner?.hasMember(peerId)) return;
    const membership = runner.membershipOf(peerId);
    const held = this.early.get(f.folderId);
    const early: Early = held?.runner === runner && held.membership === membership ? held : { runner, membership };
    if (f.t === "INDEX_REQ") early.request = f;
    else early.ack = f;
    this.early.set(f.folderId, early);
  }

  private endExchange(folderId: string): void {
    const x = this.exchanges.get(folderId);
    if (!x) return;
    // The peer's journal goes on from here if the folder is shared again on this link.
    const claim = this.claims.get(folderId);
    if (claim?.epoch === x.epoch) claim.headSeq = Math.max(claim.headSeq, x.head);
    this.exchanges.delete(folderId);
    x.closed = true;
    x.downloader.want(folderId, []);
    x.runner.detach(x);
  }
}
