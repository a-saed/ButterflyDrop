import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Chunker } from "./fastcdc";

const KiB = 1024;
const MiB = 1024 * KiB;

// xorshift32: deliberately not the generator behind GEAR.
function seeded(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x >>> 24;
  }
  return out;
}

function chunk(data: Uint8Array, sliceSize: () => number = () => data.length): Uint8Array[] {
  const chunker = new Chunker();
  const out: Uint8Array[] = [];
  for (let at = 0; at < data.length; ) {
    const n = sliceSize();
    out.push(...chunker.push(data.subarray(at, at + n)));
    at += n;
  }
  const last = chunker.finish();
  if (last) out.push(last);
  return out;
}

const digest = (data: Uint8Array) => createHash("sha256").update(data).digest("base64url");
const hashes = (chunks: Uint8Array[]) => chunks.map(digest);

describe("Chunker", () => {
  it("split points don't depend on how input is fed", () => {
    const data = seeded(5 * MiB, 1);
    const whole = hashes(chunk(data));
    let x = 7;
    const randomSize = () => {
      x = (x * 48271) % 2147483647;
      // mostly tiny, sometimes up to 70 KB
      return 1 + (x % 4 === 0 ? x % 70_000 : x % 16);
    };
    expect(hashes(chunk(data, randomSize))).toEqual(whole);
    expect(hashes(chunk(data, () => 64 * KiB))).toEqual(whole);
    expect(digest(Buffer.concat(chunk(data)))).toBe(digest(data));
  });

  it("all chunks but the last are within 64 KiB–1 MiB, mean 200–450 KiB", () => {
    const sizes = chunk(seeded(32 * MiB, 2), () => MiB).map((c) => c.length);
    const full = sizes.slice(0, -1);
    expect(Math.min(...full)).toBeGreaterThanOrEqual(64 * KiB);
    expect(Math.max(...full)).toBeLessThanOrEqual(MiB);
    expect(sizes.at(-1)).toBeLessThanOrEqual(MiB);
    const mean = full.reduce((a, b) => a + b, 0) / full.length;
    expect(mean).toBeGreaterThan(200 * KiB);
    expect(mean).toBeLessThan(450 * KiB);
  });

  it("inserting 10 bytes in the middle changes at most 3 chunks", () => {
    const data = seeded(8 * MiB, 3);
    const edited = Buffer.concat([data.subarray(0, 4 * MiB), seeded(10, 4), data.subarray(4 * MiB)]);
    const before = new Set(hashes(chunk(data)));
    const changed = hashes(chunk(edited)).filter((h) => !before.has(h));
    expect(changed.length).toBeGreaterThan(0);
    expect(changed.length).toBeLessThanOrEqual(3);
  });

  it("all-zero input cuts at 1 MiB or earlier, consistently", () => {
    const sizes = chunk(new Uint8Array(5 * MiB + 1)).map((c) => c.length);
    expect(sizes).toEqual([MiB, MiB, MiB, MiB, MiB, 1]);
    expect(chunk(new Uint8Array(5 * MiB + 1), () => 4099).map((c) => c.length)).toEqual(sizes);
  });

  // Zeros never match either mask, so only the planted 3 bytes can cut. They were brute-forced
  // against the wire-format GEAR table.
  const planted = (length: number, at: number, bytes: number[]) => {
    const data = new Uint8Array(length);
    data.set(bytes, at);
    return chunk(data).map((c) => c.length);
  };

  it("starts hashing at exactly 64 KiB", () => {
    expect(planted(64 * KiB + 1000, 64 * KiB, [3, 46, 17])).toEqual([64 * KiB + 3, 997]);
  });

  it("switches to the 16-bit mask at exactly 256 KiB", () => {
    // These bytes match the 16-bit mask but not the 20-bit one.
    const bytes = [0, 241, 136];
    expect(planted(256 * KiB + 1000, 256 * KiB - 2, bytes)).toEqual([256 * KiB + 1, 999]);
    expect(planted(256 * KiB + 1000, 256 * KiB - 3, bytes)).toEqual([256 * KiB + 1000]);
  });

  it("returns chunks that do not alias the pushed buffer", () => {
    const data = seeded(2 * MiB, 5);
    const expected = hashes(chunk(data));
    const chunker = new Chunker();
    const reused = new Uint8Array(64 * KiB);
    const out: Uint8Array[] = [];
    for (let at = 0; at < data.length; at += reused.length) {
      reused.set(data.subarray(at, at + reused.length));
      out.push(...chunker.push(reused));
      reused.fill(0);
    }
    out.push(chunker.finish()!);
    expect(hashes(out)).toEqual(expected);
  });

  it("starts afresh after finish", () => {
    const data = seeded(2 * MiB, 6);
    const chunker = new Chunker();
    const run = () => hashes([...chunker.push(data), chunker.finish()!]);
    expect(run()).toEqual(run());
  });

  it("has nothing to finish on empty input", () => {
    const chunker = new Chunker();
    expect(chunker.push(new Uint8Array(0))).toEqual([]);
    expect(chunker.finish()).toBeNull();
  });
});
