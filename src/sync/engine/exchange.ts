import type { FolderDb } from "./folderDb";
import type { FolderRunner } from "./folderRunner";
import { batchEntries, type EngineFrame } from "./protocol";
import { trySend, type Downloader, type PeerLink } from "./transfer";
import type { DeviceId, LocalRow } from "./types";

const JOURNAL_PAGE = 500;
const HIGH_WATER = 1024 * 1024;
const LOW_WATER = 256 * 1024;

type IndexFrame = Extract<EngineFrame, { t: "INDEX" }>;

export interface ExchangeOptions {
  link: PeerLink;
  db: FolderDb;
  runner: FolderRunner;
  downloader: Downloader;
  /** The peer's journal: its epoch and headSeq from HELLO, and what we have of it. */
  epoch: string;
  head: number;
  since: number;
  /** We have all of the peer's journal that we know of. Called again after more has come. */
  onComplete: () => void;
  /** The index could not be read, so the peer would miss changes. */
  onBroken: (error: unknown) => void;
  /** Must close and detach this exchange. */
  onEnd: () => void;
}

/** One folder shared with one connected peer: both journals' positions, and the pump that sends ours. */
export class Exchange {
  readonly epoch: string;
  readonly runner: FolderRunner;
  readonly downloader: Downloader;
  /** The peer's headSeq as far as we know. */
  head: number;
  /** Our position in the peer's journal; null until we have asked for it. */
  received: number | null = null;
  /** Nothing the peer has sent is still pending here. */
  settled = false;
  /** The peer has applied our journal up to here, by what it said on this link. */
  acked = -1;
  closed = false;

  private readonly o: ExchangeOptions;
  private refused = false;
  private ackSent: number | null = null;
  private sentUpTo: number | null = null;
  /** Counts INDEX_REQs, so that the pump notices one that came while it was reading. */
  private requests = 0;
  private pumping = false;
  private again = false;

  constructor(o: ExchangeOptions) {
    this.o = o;
    this.epoch = o.epoch;
    this.head = o.head;
    this.runner = o.runner;
    this.downloader = o.downloader;
  }

  get peerId(): DeviceId {
    return this.o.link.peerId;
  }

  get busy(): boolean {
    return this.pumping;
  }

  get indexComplete(): boolean {
    return this.received !== null && this.received >= this.head;
  }

  /** Asks for the peer's journal, the first time only. Call after a scan. */
  start(): void {
    if (this.closed || this.received !== null) return;
    this.received = this.o.since;
    if (this.indexComplete) this.o.onComplete();
    this.request();
  }

  async receive(f: IndexFrame): Promise<void> {
    if (this.received === null) return;
    const { folderId, epoch, fromSeq, toSeq, entries } = f;
    const fits = await this.o.db.receive(folderId, this.peerId, epoch, fromSeq, toSeq, entries);
    if (this.closed) return;
    if (!fits) {
      if (!this.refused) this.request();
      this.refused = true;
      return;
    }
    this.refused = false;
    this.received = toSeq;
    this.head = Math.max(this.head, f.headSeq);
    this.settled = false;
    if (this.indexComplete) this.o.onComplete();
    this.runner.indexReceived(entries.length);
  }

  /** Tells the peer that everything of its journal up to `seq` is applied here. */
  acknowledge(seq: number): void {
    if (this.closed || this.ackSent === seq) return;
    this.ackSent = seq;
    this.send({ t: "SYNCED", folderId: this.runner.folderId, epoch: this.epoch, withSeq: seq });
  }

  /** The peer has our journal up to `seq`: send the rest, and from now on every change. */
  serveAfter(seq: number): void {
    this.sentUpTo = seq;
    this.requests++;
    this.wake();
  }

  /** Our journal has grown. */
  wake(): void {
    if (this.closed || this.sentUpTo === null) return;
    this.again = true;
    if (this.pumping) return;
    this.pumping = true;
    this.pump()
      .catch((error: unknown) => {
        if (!this.closed) this.o.onBroken(error);
      });
  }

  /** The folder is no longer shared with this peer. */
  end(): void {
    this.o.onEnd();
  }

  private request(): void {
    const { folderId } = this.runner;
    this.send({ t: "INDEX_REQ", folderId, epoch: this.epoch, sinceSeq: this.received ?? 0 });
  }

  private send(f: EngineFrame): boolean {
    const { link } = this.o;
    return trySend(link, () => link.send(f));
  }

  private async pump(): Promise<void> {
    try {
      while (this.again && !this.closed) {
        this.again = false;
        const { folderId } = this.runner;
        const request = this.requests;
        // In this order: a row that has left its place by the time the journal is read is then found at its new one.
        const folder = await this.o.db.getFolder(folderId);
        const rows = await this.o.db.journal(folderId, this.sentUpTo!, JOURNAL_PAGE);
        if (!folder || this.closed) return;
        if (rows.length === JOURNAL_PAGE || request !== this.requests) this.again = true;
        if (request !== this.requests) continue;

        const head = Math.max(folder.headSeq, rows.at(-1)?.localSeq ?? 0);
        const batches: LocalRow[][] = batchEntries(rows);
        // Rows at the end of the journal may have been pruned; the peer still has to reach its end.
        if (!batches.length && head > this.sentUpTo!) batches.push([]);
        for (const [i, batch] of batches.entries()) {
          await this.room();
          if (this.closed || !this.runner.sharesWith(this.peerId)) return;
          if (request !== this.requests) break;
          const atEnd = i === batches.length - 1 && rows.length < JOURNAL_PAGE;
          const toSeq = atEnd ? head : batch.at(-1)!.localSeq;
          const sent = this.send({
            t: "INDEX",
            folderId,
            epoch: folder.epoch,
            fromSeq: this.sentUpTo! + 1,
            toSeq,
            headSeq: head,
            entries: batch.map((r) => r.entry),
          });
          if (!sent) return;
          this.sentUpTo = toSeq;
        }
      }
    } finally {
      // Here and not in a caller: a wake between the last look at `again` and this would be lost.
      this.pumping = false;
    }
  }

  /** Waits until the channel can take more, or is closed. */
  private async room(): Promise<void> {
    const { channel } = this.o.link;
    while (channel.readyState === "open" && channel.bufferedAmount >= HIGH_WATER) {
      channel.bufferedAmountLowThreshold = LOW_WATER;
      await new Promise<void>((resolve) => {
        const done = () => {
          channel.removeEventListener("bufferedamountlow", done);
          channel.removeEventListener("close", done);
          resolve();
        };
        channel.addEventListener("bufferedamountlow", done);
        channel.addEventListener("close", done);
      });
    }
  }
}
