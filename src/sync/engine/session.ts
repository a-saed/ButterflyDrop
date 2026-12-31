import { Exchange } from "./exchange";
import type { FolderDb } from "./folderDb";
import type { FolderRunner } from "./folderRunner";
import { Lane } from "./lane";
import { parseFrame, type EngineFrame } from "./protocol";
import type { ChunkCache } from "./store";
import { Downloader, trySend, Uploader, type PeerLink } from "./transfer";
import type { DeviceId, Entry } from "./types";

/** How far ahead of our clock our own version counter may be in a peer's entry. */
const MAX_AHEAD_MS = 24 * 60 * 60 * 1000;

type Claim = { epoch: string; headSeq: number };

export interface SessionHost {
  me: DeviceId;
  now: () => number;
  db: FolderDb;
  /** As the downloaders see it. */
  cache: ChunkCache;
  runners: ReadonlyMap<string, FolderRunner>;
  chunkSaved(hash: string, received: boolean): void;
  /** The session has ended, by itself or through `close`. Called once. */
  sessionClosed(session: PeerSession): void;
}

/** Everything that goes on over one channel to a peer. Once closed it stays closed: a new link is a new session. */
export class PeerSession {
  readonly link: PeerLink;
  closed = false;
  private readonly host: SessionHost;
  private readonly downloader: Downloader;
  private readonly uploader: Uploader;
  private readonly queue = new Lane();
  private queued = 0;
  private readonly exchanges = new Map<string, Exchange>();
  /** The folders in the peer's last HELLO. Kept because we may join one of them later. */
  private claims = new Map<string, Claim>();
  private readonly onChannelClose = () => this.close();

  constructor(link: PeerLink, host: SessionHost) {
    this.link = link;
    this.host = host;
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
    trySend(this.link, () => this.link.send({ t: "HELLO", protocol: 2, folders }));
    this.enqueue(() => this.updateExchanges());
  }

  onFrame(raw: { t: string } & Record<string, unknown>): void {
    if (this.closed) return;
    const f = parseFrame(raw);
    if (!f) return this.fail(`malformed ${raw.t} frame`);
    // Not queued: a chunk must not wait until an index batch is saved.
    if (f.t === "CHUNK_REQ") this.uploader.request(f);
    else if (f.t === "CANCEL") this.uploader.cancel(f.requestId);
    else if (f.t === "CHUNK_ERR") this.downloader.onError(f.requestId);
    else this.enqueue(() => this.handle(f));
  }

  onChunk(streamId: number, data: Uint8Array): boolean {
    return this.downloader.onData(streamId, data);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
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
    if (f.t !== "INDEX_REQ" && f.t !== "INDEX" && f.t !== "SYNCED") return;
    const x = this.exchanges.get(f.folderId);
    if (!x || !x.runner.sharesWith(this.link.peerId)) return;
    const { record } = x.runner;

    if (f.t === "INDEX") {
      if (f.entries.some((e) => this.isForged(e, record.lastStamp))) {
        return this.fail("it sent a version of ours that we never made");
      }
      return x.receive(f);
    }
    // About a journal, or a part of it, that we don't have.
    if (f.epoch !== record.epoch) return;
    if (f.t === "INDEX_REQ") {
      if (f.sinceSeq <= record.headSeq) x.serveAfter(f.sinceSeq);
    } else if (f.withSeq <= record.headSeq) {
      x.acked = Math.max(x.acked, f.withSeq);
      x.runner.changed();
      await this.host.db.setAck(f.folderId, this.link.peerId, f.epoch, f.withSeq);
    }
  }

  /**
   * Only we issue our own version component. Taking a huge one over would leave us no higher number for
   * our next edits. After a lost database ours may be unknown, but it still came from a clock.
   */
  private isForged({ vv }: Entry, lastStamp: number): boolean {
    const { me, now } = this.host;
    return Object.hasOwn(vv, me) && vv[me] > Math.max(lastStamp, now() + MAX_AHEAD_MS);
  }

  private async updateExchanges(): Promise<void> {
    const { peerId } = this.link;
    const { runners, db } = this.host;
    for (const [folderId, x] of [...this.exchanges]) {
      const claim = this.claims.get(folderId);
      const current = claim?.epoch === x.epoch && runners.get(folderId) === x.runner && x.runner.sharesWith(peerId);
      if (current) x.head = Math.max(x.head, claim.headSeq);
      else this.endExchange(folderId);
    }

    for (const [folderId, { epoch, headSeq }] of this.claims) {
      if (this.exchanges.has(folderId) || !runners.get(folderId)?.sharesWith(peerId)) continue;
      const change = runners.get(folderId)!.membershipChanges;
      const cursor = await db.getCursor(folderId, peerId);
      // Past its end: the peer has lost a part of its journal that we had seen.
      const known = cursor.epoch === epoch && cursor.receivedUpTo <= headSeq;
      if (!known) await db.resetCursor(folderId, peerId, epoch);
      const runner = runners.get(folderId);
      if (this.closed) return;
      // Removed meanwhile, maybe added again: the cursor may be reset. The engine announces every change, which
      // brings us back here.
      if (!runner?.sharesWith(peerId) || runner.membershipChanges !== change) continue;
      const x = new Exchange({
        link: this.link,
        db,
        runner,
        downloader: this.downloader,
        epoch,
        head: headSeq,
        since: known ? cursor.receivedUpTo : 0,
        onBroken: (error) => this.abort(error),
        onEnd: () => this.endExchange(folderId),
      });
      this.exchanges.set(folderId, x);
      runner.attach(x);
    }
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
