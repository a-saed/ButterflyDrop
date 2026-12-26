export const PROTOCOL_VERSION = 2;
export const HEADER_SIZE = 16;
export const MAX_MESSAGE = 65536;
export const MAX_PAYLOAD = 65520;
export const KIND_CONTROL = 0x01;
export const KIND_CHUNK = 0x02;

export interface Header {
  version: number;
  kind: number;
  streamId: number;
  pieceIndex: number;
  pieceCount: number;
}

export class ProtocolVersionError extends Error {
  got: number;
  constructor(got: number) {
    super(`Unsupported protocol version ${got}`);
    this.name = "ProtocolVersionError";
    this.got = got;
  }
}

export class FrameError extends Error {
  constructor(message?: string) {
    super(message);
    this.name = "FrameError";
  }
}

export function encodeHeader(h: Header): Uint8Array {
  const out = new Uint8Array(HEADER_SIZE);
  const dv = new DataView(out.buffer);
  dv.setUint8(0, h.version);
  dv.setUint8(1, h.kind);
  dv.setUint16(2, 0, true);
  dv.setUint32(4, h.streamId, true);
  dv.setUint32(8, h.pieceIndex, true);
  dv.setUint32(12, h.pieceCount, true);
  return out;
}

export function encodePieces(kind: number, streamId: number, payload: Uint8Array): ArrayBuffer[] {
  const count = Math.max(1, Math.ceil(payload.length / MAX_PAYLOAD));
  const pieces: ArrayBuffer[] = [];
  for (let i = 0; i < count; i++) {
    const part = payload.subarray(i * MAX_PAYLOAD, (i + 1) * MAX_PAYLOAD);
    const buf = new Uint8Array(HEADER_SIZE + part.length);
    buf.set(
      encodeHeader({ version: PROTOCOL_VERSION, kind, streamId, pieceIndex: i, pieceCount: count }),
      0,
    );
    buf.set(part, HEADER_SIZE);
    pieces.push(buf.buffer);
  }
  return pieces;
}

export function encodeControl(
  frame: { t: string } & Record<string, unknown>,
  streamId: number,
): ArrayBuffer[] {
  return encodePieces(KIND_CONTROL, streamId, new TextEncoder().encode(JSON.stringify(frame)));
}

export function decodeHeader(buf: ArrayBuffer): Header & { payload: Uint8Array } {
  if (buf.byteLength < HEADER_SIZE) throw new FrameError("Frame shorter than header");
  const dv = new DataView(buf);
  const version = dv.getUint8(0);
  if (version !== PROTOCOL_VERSION) throw new ProtocolVersionError(version);
  return {
    version,
    kind: dv.getUint8(1),
    streamId: dv.getUint32(4, true),
    pieceIndex: dv.getUint32(8, true),
    pieceCount: dv.getUint32(12, true),
    payload: new Uint8Array(buf, HEADER_SIZE),
  };
}

interface PartialMessage {
  count: number;
  next: number;
  parts: Uint8Array[];
  size: number;
}

export interface ReassemblerOptions {
  maxMessageBytes?: number;
  maxPartials?: number;
}

export class Reassembler {
  private partials = new Map<string, PartialMessage>();
  private maxMessageBytes: number;
  private maxPartials: number;

  constructor(opts: ReassemblerOptions = {}) {
    this.maxMessageBytes = opts.maxMessageBytes ?? 16 * 1024 * 1024;
    this.maxPartials = opts.maxPartials ?? 64;
  }

  clear(): void {
    this.partials.clear();
  }

  push(buf: ArrayBuffer): { kind: number; streamId: number; payload: Uint8Array } | null {
    const h = decodeHeader(buf);
    const key = `${h.kind}:${h.streamId}`;
    const fail = (msg: string): never => {
      this.partials.delete(key);
      throw new FrameError(msg);
    };
    if (h.payload.length > MAX_PAYLOAD) fail("Piece payload too large");
    if (h.pieceCount < 1 || h.pieceIndex >= h.pieceCount) fail("Bad piece numbering");
    if (h.pieceCount === 1) {
      if (this.partials.has(key)) fail("Stream restarted mid-message");
      return { kind: h.kind, streamId: h.streamId, payload: h.payload };
    }
    let p = this.partials.get(key);
    if (!p) {
      if (h.pieceIndex !== 0) fail("Message started mid-way");
      // Smallest possible size of a message with this many pieces.
      if ((h.pieceCount - 1) * MAX_PAYLOAD >= this.maxMessageBytes) fail("Message too large");
      if (this.partials.size >= this.maxPartials) fail("Too many messages in flight");
      p = { count: h.pieceCount, next: 0, parts: [], size: 0 };
      this.partials.set(key, p);
    }
    if (h.pieceCount !== p.count) fail("Piece count changed");
    if (h.pieceIndex !== p.next) fail("Piece out of order");
    if (p.size + h.payload.length > this.maxMessageBytes) fail("Message too large");
    p.parts.push(h.payload);
    p.size += h.payload.length;
    p.next++;
    if (p.next < p.count) return null;
    this.partials.delete(key);
    const payload = new Uint8Array(p.size);
    let off = 0;
    for (const part of p.parts) {
      payload.set(part, off);
      off += part.length;
    }
    return { kind: h.kind, streamId: h.streamId, payload };
  }
}

export function decodeControl(payload: Uint8Array): { t: string } & Record<string, unknown> {
  let v: unknown;
  try {
    v = JSON.parse(new TextDecoder().decode(payload));
  } catch {
    throw new FrameError("Control frame is not valid JSON");
  }
  if (typeof v !== "object" || v === null || typeof (v as { t?: unknown }).t !== "string") {
    throw new FrameError("Control frame has no type");
  }
  return v as { t: string } & Record<string, unknown>;
}
