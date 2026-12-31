import "fake-indexeddb/auto";
import { nanoid } from "nanoid";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryChunkCache, MemoryStore } from "../testing/memoryStore";
import { applyPending, type ApplyDeps, type ApplyResult } from "./applier";
import { openFolderDb, type FolderDb } from "./folderDb";
import { hashFile, sha256, verifyChunk } from "./hasher";
import { conflictPath } from "./paths";
import { scanFolder, type ScanResult } from "./scanner";
import type { ChunkRef, Entry, Vv } from "./types";
import { compareVv } from "./versions";
import { WriteFailures } from "./writeFailures";

const F = "folder-1";
const opened: FolderDb[] = [];

afterEach(() => {
  for (const db of opened.splice(0)) db.close();
  vi.restoreAllMocks();
});

const bytes = (s: string) => new TextEncoder().encode(s);
const streamOf = (data: Uint8Array) => new Response(data as Uint8Array<ArrayBuffer>).body!;

function noise(length: number, seed: number): Uint8Array {
  let x = seed;
  return Uint8Array.from({ length }, () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return x >>> 24;
  });
}

/** Throws at the n-th change of the store, index or cache, just before or just after it; then nothing works. */
class Power {
  left = Infinity;
  after = false;
  off = false;

  guard<T extends object>(target: T, changes: string[]): T {
    return new Proxy(target, {
      get: (t, key) => {
        const value = Reflect.get(t, key) as unknown;
        if (typeof value !== "function") return value;
        const call = value.bind(t) as (...args: unknown[]) => unknown;
        if (!changes.includes(String(key))) {
          return (...args: unknown[]) => {
            if (this.off) throw new Error("power is off");
            return call(...args);
          };
        }
        return async (...args: unknown[]) => {
          if (this.off) throw new Error("power is off");
          const last = --this.left === 0;
          if (last && !this.after) this.fail();
          const result = await call(...args);
          if (last) this.fail();
          return result;
        };
      },
    });
  }

  private fail(): never {
    this.off = true;
    throw new Error("power is off");
  }
}

interface Device {
  id: string;
  db: FolderDb;
  store: MemoryStore;
  cache: MemoryChunkCache;
  clock: { now: number };
  power: Power;
  /** As the engine does it, but a folder that looks emptied is confirmed if files really are gone. */
  scan(): Promise<ScanResult>;
  scanOnce(): Promise<ScanResult>;
  apply(over?: Partial<ApplyDeps>): Promise<ApplyResult>;
  write(path: string, content: string | Uint8Array): void;
  entry(path: string): Promise<Entry | undefined>;
  offer(from: string, ...entries: Entry[]): Promise<void>;
  head(): Promise<number>;
  text(path: string): Promise<string | null>;
}

async function device(id: string, start = 1_000_000): Promise<Device> {
  const db = await openFolderDb(nanoid());
  opened.push(db);
  await db.updateFolder(F, () => ({
    folderId: F,
    name: "Photos",
    nameUpdatedAt: 1,
    nameUpdatedBy: id,
    createdBy: id,
    createdAt: 1,
    members: [],
    epoch: `epoch-${id}`,
    headSeq: 0,
    lastStamp: 0,
    scannedSeq: 0,
    status: "active",
  }));
  const clock = { now: start };
  const store = new MemoryStore(() => clock.now);
  const cache = new MemoryChunkCache();
  const power = new Power();
  const deps: ApplyDeps = {
    db: power.guard(db, ["commit", "setObserved", "dropPending", "setPendingError"]),
    store: power.guard(store, ["write", "mkdir", "trash"]),
    cache: power.guard(cache, ["put", "delete"]),
    me: id,
    now: () => clock.now,
    settle: async () => {},
  };
  let offers = 0;
  return {
    id,
    db,
    store,
    cache,
    clock,
    power,
    scanOnce: () => scanFolder(F, deps),
    scan: async () => {
      const result = await scanFolder(F, deps);
      if (!result.emptied) return result;
      const files = store.files();
      const live = [...(await db.allRows(F)).values()].filter((r) => !r.entry.deleted && r.entry.kind === "file");
      expect(live.filter((r) => !files.has(r.entry.path)).length).toBeGreaterThanOrEqual(3);
      return scanFolder(F, { ...deps, allowEmpty: true });
    },
    apply: (over) => applyPending(F, { ...deps, ...over }),
    write: (path, content) => {
      clock.now += 1;
      store.userWrite(path, content);
    },
    entry: async (path) => (await db.getRow(F, path))?.entry,
    offer: async (from, ...entries) => {
      if ((await db.getCursor(F, from)).epoch !== "offers") await db.resetCursor(F, from, "offers");
      expect(await db.receive(F, from, "offers", offers + 1, offers + 1, entries)).toBe(true);
      offers++;
    },
    head: async () => (await db.getFolder(F))!.headSeq,
    text: async (path) =>
      store.files().has(path) ? new Response(await store.read(path)).text() : null,
  };
}

/** Puts what `from` has journaled since the last call into `to`'s pending rows. */
async function ship(from: Device, to: Device, limit = Infinity): Promise<boolean> {
  const { epoch, headSeq } = (await from.db.getFolder(F))!;
  if ((await to.db.getCursor(F, from.id)).epoch !== epoch) await to.db.resetCursor(F, from.id, epoch);
  const { receivedUpTo } = await to.db.getCursor(F, from.id);
  if (receivedUpTo >= headSeq) return false;
  const rows = await from.db.journal(F, receivedUpTo, Math.min(limit, 100_000));
  const toSeq = rows.length === limit ? rows.at(-1)!.localSeq : headSeq;
  const entries = JSON.parse(JSON.stringify(rows.map((r) => r.entry))) as Entry[];
  return to.db.receive(F, from.id, epoch, receivedUpTo + 1, toSeq, entries);
}

async function serve(from: Device, ref: ChunkRef): Promise<Uint8Array | null> {
  for (const { path, offset, size } of await from.db.findChunk(F, ref.hash)) {
    const data = await from.store.readRange(path, offset, size).catch(() => null);
    if (data && (await verifyChunk(data, ref))) return data;
  }
  return null;
}

async function fetchMissing(to: Device, peers: Device[], { missing }: ApplyResult): Promise<number> {
  let fetched = 0;
  for (const { row, chunks } of missing) {
    const peer = peers.find((p) => p.id === row.peerId);
    for (const ref of chunks) {
      const data = peer && (await serve(peer, ref));
      if (!data || (await to.cache.has(ref.hash))) continue;
      await to.cache.put(ref.hash, data);
      fetched++;
    }
  }
  return fetched;
}

/** Applies, fetching missing chunks from the peers that offered them, until nothing more can be done. */
async function settle(to: Device, peers: Device[]) {
  let fetched = 0;
  const conflicts: string[] = [];
  for (let round = 0; round < 20; round++) {
    const result = await to.apply();
    conflicts.push(...result.conflicts);
    if (result.rescan) await to.scan();
    const got = await fetchMissing(to, peers, result);
    fetched += got;
    if (!result.rescan && got === 0) return { ...result, fetched, conflicts };
  }
  throw new Error("applying never settles");
}

/** Scans and exchanges everything between all devices until nobody has news. */
async function syncAll(...devices: Device[]) {
  for (let round = 0; round < 30; round++) {
    let news = false;
    for (const d of devices) {
      const before = await d.head();
      await d.scan();
      for (const from of devices) if (from !== d && (await ship(from, d))) news = true;
      await settle(d, devices);
      if ((await d.head()) !== before) news = true;
    }
    if (!news) return;
  }
  throw new Error("devices never settle");
}

async function expectConverged(...devices: Device[]) {
  const live = async (d: Device) =>
    new Map([...(await d.db.allRows(F))].filter(([, r]) => !r.entry.deleted).map(([p, r]) => [p, r.entry]));
  const sorted = <T>(m: Map<string, T>) => [...m].sort(([a], [b]) => (a < b ? -1 : 1));
  const [first] = devices;
  for (const d of devices) {
    expect(sorted(d.store.files())).toEqual(sorted(first.store.files()));
    expect(sorted(await live(d))).toEqual(sorted(await live(first)));
    expect([...(await live(d)).keys()].sort()).toEqual([...d.store.files().keys()].sort());
    expect(await d.db.listPending(F)).toEqual([]);
  }
}

async function file(path: string, content: string | Uint8Array, vv: Vv, over: Partial<Entry> = {}): Promise<Entry> {
  const hashed = await hashFile(streamOf(typeof content === "string" ? bytes(content) : content));
  return { path, kind: "file", mtime: 10, ...hashed, vv, modifiedBy: Object.keys(vv)[0], deleted: false, ...over };
}

const bare = { size: 0, hash: null, chunks: [] };
const tombstone = (path: string, vv: Vv, kind: Entry["kind"] = "file"): Entry => ({
  path, kind, ...bare, mtime: 10, vv, modifiedBy: Object.keys(vv)[0], deleted: true, deletedAt: 20,
});
const dir = (path: string, vv: Vv, mtime = 10): Entry => ({
  path, kind: "dir", ...bare, mtime, vv, modifiedBy: Object.keys(vv)[0], deleted: false,
});

async function cached(d: Device, ...contents: (string | Uint8Array)[]) {
  for (const content of contents) {
    const data = typeof content === "string" ? bytes(content) : content;
    const { chunks } = await hashFile(streamOf(data));
    let at = 0;
    for (const c of chunks) await d.cache.put(c.hash, data.subarray(at, (at += c.size)));
  }
}

const permutations = <T>(items: T[]): T[][] =>
  items.length < 2
    ? [items]
    : items.flatMap((x, i) => permutations(items.filter((_, j) => j !== i)).map((rest) => [x, ...rest]));

const copyOf = (x: Entry) => conflictPath(x, x.modifiedBy.slice(0, 6));

describe("applyPending: files", () => {
  it("applies a new file and keeps the sender's vv", async () => {
    const d = await device("me");
    const e = await file("a.txt", "hello", { peer: 7 });
    await d.offer("peer", e);
    await cached(d, "hello");
    expect(await d.apply()).toEqual({ applied: 1, conflicts: [], missing: [], rescan: false });
    expect(await d.text("a.txt")).toBe("hello");
    expect(await d.entry("a.txt")).toEqual(e);
    expect(await d.db.listPending(F)).toEqual([]);
    expect(d.cache.size).toBe(0);
  });

  it("applies an empty file", async () => {
    const d = await device("me");
    await d.offer("peer", await file("empty", "", { peer: 1 }));
    expect((await d.apply()).applied).toBe(1);
    expect(await d.text("empty")).toBe("");
  });

  it("our own write is not seen as an edit by the next scan", async () => {
    const d = await device("me");
    await d.offer("peer", dir("d", { peer: 1 }), await file("d/a.txt", "hello", { peer: 2 }));
    await cached(d, "hello");
    await d.apply();
    expect((await d.scan()).changed).toBe(0);
  });

  it("reports missing chunks once each, in file order, and leaves the store untouched", async () => {
    const d = await device("me");
    const block = new Uint8Array(1024 * 1024);
    const data = new Uint8Array(3 * block.length + 5);
    data.set(noise(5, 9), 3 * block.length);
    const e = await file("big", data, { peer: 1 });
    expect(e.chunks.length).toBeGreaterThan(new Set(e.chunks.map((c) => c.hash)).size);
    await d.offer("peer", e);
    const { missing, applied, rescan } = await d.apply();
    expect({ applied, rescan }).toEqual({ applied: 0, rescan: false });
    expect(missing).toHaveLength(1);
    expect(missing[0].row.entry).toEqual(e);
    expect(missing[0].chunks).toEqual([e.chunks[0], e.chunks.at(-1)]);
    expect(d.store.files().size).toBe(0);
    expect(await d.head()).toBe(0);
  });

  it("an edit asks only for the chunks that changed", async () => {
    const [a, b] = [await device("A"), await device("B")];
    const data = noise(3 * 1024 * 1024, 77);
    a.write("big", data);
    await syncAll(a, b);
    data[data.length - 1] ^= 1;
    a.write("big", data);
    await a.scan();
    await ship(a, b);
    expect((await settle(b, [a])).fetched).toBe(1);
    await expectConverged(a, b);
  });

  it("a move reuses local chunks: nothing missing, in either arrival order", async () => {
    for (const flip of [false, true]) {
      const d = await device("me");
      const old = await file("old", "content", { peer: 1 });
      await d.offer("peer", old);
      await cached(d, "content");
      await d.apply();
      const move = [{ ...old, path: "new/name", vv: { peer: 2 } }, tombstone("old", { peer: 3 })];
      for (const e of flip ? move.reverse() : move) await d.offer("peer", e);
      expect(await d.apply()).toMatchObject({ applied: 2, missing: [], rescan: false });
      expect(await d.text("new/name")).toBe("content");
      expect(await d.text("old")).toBeNull();
      expect(d.cache.size).toBe(0);
    }
  });

  it("two files that swap names need no chunks", async () => {
    const [a, b] = [await device("A"), await device("B")];
    a.write("x", "one");
    a.write("y", "two");
    await syncAll(a, b);
    a.write("x", "two");
    a.write("y", "one");
    await a.scan();
    await ship(a, b);
    expect((await settle(b, [])).missing).toEqual([]);
    await expectConverged(a, b);
  });

  it("a deleted file's chunks are cached for a file still waiting for others", async () => {
    const d = await device("me");
    const data = noise(3 * 1024 * 1024, 5);
    const old = await file("old", data, { peer: 1 });
    await d.offer("peer", old);
    await cached(d, data);
    await d.apply();
    const longer = new Uint8Array(data.length + 10);
    longer.set(data);
    const next = await file("new", longer, { peer: 2 });
    const kept = next.chunks.filter((c) => old.chunks.some((o) => o.hash === c.hash));
    await d.offer("peer", next, tombstone("old", { peer: 3 }));
    const { missing } = await d.apply();
    expect(missing[0].chunks).toEqual(next.chunks.slice(kept.length));
    expect(await d.text("old")).toBeNull();
    expect(d.cache.size).toBe(kept.length);
    await cached(d, longer);
    expect((await d.apply()).applied).toBe(1);
    expect(d.cache.size).toBe(0);
  });

  it("a full cache doesn't stop a delete", async () => {
    const d = await device("me");
    const old = await file("old", "content", { peer: 1 });
    await d.offer("peer", old);
    await cached(d, "content");
    await d.apply();
    vi.spyOn(d.cache, "put").mockRejectedValue(new Error("quota"));
    d.store.failOn.write = () => new Error("disk full");
    await d.offer("peer", { ...old, path: "new", vv: { peer: 2 } }, tombstone("old", { peer: 3 }));
    expect((await d.apply()).applied).toBe(1);
    expect(await d.text("old")).toBeNull();
  });

  it("a cached chunk stays while another pending row needs it", async () => {
    const d = await device("me");
    const data = noise(2 * 1024 * 1024, 3);
    const big = await file("z-big", data, { peer: 1 });
    const first = data.slice(0, big.chunks[0].size);
    await d.offer("peer", await file("a-small", first, { peer: 2 }), big);
    await d.cache.put(big.chunks[0].hash, first);
    expect((await d.apply()).applied).toBe(1);
    expect(await d.cache.has(big.chunks[0].hash)).toBe(true);
  });

  it("a corrupt local chunk is reported missing, not used", async () => {
    const d = await device("me");
    await d.offer("peer", await file("old", "content", { peer: 1 }));
    await cached(d, "content");
    await d.apply();
    d.write("old", "CONTENT");
    const copy = await file("copy", "content", { peer: 2 });
    await d.offer("peer", copy);
    const { missing, rescan } = await d.apply();
    expect(missing.map((m) => m.chunks)).toEqual([copy.chunks]);
    expect(rescan).toBe(true);
    expect(await d.text("copy")).toBeNull();
    expect((await d.db.listPending(F))[0].error).toBeUndefined();
  });

  it("a corrupt cached chunk is dropped and asked for again", async () => {
    const d = await device("me");
    const e = await file("a", "content", { peer: 1 });
    await d.offer("peer", e);
    await d.cache.put(e.chunks[0].hash, bytes("CONTENT"));
    expect((await d.apply()).missing[0].chunks).toEqual(e.chunks);
    expect(await d.cache.has(e.chunks[0].hash)).toBe(false);
    expect(d.store.files().size).toBe(0);
  });

  it("an entry whose hash or chunk list is wrong never replaces a file", async () => {
    const d = await device("me");
    const good = await file("a", "good", { peer: 1 });
    await d.offer("peer", good);
    await cached(d, "good");
    await d.apply();
    const halves = [bytes("ab"), bytes("cd")];
    const chunks = await Promise.all(halves.map(async (h) => ({ hash: await sha256(h), size: h.length })));
    const raw = halves.map((h) => crypto.subtle.digest("SHA-256", h as Uint8Array<ArrayBuffer>));
    const joined = new Uint8Array(await new Blob(await Promise.all(raw)).arrayBuffer());
    await cached(d, "bad", "ab", "cd");
    const wrongHash = { ...(await file("a", "bad", { peer: 2 })), hash: good.hash!.replace(/^./, "_") };
    const wrongCuts: Entry = { ...good, vv: { peer: 3 }, size: 4, chunks, hash: await sha256(joined) };
    for (const e of [wrongHash, wrongCuts]) {
      await d.offer("peer", e);
      expect((await d.apply()).applied).toBe(0);
      expect((await d.db.listPending(F))[0].error).toBeTruthy();
      expect(await d.text("a")).toBe("good");
      expect((await d.scan()).changed).toBe(0);
    }
  });

  it("a wrong chunk size gets an error, wherever the chunk is, and spoils nothing", async () => {
    for (const where of ["cache", "store"]) {
      const d = await device("me");
      const good = await file("old", "content", { peer: 1 });
      if (where === "store") await d.offer("peer", good);
      await cached(d, "content");
      await d.apply();
      const wrong = { ...good, path: "new", size: 9, chunks: [{ hash: good.chunks[0].hash, size: 9 }] };
      await d.offer("peer", wrong);
      expect(await d.apply()).toEqual({ applied: 0, conflicts: [], missing: [], rescan: false });
      expect((await d.db.listPending(F))[0].error).toContain("size");
      expect(await d.cache.has(good.chunks[0].hash)).toBe(where === "cache");
    }
  });

  it("a store that saves something else gets an error, and the bad file is not journaled", async () => {
    const d = await device("me");
    await d.offer("peer", await file("a", "content", { peer: 1 }));
    await cached(d, "content");
    const write = d.store.write.bind(d.store);
    vi.spyOn(d.store, "write").mockImplementationOnce((path, _, expected) =>
      write(path, (async function* () { yield bytes("garbage"); })(), expected),
    );
    expect((await d.apply()).applied).toBe(0);
    expect((await d.db.listPending(F))[0].error).toBeTruthy();
    await d.scan();
    expect(await d.head()).toBe(0);
    expect((await d.apply()).applied).toBe(1);
    expect(await d.text("a")).toBe("content");
  });

  it("one failing file doesn't stop the rest, and is retried on the next call", async () => {
    const d = await device("me");
    await d.offer("peer", await file("a", "1", { peer: 1 }), await file("b", "2", { peer: 2 }));
    await cached(d, "1", "2");
    d.store.failOn.write = (path) => (path === "a" ? new Error("disk full") : null);
    expect(await d.apply()).toMatchObject({ applied: 1, missing: [], rescan: false });
    expect((await d.db.listPending(F)).map((r) => r.error)).toEqual(["disk full"]);
    d.store.failOn = {};
    expect((await d.apply()).applied).toBe(1);
    expect(await d.db.listPending(F)).toEqual([]);
  });

  it("what lately failed is not tried again for a minute, unless it is another version", async () => {
    const d = await device("me");
    d.write("old", "x");
    await d.scan();
    const writeFailures = new WriteFailures(() => d.clock.now, () => {});
    const apply = () => d.apply({ writeFailures });
    const old = (await d.entry("old"))!;
    const gone: Entry = { ...old, deleted: true, deletedAt: 1, hash: null, chunks: [], size: 0, vv: { ...old.vv, peer: 1 } };
    const same = await file("new", "1", { peer: 2 });
    await cached(d, "1", "2");
    await d.offer("peer", gone, same, { ...same, path: "dir", kind: "dir", size: 0, hash: null, chunks: [] });
    await d.db.resetCursor(F, "other", "e");
    await d.db.receive(F, "other", "e", 1, 1, [same]);
    const fail = (name: "trash" | "mkdir" | "write") => vi.spyOn(d.store, name).mockRejectedValue(new Error(`no ${name}`));
    const calls = [fail("trash"), fail("mkdir"), fail("write")];
    const counts = () => calls.map((c) => c.mock.calls.length);
    const errors = async () => (await d.db.listPending(F)).map((r) => `${r.entry.path}: ${r.error}`);
    try {
      expect(await apply()).toMatchObject({ applied: 0, rescan: false });
      expect(counts()).toEqual([1, 1, 1]);
      const expected = ["new: no write", "dir: no mkdir", "new: no write", "old: no trash"];
      expect(await errors()).toEqual(expected);
      d.clock.now += 59_000;
      await apply();
      expect(counts()).toEqual([1, 1, 1]);
      expect(await errors()).toEqual(expected);
      await d.offer("peer", await file("new", "2", { peer: 3 }));
      await apply();
      expect(counts()).toEqual([1, 1, 2]);
      d.clock.now += 2000;
      await apply();
      expect(counts()).toEqual([2, 2, 3]);
      // An edit of the user's is noticed at once all the same.
      d.write("old", "edited");
      expect((await apply()).rescan).toBe(true);
    } finally {
      writeFailures.clear();
    }
  });

  it("the same path from several peers ends at the newest version", async () => {
    for (const [first, second] of [["B", "C"], ["C", "B"]]) {
      const d = await device("me");
      await d.offer(first, await file("a", "v1", { x: 1 }));
      const v2 = await file("a", "v2", { x: 2 });
      await cached(d, "v2");
      await d.db.resetCursor(F, second, "s");
      await d.db.receive(F, second, "s", 1, 1, [v2]);
      expect(await d.apply()).toMatchObject({ missing: [], conflicts: [], rescan: false });
      expect(await d.entry("a")).toEqual(v2);
      expect(await d.db.listPending(F)).toEqual([]);
    }
  });

  it("a version made obsolete by a delete from another peer is not reported missing", async () => {
    const d = await device("me");
    await d.offer("B", await file("a", "v1", { x: 1 }));
    await d.db.resetCursor(F, "C", "s");
    await d.db.receive(F, "C", "s", 1, 1, [tombstone("a", { x: 2 })]);
    expect((await d.apply()).missing).toEqual([]);
    expect(await d.db.listPending(F)).toEqual([]);
  });

  it("does not read the pending list again for each row", async () => {
    const d = await device("me");
    const entries = await Promise.all(Array.from({ length: 50 }, (_, i) => file(`f${i}`, `${i}`, { peer: i + 1 })));
    await d.offer("peer", ...entries);
    const list = vi.spyOn(d.db, "listPending");
    expect((await d.apply()).missing).toHaveLength(50);
    expect(list).toHaveBeenCalledTimes(1);
  });
});

describe("applyPending: edits not scanned yet", () => {
  async function withFile() {
    const d = await device("me");
    await d.offer("peer", await file("a", "v1", { peer: 1 }));
    await cached(d, "v1");
    await d.apply();
    return d;
  }

  it("a local edit made after the last scan is not overwritten", async () => {
    const d = await withFile();
    d.write("a", "mine");
    const v2 = await file("a", "v2", { peer: 2 });
    await d.offer("peer", v2);
    await cached(d, "v2");
    expect(await d.apply()).toMatchObject({ applied: 0, rescan: true });
    expect(await d.text("a")).toBe("mine");
    await d.scan();
    await d.apply();
    expect(await d.text("a")).toBe("mine");
    expect(await d.db.listPending(F)).toEqual([]);
  });

  it("nor when it lands during the write", async () => {
    const d = await withFile();
    await d.offer("peer", await file("a", "v2", { peer: 2 }));
    await cached(d, "v2");
    const get = d.cache.get.bind(d.cache);
    vi.spyOn(d.cache, "get").mockImplementationOnce(async (h) => {
      d.write("a", "mine");
      return get(h);
    });
    expect(await d.apply()).toMatchObject({ applied: 0, rescan: true });
    expect(await d.text("a")).toBe("mine");
  });

  it("nor is an edit trashed that lands just before the delete", async () => {
    for (const e of [tombstone("a", { peer: 2 }), dir("a", { peer: 2 })]) {
      const d = await withFile();
      await d.offer("peer", e);
      const stat = d.store.stat.bind(d.store);
      vi.spyOn(d.store, "stat").mockImplementationOnce(async (path) => {
        const found = await stat(path);
        d.write("a", "mine");
        return found;
      });
      expect(await d.apply()).toMatchObject({ applied: 0, rescan: true });
      expect(await d.text("a")).toBe("mine");
      expect(d.store.trashed).toEqual([]);
    }
  });

  it("a losing file edited since the scan is neither copied nor replaced", async () => {
    const d = await device("me", 5);
    d.write("a", "mine");
    await d.scan();
    d.write("a", "MINE");
    await d.offer("peer", await file("a", "theirs", { peer: 1 }, { mtime: 100 }));
    await cached(d, "theirs");
    expect(await d.apply()).toEqual({ applied: 0, conflicts: [], missing: [], rescan: true });
    expect([...d.store.files().keys()]).toEqual(["a"]);
    expect(await d.text("a")).toBe("MINE");
  });

  it("new local files, local deletes and stale metadata wait for a scan", async () => {
    const d = await withFile();
    const cases: [() => void, Entry][] = [
      [() => d.write("new", "mine"), await file("new", "v2", { peer: 2 })],
      [() => d.write("new", "mine"), tombstone("new", { peer: 3 })],
      [() => d.write("a", "xx"), await file("a", "v1", { peer: 4 })],
      [() => d.write("a", "xx"), tombstone("a", { peer: 5 })],
      [() => d.store.userDelete("a"), await file("a", "v2", { peer: 6 })],
    ];
    await cached(d, "v2");
    for (const [change, e] of cases) {
      change();
      const before = d.store.files();
      await d.offer("peer", e);
      expect(await d.apply()).toMatchObject({ applied: 0, rescan: true });
      expect(d.store.files()).toEqual(before);
    }
    expect(d.store.trashed).toEqual([]);
  });

  it("new metadata for the same content keeps observed and doesn't write", async () => {
    const d = await withFile();
    const before = (await d.db.getRow(F, "a"))!;
    const write = vi.spyOn(d.store, "write");
    const e = await file("a", "v1", { other: 3, peer: 1 }, { mtime: 99 });
    await d.offer("peer", e);
    expect((await d.apply()).applied).toBe(1);
    expect(write).not.toHaveBeenCalled();
    expect(await d.db.getRow(F, "a")).toMatchObject({ entry: e, observed: before.observed });
  });
});

describe("applyPending: conflicts", () => {
  /** A's version is older and loses to B's. */
  async function conflict() {
    const [a, b] = [await device("A", 1000), await device("B", 2000)];
    a.write("n.txt", "from A");
    b.write("n.txt", "from B");
    await a.scan();
    await b.scan();
    return { a, b, x: (await a.entry("n.txt"))!, w: (await b.entry("n.txt"))! };
  }

  it("losing side keeps its version as a conflict copy; winning side does nothing", async () => {
    const { a, b, x, w } = await conflict();
    await ship(a, b);
    expect(await settle(b, [])).toMatchObject({ applied: 0, conflicts: [], missing: [], rescan: false });
    expect(await b.entry("n.txt")).toEqual(w);
    expect([...b.store.files().keys()]).toEqual(["n.txt"]);
    expect(await b.db.listPending(F)).toEqual([]);

    await ship(b, a);
    const { conflicts } = await settle(a, [b]);
    expect(conflicts).toEqual([copyOf(x)]);
    expect(await a.text("n.txt")).toBe("from B");
    expect(await a.text(copyOf(x))).toBe("from A");
    expect(await a.entry("n.txt")).toEqual({ ...w, vv: { ...x.vv, ...w.vv } });
    const { mtime, size, hash, chunks } = x;
    expect(await a.entry(copyOf(x))).toMatchObject({ mtime, size, hash, chunks, modifiedBy: "A" });
    expect((await a.scan()).changed).toBe(0);
  });

  it("both devices and a third one end with the same two files", async () => {
    const { a, b, x } = await conflict();
    const c = await device("C");
    await ship(a, c);
    await settle(c, [a]);
    await syncAll(a, b, c);
    await expectConverged(a, b, c);
    expect([...c.store.files().keys()].sort()).toEqual([copyOf(x), "n.txt"].sort());
    expect([a, b, c].map((d) => d.cache.size)).toEqual([0, 0, 0]);
  });

  it("a three-way loop converges in all 6 arrival orders", async () => {
    const versions = [
      await file("p", "X", { a: 1 }, { mtime: 10 }),
      tombstone("p", { a: 2 }),
      await file("p", "Z", { b: 1 }, { mtime: 5 }),
    ];
    const all: Device[] = [];
    for (const [i, order] of permutations(versions).entries()) {
      const d = await device(`d${i}`);
      for (const e of order) {
        await d.offer("peer", e);
        await cached(d, "X", "Z");
        await d.apply();
        expect(await d.db.listPending(F)).toEqual([]);
      }
      for (const e of versions) for (const c of e.chunks) await d.cache.delete(c.hash);
      all.push(d);
    }
    for (const [i, a] of all.entries()) expect(await a.db.listPending(F), `order ${i}`).toEqual([]);
    await syncAll(...all);
    await expectConverged(...all);
    expect([...(all[0].store.files().values())].length).toBeGreaterThan(0);
  });

  it("the winner journals its unchanged entry again, once per pass, unless it supersedes the other", async () => {
    const d = await device("me");
    const w = await file("p", "W", { a: 2 }, { mtime: 50 });
    await d.offer("A", w);
    await cached(d, "W");
    await d.apply();
    const row = (await d.db.getRow(F, "p"))!;
    const receive = async (...losers: Entry[]) => {
      const before = await d.head();
      for (const [i, e] of losers.entries()) {
        await d.db.resetCursor(F, `P${i}`, "s");
        await d.db.receive(F, `P${i}`, "s", 1, 1, [e]);
      }
      expect(await d.apply()).toEqual({ applied: 0, conflicts: [], missing: [], rescan: false });
      expect(await d.db.listPending(F)).toEqual([]);
      const { localSeq, ...rest } = (await d.db.getRow(F, "p"))!;
      expect({ ...rest, localSeq: row.localSeq }).toEqual(row);
      expect(localSeq).toBe(await d.head());
      return (await d.head()) - before;
    };
    expect(await receive(await file("p", "old", { a: 1 }), w)).toBe(0);
    expect(await receive(await file("p", "X", { b: 1 }))).toBe(1);
    expect(await receive(await file("p", "X", { a: 2 }))).toBe(1);
    expect(await receive(await file("p", "X", { b: 1 }), await file("p", "Y", { c: 1 }))).toBe(1);
  });

  it("a version refused by a file that is then deleted still arrives", async () => {
    const { a, b } = await conflict();
    // B keeps its own, newer file and drops A's; before A hears of it, B's file is deleted.
    await ship(a, b);
    await settle(b, [a]);
    b.clock.now += 1;
    b.store.userDelete("n.txt");
    await syncAll(b, a);
    await expectConverged(a, b);
    expect(await b.text("n.txt")).toBe("from A");
  });

  it("the winner's entry never dominates the loser's until the conflict copy is committed", async () => {
    const { a, b, x } = await conflict();
    const commit = a.db.commit.bind(a.db);
    const copyExisted: boolean[] = [];
    vi.spyOn(a.db, "commit").mockImplementation(async (id, rows, o) => {
      if (rows.some((r) => r.entry.path === "n.txt" && compareVv(r.entry.vv, x.vv) === "a")) {
        copyExisted.push((await a.entry(copyOf(x)))?.hash === x.hash);
      }
      return commit(id, rows, o);
    });
    await ship(b, a);
    await settle(a, [b]);
    expect(copyExisted).toEqual([true]);
  });

  it("equal content from two devices makes no copy", async () => {
    const [a, b] = [await device("A", 1000), await device("B", 2000)];
    a.write("n.txt", "same");
    b.write("n.txt", "same");
    await syncAll(a, b);
    await expectConverged(a, b);
    expect([...a.store.files().keys()]).toEqual(["n.txt"]);
  });

  it("delete vs. edit keeps the edit on both sides", async () => {
    const [a, b] = [await device("A"), await device("B")];
    a.write("n.txt", "v1");
    await syncAll(a, b);
    a.store.userDelete("n.txt");
    b.write("n.txt", "v2");
    await a.scan();
    await b.scan();
    await ship(a, b);
    await ship(b, a);
    await settle(b, [a]);
    await settle(a, [b]);
    expect([await a.text("n.txt"), await b.text("n.txt")]).toEqual(["v2", "v2"]);
    await syncAll(a, b);
    await expectConverged(a, b);
  });

  it("crash after the conflict copy, before the overwrite: a rerun ends in the same state", async () => {
    const { a, b, x, w } = await conflict();
    await ship(b, a);
    await cached(a, "from B");
    a.store.failOn.write = (path) => (path === "n.txt" ? new Error("crash") : null);
    await a.apply();
    expect(await a.text("n.txt")).toBe("from A");
    expect(await a.entry("n.txt")).toEqual(x);
    expect(await a.text(copyOf(x))).toBe("from A");
    a.store.failOn = {};
    const copy = await a.entry(copyOf(x));
    expect((await a.apply()).applied).toBe(1);
    expect(await a.entry(copyOf(x))).toEqual(copy);
    expect((await a.entry("n.txt"))!.hash).toBe(w.hash);
    await syncAll(a, b);
    await expectConverged(a, b);
    expect(a.store.files().size).toBe(2);
  });

  it("different content at the copy's path is never overwritten", async () => {
    const { a, b, x } = await conflict();
    a.write(copyOf(x), "something else");
    await ship(b, a);
    await cached(a, "from B");
    expect(await a.apply()).toMatchObject({ applied: 0, conflicts: [], rescan: true });
    expect(await a.text(copyOf(x))).toBe("something else");
    expect(await a.text("n.txt")).toBe("from A");
    expect(await a.db.listPending(F)).toHaveLength(1);
    // Once it is known to belong there, the copy takes the next name.
    await a.scan();
    const second = conflictPath(x, "A", 2);
    expect(await a.apply()).toMatchObject({ applied: 1, conflicts: [second], rescan: false });
    expect(await a.text(copyOf(x))).toBe("something else");
    expect(await a.text(second)).toBe("from A");
    expect(await a.text("n.txt")).toBe("from B");
    await syncAll(a, b);
    await expectConverged(a, b);
    expect(a.store.files().size).toBe(3);
  });

  it("a crash after a second copy: a rerun ends in the same state, without a third", async () => {
    const { a, b, x } = await conflict();
    a.write(copyOf(x), "something else");
    await a.scan();
    await ship(b, a);
    await cached(a, "from B");
    a.store.failOn.write = (path) => (path === "n.txt" ? new Error("crash") : null);
    await a.apply();
    a.store.failOn = {};
    expect((await a.apply()).applied).toBe(1);
    await syncAll(a, b);
    await expectConverged(a, b);
    expect(a.store.files().size).toBe(3);
  });

  it("a row that would get more versions than a peer accepts gets an error, and nothing is changed", async () => {
    const { a, x } = await conflict();
    const others = Object.fromEntries(Array.from({ length: 1024 }, (_, i) => [`other ${i}`, 1]));
    await a.offer("peer", await file("n.txt", "from B", others, { mtime: 9e12 }));
    await cached(a, "from B");
    expect(await a.apply()).toMatchObject({ applied: 0, conflicts: [], rescan: false });
    expect((await a.db.listPending(F))[0].error).toBeTruthy();
    expect(await a.entry("n.txt")).toEqual(x);
    expect([...a.store.files().keys()]).toEqual(["n.txt"]);
  });

  it("a losing file whose bytes changed under the same size and time gets an error until it is edited", async () => {
    const { a, b } = await conflict();
    const real = a.store.readRange.bind(a.store);
    const spy = vi.spyOn(a.store, "readRange").mockImplementation(async (...args) => {
      const data = await real(...args);
      if (args[0] === "n.txt") data[0] ^= 1;
      return data;
    });
    await ship(b, a);
    await cached(a, "from B");
    for (let i = 0; i < 2; i++) {
      expect(await a.apply()).toMatchObject({ applied: 0, conflicts: [], rescan: true });
      expect((await a.db.listPending(F))[0].error).toContain("n.txt");
      expect((await a.scan()).changed).toBe(0);
    }
    spy.mockRestore();
    expect((await a.apply()).applied).toBe(1);
    expect(await a.db.listPending(F)).toEqual([]);
  });
});

describe("applyPending: a store that lost its files", () => {
  async function withFiles(...paths: string[]) {
    const d = await device("me");
    for (const p of paths) d.write(p, `mine ${p}`);
    await d.scan();
    return d;
  }
  const loser = (path: string) => file(path, `theirs ${path}`, { peer: 1 }, { mtime: 1 });

  it("a wipe is still noticed when losing versions of the lost files arrive", async () => {
    const d = await withFiles("b", "c", "d", "e");
    for (const p of ["b", "c", "d", "e"]) d.store.userDelete(p);
    await d.offer("peer", await file("a", "new", { peer: 2 }), ...(await Promise.all(["b", "c", "d", "e"].map(loser))));
    await cached(d, "new");
    expect(await d.apply()).toMatchObject({ applied: 1, rescan: true });
    expect(await d.db.listPending(F)).toHaveLength(4);
    const head = await d.head();
    expect(await d.scanOnce()).toMatchObject({ changed: 0, emptied: true });
    expect(await d.head()).toBe(head);
  });

  it("a wipe is still noticed when a new dir brings back its old parent", async () => {
    const d = await withFiles("p/x", "y", "z");
    for (const p of ["p", "y", "z"]) d.store.userDelete(p);
    await d.offer("peer", dir("p/q", { peer: 2 }));
    expect((await d.apply()).applied).toBe(1);
    expect([...d.store.files().keys()]).toEqual(["p", "p/q"]);
    expect(await d.scanOnce()).toMatchObject({ changed: 0, emptied: true });
  });

  it("a wipe is still noticed when a file that arrived after it is deleted again", async () => {
    const d = await withFiles("p/x", "y", "z");
    for (const p of ["p", "y", "z"]) d.store.userDelete(p);
    await d.offer("peer", await file("p/n", "new", { peer: 2 }));
    await cached(d, "new");
    expect((await d.apply()).applied).toBe(1);
    await d.offer("peer", tombstone("p/n", { peer: 3 }));
    expect((await d.apply()).applied).toBe(1);
    expect([...d.store.files().keys()]).toEqual(["p"]);
    expect(await d.scanOnce()).toMatchObject({ changed: 0, emptied: true });
  });

  it("a losing version waits for a scan when our file was edited", async () => {
    const d = await withFiles("b");
    d.write("b", "edited");
    await d.offer("peer", await loser("b"));
    expect(await d.apply()).toMatchObject({ applied: 0, rescan: true });
    expect(await d.db.listPending(F)).toHaveLength(1);
  });

  it("a file that was only announced again, or got new metadata, does not make deletes look like a wipe", async () => {
    const newMetadata = await file("b", "mine b", { peer: 1 }, { mtime: 9e12 });
    for (const e of [await loser("b"), newMetadata]) {
      const d = await withFiles("b", "c", "d", "e");
      await d.offer("peer", e);
      expect(await d.apply()).toMatchObject({ missing: [], rescan: false });
      expect(await d.head()).toBe(5);
      for (const p of ["c", "d", "e"]) d.store.userDelete(p);
      expect(await d.scanOnce()).toMatchObject({ changed: 3, emptied: false });
    }
  });

  it("a dir that was only kept or got new metadata keeps its contentSeq", async () => {
    for (const e of [dir("d", { peer: 1 }, 9e12), tombstone("d", { "epoch-me": 9e12 }, "dir")]) {
      const d = await withFiles("d/a");
      const { contentSeq } = (await d.db.getRow(F, "d"))!;
      await d.offer("peer", e);
      expect((await d.apply()).applied).toBe(1);
      expect(await d.db.getRow(F, "d")).toMatchObject({ localSeq: 3, contentSeq, entry: { deleted: false } });
    }
  });
});

describe("applyPending: folders and deletes", () => {
  it("a remote delete goes to the trash", async () => {
    const [a, b] = [await device("A"), await device("B")];
    a.write("d/e/n.txt", "v1");
    await syncAll(a, b);
    a.store.userDelete("d");
    await syncAll(a, b);
    await expectConverged(a, b);
    expect(b.store.files().size).toBe(0);
    expect(b.store.trashed).toEqual(["d/e/n.txt"]);
  });

  it("a delete of something we never had is journaled for third devices", async () => {
    const d = await device("me");
    const e = tombstone("a", { peer: 1 });
    await d.offer("peer", e);
    expect((await d.apply()).applied).toBe(1);
    expect(await d.entry("a")).toEqual(e);
  });

  it("a remote delete of a dir with a new local child keeps the child", async () => {
    const [a, b] = [await device("A"), await device("B")];
    a.write("d/old", "v1");
    await syncAll(a, b);
    a.store.userDelete("d");
    b.write("d/new", "mine");
    await syncAll(a, b);
    await expectConverged(a, b);
    expect([...a.store.files().keys()].sort()).toEqual(["d", "d/new"]);
  });

  it("a child not scanned yet also keeps the dir", async () => {
    const [a, b] = [await device("A"), await device("B")];
    a.store.mkdir("d");
    await syncAll(a, b);
    a.store.userDelete("d");
    await a.scan();
    await ship(a, b);
    b.write("d/new", "mine");
    expect(await b.apply()).toMatchObject({ applied: 0, rescan: true });
    await syncAll(a, b);
    await expectConverged(a, b);
    expect(await a.text("d/new")).toBe("mine");
  });

  it("a dir that holds only ignored files stays, instead of being retried for ever", async () => {
    const [a, b] = [await device("A"), await device("B")];
    a.write("d/x", "v1");
    await syncAll(a, b);
    b.write("d/.DS_Store", "junk");
    a.store.userDelete("d");
    await syncAll(a, b);
    expect(await b.db.listPending(F)).toEqual([]);
    expect([...b.store.files().keys()].sort()).toEqual(["d", "d/.DS_Store"]);
    expect([...a.store.files().keys()]).toEqual(["d"]);
  });

  it("a deleted dir with a file no scan can read gets an error, which goes once it can be read", async () => {
    const [a, b] = [await device("A"), await device("B")];
    a.write("d/x", "v1");
    await syncAll(a, b);
    b.write("d/locked", "mine");
    b.store.failOn.read = (path) => (path === "d/locked" ? new Error("denied") : null);
    a.store.userDelete("d");
    await a.scan();
    await ship(a, b);
    for (let i = 0; i < 2; i++) {
      expect((await b.apply()).rescan).toBe(true);
      const [row, ...others] = await b.db.listPending(F);
      expect(others).toEqual([]);
      expect(row.error).toMatch(/^d /);
      expect((await b.scan()).skipped).toEqual(["d/locked"]);
    }
    b.store.failOn = {};
    await syncAll(a, b);
    await expectConverged(a, b);
    expect(await a.text("d/locked")).toBe("mine");
  });

  it("a dir waits for a child whose delete failed", async () => {
    const [a, b] = [await device("A"), await device("B")];
    a.write("d/x", "v1");
    await syncAll(a, b);
    a.store.userDelete("d");
    await a.scan();
    await ship(a, b);
    vi.spyOn(b.store, "trash").mockRejectedValueOnce(new Error("busy"));
    expect((await b.apply()).applied).toBe(0);
    expect((await b.apply()).applied).toBe(2);
    expect(b.store.files().size).toBe(0);
  });

  it("a file and a dir at the same path converge from both sides", async () => {
    for (const dirFirst of [false, true]) {
      const [a, b] = [await device("A"), await device("B", 2_000_000)];
      a.write("p", "a file");
      b.write("p/child", "in a dir");
      await a.scan();
      await b.scan();
      const x = (await a.entry("p"))!;
      await syncAll(...(dirFirst ? [a, b] : [b, a]));
      await expectConverged(a, b);
      expect([...a.store.files().keys()].sort()).toEqual(["p", copyOf(x), "p/child"].sort());
      expect(await b.text(copyOf(x))).toBe("a file");
    }
  });

  it("a file replaced by a dir, and a dir by a file, need no copies", async () => {
    const [a, b] = [await device("A"), await device("B")];
    a.write("p", "one");
    a.write("q/child", "two");
    await syncAll(a, b);
    a.store.userDelete("p");
    a.write("p/child", "one");
    a.store.userDelete("q");
    a.write("q", "two");
    await a.scan();
    await ship(a, b);
    expect(await settle(b, [])).toMatchObject({ missing: [], conflicts: [] });
    await expectConverged(a, b);
    expect([...b.store.files().keys()].sort()).toEqual(["p", "p/child", "q"]);
  });

  it("a child arriving under a live file moves the file aside", async () => {
    const d = await device("me");
    const x = await file("p", "file", { a: 1 });
    await d.offer("A", x);
    await cached(d, "file", "child");
    await d.apply();
    await d.offer("A", await file("p/q/child", "child", { a: 2 }));
    await cached(d, "child");
    expect(await d.apply()).toMatchObject({ applied: 1, conflicts: [copyOf(x)], rescan: false });
    expect(await d.text(copyOf(x))).toBe("file");
    expect(await d.text("p/q/child")).toBe("child");
    const p = (await d.entry("p"))!;
    expect(p).toMatchObject({ kind: "dir", modifiedBy: "me", deleted: false });
    expect(compareVv(p.vv, x.vv)).toBe("a");
  });

  it("a file arriving where live children exist moves aside itself", async () => {
    const d = await device("me");
    await d.offer("A", dir("p", { a: 1 }), await file("p/child", "child", { a: 2 }));
    await cached(d, "child");
    await d.apply();
    const x = await file("p", "file", { a: 1, b: 1 }, { modifiedBy: "b" });
    await d.offer("A", x);
    await cached(d, "file");
    expect(await d.apply()).toMatchObject({ applied: 1, conflicts: [copyOf(x)], rescan: false });
    expect(await d.text(copyOf(x))).toBe("file");
    expect(await d.text("p/child")).toBe("child");
    expect(compareVv((await d.entry("p"))!.vv, x.vv)).toBe("a");
  });

  it("a dir whose entry comes after its children causes no new version", async () => {
    const d = await device("me");
    await d.offer("peer", await file("d/a", "x", { peer: 1 }));
    await cached(d, "x");
    await d.apply();
    const e = dir("d", { peer: 2 });
    await d.offer("peer", e);
    expect((await d.apply()).applied).toBe(1);
    expect(await d.entry("d")).toEqual(e);
    expect((await d.scan()).changed).toBe(0);
  });
});

describe("applyPending: power loss", () => {
  type Scenario = (a: Device, b: Device) => Promise<void>;
  const scenarios: Record<string, Scenario> = {
    "first sync": async (a) => {
      a.write("d/e/x", "1");
      a.write("y", "2");
      await a.store.mkdir("empty");
    },
    "conflict": async (a, b) => {
      b.write("n", "from B");
      a.write("n", "from A");
    },
    "file against dir": async (a, b) => {
      b.write("p", "file");
      a.write("p/child", "child");
    },
    "dir against file": async (a, b) => {
      b.write("p/child", "child");
      a.write("p", "file");
    },
    "edit, move and delete": async (a, b) => {
      for (const p of ["edit", "from", "gone/x", "swap"]) a.write(p, `old ${p}`);
      await syncAll(a, b);
      a.write("edit", "new");
      a.store.userDelete("from");
      a.write("to", "old from");
      a.store.userDelete("gone");
      a.store.userDelete("swap");
      a.write("swap/y", "old swap");
    },
  };

  for (const [name, prepare] of Object.entries(scenarios)) {
    for (const rescanFirst of [false, true]) {
      it(`${name}: every crash point converges${rescanFirst ? " when a scan runs first" : ""}`, async () => {
        let crashes = 0;
        for (const after of [false, true]) {
          for (let n = 1; ; n++) {
            const [a, b] = [await device("A", 2_000_000), await device("B")];
            await prepare(a, b);
            await a.scan();
            await b.scan();
            const contents = new Set([...a.store.files().values(), ...(await ownContents(b))]);
            await ship(a, b);
            b.power.left = n;
            b.power.after = after;
            await settle(b, [a]).catch(() => {});
            if (!b.power.off) break;
            crashes++;
            b.power.off = false;
            if (!rescanFirst) await b.apply();
            await syncAll(b, a);
            await expectConverged(a, b).catch((error: unknown) => {
              throw new Error(`crash ${after ? "after" : "before"} change ${n}`, { cause: error });
            });
            expect(new Set(a.store.files().values())).toEqual(contents);
          }
        }
        expect(crashes).toBeGreaterThanOrEqual(4);
      });
    }
  }

  /** What only B has made, and A must therefore end up with. */
  async function ownContents(b: Device) {
    const own = [...(await b.db.allRows(F)).values()].filter((r) => r.entry.modifiedBy === "B" && !r.entry.deleted);
    return own.map((r) => b.store.files().get(r.entry.path)!);
  }
});

describe("applyPending: random histories", () => {
  /** Edits, deletes, partial exchanges and crashes; then no content may be gone that nobody replaced. */
  async function history(seed: number, steps: number) {
    let s = seed * 7919 + 1;
    const random = (n: number) => {
      s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff;
      return (s >>> 8) % n;
    };
    const pick = <T>(items: T[]) => items[random(items.length)];
    const devices = [await device("A", 5000), await device("B", 5000 + random(200)), await device("C", 5000)];
    // Half of the histories have enough files for a wipe to be noticed.
    const roomy = seed % 2 === 0;
    const paths = ["p", "p/q", "p/q/r", "x", "d/y", ...(roomy ? ["k", "l", "d/m", "d/n", "o"] : [])];
    const alive = new Set<string>();
    let serial = 0;

    const replaced = (d: Device, path: string) => {
      for (const [p, hash] of d.store.files()) if (p === path || p.startsWith(`${path}/`)) alive.delete(hash);
    };
    /** The folder's disk is away for a while; the applier may run before anybody notices. */
    const wipe = async (d: Device) => {
      await d.scan();
      const rows = [...(await d.db.allRows(F)).values()].filter((r) => !r.entry.deleted);
      if (rows.filter((r) => r.entry.kind === "file").length < 3) return false;
      const { nodes } = d.store as unknown as { nodes: Map<string, unknown> };
      const before = new Map(nodes);
      nodes.clear();
      for (let n = random(4); n > 0; n--) {
        if (random(2) === 0) {
          const from = pick(devices.filter((x) => x !== d));
          const path = `${pick(["", "d/"])}new${serial}`;
          from.store.userWrite(path, `content ${serial++}`);
          alive.add(from.store.files().get(path)!);
          await from.scan();
        }
        for (const from of devices) if (from !== d && random(2) === 0) await ship(from, d);
        await fetchMissing(d, devices, await d.apply());
        await d.apply();
        // What has arrived since the wipe may go again, deleted by its sender or here.
        const arrived = [...d.store.files()].filter(([, hash]) => hash !== "dir").map(([path]) => path);
        if (arrived.length === 0 || random(2) === 0) continue;
        const path = pick(arrived);
        const by = pick(devices.filter((x) => x.store.files().get(path) === d.store.files().get(path)));
        replaced(by, path);
        by.store.userDelete(path);
        if (by === d) continue;
        await by.scan();
        await ship(by, d);
        await d.apply();
        if (!d.store.files().has(path)) remoteDeletes++;
      }
      const head = await d.head();
      expect((await d.scanOnce()).emptied).toBe(true);
      expect(await d.head()).toBe(head);
      for (const [path, node] of before) nodes.set(path, node);
      return true;
    };
    let wipes = 0;
    let remoteDeletes = 0;
    for (let i = 0; i < steps; i++) {
      const d = pick(devices);
      d.clock.now += random(40);
      if (roomy && random(8) === 0 && (await wipe(d))) wipes++;
      const action = random(12);
      if (action < 4) {
        const path = pick(paths);
        const parents = path.split("/").slice(0, -1).map((_, j, all) => all.slice(0, j + 1).join("/"));
        const inTheWay = parents.find((p) => d.store.files().get(p) !== "dir" && d.store.files().has(p));
        for (const p of [inTheWay, d.store.files().get(path) === "dir" ? path : undefined]) {
          if (p === undefined) continue;
          replaced(d, p);
          d.store.userDelete(p);
        }
        replaced(d, path);
        d.store.userWrite(path, `content ${serial++}`);
        alive.add(d.store.files().get(path)!);
      } else if (action < 6) {
        const present = [...d.store.files().keys()];
        if (present.length === 0) continue;
        const path = pick(present);
        replaced(d, path);
        d.store.userDelete(path);
      } else if (action < 8) {
        await d.scan();
      } else {
        const from = pick(devices.filter((x) => x !== d));
        await ship(from, d, 1 + random(4));
        if (random(3) === 0) {
          d.power.left = 1 + random(8);
          d.power.after = random(2) === 0;
        }
        // Applying without fetching leaves rows pending for later steps.
        await (random(3) === 0 ? d.apply() : settle(d, devices)).catch((error: unknown) => {
          if (!d.power.off) throw error;
        });
        d.power.left = Infinity;
        d.power.off = false;
      }
    }
    await syncAll(...devices);
    await expectConverged(...devices);
    const left = new Set(devices[0].store.files().values());
    expect([...alive].filter((hash) => !left.has(hash))).toEqual([]);
    for (const d of devices) d.db.close();
    return { wipes, remoteDeletes };
  }

  const from = Number(process.env.SEED ?? 1);
  const count = Number(process.env.SEEDS ?? 40);
  it("converge and lose nothing", { timeout: 600_000 }, async () => {
    const seen = { wipes: 0, remoteDeletes: 0 };
    for (let seed = from; seed < from + count; seed++) {
      const { wipes, remoteDeletes } = await history(seed, 30).catch((error: unknown) => {
        throw new Error(`seed ${seed}: ${String(error)}`, { cause: error });
      });
      seen.wipes += wipes;
      seen.remoteDeletes += remoteDeletes;
    }
    if (count >= 40) {
      expect(seen.wipes).toBeGreaterThan(10);
      expect(seen.remoteDeletes).toBeGreaterThan(0);
    }
  });
});
