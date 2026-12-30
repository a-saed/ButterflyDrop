import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { hashFile, sha256, verifyChunk } from "./hasher";

const EMPTY = "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU";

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

function stream(data: Uint8Array, pieceSize = data.length || 1): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= data.length) return controller.close();
      controller.enqueue(data.subarray(at, (at += pieceSize)));
    },
  });
}

const node = (data: Uint8Array) => createHash("sha256").update(data).digest();

describe("hashFile", () => {
  it("golden: chunk sizes and file hash are wire format", async () => {
    const result = await hashFile(stream(seeded(3 * 1024 * 1024, 0x1234), 100_000));
    expect(result.chunks.map((c) => c.size)).toEqual([
      475956, 242770, 497214, 280450, 368857, 334510, 193880, 296921, 99368, 313151, 42651,
    ]);
    expect(result.hash).toBe("8pkoab-gJ2ir0Gr6-Z0i3X6F90eR8hlN6rmRFpMKR-g");
  });

  it("describes every chunk and hashes the raw chunk hashes", async () => {
    const data = seeded(3 * 1024 * 1024, 9);
    const result = await hashFile(stream(data));
    expect(result.size).toBe(data.length);
    let at = 0;
    const raw: Buffer[] = [];
    for (const c of result.chunks) {
      const bytes = data.subarray(at, (at += c.size));
      raw.push(node(bytes));
      expect(c.hash).toBe(node(bytes).toString("base64url"));
    }
    expect(at).toBe(data.length);
    expect(result.hash).toBe(node(Buffer.concat(raw)).toString("base64url"));
    expect(await hashFile(stream(data, 4096))).toEqual(result);
  });

  it("empty file", async () => {
    expect(await hashFile(stream(new Uint8Array(0)))).toEqual({ size: 0, hash: EMPTY, chunks: [] });
  });

  it("passes on a read failure", async () => {
    const broken = new ReadableStream<Uint8Array>({ pull: (c) => c.error(new Error("disk gone")) });
    await expect(hashFile(broken)).rejects.toThrow("disk gone");
  });
});

describe("chunk verification", () => {
  it("hashes a view, not its whole buffer", async () => {
    const data = seeded(100, 11);
    expect(await sha256(data.subarray(10, 20))).toBe(node(data.slice(10, 20)).toString("base64url"));
    expect(await sha256(new Uint8Array(0))).toBe(EMPTY);
  });

  it("verifyChunk rejects one flipped bit and a wrong size", async () => {
    const data = seeded(1000, 12);
    const ref = { hash: await sha256(data), size: data.length };
    expect(await verifyChunk(data, ref)).toBe(true);
    expect(await verifyChunk(data, { ...ref, size: ref.size + 1 })).toBe(false);
    const flipped = data.slice();
    flipped[500] ^= 1;
    expect(await verifyChunk(flipped, ref)).toBe(false);
  });
});
