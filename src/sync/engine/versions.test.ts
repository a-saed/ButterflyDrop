import { describe, expect, it } from "vitest";
import type { Entry, Vv } from "./types";
import { bumpVv, compareVv, joinVv, resolve } from "./versions";

const file = (hash: string, over: Partial<Entry> = {}): Entry => ({
  path: "f", kind: "file", size: 1, mtime: 100, hash, chunks: [{ hash, size: 1 }],
  vv: { a: 1 }, modifiedBy: "a", deleted: false, ...over,
});
const dir = (over: Partial<Entry> = {}): Entry =>
  file("", { kind: "dir", size: 0, hash: null, chunks: [], ...over });
const tombstone = (over: Partial<Entry> = {}): Entry =>
  file("", { size: 0, hash: null, chunks: [], deleted: true, deletedAt: 500, mtime: 500, ...over });

describe("version vectors", () => {
  it("compares", () => {
    expect(compareVv({ a: 2, b: 1 }, { a: 1, b: 1 })).toBe("a");
    expect(compareVv({ a: 1 }, { a: 1, b: 1 })).toBe("b");
    expect(compareVv({ a: 1 }, { b: 1 })).toBe("concurrent");
    expect(compareVv({ a: 0 }, {})).toBe("equal");
  });
  it("bumps past the clock, the last stamp and the old counter", () => {
    expect(bumpVv({ me: 5 }, "me", 1000, 0)).toEqual({ vv: { me: 1000 }, stamp: 1000 });
    expect(bumpVv({ me: 5 }, "me", 3, 9)).toEqual({ vv: { me: 10 }, stamp: 10 });
    expect(bumpVv({ me: 20, b: 2 }, "me", 3, 9)).toEqual({ vv: { me: 21, b: 2 }, stamp: 21 });
  });
  it("joins to the greatest of each component", () => {
    expect(joinVv({ a: 2, b: 1 }, { b: 3, c: 1 })).toEqual({ a: 2, b: 3, c: 1 });
  });
  it("treats object-prototype names as ordinary epochs", () => {
    const a: Vv = JSON.parse('{"__proto__":2,"constructor":1}');
    const b: Vv = JSON.parse('{"__proto__":1}');
    expect(compareVv(a, b)).toBe("a");
    expect(compareVv(b, a)).toBe("b");
    expect(compareVv({}, JSON.parse('{"toString":1}'))).toBe("b");
    expect(Object.entries(joinVv(b, a))).toEqual([["__proto__", 2], ["constructor", 1]]);
    expect(Object.entries(bumpVv({}, "__proto__", 7, 0).vv)).toEqual([["__proto__", 7]]);
  });
});

describe("resolve", () => {
  it("takes unknown entries and follows vv dominance", () => {
    expect(resolve(null, file("h1"))).toBe("take");
    expect(resolve(file("h1"), file("h2", { vv: { a: 2 } }))).toBe("take");
    expect(resolve(file("h1", { vv: { a: 2 } }), file("h2"))).toBe("keep");
    expect(resolve(file("h1"), file("h1", { mtime: 999 }))).toBe("keep");
    expect(resolve(tombstone(), tombstone({ mtime: 999 }))).toBe("keep");
  });
  it("applies the tie-break to equal vv with different content", () => {
    expect(resolve(file("h1"), file("h2", { mtime: 101 }))).toBe("take-and-copy-local");
    expect(resolve(file("h2", { mtime: 101 }), file("h1"))).toBe("keep");
    expect(resolve(file("h1"), tombstone())).toBe("keep");
  });

  const other = { vv: { b: 1 }, modifiedBy: "b" };
  const kinds: Record<string, (o: Partial<Entry>) => Entry> = {
    h1: (o) => file("h1", o),
    h2: (o) => file("h2", o),
    h1later: (o) => file("h1", { mtime: 200, ...o }),
    dir: (o) => dir(o),
    tombstone: (o) => tombstone(o),
  };

  it("every concurrent pair resolves the same way from both sides", () => {
    const beats = new Set<string>();
    const names = Object.keys(kinds);
    for (const x of names) {
      for (const y of names) {
        if (x === y) continue;
        const a = kinds[x]({});
        const b = kinds[y](other);
        const fromA = resolve(a, b);
        const fromB = resolve(b, a);
        expect([fromA, fromB].filter((d) => d === "keep"), `${x} vs ${y}`).toHaveLength(1);
        const [winner, loser] = fromA === "keep" ? [x, y] : [y, x];
        beats.add(`${winner}>${loser}`);
        const lost = fromA === "keep" ? b : a;
        const won = fromA === "keep" ? a : b;
        const copies = lost.kind === "file" && !lost.deleted && (won.kind === "dir" || won.hash !== lost.hash);
        expect(fromA === "keep" ? fromB : fromA, `${x} vs ${y}`).toBe(copies ? "take-and-copy-local" : "take");
      }
    }
    for (const x of names)
      for (const y of names)
        for (const z of names)
          expect(beats.has(`${x}>${y}`) && beats.has(`${y}>${z}`) && beats.has(`${z}>${x}`), `${x} ${y} ${z}`)
            .toBe(false);
  });
  it("a dir beats a file, however new the file is", () => {
    const [d, f] = [dir(), file("h1", { ...other, mtime: 999 })];
    expect(resolve(d, f)).toBe("keep");
    expect(resolve(f, d)).toBe("take-and-copy-local");
  });
  it("a live entry beats a concurrent tombstone, however new the delete is", () => {
    for (const live of [file("h1"), dir()]) {
      const gone = tombstone({ ...other, mtime: 999, deletedAt: 999 });
      expect(resolve(live, gone)).toBe("keep");
      expect(resolve(gone, live)).toBe("take");
    }
  });
  it("on equal mtime the greater modifiedBy wins, whatever the hashes", () => {
    const [a, b] = [file("h2"), file("h1", other)];
    expect(resolve(a, b)).toBe("take-and-copy-local");
    expect(resolve(b, a)).toBe("keep");
  });
  it("same mtime and author, different hash: one side wins", () => {
    const a = file("h1", { vv: { a: 1 } });
    const b = file("h2", { vv: { b: 1 } });
    expect(resolve(a, b)).toBe("take-and-copy-local");
    expect(resolve(b, a)).toBe("keep");
  });
  it("concurrent but identical: both take", () => {
    for (const make of Object.values(kinds)) {
      const a = make({ vv: { a: 1 } });
      const b = make({ vv: { b: 1 } });
      expect(resolve(a, b)).toBe("take");
      expect(resolve(b, a)).toBe("take");
    }
  });
});
