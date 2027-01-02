import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { useFileTransfer } from "@/hooks/useFileTransfer";
import { PIECE_SIZE } from "@/lib/webrtc/sendFile";

// The hook uses nothing of React but these three, so it runs here without a DOM.
const react = vi.hoisted(() => ({ states: [] as { value: unknown }[] }));
vi.mock("react", () => ({
  useRef: (current: unknown) => ({ current }),
  useCallback: (fn: unknown) => fn,
  useState: (initial: unknown) => {
    const cell = { value: initial };
    react.states.push(cell);
    return [initial, (next: (prev: unknown) => unknown) => void (cell.value = next(cell.value))];
  },
}));

type Transfer = ReturnType<typeof useFileTransfer>;

/** One end of an ordered channel that hands over one message per turn, or none while `paused`. */
class End extends EventTarget {
  readyState = "open";
  binaryType = "";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  onmessage: ((e: MessageEvent) => void) | null = null;
  other!: End;
  paused = false;
  log: string[] = [];
  private queue: (string | ArrayBuffer)[] = [];

  send(data: string | ArrayBufferView<ArrayBuffer>) {
    if (this.readyState !== "open") throw new Error("not open");
    const message =
      typeof data === "string" ? data : (new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice().buffer as ArrayBuffer);
    if (typeof message === "string") this.log.push(message);
    this.queue.push(message);
    this.bufferedAmount += size(message);
    setImmediate(() => this.step());
  }
  resume() {
    this.paused = false;
    while (this.queue.length) this.step();
  }
  private step() {
    if (this.paused) return;
    const data = this.queue.shift();
    if (data === undefined) return;
    const before = this.bufferedAmount;
    this.bufferedAmount -= size(data);
    const low = this.bufferedAmountLowThreshold;
    if (before > low && this.bufferedAmount <= low) this.dispatchEvent(new Event("bufferedamountlow"));
    this.other.onmessage?.({ data, target: this.other } as unknown as MessageEvent);
  }
  close() {
    for (const end of [this, this.other]) {
      end.readyState = "closed";
      end.queue = [];
    }
    for (const end of [this, this.other]) end.dispatchEvent(new Event("close"));
  }
}
const size = (m: string | ArrayBuffer) => (typeof m === "string" ? m.length : m.byteLength);
const asChannel = (end: End) => end as unknown as RTCDataChannel;

function makeEnd() {
  // eslint-disable-next-line react-hooks/rules-of-hooks
  const api = useFileTransfer();
  const cell = react.states.at(-1)!;
  return { api, state: () => cell.value as Transfer, end: new End() };
}
function connect() {
  const [a, b] = [makeEnd(), makeEnd()];
  a.end.other = b.end;
  b.end.other = a.end;
  a.api.setupReceiver("b", "B", asChannel(a.end));
  b.api.setupReceiver("a", "A", asChannel(b.end));
  const send = (files: File[], from?: number) => a.api.sendFiles(files, asChannel(a.end), "b", "B", undefined, from);
  return { a, b, send };
}

function makeFile(name: string, length: number, seed = 0) {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = (i * 7 + (i >> 9) + seed) & 0xff;
  return { bytes, file: new File([bytes], name) };
}
const contents = (f: Transfer["receivedFiles"][number]) => Buffer.concat(f.chunks.map((c) => new Uint8Array(c)));
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

describe("useFileTransfer", () => {
  beforeEach(() => {
    react.states.length = 0;
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => void vi.restoreAllMocks());

  it("transfers files of every size, two of them with the same name", async () => {
    const { a, b, send } = connect();
    const made = [
      makeFile("empty", 0),
      makeFile("one", 1),
      makeFile("piece", PIECE_SIZE),
      makeFile("same", 3 * PIECE_SIZE + 1, 1),
      makeFile("same", 3 * PIECE_SIZE + 1, 2),
      makeFile("large", 5 * 1024 * 1024 + 3),
    ];
    await send(made.map((m) => m.file));
    await settle();
    const got = b.state().receivedFiles;
    expect(got.map((f) => [f.metadata.name, f.isComplete, f.chunks.length > 0])).toEqual(
      made.map((m) => [m.file.name, true, true]),
    );
    made.forEach((m, i) => expect(contents(got[i]).equals(m.bytes)).toBe(true));
    expect(a.state()).toMatchObject({ isSending: false, sendComplete: true, sendError: null });
    expect(b.state()).toMatchObject({ isReceiving: false, receiveComplete: true, receiveError: null });
  });

  it("sends to two peers at once", async () => {
    const { a, b, send } = connect();
    const [second, c] = [new End(), makeEnd()];
    second.other = c.end;
    c.end.other = second;
    a.api.setupReceiver("c", "C", asChannel(second));
    c.api.setupReceiver("a", "A", asChannel(c.end));
    const [toB, toC] = [makeFile("b", 4 * 1024 * 1024, 1), makeFile("c", 4 * 1024 * 1024, 2)];
    await Promise.all([send([toB.file]), a.api.sendFiles([toC.file], asChannel(second), "c", "C")]);
    await settle();
    expect(contents(b.state().receivedFiles[0]).equals(toB.bytes)).toBe(true);
    expect(contents(c.state().receivedFiles[0]).equals(toC.bytes)).toBe(true);
  });

  it("completes a transfer of a single empty file", async () => {
    const { b, send } = connect();
    await send([makeFile("empty", 0).file]);
    await settle();
    expect(b.state().receivedFiles).toMatchObject([{ isComplete: true, totalReceived: 0 }]);
  });

  it("tells the receiver when the sender fails in the middle", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { a, b, send } = connect();
    const broken = makeFile("second", 10).file;
    broken.slice = () => {
      throw new Error("gone");
    };
    // Far enough in that the second file is not yet being read when sending starts.
    await expect(send([makeFile("first", 4 * 1024 * 1024).file, broken])).rejects.toThrow("gone");
    await settle();
    expect(a.state()).toMatchObject({ isSending: false, sendError: "gone" });
    expect(b.state()).toMatchObject({ isReceiving: false, receiveError: "Sender cancelled the transfer", receivedFiles: [] });
  });

  it("ends on both sides when the channel closes in the middle, and names the piece to resume from", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { a, b, send } = connect();
    const receive = a.end.onmessage!;
    a.end.onmessage = (ack) => {
      receive(ack);
      if (JSON.parse(ack.data).ackedUpTo === 29) a.end.close();
    };
    await expect(send([makeFile("large", 8 * 1024 * 1024).file])).rejects.toThrow("Connection lost");
    expect(a.state().sendError).toBe("Connection lost (can resume from chunk 30)");
    expect(b.state()).toMatchObject({ isReceiving: false, receiveError: "Connection lost" });
  });

  it("resumes at a piece of the size it sends", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { a, b, send } = connect();
    const { bytes, file } = makeFile("large", 30 * PIECE_SIZE + 9);
    await send([file], 20);
    await settle();
    const headers = a.end.log.map((m) => JSON.parse(m)).filter((m) => m.type === "chunk");
    expect(headers.map((h) => h.sequenceNumber)).toEqual([20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30]);
    expect(contents(b.state().receivedFiles[0]).equals(bytes.subarray(20 * PIECE_SIZE))).toBe(true);
  });

  it("handles messages queued before setup ahead of those that arrive right after", async () => {
    const [a, b] = [makeEnd(), makeEnd()];
    a.end.other = b.end;
    b.end.other = a.end;
    a.api.setupReceiver("b", "B", asChannel(a.end));
    a.end.paused = true;
    const { bytes, file } = makeFile("early", 3 * PIECE_SIZE);
    const sending = a.api.sendFiles([file], asChannel(a.end), "b", "B");
    await vi.waitFor(() => expect(a.end.log.length).toBeGreaterThan(10));
    const early: MessageEvent[] = [];
    b.end.onmessage = (e) => {
      early.push(e);
      if (early.length === 2) b.api.setupReceiver("a", "A", asChannel(b.end), early);
    };
    a.end.resume();
    await sending;
    await vi.waitFor(() => expect(b.state().receiveComplete).toBe(true));
    expect(contents(b.state().receivedFiles[0]).equals(bytes)).toBe(true);
  });
});
