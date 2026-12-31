import { describe, expect, it } from "vitest";
import { conflictPath, isIgnored, normalisePath } from "./paths";
import type { Entry } from "./types";

const file = (path: string): Entry => ({
  path, kind: "file", size: 1, mtime: Date.UTC(2026, 11, 30, 20, 5), hash: "Ab3dEfGhIj", chunks: [],
  vv: { a: 1 }, modifiedBy: "a", deleted: false,
});
const bytes = (s: string) => new TextEncoder().encode(s).length;

describe("normalisePath", () => {
  it("accepts relative paths and converts to NFC", () => {
    expect(normalisePath("a/b.txt")).toBe("a/b.txt");
    expect(normalisePath("cafe\u0301.txt")).toBe("caf\u00e9.txt");
    expect(normalisePath("...")).toBe("...");
    expect(normalisePath("\u{1f98b}.png")).toBe("\u{1f98b}.png");
  });
  it("refuses an absurdly long path before normalising it, which would take quadratic time", () => {
    const marks = "a" + "\u0301\u0316".repeat(200_000);
    const start = performance.now();
    expect(normalisePath(marks)).toBeNull();
    expect(performance.now() - start).toBeLessThan(1000);
  });
  it("refuses unsafe paths", () => {
    for (const bad of ["", "/a", "a/", "a//b", ".", "../a", "a/../b", "a\\b", "a\u0000b", "a\nb", "a\u007fb",
      "a\ud800b", "a\udc00", "x".repeat(256), "\u00e9".repeat(128), "a/".repeat(600) + "b"])
      expect(normalisePath(bad), JSON.stringify(bad)).toBeNull();
  });
  it("allows exactly 255 bytes per segment and 1024 per path", () => {
    expect(normalisePath("x".repeat(255))).not.toBeNull();
    const three = `${"x".repeat(255)}/`.repeat(3);
    const full = `${three}${"x".repeat(254)}/y`;
    expect(bytes(full)).toBe(1024);
    expect(normalisePath(full)).toBe(full);
    expect(normalisePath(`${full}y`)).toBeNull();
  });
});

describe("isIgnored", () => {
  it("matches the ignore list at any depth", () => {
    for (const p of [".DS_Store", "a/Thumbs.db", "a/desktop.ini", "x.tmp", "a/x.crdownload", "x.part",
      ".git", "x/.git/config", "node_modules/a/b.js"])
      expect(isIgnored(p), p).toBe(true);
    for (const p of ["notes.tmp.md", ".gitignore", "a/part", "my_node_modules/x", "tmp"])
      expect(isIgnored(p), p).toBe(false);
  });
});

describe("conflictPath", () => {
  const valid = (p: string) => expect(normalisePath(p)).toBe(p);

  it("names the copy from the loser's metadata", () => {
    expect(conflictPath(file("docs/a.tar.gz"), "k3Jx9a"))
      .toBe("docs/a.tar (conflict k3Jx9a 2026-12-30 20-05 Ab3dEf).gz");
    expect(conflictPath(file(".env"), "k3Jx9a")).toMatch(/^\.env \(conflict /);
    expect(conflictPath(file("a/Makefile"), "k3Jx9a")).toBe("a/Makefile (conflict k3Jx9a 2026-12-30 20-05 Ab3dEf)");
  });
  it("gives every further copy of the same loser its own name, also when there is no room for it", () => {
    expect(conflictPath(file("a.txt"), "k3Jx9a", 1)).toBe(conflictPath(file("a.txt"), "k3Jx9a"));
    expect(conflictPath(file("a.txt"), "k3Jx9a", 2)).toBe("a (conflict k3Jx9a 2026-12-30 20-05 Ab3dEf 2).txt");
    const long = [1, 2, 3].map((n) => conflictPath(file(`${"x".repeat(251)}.txt`), "k3Jx9a", n));
    long.forEach(valid);
    expect(new Set(long).size).toBe(3);
  });
  it("treats an extension over 32 bytes as part of the stem", () => {
    const name = `a.${"e".repeat(40)}`;
    expect(conflictPath(file(name), "k3Jx9a")).toBe(`${name} (conflict k3Jx9a 2026-12-30 20-05 Ab3dEf)`);
  });
  it("conflictPath of a 255-byte name, of a multi-byte name and of a 1020-byte path passes normalisePath", () => {
    const long = conflictPath(file(`${"x".repeat(251)}.txt`), "k3Jx9a");
    valid(long);
    expect(bytes(long)).toBe(255);
    expect(long.endsWith("Ab3dEf).txt")).toBe(true);

    const multi = conflictPath(file("\u{1f98b}".repeat(63)), "k3Jx9a");
    valid(multi);
    expect(multi).toMatch(/^(\u{1f98b})+ \(conflict /u);

    const dir = `${"d".repeat(250)}/`.repeat(4);
    const deep = conflictPath(file(`${dir}${"f".repeat(12)}.txt`), "k3Jx9a");
    expect(bytes(`${dir}${"f".repeat(12)}.txt`)).toBe(1020);
    valid(deep);
    // no room left beside those directories, so the copy goes to the root
    expect(deep).toBe(`${"f".repeat(12)} (conflict k3Jx9a 2026-12-30 20-05 Ab3dEf).txt`);
  });
  it("shortens the stem to keep the copy in a nearly full directory", () => {
    const dir = `${"d".repeat(240)}/`.repeat(4);
    const p = conflictPath(file(`${dir}${"f".repeat(50)}.txt`), "k3Jx9a");
    valid(p);
    expect(p.startsWith(`${dir}f`)).toBe(true);
    expect(bytes(p)).toBe(1024);
  });
});
