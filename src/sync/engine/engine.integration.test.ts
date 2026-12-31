import { describe, expect, it, vi } from "vitest";
import { randomB64url } from "../core/encoding";
import { createFakeChannelPair } from "../testing/fakeChannelPair";
import { makeRig, requestedBy, rigIdentity, setupRigs, type Rig } from "../testing/engineRig";
import type { MemoryStore } from "../testing/memoryStore";
import { SyncEngine, type FolderStatus } from "./engine";
import type { EngineFrame } from "./protocol";
import type { Entry, Member } from "./types";

setupRigs();
// Megabytes of real hashing and a real IndexedDB implementation, on machines of any speed.
vi.setConfig({ testTimeout: 60_000 });

const MiB = 1024 * 1024;

function noise(length: number, seed: number): Uint8Array {
  let x = seed;
  return Uint8Array.from({ length }, () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return x >>> 24;
  });
}

const status = (rig: Rig, i: number, folderId: string): FolderStatus =>
  rig.devices[i].engine.getSnapshot().find((f) => f.folderId === folderId)!;

/** Device 0's folder, shared with all others; nobody is connected yet. */
async function sharedFolder(n: number, o?: Parameters<typeof makeRig>[1]) {
  const rig = await makeRig(n, o);
  const F = await rig.run(rig.devices[0].engine.createFolder("Photos"));
  await rig.share(F, ...Array.from({ length: n - 1 }, (_, i) => i + 1));
  const stores = rig.devices.map((d) => d.store(F));
  const scan = (i: number) => rig.run(rig.devices[i].engine.scan(F));
  return { rig, F, stores, scan };
}

/** As `sharedFolder`, with `files` on every device and all devices connected in a line. */
async function syncedFolder(n: number, files: Record<string, string | Uint8Array>, o?: Parameters<typeof makeRig>[1]) {
  const s = await sharedFolder(n, o);
  for (const [path, data] of Object.entries(files)) s.stores[0].userWrite(path, data);
  for (let i = 1; i < n; i++) s.rig.connect(i - 1, i);
  await s.rig.settle();
  s.rig.expectConverged(s.F);
  expect(s.stores[0].files().size).toBeGreaterThanOrEqual(Object.keys(files).length);
  return s;
}

const quietErrors = () => vi.spyOn(console, "error").mockImplementation(() => {});
const framesOf = (rig: Rig, from: number, t: EngineFrame["t"]) =>
  rig.frames.filter((f) => f.from === from && f.frame.t === t).map((f) => f.frame);
const allUpToDate = (rig: Rig, F: string) =>
  rig.devices.forEach((_, i) => expect(status(rig, i, F).state, `device ${i}`).toBe("up-to-date"));

describe("syncing", () => {
  it("first sync copies files, folders and empty folders", async () => {
    const { rig, F, stores } = await sharedFolder(2);
    stores[0].userWrite("a.txt", "hello");
    stores[0].userWrite("sub/deep/b.bin", noise(3 * MiB, 1));
    stores[0].userWrite("empty.txt", "");
    await stores[0].mkdir("nothing here");
    stores[1].userWrite("mine.txt", "from the other side");
    await rig.settle();
    expect(status(rig, 0, F).state).toBe("offline");
    rig.connect(0, 1);
    await rig.settle();
    rig.expectConverged(F);
    expect([...stores[1].files().keys()].sort()).toEqual([
      "a.txt", "empty.txt", "mine.txt", "nothing here", "sub", "sub/deep", "sub/deep/b.bin",
    ]);
    allUpToDate(rig, F);
    expect(status(rig, 1, F)).toMatchObject({ name: "Photos", filesRemaining: 0, bytesRemaining: 0, bytesPerSec: 0 });
    expect(rig.devices[1].cache.size).toBe(0);
  });

  it("an edit moves only the changed chunks", async () => {
    const data = noise(8 * MiB, 2);
    const { rig, F, stores, scan } = await syncedFolder(2, { "big.bin": data });
    const before = rig.bytesSent(0, 1);
    expect(before).toBeGreaterThan(8 * MiB);
    const edited = new Uint8Array(data.length + 10);
    edited.set(data.subarray(0, 4 * MiB));
    edited.set(noise(10, 3), 4 * MiB);
    edited.set(data.subarray(4 * MiB), 4 * MiB + 10);
    stores[0].userWrite("big.bin", edited);
    await scan(0);
    await rig.settle();
    rig.expectConverged(F);
    expect(rig.bytesSent(0, 1) - before).toBeLessThan(3 * MiB);
  });

  it("a move sends no file data", async () => {
    const data = noise(2 * MiB, 4);
    const { rig, F, stores, scan } = await syncedFolder(2, { "old.bin": data });
    const asked = requestedBy(rig, 1).length;
    stores[0].userDelete("old.bin");
    stores[0].userWrite("moved/new.bin", data);
    await scan(0);
    await rig.settle();
    rig.expectConverged(F);
    expect(stores[1].files().has("moved/new.bin")).toBe(true);
    expect(requestedBy(rig, 1)).toHaveLength(asked);
  });

  it("delete, and concurrent delete vs. edit", async () => {
    const { rig, F, stores, scan } = await syncedFolder(2, { "a.txt": "a", "b.txt": "b", "c.txt": "c", "d.txt": "d" });
    stores[0].userDelete("a.txt");
    await scan(0);
    await rig.settle();
    expect(stores[1].files().has("a.txt")).toBe(false);
    expect(stores[1].trashed).toEqual(["a.txt"]);

    rig.disconnect(0, 1);
    await rig.settle();
    stores[0].userDelete("b.txt");
    stores[1].userWrite("b.txt", "b, edited");
    stores[0].userWrite("c.txt", "c, edited");
    stores[1].userDelete("c.txt");
    await Promise.all([scan(0), scan(1)]);
    rig.connect(0, 1);
    await rig.settle();
    rig.expectConverged(F);
    expect([...stores[0].files().keys()].sort()).toEqual(["b.txt", "c.txt", "d.txt"]);
    allUpToDate(rig, F);
  });

  it.each([[0, 1], [1, 0]])(
    "concurrent edits converge with exactly one conflict copy, whichever side connects first (%i, %i)",
    async (first, second) => {
      const { rig, F, stores, scan } = await syncedFolder(2, { "note.txt": "base" });
      rig.disconnect(0, 1);
      await rig.settle();
      stores[first].userWrite("note.txt", "one");
      await scan(first);
      stores[second].userWrite("note.txt", "two");
      await scan(second);
      rig.connect(first, second);
      await rig.settle();
      rig.expectConverged(F);
      const copies = [...stores[0].files().keys()].filter((p) => p.includes("(conflict "));
      expect(copies).toHaveLength(1);
      expect(stores[0].files().size).toBe(2);
      expect([...status(rig, 0, F).conflicts, ...status(rig, 1, F).conflicts]).toEqual(copies);
      allUpToDate(rig, F);
    },
  );

  it("three devices in a line converge (A–B–C, A and C never connected)", async () => {
    const { rig, F, stores, scan } = await syncedFolder(3, { "a.bin": noise(MiB, 5) });
    stores[2].userWrite("from-c.txt", "c");
    stores[0].userDelete("a.bin");
    await Promise.all([scan(0), scan(2)]);
    await rig.settle();
    rig.expectConverged(F);
    expect([...stores[0].files().keys()]).toEqual(["from-c.txt"]);
    allUpToDate(rig, F);
  });

  it("three devices converge after all three edit the same file offline", async () => {
    const { rig, F, stores, scan } = await syncedFolder(3, { "note.txt": "base" });
    rig.disconnect(0, 1);
    rig.disconnect(1, 2);
    await rig.settle();
    for (const i of [2, 0, 1]) {
      stores[i].userWrite("note.txt", `by ${i}`);
      await scan(i);
    }
    rig.connect(0, 1);
    rig.connect(1, 2);
    rig.connect(0, 2);
    await rig.settle();
    rig.expectConverged(F);
    expect(stores[0].files().size).toBe(3);
    allUpToDate(rig, F);
  });

  it("changes made while the index is being exchanged arrive", async () => {
    const { rig, F, stores } = await sharedFolder(2, { bytesPerMs: 200, latencyMs: 50 });
    for (let i = 0; i < 400; i++) stores[0].userWrite(`f${i}.txt`, `file ${i}`);
    rig.connect(0, 1);
    await rig.until(() => framesOf(rig, 0, "INDEX").length > 0);
    stores[0].userWrite("f0.txt", "changed");
    stores[0].userWrite("late.txt", "late");
    stores[0].userDelete("f399.txt");
    stores[1].userWrite("other.txt", "from the receiver");
    void rig.devices[0].engine.scan(F);
    void rig.devices[1].engine.scan(F);
    await rig.settle();
    rig.expectConverged(F);
    expect(stores[1].files().size).toBe(401);
    allUpToDate(rig, F);
  });

  it("a change committed while the index is being read is sent too", async () => {
    const { rig, F, stores, scan } = await syncedFolder(2, { "a.txt": "a" });
    const { db, engine } = rig.devices[0];
    const journal = db.journal.bind(db);
    const spy = vi.spyOn(db, "journal").mockImplementationOnce(async (...args) => {
      const rows = await journal(...args);
      stores[0].userWrite("late.txt", "late");
      await engine.scan(F);
      return rows;
    });
    stores[0].userWrite("b.txt", "b");
    await scan(0);
    await rig.settle();
    expect(spy).toHaveBeenCalled();
    rig.expectConverged(F);
    expect(stores[1].files().size).toBe(3);
  });

  it("a journal whose end was pruned still counts as complete", async () => {
    const rig = await makeRig(3);
    const F = await rig.run(rig.devices[0].engine.createFolder("Photos"));
    await rig.share(F, 1);
    const store = rig.devices[0].store(F);
    store.userWrite("a.txt", "a");
    rig.connect(0, 1);
    await rig.settle();
    store.userDelete("a.txt");
    await rig.run(rig.devices[0].engine.scan(F));
    await rig.settle();
    const { db, id } = rig.devices[0];
    expect(await rig.run(db.pruneTombstones(F, id, Date.now() + 91 * 24 * 3600_000))).toBe(1);
    await rig.share(F, 2);
    rig.connect(0, 2);
    await rig.settle();
    rig.expectConverged(F);
    expect(framesOf(rig, 0, "INDEX").at(-1)).toMatchObject({ entries: [], toSeq: 2 });
    expect(status(rig, 2, F).peers.find((p) => p.deviceId === id)?.state).toBe("up-to-date");
  });

  it("5 000 small files take a time in proportion", { timeout: 120_000 }, async () => {
    const { rig, F, stores } = await sharedFolder(2, { latencyMs: 5 });
    for (let i = 0; i < 5000; i++) stores[0].userWrite(`dir${i % 50}/f${i}.txt`, `file ${i}`);
    const lookups = vi.spyOn(rig.devices[1].cache, "has");
    const start = performance.now();
    rig.connect(0, 1);
    await rig.settle();
    expect(performance.now() - start).toBeLessThan(60_000);
    rig.expectConverged(F);
    expect(stores[1].files().size).toBe(5050);
    allUpToDate(rig, F);
    // A few passes over all files, not one per file.
    expect(lookups.mock.calls.length).toBeLessThan(12 * 5000);
  });
});

describe("interruptions", () => {
  /** Never asks for a chunk again that it has saved. */
  function watchRefetches(rig: Rig, i: number): () => void {
    const saved = new Map<string, number>();
    const { cache } = rig.devices[i];
    const put = cache.put.bind(cache);
    vi.spyOn(cache, "put").mockImplementation(async (hash, data) => {
      await put(hash, data);
      if (!saved.has(hash)) saved.set(hash, rig.frames.length);
    });
    return () => {
      rig.frames.forEach(({ from, frame }, at) => {
        if (from === i && frame.t === "CHUNK_REQ") expect(at).toBeLessThan(saved.get(frame.hash) ?? Infinity);
      });
      expect(saved.size).toBeGreaterThan(10);
    };
  }

  it("resumes across five drops without refetching a chunk it has", async () => {
    const { rig, F, stores } = await sharedFolder(2, { bytesPerMs: 10_000, latencyMs: 5 });
    stores[0].userWrite("big.bin", noise(20 * MiB, 6));
    const check = watchRefetches(rig, 1);
    for (let drop = 1; drop <= 5; drop++) {
      rig.connect(0, 1);
      await rig.until(() => rig.bytesSent(0, 1) > drop * 3 * MiB);
      expect(stores[1].files().size).toBe(0);
      rig.disconnect(0, 1);
      await rig.settle();
      expect(status(rig, 1, F).state).toBe("offline");
    }
    rig.connect(0, 1);
    await rig.settle();
    rig.expectConverged(F);
    check();
  });

  it("a restart mid-transfer resumes from pending and cache", async () => {
    const { rig, F, stores } = await sharedFolder(2, { bytesPerMs: 10_000, latencyMs: 5 });
    stores[0].userWrite("big.bin", noise(12 * MiB, 7));
    const check = watchRefetches(rig, 1);
    rig.connect(0, 1);
    await rig.until(() => rig.bytesSent(0, 1) > 5 * MiB);
    await rig.devices[1].restart();
    await rig.devices[0].restart();
    expect(rig.devices[1].cache.size).toBeGreaterThan(5);
    rig.connect(0, 1);
    await rig.settle();
    rig.expectConverged(F);
    check();
    allUpToDate(rig, F);
  });

  it("a silent peer's link is closed, and nothing keeps running", async () => {
    const errors = quietErrors();
    const { rig, stores } = await sharedFolder(2);
    stores[0].userWrite("a.bin", noise(MiB, 8));
    rig.devices[0].store = () => stores[0];
    vi.spyOn(stores[0], "readRange").mockReturnValue(new Promise(() => {}));
    rig.connect(0, 1);
    await rig.until(() => requestedBy(rig, 1).length > 0);
    await rig.elapse(59_000);
    expect(rig.link(0, 1)).toBeDefined();
    await rig.elapse(3000);
    expect(rig.link(0, 1)).toBeUndefined();
    expect(errors).toHaveBeenCalledTimes(1);
    await rig.settle();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a late peerDown of an old link does not end the new one", async () => {
    const { rig, F, stores, scan } = await syncedFolder(2, { "a.txt": "a" });
    const old = rig.link(0, 1)!;
    const down = vi.spyOn(rig.devices[0].engine, "peerDown");
    rig.connect(0, 1);
    await rig.settle();
    expect(old[0].readyState).toBe("closed");
    expect(down).toHaveBeenCalledTimes(1);
    stores[0].userWrite("b.txt", "b");
    await scan(0);
    await rig.settle();
    rig.expectConverged(F);
    allUpToDate(rig, F);
  });
});

describe("trouble with files", () => {
  it("one unwritable file doesn't block the rest", async () => {
    const { rig, F, stores } = await sharedFolder(2);
    for (const name of ["a", "bad", "c"]) stores[0].userWrite(`${name}.txt`, name);
    stores[1].failOn.write = (path) => (path === "bad.txt" ? new Error("no permission") : null);
    rig.connect(0, 1);
    await rig.settle();
    expect([...stores[1].files().keys()].sort()).toEqual(["a.txt", "c.txt"]);
    expect(status(rig, 1, F)).toMatchObject({
      state: "attention",
      attention: "errors",
      errors: [{ path: "bad.txt", message: "no permission" }],
    });
    // The sender must not claim that everything has arrived.
    expect(status(rig, 0, F).state).toBe("syncing");

    stores[1].failOn = {};
    rig.connect(0, 1);
    await rig.settle();
    rig.expectConverged(F);
    allUpToDate(rig, F);
  });

  it("a chunk the peer can't read is asked for again after a minute", async () => {
    const { rig, F, stores } = await sharedFolder(2);
    stores[0].userWrite("a.txt", "a");
    stores[0].userWrite("b.txt", "b");
    const read = stores[0].readRange.bind(stores[0]);
    const broken = vi.spyOn(stores[0], "readRange").mockImplementation(async (path, ...rest) => {
      if (path === "a.txt") throw new Error("busy");
      return read(path, ...rest);
    });
    rig.connect(0, 1);
    await rig.settle();
    expect([...stores[1].files().keys()]).toEqual(["b.txt"]);
    expect(status(rig, 1, F)).toMatchObject({ state: "attention", attention: "errors", errors: [{ path: "a.txt" }] });
    const asked = requestedBy(rig, 1).length;

    const states = new Set<string>();
    rig.devices[1].engine.subscribe(() => states.add(status(rig, 1, F).state));
    await rig.elapse(50_000);
    expect(requestedBy(rig, 1)).toHaveLength(asked);
    await rig.elapse(12_000);
    expect(requestedBy(rig, 1)).toHaveLength(asked + 1);
    // Still the same problem: the status must not flicker with every try.
    expect([...states]).toEqual([]);
    broken.mockRestore();
    await rig.elapse(62_000);
    await rig.settle();
    rig.expectConverged(F);
    allUpToDate(rig, F);
  });

  it("a chunk one peer can't supply comes from another", async () => {
    const { rig, F, stores } = await syncedFolder(3, { "a.bin": noise(MiB, 9) });
    rig.disconnect(1, 2);
    await rig.settle();
    stores[0].userWrite("b.bin", noise(2 * MiB, 10));
    await rig.run(rig.devices[0].engine.scan(F));
    await rig.settle();
    vi.spyOn(stores[0], "readRange").mockRejectedValue(new Error("gone"));
    rig.connect(0, 2);
    rig.connect(1, 2);
    await rig.settle();
    rig.expectConverged(F);
    allUpToDate(rig, F);
  });

  it("two peers share the work", async () => {
    const { rig, F, stores } = await syncedFolder(3, { "a.txt": "a" }, { bytesPerMs: 1000, latencyMs: 5 });
    rig.disconnect(1, 2);
    await rig.settle();
    stores[0].userWrite("b.bin", noise(16 * MiB, 11));
    await rig.run(rig.devices[0].engine.scan(F));
    await rig.settle();
    const before = rig.bytesSent(0, 2) + rig.bytesSent(1, 2);
    rig.connect(0, 2);
    rig.connect(1, 2);
    await rig.settle();
    rig.expectConverged(F);
    expect(rig.bytesSent(0, 2)).toBeGreaterThan(4 * MiB);
    expect(rig.bytesSent(0, 2) + rig.bytesSent(1, 2) - before).toBeLessThan(21 * MiB);
  });

  it("two peers don't send the same small files again after they were applied", async () => {
    const { rig, F, stores } = await syncedFolder(3, { "a.txt": "a" }, { latencyMs: 20 });
    rig.disconnect(1, 2);
    await rig.settle();
    for (let i = 0; i < 300; i++) stores[0].userWrite(`f${i}.txt`, `file ${i}`);
    await rig.run(rig.devices[0].engine.scan(F));
    await rig.settle();
    const before = requestedBy(rig, 2).length;
    rig.connect(0, 2);
    rig.connect(1, 2);
    await rig.settle();
    rig.expectConverged(F);
    expect(requestedBy(rig, 2).length - before).toBeLessThan(330);
  });

  it("a full disk shows, and is tried again only after a minute", async () => {
    const { rig, F, stores } = await sharedFolder(2);
    stores[0].userWrite("a.bin", noise(6 * MiB, 12));
    const full = vi.spyOn(rig.devices[1].cache, "put").mockRejectedValue(new DOMException("full", "QuotaExceededError"));
    rig.connect(0, 1);
    await rig.settle();
    expect(status(rig, 1, F)).toMatchObject({ state: "attention", attention: "store" });
    const asked = requestedBy(rig, 1).length;
    await rig.run(rig.devices[1].engine.scan(F));
    await rig.elapse(50_000);
    expect(requestedBy(rig, 1)).toHaveLength(asked);
    full.mockRestore();
    await rig.elapse(12_000);
    await rig.settle();
    rig.expectConverged(F);
    allUpToDate(rig, F);
  });

  it("a file here that no scan can read shows instead of holding the folder back silently", async () => {
    const { rig, F, stores, scan } = await syncedFolder(2, { "a.txt": "a", "b.txt": "b" });
    rig.disconnect(0, 1);
    await rig.settle();
    stores[1].userWrite("a.txt", "edited here");
    stores[1].failOn.read = (path) => (path === "a.txt" ? new Error("locked") : null);
    stores[0].userWrite("a.txt", "edited there");
    await scan(0);
    rig.connect(0, 1);
    await rig.settle();
    expect(status(rig, 1, F)).toMatchObject({ state: "attention", attention: "errors", errors: [{ path: "a.txt" }] });
    stores[1].failOn = {};
    await scan(1);
    await rig.settle();
    rig.expectConverged(F);
    expect(stores[0].files().size).toBe(3);
    allUpToDate(rig, F);
  });

  it.each(["a scan", "a new link"])("a folder that can't be opened doesn't hold up the others, until %s", async (retry) => {
    const errors = quietErrors();
    const rig = await makeRig(2);
    const F = await rig.run(rig.devices[0].engine.createFolder("Good"));
    const G = await rig.run(rig.devices[0].engine.createFolder("Bad"));
    rig.devices[1].beforeOpen = async (id) => {
      if (id === G) throw new Error("no access");
    };
    await rig.share(F, 1);
    await rig.share(G, 1);
    rig.devices[0].store(F).userWrite("f.txt", "f");
    rig.devices[0].store(G).userWrite("g.txt", "g");
    rig.connect(0, 1);
    await rig.settle();
    rig.expectConverged(F);
    expect(status(rig, 1, F).state).toBe("up-to-date");
    expect(status(rig, 1, G)).toMatchObject({ state: "attention", attention: "store" });
    expect(errors).toHaveBeenCalled();

    rig.devices[1].beforeOpen = undefined;
    if (retry === "a scan") await rig.run(rig.devices[1].engine.scan(G));
    else rig.connect(0, 1);
    await rig.settle();
    rig.expectConverged(G);
    allUpToDate(rig, G);
  });
});

describe("files that can't be written", () => {
  /** Device 1 can't write bad.bin: how often it tries, and how much of the content it reads for that. */
  async function unwritable() {
    const { rig, F, stores, scan } = await syncedFolder(2, { "a.txt": "a" });
    const error = new Error("no permission");
    const real = stores[1].write.bind(stores[1]);
    let tries = 0;
    let broken = true;
    vi.spyOn(stores[1], "write").mockImplementation(async (path, chunks, expected) => {
      if (path !== "bad.bin") return real(path, chunks, expected);
      tries++;
      if (!broken) return real(path, chunks, expected);
      for await (const chunk of chunks) void chunk;
      throw error;
    });
    stores[0].userWrite("bad.bin", noise(MiB, 50));
    await scan(0);
    await rig.settle();
    expect(tries).toBe(1);
    const expectError = () =>
      expect(status(rig, 1, F)).toMatchObject({
        state: "attention", attention: "errors", errors: [{ path: "bad.bin", message: "no permission" }],
      });
    expectError();
    return { rig, F, stores, scan, tries: () => tries, repair: () => (broken = false), expectError };
  }

  it("are not written again at every apply, but by itself after a minute", async () => {
    const { rig, F, stores, scan, tries, repair, expectError } = await unwritable();
    for (let i = 0; i < 5; i++) {
      stores[0].userWrite(`other ${i}`, "x");
      await scan(0);
      await rig.settle();
    }
    expect(stores[1].files().has("other 4")).toBe(true);
    expect(tries()).toBe(1);
    expectError();
    expect(status(rig, 0, F).state).toBe("syncing");
    await rig.elapse(61_000);
    await rig.settle();
    expect(tries()).toBe(2);
    expectError();
    repair();
    await rig.elapse(61_000);
    await rig.settle();
    expect(tries()).toBe(3);
    rig.expectConverged(F);
    allUpToDate(rig, F);
  });

  it("are retried after a minute although the clock was set back", async () => {
    const { rig, F, repair } = await unwritable();
    repair();
    rig.devices[1].clockAhead = -3_600_000;
    await rig.elapse(61_000);
    await rig.settle();
    rig.expectConverged(F);
  });

  it.each(["a scan the user asks for", "a new link", "a new version"])("are retried at once after %s", async (what) => {
    const { rig, F, stores, scan, tries, repair } = await unwritable();
    repair();
    if (what === "a new link") rig.connect(0, 1);
    else if (what === "a new version") {
      stores[0].userWrite("bad.bin", "better");
      await scan(0);
    } else await scan(1);
    await rig.settle();
    expect(tries()).toBe(2);
    rig.expectConverged(F);
    allUpToDate(rig, F);
  });

  it("don't hide that the store was wiped", async () => {
    const { rig, F, stores, scan } = await syncedFolder(2, { a: "1", b: "2", c: "3" });
    stores[1].failOn.write = () => new Error("no permission");
    stores[0].userWrite("a", "new");
    await scan(0);
    await rig.settle();
    expect(status(rig, 1, F).attention).toBe("errors");
    stores[1].wipe();
    // No scan here, only an apply.
    stores[0].userWrite("d", "4");
    await scan(0);
    await rig.settle();
    expect(status(rig, 1, F).attention).toBe("emptied");
    expect(stores[0].files().size).toBe(4);
  });

  it("don't hide a conflict", async () => {
    const { rig, F, stores, scan } = await syncedFolder(2, { "a.txt": "1", "b.txt": "2" });
    stores[1].failOn.write = (path) => (path.startsWith("a") ? new Error("no permission") : null);
    stores[0].userWrite("a.txt", "theirs");
    await scan(0);
    await rig.settle();
    stores[1].failOn = {};
    await rig.elapse(10);
    stores[1].userWrite("a.txt", "ours");
    // The apply that this leads to finds the edit.
    stores[0].userWrite("b.txt", "3");
    await scan(0);
    await rig.settle();
    rig.expectConverged(F);
    const texts = [...stores[0].files().keys()].map((p) => new TextDecoder().decode(stores[0].userRead(p)));
    expect(texts.sort()).toEqual(["3", "ours", "theirs"]);
    allUpToDate(rig, F);
  });
});

describe("a case-insensitive disk", () => {
  it.each([
    ["a file", "a.txt", "A.txt"],
    ["a folder", "Trip", "trip"],
  ])("a peer that changes the case of %s changes it here too", async (_, from, to) => {
    const { rig, F, stores, scan } = await syncedFolder(2, {
      "a.txt": "text", "Trip/x.bin": noise(MiB, 51), "Trip/sub/y.txt": "y", "z.txt": "z",
    });
    for (const s of stores) s.caseInsensitive = true;
    const before = new Set(stores[1].files().values());
    const asked = requestedBy(rig, 1).length;
    const elapsed = Date.now();
    stores[0].userMove(from, to);
    await scan(0);
    await rig.settle();
    expect(Date.now() - elapsed).toBeLessThan(30_000);
    rig.expectConverged(F);
    allUpToDate(rig, F);
    const files = stores[1].files();
    expect(files.has(to)).toBe(true);
    expect(files.has(from)).toBe(false);
    expect(new Set(files.values())).toEqual(before);
    expect(requestedBy(rig, 1)).toHaveLength(asked);
  });

  it("the rename is finished at once although the new name came long before the delete of the old", async () => {
    const { rig, F, stores, scan } = await syncedFolder(2, { "a.txt": "text", "b.txt": "b" });
    stores[1].caseInsensitive = true;
    stores[0].userWrite("A.txt", "text");
    await scan(0);
    await rig.settle();
    expect(status(rig, 1, F)).toMatchObject({ attention: "errors", errors: [{ path: "A.txt" }] });
    expect([...stores[1].files().keys()]).toEqual(["a.txt", "b.txt"]);
    stores[0].userDelete("a.txt");
    const at = Date.now();
    await scan(0);
    await rig.settle();
    expect(Date.now() - at).toBeLessThan(30_000);
    rig.expectConverged(F);
    allUpToDate(rig, F);
  });

  it("a peer's other file whose name differs only by case never replaces ours", async () => {
    const { rig, F, stores, scan } = await syncedFolder(2, { "a.txt": "ours" });
    stores[1].caseInsensitive = true;
    stores[0].userWrite("A.txt", "theirs");
    await scan(0);
    await rig.settle();
    for (const wait of [0, 61_000]) {
      await rig.elapse(wait);
      await rig.settle();
      expect(status(rig, 1, F)).toMatchObject({ attention: "errors", errors: [{ path: "A.txt" }] });
      const text = (i: number, path: string) => new TextDecoder().decode(stores[i].userRead(path));
      expect([...stores[1].files().keys()]).toEqual(["a.txt"]);
      expect([text(1, "a.txt"), text(0, "a.txt"), text(0, "A.txt")]).toEqual(["ours", "ours", "theirs"]);
      expect(stores[1].trashed).toEqual([]);
    }
  });
});

describe("status", () => {
  it("never says up to date while a change is unacknowledged", async () => {
    const { rig, F, stores } = await syncedFolder(2, { "a.txt": "a" }, { bytesPerMs: 500, latencyMs: 40 });
    const wrong: string[] = [];
    let writer = 0;
    rig.devices.forEach((d, i) =>
      d.engine.subscribe(() => {
        // The writer's index has the change by now, so "up to date" must mean that the other side has it.
        if (i !== writer || status(rig, i, F).state !== "up-to-date") return;
        if (JSON.stringify([...stores[0].files()].sort()) !== JSON.stringify([...stores[1].files()].sort())) {
          wrong.push(`device ${i}`);
        }
      }),
    );
    for (writer = 0; writer < 2; writer++) {
      for (let round = 0; round < 3; round++) {
        stores[writer].userWrite(`${writer}-${round}.bin`, noise(MiB, 20 + round));
        await rig.run(rig.devices[writer].engine.scan(F));
        await rig.until(() => status(rig, writer, F).state === "syncing");
        await rig.settle();
        allUpToDate(rig, F);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("reports progress at most four times a second, and the rate falls back to zero", async () => {
    const { rig, F, stores } = await sharedFolder(2, { bytesPerMs: 1000, latencyMs: 5 });
    stores[0].userWrite("big.bin", noise(10 * MiB, 13));
    const seen: { at: number; f: FolderStatus }[] = [];
    rig.devices[1].engine.subscribe(() => seen.push({ at: Date.now(), f: status(rig, 1, F) }));
    rig.connect(0, 1);
    await rig.settle();
    for (let i = 1; i < seen.length; i++) expect(seen[i].at - seen[i - 1].at).toBeGreaterThanOrEqual(250);
    const rates = seen.map((s) => s.f.bytesPerSec);
    expect(Math.max(...rates)).toBeGreaterThan(700_000);
    expect(Math.max(...rates)).toBeLessThan(1_300_000);
    expect(seen.some(({ f }) => f.filesRemaining === 1 && f.bytesRemaining > 0 && f.bytesRemaining < 9 * MiB)).toBe(true);
    expect(seen.filter(({ f }) => f.filesRemaining > 0 && f.state !== "syncing")).toEqual([]);
    expect(seen.at(-1)!.f).toMatchObject({ state: "up-to-date", bytesPerSec: 0, filesRemaining: 0 });
    const { engine } = rig.devices[1];
    expect(engine.getSnapshot()).toBe(engine.getSnapshot());
  });
});

describe("an emptied store", () => {
  const files = { "a.txt": "a", "b.txt": "b", "c.txt": "c", "d.txt": "d" };

  it("does not delete the folder elsewhere; confirmEmptied does", async () => {
    const { rig, F, stores, scan } = await syncedFolder(2, files);
    for (const path of Object.keys(files)) stores[1].userDelete(path);
    await scan(1);
    await rig.settle();
    expect(status(rig, 1, F)).toMatchObject({ state: "attention", attention: "emptied" });
    expect(stores[0].files().size).toBe(4);

    // Paused: remote changes wait, and neither a new file nor a restart ends it.
    stores[0].userWrite("e.txt", "e");
    await scan(0);
    stores[1].userWrite("mine.txt", "mine");
    await scan(1);
    await rig.settle();
    expect([...stores[1].files().keys()]).toEqual(["mine.txt"]);
    await rig.devices[1].restart();
    rig.connect(0, 1);
    await rig.settle();
    expect(status(rig, 1, F).attention).toBe("emptied");
    expect([...stores[0].files().keys()]).not.toContain("mine.txt");
    expect(stores[0].files().size).toBe(5);

    await rig.run(rig.devices[1].engine.confirmEmptied(F));
    await rig.settle();
    rig.expectConverged(F);
    expect([...stores[0].files().keys()].sort()).toEqual(["e.txt", "mine.txt"]);
    allUpToDate(rig, F);
  });

  it("goes on by itself when the files are back", async () => {
    const { rig, F, stores, scan } = await syncedFolder(2, files);
    for (const path of Object.keys(files)) stores[1].userDelete(path);
    await scan(1);
    stores[1].userWrite("a.txt", "a");
    stores[1].userWrite("b.txt", "b");
    await scan(1);
    await rig.settle();
    rig.expectConverged(F);
    expect([...stores[0].files().keys()].sort()).toEqual(["a.txt", "b.txt"]);
    allUpToDate(rig, F);
  });
});

describe("hostile or broken peers", () => {
  it("a malformed frame ends that session only", async () => {
    const errors = quietErrors();
    const { rig, F, stores, scan } = await syncedFolder(3, { "a.txt": "a" });
    rig.inject(0, 1, { t: "INDEX", folderId: F, entries: "nonsense" });
    rig.inject(0, 1, { t: "INDEX", folderId: F, entries: "more" });
    expect(errors).toHaveBeenCalledTimes(1);
    stores[1].userWrite("b.txt", "b");
    await scan(1);
    await rig.settle();
    expect(stores[2].files().has("b.txt")).toBe(true);
    expect(stores[0].files().has("b.txt")).toBe(false);
    expect(status(rig, 1, F).peers).toEqual([
      { deviceId: rig.devices[0].id, state: "disconnected", problem: "sent something this version doesn't understand" },
      { deviceId: rig.devices[2].id, state: "up-to-date" },
    ]);
    // Not even valid frames count until there is a new link.
    rig.inject(0, 1, { t: "HELLO", protocol: 2, folders: [] });
    rig.connect(0, 1);
    await rig.settle();
    rig.expectConverged(F);
    allUpToDate(rig, F);
    expect(status(rig, 1, F).peers.map((p) => p.problem)).toEqual([undefined, undefined]);
    // An ordinary end of the link is no problem.
    rig.disconnect(0, 1);
    await rig.settle();
    expect(status(rig, 1, F).peers[0]).toEqual({ deviceId: rig.devices[0].id, state: "disconnected" });
  });

  it("the reason stays through links that don't work", async () => {
    quietErrors();
    const { rig, F } = await sharedFolder(2);
    const problems = new Set<string | undefined>();
    // The other device's first frame on each link.
    rig.onSend = (from, _, what) => {
      if (from === 1 && what !== "chunk" && what.t === "HELLO") rig.inject(0, 1, { t: "HELLO", protocol: 3, folders: [] });
    };
    rig.connect(0, 1);
    await rig.settle();
    rig.devices[1].engine.subscribe(() => problems.add(status(rig, 1, F).peers[0].problem));
    rig.connect(0, 1);
    await rig.settle();
    expect(status(rig, 1, F).peers[0]).toMatchObject({ state: "disconnected", problem: expect.any(String) });
    expect(problems.has(undefined)).toBe(false);
  });

  it("an entry with a version of ours that we never issued is refused", async () => {
    const errors = quietErrors();
    const { rig, F, stores } = await syncedFolder(2, { "a.txt": "a" });
    const me = rig.devices[1].id;
    const { epoch: ours } = (await rig.run(rig.devices[1].db.getFolder(F)))!;
    const { epoch, headSeq } = (await rig.run(rig.devices[0].db.getFolder(F)))!;
    const index = (count: number): EngineFrame => {
      const entry: Entry = {
        path: "a.txt", kind: "file", size: 0, mtime: 1, hash: null, chunks: [],
        vv: { [ours]: count }, modifiedBy: me, deleted: true, deletedAt: 1,
      };
      return { t: "INDEX", folderId: F, epoch, fromSeq: headSeq + 1, toSeq: headSeq + 1, headSeq: headSeq + 1, entries: [entry] };
    };
    rig.inject(0, 1, index(Date.now() + 25 * 3600_000));
    await rig.settle();
    expect(errors).toHaveBeenCalledTimes(1);
    expect(status(rig, 1, F).peers[0].state).toBe("disconnected");
    expect(await rig.run(rig.devices[1].db.listPending(F))).toEqual([]);
    expect(stores[1].files().size).toBe(1);
  });

  it("an acknowledgement of something we never had is ignored", async () => {
    const { rig, F, stores } = await syncedFolder(2, { "a.txt": "a" });
    const { epoch, headSeq } = (await rig.run(rig.devices[0].db.getFolder(F)))!;
    rig.inject(1, 0, { t: "SYNCED", folderId: F, epoch, withSeq: headSeq + 1000 });
    rig.inject(1, 0, { t: "SYNCED", folderId: F, epoch: randomB64url(16), withSeq: headSeq });
    await rig.settle();
    vi.spyOn(stores[1], "write").mockRejectedValue(new Error("no"));
    stores[0].userWrite("b.txt", "b");
    await rig.run(rig.devices[0].engine.scan(F));
    await rig.settle();
    expect(status(rig, 0, F).state).toBe("syncing");
    const cursor = await rig.run(rig.devices[0].db.getCursor(F, rig.devices[1].id));
    expect(cursor).toMatchObject({ ackEpoch: epoch, ackedUpTo: headSeq });
  });

  it("an index batch that does not fit is asked for once more", async () => {
    const { rig, F, stores, scan } = await syncedFolder(2, { "a.txt": "a" });
    const { epoch, headSeq } = (await rig.run(rig.devices[0].db.getFolder(F)))!;
    const asked = framesOf(rig, 1, "INDEX_REQ").length;
    const gap = { t: "INDEX", folderId: F, epoch, fromSeq: headSeq + 5, toSeq: headSeq + 5, headSeq: headSeq + 5, entries: [] };
    rig.inject(0, 1, gap);
    rig.inject(0, 1, gap);
    await rig.settle();
    expect(framesOf(rig, 1, "INDEX_REQ")).toHaveLength(asked + 1);
    stores[0].userWrite("b.txt", "b");
    await scan(0);
    await rig.settle();
    rig.expectConverged(F);
    allUpToDate(rig, F);
  });

  it("a member removed while connected gets no more chunks", async () => {
    const { rig, F, stores } = await sharedFolder(2, { bytesPerMs: 2000, latencyMs: 5 });
    stores[0].userWrite("big.bin", noise(12 * MiB, 14));
    rig.connect(0, 1);
    await rig.until(() => rig.bytesSent(0, 1) > 3 * MiB);
    const [a, b] = rig.devices;
    await rig.run(
      a.db.updateFolder(F, (f) => ({
        ...f!,
        members: f!.members.map((m) => (m.deviceId === b.id ? { ...m, removedAt: Date.now() } : m)),
      })),
    );
    await rig.run(a.engine.reloadFolders());
    const sent = rig.bytesSent(0, 1);
    stores[0].userWrite("secret.txt", "secret");
    await rig.run(a.engine.scan(F));
    await rig.elapse(5000);
    // At most the chunk that was on its way.
    expect(rig.bytesSent(0, 1) - sent).toBeLessThan(1.1 * MiB);
    expect(framesOf(rig, 0, "HELLO").at(-1)).toMatchObject({ folders: [] });
    expect(JSON.stringify(rig.frames)).not.toContain("secret.txt");
    rig.disconnect(0, 1);
    await rig.settle();
  });
});

describe("folders", () => {
  it("what a removed member offered no longer holds the folder back", async () => {
    const { rig, F, stores } = await sharedFolder(2);
    stores[0].userWrite("bad.txt", "bad");
    stores[1].failOn.write = () => new Error("no permission");
    rig.connect(0, 1);
    await rig.settle();
    expect(status(rig, 1, F).attention).toBe("errors");
    const { db, engine } = rig.devices[1];
    await rig.run(
      db.updateFolder(F, (f) => ({
        ...f!,
        members: f!.members.map((m) => (m.deviceId === rig.devices[0].id ? { ...m, removedAt: Date.now() } : m)),
      })),
    );
    await rig.run(engine.reloadFolders());
    await rig.settle();
    expect(status(rig, 1, F)).toMatchObject({ state: "offline", errors: [], peers: [] });
    expect(await rig.run(db.listPending(F))).toEqual([]);
  });

  it("a folder shared while connected starts to sync, and HELLO lists only what the peer is in", async () => {
    const { rig, F, stores } = await syncedFolder(2, { "a.txt": "a" });
    const { engine } = rig.devices[0];
    const G = await rig.run(engine.createFolder("Private"));
    rig.devices[0].store(G).userWrite("g.txt", "g");
    await rig.run(engine.scan(G));
    await rig.settle();
    expect(JSON.stringify(rig.frames)).not.toContain(G);
    const asked = framesOf(rig, 1, "INDEX_REQ").length;
    await rig.share(G, 1);
    await rig.settle();
    rig.expectConverged(G);
    rig.expectConverged(F);
    allUpToDate(rig, G);
    // F's exchange goes on as it was.
    expect(framesOf(rig, 1, "INDEX_REQ")).toHaveLength(asked + 1);
    expect(stores[1].files().size).toBe(1);
  });

  it("a chunk request does not wait for a long apply", async () => {
    const { rig, F, stores, scan } = await syncedFolder(2, { "a.txt": "a" });
    stores[1].userWrite("wanted.txt", "wanted");
    stores[0].userWrite("slow.txt", "slow");
    let finish = () => {};
    const write = stores[1].write.bind(stores[1]);
    vi.spyOn(stores[1], "write").mockImplementation(async (...args) => {
      await new Promise<void>((resolve) => (finish = resolve));
      return write(...args);
    });
    await scan(1);
    await scan(0);
    await rig.until(() => stores[0].files().has("wanted.txt"));
    expect(stores[1].files().has("slow.txt")).toBe(false);
    await rig.elapse(100);
    finish();
    await rig.settle();
    rig.expectConverged(F);
  });

  it("frames of other protocols are left alone, and unknown folders throw", async () => {
    const rig = await makeRig(1);
    const { engine } = rig.devices[0];
    expect(engine.onFrame("x", { t: "SPEED_READY" })).toBe(false);
    expect(engine.onFrame("x", { t: "toString" })).toBe(false);
    expect(engine.onFrame("x", { t: "FOLDER_ACCEPT", folderId: "f".repeat(22) })).toBe(false);
    expect(engine.onFrame("x", { t: "HELLO" })).toBe(true);
    expect(engine.onChunk("x", 1, new Uint8Array(1))).toBe(false);
    await expect(engine.scan("nope")).rejects.toThrow("unknown folder");
    await expect(engine.createFolder("  ")).rejects.toThrow("name");
  });
});

/** Adds or removes device j in device i's copy of the folder. */
async function setMember(rig: Rig, i: number, F: string, j: number, active: boolean): Promise<void> {
  const { db, engine } = rig.devices[i];
  const edit = (m: Member): Member =>
    m.deviceId === rig.devices[j].id ? { ...m, removedAt: active ? undefined : Date.now() } : m;
  await rig.run(db.updateFolder(F, (f) => ({ ...f!, members: f!.members.map(edit) })));
  await rig.run(engine.reloadFolders());
}

/** Holds up every call of `target[key]` until `open` is called. */
function gate<T extends object, K extends keyof T>(target: T, key: K) {
  const real = (target[key] as (...a: unknown[]) => Promise<unknown>).bind(target);
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));
  const calls: unknown[][] = [];
  target[key] = (async (...args: unknown[]) => {
    calls.push(args);
    await opened;
    return real(...args);
  }) as T[K];
  return { open: () => open(), calls };
}

describe("review findings", () => {
  it("a folder is not up to date while a file offered by an absent peer is missing", async () => {
    const { rig, F, stores } = await sharedFolder(3, { bytesPerMs: 2000, latencyMs: 5 });
    rig.connect(1, 2);
    await rig.settle();
    stores[0].userWrite("big.bin", noise(12 * MiB, 30));
    rig.connect(0, 1);
    await rig.until(() => rig.bytesSent(0, 1) > 3 * MiB);
    rig.disconnect(0, 1);
    await rig.settle();
    expect(status(rig, 1, F)).toMatchObject({ state: "syncing", filesRemaining: 1 });
    rig.disconnect(1, 2);
    await rig.settle();
    expect(status(rig, 1, F).state).toBe("offline");
    rig.connect(0, 1);
    rig.connect(1, 2);
    await rig.settle();
    rig.expectConverged(F);
    allUpToDate(rig, F);
  });

  /** Two synced devices; the frame queue of device 0 is stuck in a database call. */
  async function stuckQueue() {
    const s = await syncedFolder(2, { "a.txt": "a" });
    const acks = gate(s.rig.devices[0].db, "setAck");
    s.stores[0].userWrite("b.txt", "b");
    await s.scan(0);
    await s.rig.until(() => acks.calls.length > 0);
    return { ...s, acks };
  }

  it("a removed member gets no more of the index, even while its frame queue is busy", async () => {
    const { rig, F, stores, scan, acks } = await stuckQueue();
    await setMember(rig, 0, F, 1, false);
    stores[0].userWrite("secret.txt", "secret");
    await scan(0);
    await rig.elapse(500);
    acks.open();
    await rig.settle();
    expect(JSON.stringify(rig.frames)).not.toContain("secret.txt");
  });

  it("a member removed and added again at once syncs both ways", async () => {
    const { rig, F, stores, scan, acks } = await stuckQueue();
    await setMember(rig, 0, F, 1, false);
    await setMember(rig, 0, F, 1, true);
    acks.open();
    await rig.settle();
    stores[0].userWrite("from-0.txt", "0");
    stores[1].userWrite("from-1.txt", "1");
    await Promise.all([scan(0), scan(1)]);
    await rig.settle();
    rig.expectConverged(F);
    expect(stores[0].files().size).toBe(4);
    allUpToDate(rig, F);
  });

  it("a member removed and added again while its cursor is being read syncs both ways", async () => {
    const { rig, F, stores, scan } = await syncedFolder(2, { "a.txt": "a" });
    const { db } = rig.devices[0];
    const real = db.getCursor;
    let finish = () => {};
    const waiting = new Promise<void>((resolve) => (finish = resolve));
    let read = false;
    db.getCursor = async (...args) => {
      const cursor = await real(...args);
      read = true;
      await waiting;
      return cursor;
    };
    rig.connect(0, 1);
    await rig.until(() => read);
    await setMember(rig, 0, F, 1, false);
    await setMember(rig, 0, F, 1, true);
    finish();
    await rig.settle();
    stores[0].userWrite("from-0.txt", "0");
    stores[1].userWrite("from-1.txt", "1");
    await Promise.all([scan(0), scan(1)]);
    await rig.settle();
    rig.expectConverged(F);
    allUpToDate(rig, F);
  });

  it("reloading the folders while a cursor is being read loses nothing", async () => {
    const { rig, F, stores } = await sharedFolder(2);
    stores[1].userWrite("from-1.txt", "1");
    await rig.run(rig.devices[1].engine.scan(F));
    const { db, engine } = rig.devices[1];
    const cursors = gate(db, "getCursor");
    rig.connect(0, 1);
    await rig.until(() => cursors.calls.length > 0 && framesOf(rig, 0, "INDEX_REQ").length > 0);
    await rig.elapse(50);
    await rig.run(engine.createFolder("Other"));
    cursors.open();
    await rig.settle();
    rig.expectConverged(F);
    expect(stores[0].files().size).toBe(1);
    allUpToDate(rig, F);
  });

  it.each([1, 3])("a link replaced %i times while an index batch is being saved goes on where that ends", async (times) => {
    const { rig, F, stores, scan } = await syncedFolder(2, { "a.txt": "a" });
    const receives = gate(rig.devices[1].db, "receive");
    stores[0].userWrite("b.txt", "b");
    await scan(0);
    await rig.until(() => receives.calls.length > 0);
    for (let i = 0; i < times; i++) rig.connect(0, 1);
    await rig.elapse(100);
    receives.open();
    await rig.settle();
    rig.expectConverged(F);
    allUpToDate(rig, F);
  });

  it.each([false, true])("a request that comes before its exchange is kept, unless the member was removed (%s)", async (removed) => {
    const { rig, F, stores, scan } = await sharedFolder(2);
    stores[0].userWrite("a.txt", "a");
    await scan(0);
    const { engine, db } = rig.devices[0];
    const peerId = rig.devices[1].id;
    const sent: EngineFrame[] = [];
    const [channel] = createFakeChannelPair();
    await rig.elapse(5);
    engine.peerUp({ peerId, channel, send: (f) => sent.push(f) });
    const { epoch, headSeq } = (await rig.run(db.getFolder(F)))!;
    rig.inject(1, 0, { t: "INDEX_REQ", folderId: F, epoch, sinceSeq: 0 });
    rig.inject(1, 0, { t: "SYNCED", folderId: F, epoch, withSeq: headSeq });
    await rig.settle();
    if (removed) {
      await setMember(rig, 0, F, 1, false);
      await setMember(rig, 0, F, 1, true);
    }
    rig.inject(1, 0, { t: "HELLO", protocol: 2, folders: [{ folderId: F, epoch: randomB64url(16), headSeq: 0 }] });
    await rig.settle();
    expect(sent.filter((f) => f.t === "INDEX")).toHaveLength(removed ? 0 : 1);
    expect(status(rig, 0, F).state).toBe(removed ? "syncing" : "up-to-date");
  });

  it("nothing more is asked of a removed member, and another takes over", async () => {
    const { rig, F, stores } = await syncedFolder(3, { "a.txt": "a" }, { bytesPerMs: 2000, latencyMs: 5 });
    rig.disconnect(1, 2);
    await rig.settle();
    stores[0].userWrite("big.bin", noise(20 * MiB, 31));
    await rig.run(rig.devices[0].engine.scan(F));
    await rig.settle();
    rig.connect(0, 2);
    rig.connect(1, 2);
    await rig.until(() => rig.bytesSent(0, 2) > 2 * MiB && rig.bytesSent(1, 2) > 2 * MiB);
    await setMember(rig, 2, F, 0, false);
    const at = rig.frames.length;
    const sent = rig.bytesSent(0, 2);
    await rig.settle();
    expect(rig.frames.slice(at).filter((f) => f.from === 2 && f.to === 0 && f.frame.t === "CHUNK_REQ")).toEqual([]);
    expect(rig.bytesSent(0, 2) - sent).toBeLessThan(8.5 * MiB);
    rig.expectConverged(F);
  });

  it("an empty index batch that comes at the end of an apply is acknowledged", async () => {
    const rig = await makeRig(2);
    const F = await rig.run(rig.devices[0].engine.createFolder("Photos"));
    const [a, b] = rig.devices;
    const real = b.db.listPending;
    let target = 0;
    b.db.listPending = async (id) => {
      const rows = await real(id);
      if (!target && b.store(F).files().has("a.txt")) {
        // The rows were read after the last one was applied.
        const { epoch, headSeq } = (await a.db.getFolder(F))!;
        target = headSeq + 1;
        rig.inject(0, 1, { t: "INDEX", folderId: F, epoch, fromSeq: target, toSeq: target, headSeq: target, entries: [] });
        while ((await b.db.getCursor(F, a.id)).receivedUpTo < target) await new Promise((r) => setImmediate(r));
        for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
      }
      return rows;
    };
    await rig.share(F, 1);
    a.store(F).userWrite("a.txt", "a");
    rig.connect(0, 1);
    await rig.settle();
    expect(target).toBeGreaterThan(0);
    expect(framesOf(rig, 1, "SYNCED").at(-1)).toMatchObject({ withSeq: target });
    expect(status(rig, 1, F).state).toBe("up-to-date");
  });

  it("files that a scan could not read are listed, and don't change the state", async () => {
    const { rig, F, stores, scan } = await syncedFolder(2, { "a.txt": "a" });
    expect(status(rig, 0, F).skipped).toEqual([]);
    stores[0].userWrite("locked.txt", "x");
    stores[0].failOn.read = (path) => (path === "locked.txt" ? new Error("locked") : null);
    await scan(0);
    await rig.settle();
    expect(status(rig, 0, F)).toMatchObject({ state: "up-to-date", skipped: ["locked.txt"] });
    stores[0].failOn = {};
    await scan(0);
    await rig.settle();
    expect(status(rig, 0, F).skipped).toEqual([]);
    rig.expectConverged(F);
  });

  it("stop waits for a frame that a replaced session is still saving", async () => {
    const { rig, stores, scan } = await syncedFolder(2, { "a.txt": "a" });
    const { db, engine } = rig.devices[1];
    const receives = gate(db, "receive");
    stores[0].userWrite("b.txt", "b");
    await scan(0);
    await rig.until(() => receives.calls.length > 0);
    const [channel] = createFakeChannelPair();
    await rig.elapse(5);
    engine.peerUp({ peerId: rig.devices[0].id, channel, send: () => {} });
    await rig.elapse(50);
    let stopped = false;
    const stop = engine.stop().then(() => (stopped = true));
    await rig.elapse(200);
    expect(stopped).toBe(false);
    receives.open();
    await rig.run(stop);
  });

  it("a store that never opens holds up neither other folders nor stop", async () => {
    const rig = await makeRig(2);
    const [a, b] = rig.devices;
    const F = await rig.run(a.engine.createFolder("Hangs"));
    b.beforeOpen = (id) => (id === F ? new Promise(() => {}) : Promise.resolve());
    await rig.share(F, 1);
    await rig.elapse(100);
    await rig.run(b.db.updateFolder(F, (f) => ({ ...f!, status: "left" })));
    await rig.run(b.engine.reloadFolders());
    const G = await rig.run(b.engine.createFolder("Works"));
    await rig.run(b.engine.scan(G));
    await rig.run(b.db.updateFolder(F, (f) => ({ ...f!, status: "active" })));
    await rig.run(b.engine.reloadFolders());
    await rig.elapse(100);
    await rig.run(b.engine.stop());
  });

  it("a long write in a folder that was left holds up no other; rejoining waits for it", async () => {
    const { rig, F, stores } = await syncedFolder(2, { "a.txt": "a" });
    const b = rig.devices[1];
    const writes = gate(stores[1], "write");
    stores[0].userWrite("b.txt", "b");
    await rig.run(rig.devices[0].engine.scan(F));
    await rig.until(() => writes.calls.length > 0);
    const opened: string[] = [];
    b.beforeOpen = async (id) => void opened.push(id);
    for (const state of ["left", "active"] as const) {
      await rig.run(b.db.updateFolder(F, (f) => ({ ...f!, status: state })));
      await rig.run(b.engine.reloadFolders());
    }
    const G = await rig.run(b.engine.createFolder("Other"));
    await rig.run(b.engine.scan(G));
    expect(stores[1].files().has("b.txt")).toBe(false);
    expect(opened).toEqual([G]);
    writes.open();
    await rig.settle();
    expect(opened).toEqual([G, F]);
    rig.expectConverged(F);
    allUpToDate(rig, F);
  });

  it.each(["stopping", "leaving"])("%s ends a long write at the next chunk", async (how) => {
    const { rig, F, stores } = await syncedFolder(2, { "a.txt": "a" });
    const b = rig.devices[1];
    stores[0].userWrite("big.bin", noise(8 * MiB, 52));
    let reads = 0;
    let ended: Promise<void> | undefined;
    const { get } = b.cache;
    vi.spyOn(b.cache, "get").mockImplementation(async (h) => {
      if (++reads === 3) {
        ended = how === "stopping" ? b.engine.stop() : b.engine.leaveFolder(F);
        // It does not wait for the write itself.
        if (how === "leaving") await ended;
      }
      return get.call(b.cache, h);
    });
    await rig.run(rig.devices[0].engine.scan(F));
    await rig.until(() => ended !== undefined);
    await rig.run(ended!);
    await rig.settle();
    expect(reads).toBe(3);
    expect(stores[1].files().has("big.bin")).toBe(false);
  });

  it("a file that was written completely is journaled although the folder is being stopped", async () => {
    const { rig, F, stores } = await syncedFolder(2, { "a.txt": "a" });
    const b = rig.devices[1];
    const write = stores[1].write.bind(stores[1]);
    let stopped: Promise<void> | undefined;
    vi.spyOn(stores[1], "write").mockImplementation(async (...args) => {
      const observed = await write(...args);
      stopped = b.engine.stop();
      return observed;
    });
    stores[0].userWrite("b.txt", "b");
    await rig.run(rig.devices[0].engine.scan(F));
    await rig.until(() => stopped !== undefined);
    await rig.run(stopped!);
    expect((await rig.run(b.db.getRow(F, "b.txt")))?.entry.deleted).toBe(false);
    expect(await rig.run(b.db.listPending(F))).toEqual([]);
  });

  /** `sharedFolder(2, o)`, counting the applies of device 1: each lists the pending rows twice. */
  async function countingApplies(o?: Parameters<typeof makeRig>[1]) {
    const rig = await makeRig(2, o);
    const F = await rig.run(rig.devices[0].engine.createFolder("Photos"));
    const { db } = rig.devices[1];
    const listPending = vi.spyOn(db, "listPending");
    await rig.share(F, 1);
    return { rig, F, stores: rig.devices.map((d) => d.store(F)), applies: () => listPending.mock.calls.length / 2 };
  }

  it("a retry that falls due while saving is paused waits for its next turn", async () => {
    const { rig, F, stores, applies } = await countingApplies();
    stores[0].userWrite("a.txt", "a");
    const read = stores[0].readRange.bind(stores[0]);
    vi.spyOn(stores[0], "readRange").mockImplementation(async (path, ...rest) => {
      if (path === "a.txt") throw new Error("busy");
      return read(path, ...rest);
    });
    rig.connect(0, 1);
    await rig.settle();
    await rig.elapse(30_000);
    vi.spyOn(rig.devices[1].cache, "put").mockRejectedValue(new DOMException("full", "QuotaExceededError"));
    stores[0].userWrite("b.txt", "b");
    await rig.run(rig.devices[0].engine.scan(F));
    await rig.settle();
    expect(status(rig, 1, F).attention).toBe("store");
    const before = applies();
    await rig.elapse(55_000);
    expect(applies() - before).toBeLessThan(4);
  });

  it("slowly arriving files don't cause an apply each", async () => {
    const { rig, F, stores, applies } = await countingApplies({ bytesPerMs: 50 });
    for (let i = 0; i < 60; i++) stores[0].userWrite(`f${i}.bin`, noise(10_000, 40 + i));
    rig.connect(0, 1);
    await rig.settle();
    rig.expectConverged(F);
    expect(applies()).toBeLessThan(25);
  });

  it("a new link ends the old session, though its channel is still open", async () => {
    const errors = quietErrors();
    const { rig, F, stores } = await sharedFolder(2);
    stores[0].userWrite("a.bin", noise(MiB, 32));
    vi.spyOn(stores[0], "readRange").mockReturnValue(new Promise(() => {}));
    rig.connect(0, 1);
    await rig.until(() => requestedBy(rig, 1).length > 0);
    const old = rig.link(0, 1)!;
    const [channel] = createFakeChannelPair();
    await rig.elapse(5);
    rig.devices[1].engine.peerUp({ peerId: rig.devices[0].id, channel, send: () => {} });
    await rig.elapse(65_000);
    // The old session would have found its peer stuck.
    expect(old[1].readyState).toBe("open");
    expect(errors).not.toHaveBeenCalled();
    expect(status(rig, 1, F).peers[0].state).toBe("disconnected");
  });

  it("stop in the middle of a transfer ends all work, and a new start resumes", async () => {
    const { rig, F, stores } = await sharedFolder(2, { bytesPerMs: 2000, latencyMs: 5 });
    stores[0].userWrite("big.bin", noise(12 * MiB, 33));
    rig.connect(0, 1);
    await rig.until(() => rig.bytesSent(0, 1) > 4 * MiB);
    const { engine, db } = rig.devices[1];
    await rig.run(engine.stop());
    expect(rig.link(0, 1)).toBeDefined();
    const sent = rig.bytesSent(1, 0);
    const pending = await rig.run(db.listPending(F));
    await rig.elapse(3000);
    expect(rig.bytesSent(1, 0)).toBe(sent);
    expect(await rig.run(db.listPending(F))).toEqual(pending);
    expect(engine.pendingWork()).toEqual([]);
    await rig.devices[1].restart();
    rig.connect(0, 1);
    await rig.settle();
    rig.expectConverged(F);
  });
});

describe("starting and stopping", () => {
  /** Device 1 of a synced pair gets a new engine that has not started, with a link to device 0. */
  async function unstarted() {
    const { rig, F, stores } = await syncedFolder(2, { "a.txt": "a" });
    const [a, b] = rig.devices;
    rig.disconnect(0, 1);
    await rig.run(b.engine.stop());
    stores[0].userWrite("b.txt", "b");
    await rig.run(a.engine.scan(F));
    b.engine = new SyncEngine({
      me: b.id, self: () => ({ name: "Device 1", publicKey: b.publicKey }), db: b.db, cache: b.cache,
      openStore: async (id) => b.store(id), now: Date.now,
    });
    rig.connect(0, 1);
    await rig.settle();
    return { rig, F, stores, a, b };
  }

  it("a start that failed can be tried again, on the same links", async () => {
    const { rig, F, b } = await unstarted();
    const list = vi.spyOn(b.db, "listFolders").mockRejectedValueOnce(new Error("no"));
    await expect(rig.run(b.engine.start())).rejects.toThrow("no");
    expect(list).toHaveBeenCalledTimes(1);
    await expect(rig.run(b.engine.renameFolder(F, "x"))).rejects.toThrow("not running");
    await rig.run(b.engine.start());
    await rig.settle();
    rig.expectConverged(F);
    allUpToDate(rig, F);
  });

  it("a start that failed half-way leaves nothing running and can be tried again", async () => {
    const { rig, F, stores, a, b } = await unstarted();
    const gone = rigIdentity(2);
    const at = Date.now();
    const former: Member = {
      deviceId: gone.id, name: "Gone", publicKey: gone.publicKey, addedBy: a.id, addedAt: at, acceptedAt: at,
      removedAt: at, updatedAt: at, updatedBy: a.id,
    };
    await rig.run(b.db.updateFolder(F, (f) => ({ ...f!, members: [...f!.members, former] })));
    // The folder has started by the time its former members are looked at.
    vi.spyOn(b.db, "getCursor").mockRejectedValueOnce(new Error("no"));
    await expect(rig.run(b.engine.start())).rejects.toThrow("no");
    await rig.settle();
    expect(b.engine.getSnapshot()).toEqual([]);
    expect(stores[1].files().has("b.txt")).toBe(false);
    await rig.run(b.engine.start());
    await rig.settle();
    rig.expectConverged(F);
    allUpToDate(rig, F);
  });

  it("starting twice is one start, and stopping twice one stop", async () => {
    const { rig, F, b } = await unstarted();
    const folders = gate(b.db, "listFolders");
    const done: string[] = [];
    const starts = ["first", "second"].map((which) => b.engine.start().then(() => done.push(which)));
    await rig.elapse(100);
    expect(done).toEqual([]);
    expect(folders.calls).toHaveLength(1);
    folders.open();
    await rig.run(Promise.all(starts));
    await rig.settle();
    rig.expectConverged(F);

    const writes = gate(b.db, "updateFolder");
    const renamed = b.engine.renameFolder(F, "New");
    await rig.until(() => writes.calls.length > 0);
    const stopped: string[] = [];
    const stops = ["first", "second"].map((which) => b.engine.stop().then(() => stopped.push(which)));
    await rig.elapse(100);
    expect(stopped).toEqual([]);
    writes.open();
    await rig.run(Promise.all([renamed, ...stops]));
  });

  it("a stop during the start starts nothing", async () => {
    const { rig, stores, b } = await unstarted();
    const folders = gate(b.db, "listFolders");
    const start = b.engine.start();
    await rig.until(() => folders.calls.length > 0);
    const stop = b.engine.stop();
    folders.open();
    await rig.run(Promise.all([start, stop]));
    await rig.settle();
    expect(b.engine.getSnapshot()).toEqual([]);
    expect(stores[1].files().has("b.txt")).toBe(false);
    await rig.run(b.engine.start());
    expect(b.engine.getSnapshot()).toEqual([]);
  });
});

describe("joining again", () => {
  async function leave(rig: Rig, F: string) {
    await rig.run(rig.devices[0].engine.leaveFolder(F));
    await rig.settle();
  }
  async function rejoin(rig: Rig, F: string) {
    const { id, publicKey } = rig.devices[0];
    await rig.run(rig.devices[1].engine.offerFolder(F, { deviceId: id, name: "Device 0", publicKey }));
    await rig.settle();
    await rig.run(rig.devices[0].engine.acceptFolder(F));
    await rig.settle();
    rig.expectConverged(F);
    allUpToDate(rig, F);
  }
  const conflictCopies = (store: MemoryStore) => [...store.files().keys()].filter((p) => p.includes("(conflict "));

  it.each(["restored from a backup", "saved again"])("with an old version %s, both versions survive", async (how) => {
    const { rig, F, stores, scan } = await syncedFolder(2, { "a.txt": "v1", "b.txt": "b" });
    const restore = stores[0].wipe();
    restore();
    await rig.elapse(1_000);
    stores[0].userWrite("a.txt", "v2");
    await scan(0);
    await rig.settle();
    rig.expectConverged(F);

    await leave(rig, F);
    stores[0].userDelete("a.txt");
    if (how === "saved again") stores[0].userWrite("a.txt", "v1");
    else restore();
    await rejoin(rig, F);
    for (const store of stores) {
      const [copy, ...more] = conflictCopies(store);
      expect(more).toEqual([]);
      const text = (path: string) => new TextDecoder().decode(store.userRead(path));
      expect([text("a.txt"), text(copy)]).toEqual(how === "saved again" ? ["v1", "v2"] : ["v2", "v1"]);
    }
  });

  it("with unchanged files makes no copies and sends no content", async () => {
    const { rig, F, stores } = await syncedFolder(2, { "a.txt": "a", "sub/b.txt": "b", "c.bin": noise(MiB, 9) });
    const before = stores[1].files();
    await leave(rig, F);
    const sent = rig.bytesSent(0, 1) + rig.bytesSent(1, 0);
    await rejoin(rig, F);
    expect([...stores[0].files()].sort()).toEqual([...before].sort());
    expect(rig.bytesSent(0, 1) + rig.bytesSent(1, 0) - sent).toBeLessThan(MiB / 10);
  });

  it("a delete made before leaving does not take a file made after it", async () => {
    const { rig, F, stores, scan } = await syncedFolder(2, { "a.txt": "a", "b.txt": "b" });
    stores[0].userDelete("a.txt");
    await scan(0);
    await rig.settle();
    expect(stores[1].files().has("a.txt")).toBe(false);
    await leave(rig, F);
    // Nor when the clock was set back meanwhile.
    rig.devices[0].clockAhead = -3600_000;
    stores[0].userWrite("a.txt", "new");
    await rejoin(rig, F);
    expect(new TextDecoder().decode(stores[1].userRead("a.txt"))).toBe("new");
    expect(conflictCopies(stores[1])).toEqual([]);
  });
});

describe("found by the random test", () => {
  /** Device 1 lacks a.txt, which device 0 has offered and then refused, as it could not read it. */
  async function refused() {
    const { rig, F, stores } = await sharedFolder(2);
    stores[0].userWrite("a.txt", "a");
    const read = vi.spyOn(stores[0], "readRange").mockRejectedValue(new Error("busy"));
    rig.connect(0, 1);
    await rig.settle();
    expect(status(rig, 1, F)).toMatchObject({ state: "attention", attention: "errors" });
    read.mockRestore();
    return { rig, F };
  }

  it("a refused chunk is asked for again although the folder was left and joined again on the same link", async () => {
    const { rig, F } = await refused();
    const { engine } = rig.devices[1];
    await rig.run(engine.leaveFolder(F));
    await rig.settle();
    const { id, publicKey } = rig.devices[1];
    await rig.run(rig.devices[0].engine.offerFolder(F, { deviceId: id, name: "Device 1", publicKey }));
    await rig.settle();
    await rig.run(engine.acceptFolder(F));
    await rig.elapse(65_000);
    rig.expectConverged(F);
    allUpToDate(rig, F);
  });

  it("a refused chunk is asked for again although the clock was set back meanwhile", async () => {
    const { rig, F } = await refused();
    rig.devices[1].clockAhead = -10 * 60_000;
    await rig.elapse(65_000);
    rig.expectConverged(F);
    allUpToDate(rig, F);
  });

  it("a version that loses again is kept although its first conflict copy was edited", async () => {
    const { rig, F, stores, scan } = await syncedFolder(2, { "b.txt": "b" });
    const write = async (i: number, data: string) => {
      stores[i].userWrite("a.txt", data);
      await rig.elapse(1_000);
      await scan(i);
    };
    rig.disconnect(0, 1);
    await write(0, "old");
    const restore = stores[0].wipe();
    restore();
    await write(1, "new");
    rig.connect(0, 1);
    await rig.settle();
    const copy = [...stores[0].files().keys()].find((p) => p.includes("(conflict "))!;
    stores[1].userWrite(copy, "edited");
    await scan(1);
    await rig.settle();
    rig.expectConverged(F);

    rig.disconnect(0, 1);
    stores[0].userDelete("a.txt");
    restore();
    await scan(0);
    await write(1, "newer");
    rig.connect(0, 1);
    await rig.settle();
    rig.expectConverged(F);
    allUpToDate(rig, F);
    const texts = [...stores[1].files().keys()].map((p) => new TextDecoder().decode(stores[1].userRead(p)));
    expect(texts.sort()).toEqual(["b", "edited", "newer", "old"]);
  });
});
