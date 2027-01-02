// ─── Flow control for file transfers ───
// Decides how much of a transfer may be under way, from the receiver's
// "chunk-ack" messages. No React.
//
// The browser's own congestion control sends ever faster until a router on the
// way drops packets, and then needs many seconds to recover: measured at
// 100-200 ms round trip, transfers fell to about a tenth of the link's speed.
// So little more is sent than the link holds, which avoids most of that loss. It also
// keeps chat messages from waiting behind seconds of file data.

import {
  ChannelClosedError,
  DrainStalledError,
  type DrainableChannel,
} from "@/lib/webrtc/waitForBufferDrain";

/** What a receiver that isn't asked for more does: it acknowledges every tenth chunk of a file. */
export const DEFAULT_ACK_INTERVAL = 10;
/** No acknowledgement for this long ends the transfer. */
export const ACK_STALL_MS = 30_000;

const WINDOW_START = 128 * 1024;
/** Always room for a second large piece, so that the link isn't idle while the first is acknowledged. */
const WINDOW_MIN = 64 * 1024 + 1;
const WINDOW_MAX = 8 * 1024 * 1024;
/**
 * What the window holds beyond the link itself, in time and as a share of the round trip. It is how the
 * window grows, and what waits in the routers once it can't: more than they have room for is lost.
 */
const QUEUE_MS = 15;
const QUEUE_SHARE = 0.15;
/**
 * The allowance for an older receiver's unreported pieces. Above SLOW_RATE (bytes per ms) it is at least a
 * round trip: with less, one acknowledgement per round trip would be all there ever is, and the window never
 * grew. Below, that much would overflow the routers' queues.
 */
const UNREPORTED_MS = 150;
const SLOW_RATE = 400;
/** How long a measured rate counts. */
const RATE_MEMORY_MS = 1_000;
/** The round trip is measured anew this often, with the link's queue emptied first. */
const ROUND_TRIP_MEMORY_MS = 10_000;
/** While measuring it, the window is this share of what the link alone holds. */
const PROBE_SHARE = 0.85;

interface Piece {
  fileId: string;
  sequenceNumber: number;
  bytes: number;
  sentAt: number;
  /** `acked` when it was sent. */
  ackedBefore: number;
  /** Whether a receiver with DEFAULT_ACK_INTERVAL acknowledges this piece. */
  isTenth: boolean;
  isProbe: boolean;
}

export class FlowControl {
  /** The receiver acknowledges every piece. */
  acksEveryPiece = false;
  /** Bytes acknowledged, of all files. */
  acked = 0;

  private window = WINDOW_START;
  private inFlight = 0;
  private readonly pieces: Piece[] = [];
  private tenthsInFlight = 0;
  /** Allowance for pieces an older receiver already has, but reports only with the next tenth one. */
  private unreported = 0;
  private fileId: string | null = null;
  private piecesOfFile = 0;

  /** Measured rates that no later one has exceeded, so the first is the highest. */
  private readonly rates: { at: number; rate: number }[] = [];
  private roundTrip = Infinity;
  private roundTripAt = 0;
  private probing = false;
  private wake: (() => void) | null = null;

  /** Resolves when the receiver has said that it acknowledges every piece, or after `ms`. */
  async waitForReceiver(ms: number): Promise<void> {
    if (this.acksEveryPiece) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.wake = null;
  }

  onSent(fileId: string, sequenceNumber: number, bytes: number): void {
    if (fileId !== this.fileId) {
      this.fileId = fileId;
      this.piecesOfFile = 0;
    }
    const isTenth = ++this.piecesOfFile % DEFAULT_ACK_INTERVAL === 0;
    if (isTenth) this.tenthsInFlight++;
    this.inFlight += bytes;
    this.pieces.push({
      fileId,
      sequenceNumber,
      bytes,
      sentAt: performance.now(),
      ackedBefore: this.acked,
      isTenth,
      isProbe: this.probing,
    });
  }

  /**
   * Older receivers name no file, but acknowledge in order, so theirs is the first piece with that number.
   * Number -1 comes before any piece, from a receiver that acknowledges all of them.
   */
  onAck(fileId: string | undefined, sequenceNumber: number): void {
    if (fileId !== undefined) this.acksEveryPiece = true;
    const index = this.pieces.findIndex(
      (p) => p.sequenceNumber === sequenceNumber && (fileId === undefined || p.fileId === fileId),
    );
    if (index >= 0) {
      const arrived = this.pieces.splice(0, index + 1);
      const before = this.acked;
      for (const { bytes, isTenth } of arrived) {
        this.acked += bytes;
        this.inFlight -= bytes;
        if (isTenth) this.tenthsInFlight--;
      }
      this.measure(arrived[index], this.acked - before);
    }
    this.wake?.();
  }

  /** Waits until another piece may be sent. */
  async waitForRoom(channel: DrainableChannel): Promise<void> {
    while (this.isFull()) {
      if (channel.readyState !== "open") throw new ChannelClosedError();
      await new Promise<void>((resolve, reject) => {
        const settle = (fn: () => void) => () => {
          clearTimeout(timer);
          channel.removeEventListener("close", onClosed);
          channel.removeEventListener("error", onClosed);
          this.wake = null;
          fn();
        };
        const onClosed = settle(() => reject(new ChannelClosedError()));
        const timer = setTimeout(settle(() => reject(new DrainStalledError())), ACK_STALL_MS);
        channel.addEventListener("close", onClosed);
        channel.addEventListener("error", onClosed);
        this.wake = settle(resolve);
      });
    }
  }

  private isFull(): boolean {
    // Without an acknowledgement to come, waiting for one would never end.
    const ackDue = this.acksEveryPiece ? this.pieces.length > 0 : this.tenthsInFlight > 0;
    return ackDue && this.inFlight >= this.window + this.unreported;
  }

  private measure({ sentAt, ackedBefore, isProbe }: Piece, arrivedBytes: number): void {
    const now = performance.now();
    const ms = Math.max(1, now - sentAt);
    if (ms <= this.roundTrip || (this.probing && isProbe)) {
      this.roundTrip = ms;
      this.roundTripAt = now;
      this.probing = false;
    } else if (now - this.roundTripAt > ROUND_TRIP_MEMORY_MS) {
      this.probing = true;
    }

    const memory = Math.max(RATE_MEMORY_MS, 10 * this.roundTrip);
    const latest = { at: now, rate: (this.acked - ackedBefore) / ms };
    while (this.rates.length > 0 && this.rates[this.rates.length - 1].rate <= latest.rate) this.rates.pop();
    this.rates.push(latest);
    while (now - this.rates[0].at > memory) this.rates.shift();
    const { rate } = this.rates[0];

    const unreportedMs = rate < SLOW_RATE ? UNREPORTED_MS : Math.max(UNREPORTED_MS, this.roundTrip);
    this.unreported = this.acksEveryPiece ? 0 : Math.min(arrivedBytes, rate * unreportedMs);
    if (this.probing) {
      this.window = rate * this.roundTrip * PROBE_SHARE;
    } else {
      const target = rate * (this.roundTrip * (1 + QUEUE_SHARE) + QUEUE_MS);
      // Never a large step up at once: that would be a burst the routers have no room for.
      const reachable = Math.max(WINDOW_MIN, this.window + arrivedBytes / 2);
      this.window = Math.min(WINDOW_MAX, reachable, Math.max(WINDOW_MIN, target));
    }
  }
}
