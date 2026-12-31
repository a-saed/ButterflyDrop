import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ChangedError, NotEmptyError, NotFoundError } from "../engine/store";
import { MemoryChunkCache, MemoryStore } from "./memoryStore";

const bytes = (s: string) => new TextEncoder().encode(s);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

async function* source(...parts: string[]) {
  for (const p of parts) yield bytes(p);
}

async function text(store: MemoryStore, path: string): Promise<string> {
  return new Response(await store.read(path)).text();
}

async function listed(store: MemoryStore): Promise<string[]> {
  const out: string[] = [];
  for await (const item of store.list()) out.push(item.path);
  return out;
}

// A frozen clock: every write lands in the same millisecond.
const make = () => new MemoryStore(() => 1000);

describe("write", () => {
  it("creates parent dirs and returns what stat sees", async () => {
    const store = make();
    const observed = await store.write("a/b/c.txt", source("he", "llo"));
    expect(observed).toEqual({ size: 5, mtime: 1000 });
    expect(await store.stat("a/b/c.txt")).toEqual({ kind: "file", ...observed });
    expect(await store.stat("a/b")).toMatchObject({ kind: "dir", size: 0 });
    expect(await text(store, "a/b/c.txt")).toBe("hello");
    expect(store.files()).toEqual(
      new Map([
        ["a", "dir"],
        ["a/b", "dir"],
        ["a/b/c.txt", sha("hello")],
      ]),
    );
  });

  it("write is atomic: a failing chunk source leaves the old file", async () => {
    const store = make();
    store.userWrite("f", "old");
    const before = await store.stat("f");
    async function* broken() {
      yield bytes("new");
      throw new Error("link lost");
    }
    await expect(store.write("f", broken())).rejects.toThrow("link lost");
    await expect(store.write("d/g", broken())).rejects.toThrow("link lost");
    expect(await store.stat("f")).toEqual(before);
    expect(store.files()).toEqual(new Map([["f", sha("old")]]));
  });

  it("write with a stale expected throws ChangedError and changes nothing", async () => {
    const store = make();
    const stale = await store.write("f", source("one"));
    store.userWrite("f", "two"); // same size, same millisecond
    let consumed = false;
    async function* chunks() {
      consumed = true;
      yield bytes("peer");
    }
    await expect(store.write("f", chunks(), stale)).rejects.toThrow(ChangedError);
    await expect(store.write("gone", chunks(), stale)).rejects.toThrow(ChangedError);
    expect(consumed).toBe(false);
    expect(store.files()).toEqual(new Map([["f", sha("two")]]));
  });

  it("catches a user edit that lands while chunks stream in", async () => {
    const store = make();
    const expected = await store.write("f", source("one"));
    async function* chunks() {
      yield bytes("pe");
      store.userWrite("f", "two");
      yield bytes("er");
    }
    await expect(store.write("f", chunks(), expected)).rejects.toThrow(ChangedError);
    expect(await text(store, "f")).toBe("two");
  });

  it("expected null refuses to replace an existing file", async () => {
    const store = make();
    await store.write("f", source("one"), null);
    await expect(store.write("f", source("two"), null)).rejects.toThrow(ChangedError);
    expect(await text(store, "f")).toBe("one");
  });

  it("gives a deleted and recreated file a new mtime", async () => {
    const store = make();
    const first = await store.write("f", source("one"));
    store.userDelete("f");
    store.userWrite("f", "two");
    expect((await store.stat("f"))!.mtime).toBeGreaterThan(first.mtime);
  });

  it("refuses to write over a dir, under a file, or to a bad path", async () => {
    const store = make();
    store.userWrite("d/f", "x");
    for (const path of ["d", "d/f/g", "d/f/g/h", "", "/a", "a//b", "a/../b"]) {
      const failure = await store.write(path, source("y")).catch((e: unknown) => e);
      expect((failure as Error).constructor).toBe(Error);
      expect(() => store.userWrite(path, "y")).toThrow();
    }
    await expect(store.mkdir("d/f")).rejects.toThrow();
    expect(store.files()).toEqual(new Map([["d", "dir"], ["d/f", sha("x")]]));
  });

  it("copies the bytes in and out", async () => {
    const store = make();
    const buffer = bytes("aaa");
    async function* reused() {
      yield buffer;
      buffer.fill(98);
      yield buffer;
    }
    await store.write("f", reused());
    (await store.readRange("f", 0, 3)).fill(0);
    const { value } = await (await store.read("f")).getReader().read();
    value!.fill(0);
    const user = bytes("zz");
    store.userWrite("g", user);
    user.fill(0);
    expect(await text(store, "f")).toBe("aaabbb");
    expect(await text(store, "g")).toBe("zz");
  });
});

describe("read", () => {
  it("serves ranges and reports missing files", async () => {
    const store = make();
    store.userWrite("d/f", "abcdef");
    expect(await store.readRange("d/f", 2, 3)).toEqual(bytes("cde"));
    expect(await store.readRange("d/f", 4, 10)).toEqual(bytes("ef"));
    for (const path of ["nope", "d"]) {
      await expect(store.read(path)).rejects.toThrow(NotFoundError);
      await expect(store.readRange(path, 0, 1)).rejects.toThrow(NotFoundError);
    }
    expect(await store.stat("nope")).toBeNull();
  });

  it("failOn injects write and read errors", async () => {
    const store = make();
    store.userWrite("f", "x");
    store.failOn.read = (p) => (p === "f" ? new Error("unreadable") : null);
    store.failOn.write = () => new Error("quota");
    await expect(store.read("f")).rejects.toThrow("unreadable");
    await expect(store.readRange("f", 0, 1)).rejects.toThrow("unreadable");
    await expect(store.write("f", source("y"))).rejects.toThrow("quota");
    expect(store.files()).toEqual(new Map([["f", sha("x")]]));
  });
});

describe("list", () => {
  it("list reports parent dirs before their children", async () => {
    const store = make();
    store.userWrite("b/c/d", "1");
    store.userWrite("a b", "2");
    store.userWrite("a/z", "3");
    await store.mkdir("e/f");
    const paths = await listed(store);
    expect(paths.sort()).toEqual(["a", "a b", "a/z", "b", "b/c", "b/c/d", "e", "e/f"]);
    const order = await listed(store);
    for (const [i, path] of order.entries()) {
      const slash = path.lastIndexOf("/");
      if (slash > 0) expect(order.indexOf(path.slice(0, slash))).toBeLessThan(i);
    }
  });

  it("iterates a snapshot and lets other work run between entries", async () => {
    const store = make();
    store.userWrite("a", "1");
    store.userWrite("b", "2");
    let interleaved = false;
    const seen: string[] = [];
    queueMicrotask(() => {
      interleaved = true;
    });
    for await (const item of store.list()) {
      expect(interleaved).toBe(true);
      seen.push(item.path);
      if (item.path === "a") {
        store.userDelete("b");
        store.userWrite("c", "3");
      }
    }
    expect(seen).toEqual(["a", "b"]);
  });
});

describe("trash", () => {
  it("moves a file to the trash unless it changed", async () => {
    const store = make();
    const stale = await store.write("f", source("one"));
    store.userWrite("f", "two");
    await expect(store.trash("f", stale)).rejects.toThrow(ChangedError);
    expect(store.trashed).toEqual([]);
    await store.trash("f", (await store.stat("f"))!);
    expect(store.trashed).toEqual(["f"]);
    const [one, two] = ["one", "two"].map(sha);
    expect([one, two].map((hash) => store.isInTrash(hash))).toEqual([false, true]);
    const restore = store.wipe();
    expect(store.isInTrash(two)).toBe(false);
    restore();
    expect(store.isInTrash(two)).toBe(true);
    expect(store.files()).toEqual(new Map());
    await expect(store.trash("f", stale)).rejects.toThrow(ChangedError);
    await expect(store.trash("f")).rejects.toThrow(NotFoundError);
  });

  it("trash of a non-empty dir throws NotEmptyError", async () => {
    const store = make();
    store.userWrite("d/f", "x");
    await expect(store.trash("d")).rejects.toThrow(NotEmptyError);
    expect(store.files().size).toBe(2);
    await store.trash("d/f");
    await store.trash("d");
    expect(store.files()).toEqual(new Map());
    expect(store.trashed).toEqual(["d/f"]);
  });

  it("userDelete removes a dir with its children and nothing beside it", () => {
    const store = make();
    store.userWrite("d/e/f", "x");
    store.userWrite("d2", "y");
    store.userDelete("d");
    expect([...store.files().keys()]).toEqual(["d2"]);
    expect(() => store.userDelete("d")).toThrow();
  });
});

describe("on a case-insensitive disk", () => {
  const insensitive = () => Object.assign(make(), { caseInsensitive: true });

  it("only the exact name finds an entry, and nothing is written or made under another", async () => {
    const store = insensitive();
    store.userWrite("Dir/a.txt", "old");
    const before = store.files();
    const plain = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ name: "Error" });
    expect(await store.stat("Dir/A.txt")).toBeNull();
    await expect(store.read("Dir/A.txt")).rejects.toThrow(NotFoundError);
    await expect(store.trash("Dir/A.txt")).rejects.toThrow(NotFoundError);
    await plain(store.write("Dir/A.txt", source("new"), null));
    await plain(store.write("dir/b.txt", source("new")));
    await plain(store.mkdir("dir"));
    await plain(store.mkdir("dir/sub"));
    await plain(store.mkdir("Dir/A.TXT"));
    expect(store.files()).toEqual(before);
    await store.write("Dir/a.txt", source("new"));
    expect(await text(store, "Dir/a.txt")).toBe("new");
    await store.trash("Dir/a.txt");
    await store.write("Dir/A.txt", source("new"), null);
    expect([...store.files().keys()]).toEqual(["Dir", "Dir/A.txt"]);
  });

  it("a user can change the case of a name", () => {
    const store = insensitive();
    store.userWrite("Dir/a.txt", "x");
    store.userWrite("b.txt", "y");
    store.userMove("Dir", "dir");
    expect([...store.files().keys()].sort()).toEqual(["b.txt", "dir", "dir/a.txt"]);
    expect(() => store.userMove("b.txt", "DIR")).toThrow();
    expect([...store.files().keys()].sort()).toEqual(["b.txt", "dir", "dir/a.txt"]);
  });
});

describe("MemoryChunkCache", () => {
  it("stores copies and counts chunks", async () => {
    const cache = new MemoryChunkCache();
    const data = bytes("abc");
    await cache.put("h", data);
    await cache.put("h", data);
    data.fill(0);
    (await cache.get("h"))!.fill(0);
    expect(await cache.get("h")).toEqual(bytes("abc"));
    expect(await cache.has("h")).toBe(true);
    expect(cache.size).toBe(1);
    await cache.delete("h");
    expect([await cache.has("h"), await cache.get("h"), cache.size]).toEqual([false, null, 0]);
  });
});
