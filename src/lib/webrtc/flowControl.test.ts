import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { FlowControl } from "@/lib/webrtc/flowControl";
import type { DrainableChannel } from "@/lib/webrtc/waitForBufferDrain";

const PIECE = 64 * 1024;
const SMALL_PIECE = 16 * 1024;
const channel = Object.assign(new EventTarget(), { readyState: "open" }) as unknown as DrainableChannel;

/**
 * Sends through a link of `rate` bytes/ms; returns bytes waiting in its queue, and its idle time, per second.
 * An old receiver gets small pieces and acknowledges every tenth, naming no file.
 */
async function run(
  flow: FlowControl,
  link: { rate: number; roundTrip: number },
  ms: number,
  receiver: "new" | "old" = "new",
) {
  const isOld = receiver === "old";
  const piece = isOld ? SMALL_PIECE : PIECE;
  const seconds: { queued: number; idle: number }[] = [];
  const acks: { at: number; seq: number }[] = [];
  let freeAt = performance.now();
  let running = true;
  const sending = (async () => {
    for (let seq = 0; running; seq++) {
      await flow.waitForRoom(channel);
      const now = performance.now();
      flow.onSent("f", seq, piece);
      freeAt = Math.max(now, freeAt) + piece / link.rate;
      if (!isOld || seq % 10 === 9) acks.push({ at: freeAt + link.roundTrip, seq });
    }
  })();
  for (let t = 0; t < ms || acks.length > 0; t++) {
    if (t === ms) running = false;
    if (t < ms && t % 1000 === 0) seconds.push({ queued: 0, idle: 0 });
    const now = performance.now();
    while (acks[0]?.at <= now) flow.onAck(isOld ? undefined : "f", acks.shift()!.seq);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    const second = seconds.at(-1)!;
    if (running && freeAt < now) second.idle++;
    second.queued = Math.max(second.queued, (freeAt - now) * link.rate);
    vi.advanceTimersByTime(1);
  }
  await sending;
  return seconds;
}

describe("FlowControl", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it.each([
    { rate: 250, roundTrip: 200 },
    { rate: 12_500, roundTrip: 100 },
    { rate: 12_500, roundTrip: 20 },
  ])("fills a link of $rate KB/s and $roundTrip ms without flooding it", async (link) => {
    const flow = new FlowControl();
    flow.onAck("f", -1);
    const seconds = (await run(flow, link, 15_000)).slice(4);
    const idle = seconds.reduce((sum, s) => sum + s.idle, 0) / (seconds.length * 1000);
    expect(idle).toBeLessThan(0.1);
    const allowed = Math.max(3 * PIECE, link.rate * 60);
    expect(Math.max(...seconds.map((s) => s.queued))).toBeLessThan(allowed);
  });

  it.each([
    { rate: 5_000, roundTrip: 200 },
    { rate: 5_000, roundTrip: 300 },
    { rate: 12_500, roundTrip: 300 },
  ])("speeds up for an older receiver at $rate KB/s and $roundTrip ms", async (link) => {
    const seconds = (await run(new FlowControl(), link, 25_000, "old")).slice(-5);
    const idle = seconds.reduce((sum, s) => sum + s.idle, 0) / (seconds.length * 1000);
    expect(idle).toBeLessThan(0.2);
  });

  it("adapts when the round trip grows for good", async () => {
    const flow = new FlowControl();
    flow.onAck("f", -1);
    await run(flow, { rate: 5_000, roundTrip: 10 }, 3_000);
    const seconds = (await run(flow, { rate: 5_000, roundTrip: 200 }, 30_000)).slice(-5);
    expect(seconds.reduce((sum, s) => sum + s.idle, 0)).toBeLessThan(500);
  });

  it("does not wait for an acknowledgement an older receiver will not send", async () => {
    const flow = new FlowControl();
    for (let file = 0; file < 100; file++) {
      for (let seq = 0; seq < 9; seq++) {
        await flow.waitForRoom(channel);
        flow.onSent(`f${file}`, seq, PIECE);
      }
    }
    expect(flow.acked).toBe(0);
  });

  it("finds the file an older receiver's acknowledgement is for", () => {
    const flow = new FlowControl();
    for (const [id, count] of [["a", 5], ["b", 12], ["c", 12]] as const) {
      for (let seq = 0; seq < count; seq++) flow.onSent(id, seq, 1);
    }
    flow.onAck(undefined, 9);
    expect(flow.acked).toBe(15);
    flow.onAck(undefined, 9);
    expect(flow.acked).toBe(27);
    flow.onAck(undefined, 9);
    expect(flow.acked).toBe(27);
  });

  it("waits for a receiver's announcement, but not for long", async () => {
    const announced = new FlowControl();
    const ready = announced.waitForReceiver(300);
    announced.onAck("f", -1);
    await ready;
    expect(announced.acksEveryPiece).toBe(true);

    const silent = new FlowControl();
    const late = silent.waitForReceiver(300);
    await vi.advanceTimersByTimeAsync(300);
    await late;
    expect(silent.acksEveryPiece).toBe(false);
  });
});
