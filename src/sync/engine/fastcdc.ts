// Chunk boundaries are wire format: every device must cut the same bytes the same way.
const MIN = 64 * 1024;
const TARGET = 256 * 1024;
const MAX = 1024 * 1024;
const MASK_BEFORE_TARGET = 0xfffff000;
const MASK_AFTER_TARGET = 0xffff0000;
const GEAR_SEED = 0x42445032;

function gearTable(seed: number): Uint32Array {
  let a = seed;
  return Uint32Array.from({ length: 256 }, () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  });
}

const GEAR = gearTable(GEAR_SEED);

export class Chunker {
  private readonly buf = new Uint8Array(MAX);
  private length = 0;
  private h = 0;

  push(data: Uint8Array): Uint8Array[] {
    const chunks: Uint8Array[] = [];
    let at = 0;
    while (at < data.length) {
      const take = this.scan(data, at);
      const end = at + Math.abs(take);
      this.buf.set(data.subarray(at, end), this.length);
      this.length += end - at;
      at = end;
      if (take < 0) chunks.push(this.cut());
    }
    return chunks;
  }

  finish(): Uint8Array | null {
    return this.length ? this.cut() : null;
  }

  // How many bytes from `at` belong to the current chunk; negative if the last of them ends it.
  private scan(data: Uint8Array, at: number): number {
    const room = Math.min(data.length - at, MAX - this.length);
    let h = this.h;
    for (let n = Math.max(0, MIN - this.length); n < room; n++) {
      h = ((h << 1) + GEAR[data[at + n]]) >>> 0;
      const mask = this.length + n < TARGET ? MASK_BEFORE_TARGET : MASK_AFTER_TARGET;
      if ((h & mask) === 0) return -(n + 1);
    }
    this.h = h;
    return this.length + room === MAX ? -room : room;
  }

  private cut(): Uint8Array {
    const chunk = this.buf.slice(0, this.length);
    this.length = 0;
    this.h = 0;
    return chunk;
  }
}
