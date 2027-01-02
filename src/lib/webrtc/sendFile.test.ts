import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ACK_STALL_MS, FlowControl } from "@/lib/webrtc/flowControl";
import {
  PIECE_SIZE,
  sendFileData,
  SMALL_PIECE_SIZE,
  type OutgoingFile,
  type SendChannel,
  type SendProgress,
} from "@/lib/webrtc/sendFile";
import { ChannelClosedError, DrainStalledError } from "@/lib/webrtc/waitForBufferDrain";

type Sent = string | Uint8Array;

/**
 * A channel and its receiver. Nothing leaves the queue until `drain`, which also makes the receiver
 * acknowledge what has fully arrived: every piece, or like older versions every tenth of a file.
 */
class FakeChannel extends EventTarget {
  readyState: RTCDataChannelState = "open";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  sent: Sent[] = [];
  maxQueued = 0;
  readonly flow = new FlowControl();
  private readonly old: boolean;
  private arrived = 0;
  private arrivedBytes = 0;
  private drained = 0;
  private header = { fileId: "", sequenceNumber: 0 };
  private counts = new Map<string, number>();

  constructor(receiver: "new" | "old" = "new") {
    super();
    this.old = receiver === "old";
    if (!this.old) this.flow.onAck("a", -1);
  }
  send(data: string | ArrayBufferView<ArrayBuffer>) {
    if (this.readyState !== "open") throw new Error("not open");
    const message =
      typeof data === "string" ? data : new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
    this.sent.push(message);
    this.bufferedAmount += message.length;
    this.maxQueued = Math.max(this.maxQueued, this.bufferedAmount);
  }
  drain(bytes: number) {
    const before = this.bufferedAmount;
    this.bufferedAmount = Math.max(0, before - bytes);
    this.drained += before - this.bufferedAmount;
    const low = this.bufferedAmountLowThreshold;
    if (before > low && this.bufferedAmount <= low) this.dispatchEvent(new Event("bufferedamountlow"));
    for (;;) {
      const message = this.sent[this.arrived];
      if (!message || this.arrivedBytes + message.length > this.drained) return;
      this.arrived++;
      this.arrivedBytes += message.length;
      if (typeof message === "string") this.header = JSON.parse(message);
      else this.acknowledge(this.header.fileId, this.header.sequenceNumber);
    }
  }
  private acknowledge(fileId: string, sequenceNumber: number) {
    const count = (this.counts.get(fileId) ?? 0) + 1;
    this.counts.set(fileId, count);
    if (!this.old) this.flow.onAck(fileId, sequenceNumber);
    else if (count % 10 === 0) this.flow.onAck(undefined, sequenceNumber);
  }
  close() {
    this.readyState = "closed";
    this.dispatchEvent(new Event("close"));
  }
  get channel() {
    return this as unknown as SendChannel;
  }
}

const sendAll = (
  ch: FakeChannel,
  files: OutgoingFile[],
  options?: Parameters<typeof sendFileData>[3],
) => sendFileData(ch.channel, files, ch.flow, options);

function makeFile(size: number, seed = 0) {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + (i >> 8) + seed) & 0xff;
  return { bytes, file: new Blob([bytes]) };
}

/** What a receiver of any version does: each header belongs to the binary message right after it. */
function receive(sent: Sent[]) {
  const files = new Map<string, { seqs: number[]; last: boolean[]; parts: Uint8Array[] }>();
  for (let i = 0; i < sent.length; i += 2) {
    const header = JSON.parse(sent[i] as string);
    const piece = sent[i + 1];
    if (!(piece instanceof Uint8Array)) throw new Error("header without a piece");
    const f = files.get(header.fileId) ?? { seqs: [], last: [], parts: [] };
    files.set(header.fileId, f);
    f.seqs.push(header.sequenceNumber);
    f.last.push(header.isLastChunk);
    f.parts.push(piece);
  }
  return files;
}
const same = (parts: Uint8Array[], bytes: Uint8Array) => Buffer.concat(parts).equals(bytes);
const tick = () => new Promise<void>((r) => setImmediate(r));

/** Drains `bytes` per turn until `p` settles. */
async function drainUntil(ch: FakeChannel, p: Promise<unknown>, bytes: number, perTurn?: () => void) {
  let settled = false;
  const done = () => void (settled = true);
  p.then(done, done);
  while (!settled) {
    perTurn?.();
    ch.drain(bytes);
    await tick();
  }
  await p;
}

describe("sendFileData", () => {
  // Timers stand still unless a test moves them: sending must get by without.
  beforeEach(() => void vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "performance", "Date"] }));
  afterEach(() => void vi.useRealTimers());

  const sizes = [1, PIECE_SIZE - 1, PIECE_SIZE, PIECE_SIZE + 1, 3 * 1024 * 1024, 5 * 1024 * 1024 + 7];
  it.each(sizes.flatMap((size) => (["new", "old"] as const).map((receiver) => [size, receiver] as const)))(
    "delivers a file of %i bytes to a %s receiver",
    async (size, receiver) => {
      const ch = new FakeChannel(receiver);
      const { bytes, file } = makeFile(size);
      await drainUntil(ch, sendAll(ch, [{ id: "a", file }]), 300_000);
      const got = receive(ch.sent).get("a")!;
      const count = Math.ceil(size / (receiver === "new" ? PIECE_SIZE : SMALL_PIECE_SIZE));
      expect(got.seqs).toEqual(Array.from({ length: count }, (_, i) => i));
      expect(got.last).toEqual(Array.from({ length: count }, (_, i) => i === count - 1));
      expect(same(got.parts, bytes)).toBe(true);
      expect(Math.max(...ch.sent.map((m) => m.length))).toBeLessThanOrEqual(64 * 1024);
    },
  );

  it("sends nothing for an empty file or no files", async () => {
    const ch = new FakeChannel();
    await sendAll(ch, [{ id: "a", file: new Blob([]) }]);
    await sendAll(ch, []);
    expect(ch.sent).toEqual([]);
  });

  it.each(["new", "old"] as const)("keeps many small files apart, for a %s receiver", async (receiver) => {
    const ch = new FakeChannel(receiver);
    const made = Array.from({ length: 200 }, (_, i) => makeFile(i % 7 === 0 ? 0 : i * 11, i));
    await drainUntil(ch, sendAll(ch, made.map(({ file }, i) => ({ id: `f${i}`, file }))), 50_000);
    const got = receive(ch.sent);
    made.forEach(({ bytes }, i) => expect(same(got.get(`f${i}`)?.parts ?? [], bytes)).toBe(true));
    expect([...got.keys()]).toEqual(made.flatMap(({ bytes }, i) => (bytes.length ? [`f${i}`] : [])));
  });

  it("resumes the first file at the given piece and sends the others whole", async () => {
    const ch = new FakeChannel();
    const [a, b] = [makeFile(20 * PIECE_SIZE + 5), makeFile(3 * PIECE_SIZE, 9)];
    const progress: SendProgress[] = [];
    const files = [{ id: "a", file: a.file }, { id: "b", file: b.file }];
    const p = sendAll(ch, files, { firstPiece: 17, onProgress: (x) => progress.push(x) });
    await drainUntil(ch, p, 100_000);
    const got = receive(ch.sent);
    expect(got.get("a")!.seqs).toEqual([17, 18, 19, 20]);
    expect(same(got.get("a")!.parts, a.bytes.subarray(17 * PIECE_SIZE))).toBe(true);
    expect(same(got.get("b")!.parts, b.bytes)).toBe(true);
    expect(progress[0].bytesSent).toBe(17 * PIECE_SIZE);
  });

  it("reads no more than a few MiB ahead of what has been sent", async () => {
    const ch = new FakeChannel();
    const size = 64 * 1024 * 1024;
    let read = 0;
    const file = {
      size,
      slice: (from: number, to: number) => ({
        arrayBuffer: async () => {
          read += to - from;
          return new ArrayBuffer(to - from);
        },
      }),
    } as unknown as Blob;
    let sent = 0;
    let ahead = 0;
    const p = sendAll(ch, [{ id: "a", file }], { onProgress: (x) => (sent = x.bytesSent) });
    await drainUntil(ch, p, 200_000, () => (ahead = Math.max(ahead, read - sent)));
    expect(read).toBe(size);
    expect(ahead).toBeLessThanOrEqual(4 * 1024 * 1024);
  });

  it.each(["new", "old"] as const)("queues little on a slow link, for a %s receiver", async (receiver) => {
    const ch = new FakeChannel(receiver);
    const rate = 250_000;
    const file = new Blob([new Uint8Array(3 * 1024 * 1024)]);
    const start = performance.now();
    await drainUntil(ch, sendAll(ch, [{ id: "a", file }]), rate / 100, () => void vi.advanceTimersByTime(10));
    expect(ch.maxQueued / rate).toBeLessThan(1.5);
    // The link was never idle for long.
    expect((performance.now() - start) / 1000).toBeLessThan((1.1 * file.size) / rate);
  });

  it.each(["new", "old"] as const)("counts only what has been sent, with a %s receiver", async (receiver) => {
    const ch = new FakeChannel(receiver);
    const size = 30 * PIECE_SIZE;
    const seen: number[] = [];
    const p = sendAll(ch, [{ id: "a", file: makeFile(size).file }], { onProgress: (x) => seen.push(x.bytesSent) });
    await vi.waitFor(() => expect(ch.sent.length).toBeGreaterThan(2));
    expect(Math.max(...seen)).toBe(0);
    await drainUntil(ch, p, 20_000);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(new Set(seen).size).toBeGreaterThan(10);
    expect(seen.at(-1)).toBeGreaterThanOrEqual(size - 3 * PIECE_SIZE);
  });

  const startLarge = async () => {
    const ch = new FakeChannel();
    const p = sendAll(ch, [{ id: "a", file: makeFile(4 * 1024 * 1024).file }]);
    p.catch(() => {});
    for (let i = 0; i < 10; i++) await tick();
    expect(ch.sent.length).toBeGreaterThan(0);
    return { ch, p };
  };

  it("fails when the channel closes in the middle, and sends nothing more", async () => {
    const { ch, p } = await startLarge();
    const count = ch.sent.length;
    ch.close();
    await expect(p).rejects.toBeInstanceOf(ChannelClosedError);
    expect(ch.sent).toHaveLength(count);
  });

  it("fails when nothing arrives any more", async () => {
    const { p } = await startLarge();
    await vi.advanceTimersByTimeAsync(ACK_STALL_MS);
    await expect(p).rejects.toBeInstanceOf(DrainStalledError);
  });

  it("fails when a file yields fewer bytes than it has", async () => {
    const ch = new FakeChannel();
    const shrunk = { size: 10, slice: () => new Blob([new Uint8Array(9)]) } as unknown as Blob;
    await expect(sendAll(ch, [{ id: "a", file: shrunk }])).rejects.toThrow("changed");
    expect(ch.sent).toEqual([]);
  });

  it("fails when a file cannot be read, with no unhandled rejection from reads further ahead", async () => {
    const ch = new FakeChannel();
    const unreadable = { size: 10, slice: () => ({ arrayBuffer: () => Promise.reject(new Error("gone")) }) };
    const file = unreadable as unknown as Blob;
    await expect(sendAll(ch, [{ id: "a", file }, { id: "b", file }])).rejects.toThrow("gone");
    await tick();
  });
});
