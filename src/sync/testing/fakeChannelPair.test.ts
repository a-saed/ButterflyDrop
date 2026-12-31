import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeChannelPair } from "./fakeChannelPair";

describe("createFakeChannelPair", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("opens both ends and delivers messages in order", async () => {
    const [a, b] = createFakeChannelPair();
    const opened: string[] = [];
    a.addEventListener("open", () => opened.push("a"));
    b.addEventListener("open", () => opened.push("b"));
    const got: number[] = [];
    b.addEventListener("message", (e) => got.push(new Uint8Array(e!.data)[0]));
    await vi.advanceTimersByTimeAsync(0);
    expect(opened.sort()).toEqual(["a", "b"]);
    expect(a.readyState).toBe("open");
    for (let i = 0; i < 5; i++) a.send(new Uint8Array([i]).buffer);
    await vi.advanceTimersByTimeAsync(10);
    expect(got).toEqual([0, 1, 2, 3, 4]);
  });

  it("bufferedAmount rises on send and bufferedamountlow fires when it drains below threshold", async () => {
    const [a] = createFakeChannelPair({ bytesPerMs: 1 }); // 1000-byte message drains in 1 s
    await vi.advanceTimersByTimeAsync(0);
    a.bufferedAmountLowThreshold = 2000;
    let lows = 0;
    a.addEventListener("bufferedamountlow", () => lows++);
    for (let i = 0; i < 5; i++) a.send(new ArrayBuffer(1000));
    expect(a.bufferedAmount).toBe(5000);
    await vi.advanceTimersByTimeAsync(2000);
    expect(a.bufferedAmount).toBe(3000);
    expect(lows).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(a.bufferedAmount).toBe(2000);
    expect(lows).toBe(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(a.bufferedAmount).toBe(0);
    expect(lows).toBe(1);
  });

  it("runs all microtasks between two listeners, and no other event", async () => {
    const [a, b] = createFakeChannelPair();
    await vi.advanceTimersByTimeAsync(0);
    const log: string[] = [];
    const removed = () => log.push("removed");
    b.addEventListener("message", (e) => {
      const n = new Uint8Array(e!.data)[0];
      log.push(`first ${n}`);
      b.removeEventListener("message", removed);
      void (async () => {
        for (let i = 0; i < 20; i++) await null;
        log.push(`woken by ${n}`);
      })();
    });
    b.addEventListener("message", removed);
    b.addEventListener("message", (e) => log.push(`second ${new Uint8Array(e!.data)[0]}`));
    for (const n of [1, 2]) a.send(new Uint8Array([n]).buffer);
    await vi.advanceTimersByTimeAsync(10);
    expect(log).toEqual(["first 1", "woken by 1", "second 1", "first 2", "woken by 2", "second 2"]);
  });

  it("send after breakLink() throws and both ends close", async () => {
    const pair = createFakeChannelPair();
    const [a, b] = pair;
    await vi.advanceTimersByTimeAsync(0);
    let closes = 0;
    a.addEventListener("close", () => closes++);
    b.addEventListener("close", () => closes++);
    pair.breakLink();
    expect(() => a.send(new ArrayBuffer(1))).toThrow();
    expect(() => b.send(new ArrayBuffer(1))).toThrow();
    await vi.advanceTimersByTimeAsync(0);
    expect(closes).toBe(2);
    expect(a.readyState).toBe("closed");
  });

  it("send before open throws", () => {
    const [a] = createFakeChannelPair();
    expect(() => a.send(new ArrayBuffer(1))).toThrow();
  });
});
