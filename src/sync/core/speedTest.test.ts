import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeChannelPair } from "../testing/fakeChannelPair";
import type { Channel } from "./channel";
import type { ControlFrame } from "./peer";
import { decodeControl, encodeControl, KIND_CHUNK, KIND_CONTROL, Reassembler } from "../engine/frames";
import { onSpeedReply, runSpeedTest, SpeedTestReceiver, SPEED_TIMEOUT_MS } from "./speedTest";

const MiB = 1024 * 1024;

function sendControlOn(ch: Channel) {
  return (f: ControlFrame) => {
    for (const p of encodeControl(f, 0)) ch.send(p);
  };
}

/** Wires a fake channel pair the way SyncClient wires SyncPeer: sender ← replies, receiver ← start + chunks. */
function setup(opts: { bytesPerMs?: number; withReceiver?: boolean } = {}) {
  const pair = createFakeChannelPair({ bytesPerMs: opts.bytesPerMs });
  const [a, b] = pair;
  const peer = { channel: a as Channel | null, sendControl: sendControlOn(a) };
  const receiver = new SpeedTestReceiver(sendControlOn(b), () => Date.now());
  const ra = new Reassembler();
  const rb = new Reassembler();
  a.addEventListener("message", (e) => {
    const m = ra.push(e!.data);
    if (m?.kind === KIND_CONTROL) onSpeedReply(peer, decodeControl(m.payload));
  });
  if (opts.withReceiver !== false) {
    b.addEventListener("message", (e) => {
      const m = rb.push(e!.data);
      if (!m) return;
      if (m.kind === KIND_CONTROL) receiver.onFrame(decodeControl(m.payload));
      else if (m.kind === KIND_CHUNK) receiver.onChunk(m.streamId, m.payload);
    });
  }
  return { pair, a, b, peer, receiver };
}

describe("speed test", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("measures 4 MiB with backpressure", async () => {
    const { a, peer } = setup({ bytesPerMs: 1000 });
    await vi.advanceTimersByTimeAsync(0);
    let maxBuffered = 0;
    const send = a.send.bind(a);
    a.send = (d: ArrayBuffer) => {
      send(d);
      maxBuffered = Math.max(maxBuffered, a.bufferedAmount);
    };
    const progress: number[] = [];
    const p = runSpeedTest(peer, 4 * MiB, (n) => progress.push(n));
    await vi.advanceTimersByTimeAsync(10_000);
    const r = await p;
    expect(r.bytes).toBe(4 * MiB);
    expect(maxBuffered).toBeGreaterThan(0);
    expect(maxBuffered).toBeLessThanOrEqual(MiB + 65_536);
    expect(a.bufferedAmountLowThreshold).toBe(256 * 1024);
    // 4 MiB at 1000 B/ms drains in ≈ 4.2 s
    expect(r.ms).toBeGreaterThan(3000);
    expect(r.ms).toBeLessThan(5000);
    expect(r.mbPerSec).toBeCloseTo(r.bytes / 1e6 / (r.ms / 1000), 6);
    expect(progress[progress.length - 1]).toBe(4 * MiB);
  });

  it("a send() throw rejects the promise", async () => {
    const { a, peer } = setup();
    await vi.advanceTimersByTimeAsync(0);
    const send = a.send.bind(a);
    a.send = (d: ArrayBuffer) => {
      if (new Uint8Array(d)[1] === KIND_CHUNK) throw new Error("boom");
      send(d);
    };
    const p = runSpeedTest(peer, 1 * MiB);
    const settled = expect(p).rejects.toThrow("boom");
    await vi.advanceTimersByTimeAsync(100);
    await settled;
  });

  it("rejects when the receiver never answers", async () => {
    const { peer } = setup({ withReceiver: false });
    await vi.advanceTimersByTimeAsync(0);
    const p = runSpeedTest(peer, 1 * MiB);
    const settled = expect(p).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(SPEED_TIMEOUT_MS + 1);
    await settled;
  });

  it("allows one test per peer at a time", async () => {
    const { peer } = setup();
    await vi.advanceTimersByTimeAsync(0);
    const first = runSpeedTest(peer, 1 * MiB);
    await expect(runSpeedTest(peer, 1 * MiB)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(1000);
    expect((await first).bytes).toBe(MiB);
    // and a new one may start once the first is done
    const again = runSpeedTest(peer, 65_520 * 2 + 7);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await again).bytes).toBe(65_520 * 2 + 7);
  });

  it("rejects when the link is not open", async () => {
    await expect(runSpeedTest({ channel: null, sendControl: () => {} }, MiB)).rejects.toThrow();
  });

  it("rejects when the channel closes mid-test", async () => {
    const { pair, peer } = setup({ bytesPerMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    const p = runSpeedTest(peer, 4 * MiB);
    const settled = expect(p).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(50);
    pair.breakLink();
    await vi.advanceTimersByTimeAsync(10);
    await settled;
  });
});
