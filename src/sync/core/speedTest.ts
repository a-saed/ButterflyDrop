import type { ControlFrame, SyncPeer } from "./peer";
import { encodeHeader, HEADER_SIZE, KIND_CHUNK, MAX_PAYLOAD, PROTOCOL_VERSION } from "../engine/frames";

export interface SpeedResult {
  bytes: number;
  ms: number;
  mbPerSec: number;
}

/** Sender pauses while this much is queued in the channel… */
export const SPEED_HIGH_WATER = 1024 * 1024;
/** …and resumes on `bufferedamountlow` at this threshold. */
export const SPEED_LOW_WATER = 256 * 1024;
/** Max wait for SPEED_READY and, after the last byte is queued, for SPEED_DONE. */
export const SPEED_TIMEOUT_MS = 30_000;
export const SPEED_MAX_BYTES = 1024 * 1024 * 1024;

type SpeedPeer = Pick<SyncPeer, "channel" | "sendControl">;

interface Pending {
  id: number;
  onReady: () => void;
  onDone: (f: ControlFrame) => void;
}

/** One running test per peer; replies are routed here by `onSpeedReply`. */
const running = new WeakMap<object, Pending>();

const isU32 = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0 && (v as number) <= 0xffffffff;
const validBytes = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0 && (v as number) <= SPEED_MAX_BYTES;

/**
 * The top bit is always set: stream 0 carries control frames, and the folder engine's chunk
 * requests, which share the channel and the reassembler, count up from 1 and stay below 2^31.
 */
function randomStreamId(): number {
  const [n] = crypto.getRandomValues(new Uint32Array(1));
  return (n | 0x80000000) >>> 0;
}

function chunkBuffer(id: number, len: number): ArrayBuffer {
  const buf = new Uint8Array(HEADER_SIZE + len);
  buf.set(encodeHeader({ version: PROTOCOL_VERSION, kind: KIND_CHUNK, streamId: id, pieceIndex: 0, pieceCount: 1 }), 0);
  return buf.buffer;
}

/**
 * Route a SPEED_READY / SPEED_DONE reply to the test running on `peer`. Returns true for any
 * speed-test reply (consumed even when stale), false for other frames.
 */
export function onSpeedReply(peer: object, f: { t: string } & Record<string, unknown>): boolean {
  if (f.t !== "SPEED_READY" && f.t !== "SPEED_DONE") return false;
  const p = running.get(peer);
  if (!p || f.id !== p.id) return true;
  if (f.t === "SPEED_READY") p.onReady();
  else p.onDone(f);
  return true;
}

/**
 * Stream `bytes` of filler over the peer's channel and return the receiver's measurement
 * (first to last byte). Backpressure: queue while `bufferedAmount < 1 MiB`, then wait for
 * `bufferedamountlow` (threshold 256 KiB). Any `send()` error rejects.
 */
export function runSpeedTest(
  peer: SpeedPeer,
  bytes: number,
  onProgress?: (n: number) => void,
  opts: { signal?: AbortSignal } = {},
): Promise<SpeedResult> {
  const abort = opts.signal;
  if (!validBytes(bytes)) return Promise.reject(new RangeError("Speed test size is out of range"));
  if (abort?.aborted) return Promise.reject(new Error("Speed test was cancelled"));
  if (running.has(peer)) return Promise.reject(new Error("A speed test is already running with this device"));
  const ch = peer.channel;
  if (!ch || ch.readyState !== "open") return Promise.reject(new Error("Sync link is not connected"));

  const id = randomStreamId();
  return new Promise<SpeedResult>((resolve, reject) => {
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let wake: (() => void) | null = null;
    let streaming = false;

    const cleanup = () => {
      finished = true;
      if (timer) clearTimeout(timer);
      timer = null;
      ch.removeEventListener("close", onClose);
      ch.removeEventListener("bufferedamountlow", onLow);
      abort?.removeEventListener("abort", onAbort);
      if (running.get(peer) === pending) running.delete(peer);
      const w = wake; // let a parked stream loop exit
      wake = null;
      w?.();
    };
    const fail = (err: unknown) => {
      if (finished) return;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const arm = (what: string) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => fail(new Error(`Speed test timed out waiting for ${what}`)), SPEED_TIMEOUT_MS);
    };
    const onClose = () => fail(new Error("Sync link closed during the speed test"));
    const onAbort = () => fail(new Error("Speed test was cancelled"));
    /** A dead transport may never fire `close`, so the channel is re-checked at every step. */
    const alive = () => ch.readyState === "open" && peer.channel === ch;
    const onLow = () => {
      const w = wake;
      wake = null;
      w?.();
    };

    const stream = async () => {
      ch.bufferedAmountLowThreshold = SPEED_LOW_WATER;
      const full = chunkBuffer(id, MAX_PAYLOAD);
      let sent = 0;
      while (sent < bytes) {
        if (finished) return;
        if (!alive()) throw new Error("Sync link closed during the speed test");
        if (ch.bufferedAmount >= SPEED_HIGH_WATER) {
          arm("the link to drain"); // stall timer: no bufferedamountlow within 30 s fails the test
          await new Promise<void>((r) => (wake = r));
          if (timer) clearTimeout(timer);
          timer = null;
          continue;
        }
        const len = Math.min(MAX_PAYLOAD, bytes - sent);
        ch.send(len === MAX_PAYLOAD ? full : chunkBuffer(id, len)); // throws → rejects
        sent += len;
        onProgress?.(sent);
        // Folder transfers wait for the same `bufferedamountlow`. Refilling the buffer in one go would
        // leave them no room for as long as the test runs, so they get a turn after every piece.
        await Promise.resolve();
      }
      if (!finished) arm("the result");
    };

    const pending: Pending = {
      id,
      onReady: () => {
        if (finished || streaming) return;
        streaming = true;
        if (timer) clearTimeout(timer);
        timer = null;
        if (!alive()) return fail(new Error("Sync link closed during the speed test"));
        stream().catch(fail);
      },
      onDone: (f) => {
        if (finished) return;
        const got = f.bytes;
        const ms = f.ms;
        if (got !== bytes || typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
          return fail(new Error("Speed test result was malformed"));
        }
        cleanup();
        const secs = Math.max(ms, 1) / 1000;
        resolve({ bytes, ms, mbPerSec: bytes / 1e6 / secs });
      },
    };

    running.set(peer, pending);
    ch.addEventListener("close", onClose);
    ch.addEventListener("bufferedamountlow", onLow);
    abort?.addEventListener("abort", onAbort);
    arm("the other device");
    try {
      peer.sendControl({ t: "SPEED_START", id, bytes });
    } catch (err) {
      fail(err);
    }
  });
}

/** The receiving half: acks SPEED_START, counts the chunks on that stream, reports SPEED_DONE. */
export class SpeedTestReceiver {
  private readonly send: (f: ControlFrame) => void;
  private readonly now: () => number;
  private cur: { id: number; expected: number; got: number; first: number | null } | null = null;

  constructor(send: (f: ControlFrame) => void, now: () => number = () => performance.now()) {
    this.send = send;
    this.now = now;
  }

  /** True if the frame was a SPEED_START (handled here). Replies go to `onSpeedReply` on the sender. */
  onFrame(f: { t: string } & Record<string, unknown>): boolean {
    if (f.t !== "SPEED_START") return false;
    if (!isU32(f.id) || !validBytes(f.bytes)) return true;
    this.cur = { id: f.id, expected: f.bytes, got: 0, first: null };
    this.reply({ t: "SPEED_READY", id: f.id });
    return true;
  }

  /** True if the chunk belonged to the running test. */
  onChunk(streamId: number, payload: Uint8Array): boolean {
    const c = this.cur;
    if (!c || streamId !== c.id) return false;
    const t = this.now();
    c.first ??= t;
    c.got += payload.length;
    if (c.got >= c.expected) {
      this.cur = null;
      this.reply({ t: "SPEED_DONE", id: c.id, bytes: c.got, ms: Math.max(0, t - c.first) });
    }
    return true;
  }

  reset(): void {
    this.cur = null;
  }

  private reply(f: ControlFrame): void {
    try {
      this.send(f);
    } catch {
      // link went down; the sender times out or sees the close
    }
  }
}
