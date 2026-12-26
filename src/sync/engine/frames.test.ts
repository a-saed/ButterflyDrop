import { describe, expect, it } from "vitest";
import {
  FrameError, HEADER_SIZE, KIND_CHUNK, KIND_CONTROL, MAX_MESSAGE, MAX_PAYLOAD,
  ProtocolVersionError, Reassembler, decodeControl, decodeHeader, encodeControl,
  encodeHeader, encodePieces,
} from "./frames";

const bytes = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 255);
const ab = (u: Uint8Array) => u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;

describe("header", () => {
  it("round-trips max u32 values", () => {
    const h = { version: 2, kind: KIND_CHUNK, streamId: 0xffffffff, pieceIndex: 0xfffffffe, pieceCount: 0xffffffff };
    const buf = new Uint8Array(HEADER_SIZE + 3);
    buf.set(encodeHeader(h), 0);
    const d = decodeHeader(buf.buffer);
    expect({ ...d, payload: undefined }).toEqual({ ...h, payload: undefined });
    expect(d.payload).toHaveLength(3);
  });
  it("is little-endian with reserved zero", () => {
    const u = encodeHeader({ version: 2, kind: 1, streamId: 1, pieceIndex: 2, pieceCount: 3 });
    expect(Array.from(u)).toEqual([2, 1, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 3, 0, 0, 0]);
  });
  it("rejects version 3 and short buffers", () => {
    const u = encodeHeader({ version: 3, kind: 1, streamId: 0, pieceIndex: 0, pieceCount: 1 });
    try { decodeHeader(u.buffer as ArrayBuffer); expect.unreachable(); }
    catch (e) { expect(e).toBeInstanceOf(ProtocolVersionError); expect((e as ProtocolVersionError).got).toBe(3); }
    expect(() => decodeHeader(new ArrayBuffer(4))).toThrow(FrameError);
  });
});

describe("encodePieces", () => {
  it.each([[0, 1], [1, 1], [MAX_PAYLOAD, 1], [MAX_PAYLOAD + 1, 2], [MAX_PAYLOAD * 3, 3]])(
    "%i bytes -> %i pieces", (n, count) => {
      const pieces = encodePieces(KIND_CHUNK, 7, bytes(n));
      expect(pieces).toHaveLength(count);
      for (const p of pieces) expect(p.byteLength).toBeLessThanOrEqual(MAX_MESSAGE);
    });
});

describe("Reassembler", () => {
  it("reassembles a 300 000-byte control frame", () => {
    const frame = { t: "big", data: "x".repeat(300_000) };
    const pieces = encodeControl(frame, 9);
    expect(pieces.length).toBeGreaterThan(4);
    const r = new Reassembler();
    let out = null;
    pieces.forEach((p, i) => {
      out = r.push(p);
      if (i < pieces.length - 1) expect(out).toBeNull();
    });
    expect(out).not.toBeNull();
    const m = out as unknown as { kind: number; streamId: number; payload: Uint8Array };
    expect(m.kind).toBe(KIND_CONTROL);
    expect(m.streamId).toBe(9);
    expect(decodeControl(m.payload)).toEqual(frame);
  });
  it("returns single-piece messages immediately", () => {
    const r = new Reassembler();
    const m = r.push(encodePieces(KIND_CHUNK, 1, bytes(10))[0]);
    expect(Array.from(m!.payload)).toEqual(Array.from(bytes(10)));
  });
  it("throws FrameError on out-of-order pieces", () => {
    const pieces = encodePieces(KIND_CHUNK, 1, bytes(MAX_PAYLOAD * 3));
    const r = new Reassembler();
    r.push(pieces[0]);
    expect(() => r.push(pieces[2])).toThrow(FrameError);
    expect(() => new Reassembler().push(pieces[1])).toThrow(FrameError);
  });
  it("throws ProtocolVersionError for version 3", () => {
    const u = new Uint8Array(HEADER_SIZE);
    u.set(encodeHeader({ version: 3, kind: 1, streamId: 0, pieceIndex: 0, pieceCount: 1 }));
    try { new Reassembler().push(ab(u)); expect.unreachable(); }
    catch (e) { expect(e).toBeInstanceOf(ProtocolVersionError); expect((e as ProtocolVersionError).got).toBe(3); }
  });
  it("reassembles interleaved streams independently", () => {
    const a = bytes(MAX_PAYLOAD * 2 + 5, 1);
    const b = bytes(MAX_PAYLOAD + 9, 2);
    const pa = encodePieces(KIND_CHUNK, 1, a);
    const pb = encodePieces(KIND_CHUNK, 2, b);
    const ctl = encodeControl({ t: "ping" }, 0);
    const r = new Reassembler();
    const done: Record<number, Uint8Array> = {};
    for (const p of [pa[0], pb[0], ...ctl, pa[1], pb[1], pa[2]]) {
      const m = r.push(p);
      if (m) done[m.streamId] = m.payload;
    }
    expect(decodeControl(done[0])).toEqual({ t: "ping" });
    expect(Array.from(done[1])).toEqual(Array.from(a));
    expect(Array.from(done[2])).toEqual(Array.from(b));
  });
  it("decodeControl rejects non-frames", () => {
    expect(() => decodeControl(new TextEncoder().encode("nope"))).toThrow(FrameError);
    expect(() => decodeControl(new TextEncoder().encode('{"x":1}'))).toThrow(FrameError);
  });

  describe("memory bounds", () => {
    const raw = (streamId: number, i: number, count: number, len: number, kind = KIND_CHUNK) => {
      const u = new Uint8Array(HEADER_SIZE + len);
      u.set(encodeHeader({ version: 2, kind, streamId, pieceIndex: i, pieceCount: count }));
      return ab(u);
    };
    const fresh = (r: Reassembler, streamId: number) => {
      const m = r.push(encodePieces(KIND_CHUNK, streamId, bytes(5))[0]);
      expect(Array.from(m!.payload)).toEqual(Array.from(bytes(5)));
    };

    it("rejects an oversize piece payload", () => {
      const r = new Reassembler();
      expect(() => r.push(raw(1, 0, 2, MAX_PAYLOAD + 1))).toThrow(FrameError);
      fresh(r, 1);
    });
    it("rejects a pieceCount that cannot fit under the byte cap", () => {
      const r = new Reassembler({ maxMessageBytes: MAX_PAYLOAD * 2 });
      expect(() => r.push(raw(1, 0, 0xffffffff, 10))).toThrow(FrameError);
      expect(() => r.push(raw(1, 0, 3, 10))).toThrow(FrameError);
      fresh(r, 1);
    });
    it("enforces the running total", () => {
      const r = new Reassembler({ maxMessageBytes: MAX_PAYLOAD + 10 });
      r.push(raw(1, 0, 2, MAX_PAYLOAD));
      expect(() => r.push(raw(1, 1, 2, 11))).toThrow(FrameError);
      fresh(r, 1);
    });
    it("rejects when maxPartials is exceeded", () => {
      const r = new Reassembler({ maxPartials: 2 });
      r.push(raw(1, 0, 2, 4));
      r.push(raw(2, 0, 2, 4));
      expect(() => r.push(raw(3, 0, 2, 4))).toThrow(FrameError);
      fresh(r, 4); // single-piece messages never occupy a slot
    });
    it("kills the stream after piece count changed", () => {
      const r = new Reassembler();
      r.push(raw(1, 0, 3, 4));
      expect(() => r.push(raw(1, 1, 4, 4))).toThrow(FrameError);
      fresh(r, 1);
      expect(() => r.push(raw(1, 1, 3, 4))).toThrow(FrameError); // no stale partial to continue
    });
    it("kills the stream after a restart mid-message", () => {
      const r = new Reassembler();
      r.push(raw(1, 0, 3, 4));
      expect(() => r.push(raw(1, 0, 1, 4))).toThrow(FrameError);
      fresh(r, 1);
    });
    it("kills the stream after out-of-order pieces", () => {
      const r = new Reassembler();
      r.push(raw(1, 0, 3, 4));
      expect(() => r.push(raw(1, 2, 3, 4))).toThrow(FrameError);
      fresh(r, 1);
    });
    it("clear() drops partials", () => {
      const r = new Reassembler({ maxPartials: 1 });
      r.push(raw(1, 0, 2, 4));
      expect(() => r.push(raw(2, 0, 2, 4))).toThrow(FrameError);
      r.clear();
      expect(r.push(raw(2, 0, 2, 4))).toBeNull();
      expect(() => r.push(raw(1, 1, 2, 4))).toThrow(FrameError); // stream 1 was dropped
    });
  });
});
