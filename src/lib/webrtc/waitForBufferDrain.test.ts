import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { waitForBufferDrain, ChannelClosedError, DrainStalledError, DRAIN_STALL_MS, type DrainableChannel } from "@/lib/webrtc/waitForBufferDrain";

function fakeChannel(init: Partial<DrainableChannel> = {}) {
  const listeners = new Map<string, Set<() => void>>();
  const dc = {
    readyState: "open", bufferedAmount: 500_000, bufferedAmountLowThreshold: 0,
    addEventListener: (t: string, l: () => void) => { (listeners.get(t) ?? listeners.set(t, new Set()).get(t)!).add(l); },
    removeEventListener: (t: string, l: () => void) => { listeners.get(t)?.delete(l); },
    ...init,
  } as DrainableChannel;
  const fire = (t: string) => listeners.get(t)?.forEach((l) => l());
  const count = () => [...listeners.values()].reduce((n, s) => n + s.size, 0);
  return { dc, fire, count };
}

describe("waitForBufferDrain", () => {
  beforeEach(() => vi.useFakeTimers()); afterEach(() => vi.useRealTimers());
  it("resolves immediately when already below threshold", async () => {
    const { dc } = fakeChannel({ bufferedAmount: 10 });
    await expect(waitForBufferDrain(dc, 64 * 1024)).resolves.toBeUndefined();
  });
  it("sets the threshold and resolves on bufferedamountlow, removing listeners", async () => {
    const { dc, fire, count } = fakeChannel();
    const p = waitForBufferDrain(dc, 64 * 1024);
    expect(dc.bufferedAmountLowThreshold).toBe(64 * 1024);
    dc.bufferedAmount = 0; fire("bufferedamountlow");
    await expect(p).resolves.toBeUndefined(); expect(count()).toBe(0);
  });
  it("resolves on a bufferedamountlow exactly at the threshold", async () => {
    const { dc, fire, count } = fakeChannel();
    const p = waitForBufferDrain(dc, 64 * 1024);
    dc.bufferedAmount = 64 * 1024; fire("bufferedamountlow");
    expect(count()).toBe(0); await p;
  });
  it("resolves when a poll sees the buffer drained", async () => {
    const { dc } = fakeChannel();
    const p = waitForBufferDrain(dc, 64 * 1024);
    dc.bufferedAmount = 1; await vi.advanceTimersByTimeAsync(20);
    await expect(p).resolves.toBeUndefined();
  });
  it("rejects ChannelClosedError at once when the channel closes mid-wait", async () => {
    const { dc, fire } = fakeChannel();
    const p = waitForBufferDrain(dc, 64 * 1024);
    dc.readyState = "closed"; fire("close");
    await expect(p).rejects.toBeInstanceOf(ChannelClosedError);
    await expect(p).rejects.toThrow("Connection lost");
  });
  it("rejects ChannelClosedError when a poll sees readyState leave open", async () => {
    const { dc } = fakeChannel();
    const p = waitForBufferDrain(dc, 64 * 1024);
    const assertion = expect(p).rejects.toBeInstanceOf(ChannelClosedError);
    dc.readyState = "closing"; await vi.advanceTimersByTimeAsync(20);
    await assertion;
  });
  it("rejects DrainStalledError after 10 s with no progress, but not while the buffer keeps dropping", async () => {
    const { dc } = fakeChannel({ bufferedAmount: 1_000_000 });
    const p = waitForBufferDrain(dc, 64 * 1024);
    const assertion = expect(p).rejects.toBeInstanceOf(DrainStalledError);
    await vi.advanceTimersByTimeAsync(9_000); dc.bufferedAmount = 900_000;   // progress resets the stall clock
    await vi.advanceTimersByTimeAsync(9_000); expect(DRAIN_STALL_MS).toBe(10_000);
    await vi.advanceTimersByTimeAsync(1_100);
    await assertion;
    await expect(p).rejects.toThrow("Transfer stalled");
  });
});
