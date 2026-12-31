import "fake-indexeddb/auto";
import { nanoid } from "nanoid";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryStore } from "../testing/memoryStore";
import { openFolderDb, type FolderDb } from "./folderDb";
import { decodeControl, encodeControl, Reassembler } from "./frames";
import { batchEntries, parseFrame } from "./protocol";
import { scanFolder, type ScanDeps } from "./scanner";
import type { Entry, LocalRow } from "./types";
import { compareVv } from "./versions";

// Lowered by one test: a file over the real limit would be more than 12 GiB.
const limit = vi.hoisted(() => ({ chunks: 200_000 }));
vi.mock("./protocol", async (original) => ({
  ...(await original<typeof import("./protocol")>()),
  get MAX_CHUNKS() {
    return limit.chunks;
  },
}));

const F = "folder-1";
const DAY = 24 * 60 * 60 * 1000;
const opened: FolderDb[] = [];

afterEach(() => {
  for (const db of opened.splice(0)) db.close();
  vi.restoreAllMocks();
  limit.chunks = 200_000;
});

const EPOCH = "o".repeat(22);

async function rig() {
  const db = await openFolderDb(nanoid());
  opened.push(db);
  await db.updateFolder(F, () => ({
    folderId: F,
    name: "Photos",
    nameUpdatedAt: 1,
    nameUpdatedBy: "me",
    createdBy: "me",
    createdAt: 1,
    members: [],
    epoch: EPOCH,
    headSeq: 0,
    lastStamp: 0,
    scannedSeq: 0,
    status: "active",
  }));
  const clock = { now: 1_000_000 };
  const store = new MemoryStore(() => clock.now);
  const deps: ScanDeps = { db, store, me: "me", now: () => clock.now, settle: async () => {} };
  const scan = (over: Partial<ScanDeps> = {}) => scanFolder(F, { ...deps, ...over });
  const row = async (path: string): Promise<LocalRow> => (await db.getRow(F, path))!;
  const entry = async (path: string): Promise<Entry> => (await row(path)).entry;
  const journal = async () => (await db.journal(F, 0, 100_000)).map((r) => r.entry);
  const head = async () => (await db.getFolder(F))!.headSeq;
  const scannedSeq = async () => (await db.getFolder(F))!.scannedSeq;
  /** What the applier does: writes the file, then journals it under a peer's version. */
  const apply = async (path: string) => {
    const observed = await store.write(path, (async function* () { yield new TextEncoder().encode(path); })());
    const incoming: Entry = {
      path,
      kind: "file",
      size: observed.size,
      mtime: 5,
      hash: `peer-${path}`,
      chunks: [],
      vv: { peer: 5 },
      modifiedBy: "peer",
      deleted: false,
    };
    await db.commit(F, [{ entry: incoming, observed }]);
  };
  const write = (...paths: string[]) => paths.forEach((p) => store.userWrite(p, `content of ${p}`));
  const wipe = () => {
    for (const path of [...store.files().keys()]) if (store.files().has(path)) store.userDelete(path);
  };
  return { db, store, clock, scan, row, entry, journal, head, scannedSeq, apply, write, wipe };
}

describe("scanFolder", () => {
  it("first scan journals dirs before the files in them", async () => {
    const r = await rig();
    r.write("b/c/x.txt", "a.txt");
    expect(await r.scan()).toEqual({ changed: 4, emptied: false, skipped: [] });
    const journal = await r.journal();
    expect(journal.map((e) => e.path)).toEqual(["b", "b/c", "a.txt", "b/c/x.txt"]);
    expect(journal[0]).toMatchObject({ kind: "dir", size: 0, hash: null, chunks: [], modifiedBy: "me" });
    expect(journal[3]).toMatchObject({ kind: "file", size: 20, mtime: 1_000_000, deleted: false });
    expect(journal[3].chunks).toHaveLength(1);
    expect(await r.scannedSeq()).toBe(4);
  });

  it("an untouched folder is not read again", async () => {
    const r = await rig();
    r.write("a", "d/b");
    await r.scan();
    const read = vi.spyOn(r.store, "read");
    const commit = vi.spyOn(r.db, "commit");
    const settle = vi.fn(async () => {});
    expect((await r.scan({ settle })).changed).toBe(0);
    expect(read).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  it("records a completed scan that found nothing new", async () => {
    const r = await rig();
    await r.apply("a");
    expect((await r.scan()).changed).toBe(0);
    expect(await r.scannedSeq()).toBe(1);
  });

  it("an empty scan of an empty folder is fine", async () => {
    const r = await rig();
    expect(await r.scan()).toEqual({ changed: 0, emptied: false, skipped: [] });
  });

  it("touching mtime without changing content makes no new version", async () => {
    const r = await rig();
    r.write("a");
    await r.scan();
    const before = await r.row("a");
    r.write("a");
    expect((await r.scan()).changed).toBe(0);
    const after = await r.row("a");
    expect(after.entry).toEqual(before.entry);
    expect(after.observed!.mtime).toBeGreaterThan(before.observed!.mtime);
    const read = vi.spyOn(r.store, "read");
    await r.scan();
    expect(read).not.toHaveBeenCalled();
  });

  it("an edit bumps only the vv component of our epoch and sets modifiedBy to me", async () => {
    const r = await rig();
    await r.apply("a");
    r.store.userWrite("a", "edited");
    expect((await r.scan()).changed).toBe(1);
    expect(await r.entry("a")).toMatchObject({ vv: { peer: 5, [EPOCH]: 1_000_000 }, modifiedBy: "me", size: 6 });
    expect((await r.db.getFolder(F))!.lastStamp).toBe(1_000_000);
  });

  it("a delete becomes a tombstone that dominates the old version", async () => {
    const r = await rig();
    r.write("d/a", "keep");
    await r.scan();
    const [oldDir, oldFile] = [await r.entry("d"), await r.entry("d/a")];
    r.store.userDelete("d");
    r.clock.now += 10;
    expect((await r.scan()).changed).toBe(2);
    const gone = (await r.journal()).slice(-2);
    expect(gone.map((e) => e.path)).toEqual(["d/a", "d"]);
    expect(gone[0]).toMatchObject({ deleted: true, deletedAt: r.clock.now, hash: null, chunks: [], size: 0 });
    expect(gone[1].kind).toBe("dir");
    expect(compareVv(gone[0].vv, oldFile.vv)).toBe("a");
    expect(compareVv(gone[1].vv, oldDir.vv)).toBe("a");
    expect((await r.row("d/a")).observed).toBeNull();
    expect((await r.scan()).changed).toBe(0);
  });

  it("journals a moved file's new path before the delete of its old one", async () => {
    const r = await rig();
    r.write("old");
    await r.scan();
    r.store.userDelete("old");
    r.store.userWrite("new", "content of old");
    await r.scan();
    expect((await r.journal()).map((e) => [e.path, e.deleted])).toEqual([["new", false], ["old", true]]);
  });

  it("recreating a deleted file dominates the tombstone, even after pruning and the clock moving back", async () => {
    const r = await rig();
    r.write("a");
    await r.scan();
    r.store.userDelete("a");
    await r.scan();
    const tombstone = await r.entry("a");
    expect(await r.db.pruneTombstones(F, "me", r.clock.now + 91 * DAY)).toBe(1);
    r.clock.now = 5;
    r.write("a");
    await r.scan();
    expect(compareVv((await r.entry("a")).vv, tombstone.vv)).toBe("a");
  });

  it("gives every new version of one scan a higher stamp", async () => {
    const r = await rig();
    r.write("a", "b", "c");
    await r.scan();
    expect((await r.journal()).map((e) => e.vv[EPOCH])).toEqual([1_000_000, 1_000_001, 1_000_002]);
    expect((await r.db.getFolder(F))!.lastStamp).toBe(1_000_002);
  });

  it("makes one new version when a path changes between file and dir", async () => {
    const r = await rig();
    r.write("x", "y/child");
    await r.scan();
    r.store.userDelete("x");
    r.store.userDelete("y");
    r.write("x/child", "y");
    expect((await r.scan()).changed).toBe(4);
    expect(await r.entry("x")).toMatchObject({ kind: "dir", deleted: false, hash: null });
    expect(await r.entry("y")).toMatchObject({ kind: "file", deleted: false });
    expect(await r.entry("y/child")).toMatchObject({ deleted: true });
  });

  it("a file still being written is skipped, then picked up", async () => {
    const r = await rig();
    r.write("growing", "still");
    const settle = vi.fn(async () => r.store.userWrite("growing", "more and more"));
    expect(await r.scan({ settle })).toEqual({ changed: 1, emptied: false, skipped: ["growing"] });
    expect(settle).toHaveBeenCalledExactlyOnceWith(1000);
    expect(await r.db.getRow(F, "growing")).toBeNull();
    expect(await r.scan()).toEqual({ changed: 1, emptied: false, skipped: [] });
    expect((await r.entry("growing")).size).toBe(13);
  });

  it("skips a file that changes while it is being hashed", async () => {
    const r = await rig();
    r.write("a");
    const read = r.store.read.bind(r.store);
    vi.spyOn(r.store, "read").mockImplementationOnce(async (path) => {
      const stream = await read(path);
      r.store.userWrite(path, "changed underneath");
      return stream;
    });
    expect((await r.scan()).skipped).toEqual(["a"]);
    expect(await r.db.getRow(F, "a")).toBeNull();
  });

  it("an unreadable file is skipped, not deleted", async () => {
    const r = await rig();
    r.write("a", "b");
    await r.scan();
    const before = await r.row("a");
    r.store.userWrite("a", "new content");
    r.store.failOn.read = (p) => (p === "a" ? new Error("locked") : null);
    expect(await r.scan()).toEqual({ changed: 0, emptied: false, skipped: ["a"] });
    expect(await r.row("a")).toEqual(before);
  });

  it.each(["nothing left", "one file arrived from a peer", "a file arrived in a dir that was there before"])(
    "a wiped store deletes nothing until confirmed: %s",
    async (how) => {
      const r = await rig();
      r.write("a", "b", "d/c");
      await r.scan();
      r.wipe();
      if (how === "one file arrived from a peer") await r.apply("new");
      if (how === "a file arrived in a dir that was there before") await r.apply("d/new");
      const [head, scanned] = [await r.head(), await r.scannedSeq()];
      const commit = vi.spyOn(r.db, "commit");
      const setObserved = vi.spyOn(r.db, "setObserved");
      expect(await r.scan()).toEqual({ changed: 0, emptied: true, skipped: [] });
      expect(commit).not.toHaveBeenCalled();
      expect(setObserved).not.toHaveBeenCalled();
      expect([await r.head(), await r.scannedSeq()]).toEqual([head, scanned]);

      expect((await r.scan({ allowEmpty: true })).emptied).toBe(false);
      for (const path of ["a", "b", "d/c"]) expect((await r.entry(path)).deleted).toBe(true);
    },
  );

  it("a store wiped after a first sync, before any later scan, counts as emptied", async () => {
    const r = await rig();
    for (const path of ["a", "b", "c"]) await r.apply(path);
    r.wipe();
    expect((await r.scan()).emptied).toBe(true);
    expect(await r.head()).toBe(3);
  });

  it("counts a store holding only ignored files as emptied", async () => {
    const r = await rig();
    r.write("a", "b", "c");
    await r.scan();
    r.wipe();
    r.write(".DS_Store");
    expect((await r.scan()).emptied).toBe(true);
  });

  it("replacing every file by new ones of the user's own is not emptied", async () => {
    const r = await rig();
    r.write("a", "b", "c");
    await r.scan();
    r.wipe();
    r.write("z");
    expect(await r.scan()).toEqual({ changed: 4, emptied: false, skipped: [] });
  });

  it("losing every file counts as emptied although their dir is still there", async () => {
    const r = await rig();
    r.write("d/a", "d/b", "d/c");
    await r.scan();
    for (const p of ["d/a", "d/b", "d/c"]) r.store.userDelete(p);
    expect(await r.scan()).toEqual({ changed: 0, emptied: true, skipped: [] });
  });

  it("deleting the only file of a one-file folder is a normal delete", async () => {
    const r = await rig();
    r.write("only");
    await r.scan();
    r.wipe();
    expect(await r.scan()).toEqual({ changed: 1, emptied: false, skipped: [] });
    expect((await r.entry("only")).deleted).toBe(true);
  });

  it("a list() failure halfway deletes nothing", async () => {
    const r = await rig();
    r.write("a", "b", "c");
    await r.scan();
    r.write("d");
    const list = r.store.list.bind(r.store);
    vi.spyOn(r.store, "list").mockImplementation(async function* () {
      for await (const item of list()) {
        yield item;
        throw new Error("gone");
      }
    });
    await expect(r.scan()).rejects.toThrow("gone");
    expect(await r.head()).toBe(3);
  });

  /** Makes the next listing leave out `paths`, as an enumeration racing a replace can. */
  const omitOnce = (store: MemoryStore, ...paths: string[]) => {
    const list = store.list.bind(store);
    vi.spyOn(store, "list").mockImplementationOnce(async function* () {
      for await (const item of list()) if (!paths.includes(item.path)) yield item;
    });
  };

  it("does not delete a file or dir that one listing missed but stat still finds", async () => {
    const r = await rig();
    r.write("d/a", "b");
    await r.scan();
    omitOnce(r.store, "d", "d/a", "b");
    expect(await r.scan()).toEqual({ changed: 0, emptied: false, skipped: [] });
    for (const path of ["d", "d/a", "b"]) expect((await r.entry(path)).deleted).toBe(false);
  });

  it("does not delete a path that is back after the settle wait", async () => {
    const r = await rig();
    r.write("a");
    await r.scan();
    r.store.userDelete("a");
    const settle = vi.fn(async () => r.write("a"));
    expect((await r.scan({ settle })).changed).toBe(0);
    expect(settle).toHaveBeenCalledExactlyOnceWith(1000);
    expect((await r.entry("a")).deleted).toBe(false);
  });

  it("keeps and reports a missing path that cannot be stat'ed", async () => {
    const r = await rig();
    r.write("a", "b");
    await r.scan();
    r.store.userDelete("a");
    vi.spyOn(r.store, "stat").mockRejectedValue(new Error("no access"));
    expect(await r.scan()).toEqual({ changed: 0, emptied: false, skipped: ["a"] });
    expect((await r.entry("a")).deleted).toBe(false);
  });

  it("leaves ignored paths out and reports refused names", async () => {
    const r = await rig();
    r.write("a.part", "node_modules/x", "bad\\name", "ok");
    expect(await r.scan()).toEqual({ changed: 1, emptied: false, skipped: ["bad\\name"] });
    expect((await r.journal()).map((e) => e.path)).toEqual(["ok"]);
  });

  const NFC = "caf\u00e9";
  const NFD = "cafe\u0301";

  it("skips a name it cannot read under its normalised form, and never deletes it", async () => {
    const r = await rig();
    r.write(NFC);
    await r.scan();
    r.store.userDelete(NFC);
    r.write(NFD, `${NFD}-new`);
    expect(await r.scan()).toEqual({ changed: 0, emptied: false, skipped: [NFD, `${NFD}-new`] });
    expect((await r.entry(NFC)).deleted).toBe(false);
    expect((await r.journal()).map((e) => e.path)).toEqual([NFC]);
  });

  it("journals a differently stored name under its normalised path when the store resolves it", async () => {
    const r = await rig();
    r.write(NFD);
    const [stat, read] = [r.store.stat.bind(r.store), r.store.read.bind(r.store)];
    vi.spyOn(r.store, "stat").mockImplementation((p) => stat(p.normalize("NFD")));
    vi.spyOn(r.store, "read").mockImplementation((p) => read(p.normalize("NFD")));
    expect(await r.scan()).toEqual({ changed: 1, emptied: false, skipped: [] });
    expect((await r.journal()).map((e) => e.path)).toEqual([NFC]);
    expect((await r.scan()).changed).toBe(0);
  });

  it("keeps one of two names that normalise to the same path, and reports the other", async () => {
    const r = await rig();
    r.write(NFC, NFD);
    expect(await r.scan()).toEqual({ changed: 1, emptied: false, skipped: [NFD] });
    expect((await r.journal()).map((e) => e.path)).toEqual([NFC]);
    expect((await r.scan()).changed).toBe(0);
  });

  it("takes the first in code-unit order when neither name is normalised", async () => {
    const r = await rig();
    const [decomposed, angstrom] = ["A\u030a", "\u212b"];
    r.write(angstrom, decomposed);
    const stat = r.store.stat.bind(r.store);
    const read = r.store.read.bind(r.store);
    vi.spyOn(r.store, "stat").mockImplementation(() => stat(decomposed));
    vi.spyOn(r.store, "read").mockImplementation(() => read(decomposed));
    expect(await r.scan()).toEqual({ changed: 1, emptied: false, skipped: [angstrom] });
    expect((await r.journal()).map((e) => e.path)).toEqual(["\u00c5"]);
  });

  it("counts a wipe after the first sync as emptied although no scan has seen the files", async () => {
    const r = await rig();
    await r.scan();
    for (let i = 0; i < 10; i++) await r.apply(`f${i}`);
    r.wipe();
    await r.apply("late");
    expect((await r.scan()).emptied).toBe(true);
    expect(await r.head()).toBe(11);
  });

  it("counts a wiped store as emptied although the user then deleted a file that arrived after", async () => {
    const r = await rig();
    for (let i = 0; i < 10; i++) r.write(`f${i}`);
    await r.scan();
    r.wipe();
    await r.apply("x");
    await r.apply("y");
    r.store.userDelete("y");
    expect((await r.scan()).emptied).toBe(true);
    expect(await r.head()).toBe(12);
  });

  it("counts a wipe after a first scan that died between batches as emptied", async () => {
    const r = await rig();
    for (let i = 0; i < 250; i++) r.store.userWrite(`f${i}`, `${i}`);
    const commit = r.db.commit.bind(r.db);
    const spy = vi.spyOn(r.db, "commit").mockImplementationOnce(commit).mockRejectedValueOnce(new Error("killed"));
    await expect(r.scan()).rejects.toThrow("killed");
    spy.mockRestore();
    expect([await r.head(), await r.scannedSeq()]).toEqual([200, 0]);
    r.wipe();
    await r.apply("new");
    expect((await r.scan()).emptied).toBe(true);
    expect(await r.head()).toBe(201);
  });

  it("a store wiped while it is being listed deletes nothing", async () => {
    const r = await rig();
    r.write("a", "b", "c", "d");
    await r.scan();
    const list = r.store.list.bind(r.store);
    vi.spyOn(r.store, "list").mockImplementationOnce(async function* () {
      for await (const item of list()) {
        yield item;
        r.wipe();
        return;
      }
    });
    const commit = vi.spyOn(r.db, "commit");
    expect(await r.scan()).toEqual({ changed: 0, emptied: true, skipped: [] });
    expect(commit).not.toHaveBeenCalled();
    expect(await r.head()).toBe(4);
  });

  it("commits file batches while hashing, so a killed scan keeps its progress", async () => {
    const r = await rig();
    for (let i = 0; i < 450; i++) r.store.userWrite(`f${i}`, `${i}`);
    const read = vi.spyOn(r.store, "read");
    const commit = r.db.commit.bind(r.db);
    const spy = vi.spyOn(r.db, "commit").mockImplementationOnce(commit).mockRejectedValueOnce(new Error("killed"));
    await expect(r.scan()).rejects.toThrow("killed");
    expect(read.mock.calls.length).toBeLessThan(450);
    expect(await r.head()).toBe(200);
    spy.mockRestore();
    read.mockClear();
    expect((await r.scan()).changed).toBe(250);
    expect(read).toHaveBeenCalledTimes(250);
    expect(await r.scannedSeq()).toBe(450);
  });

  it("commits large files as soon as enough bytes are hashed, before it goes on to the next one", async () => {
    const r = await rig();
    await r.store.mkdir("d");
    for (const name of ["a", "b", "c", "e", "f"]) r.store.userWrite(name, "x".repeat(name === "b" ? 100 : 40));
    r.store.userWrite("old", "x");
    await r.scan({ batchBytes: 1000 });
    for (const name of ["a", "b", "c", "e", "f"]) r.store.userWrite(name, "y".repeat(name === "b" ? 100 : 40));
    r.store.userDelete("old");
    await r.store.mkdir("d2");

    const events: unknown[] = [];
    const { read } = r.store;
    vi.spyOn(r.store, "read").mockImplementation((path) => (events.push(path), read.call(r.store, path)));
    const { commit } = r.db;
    vi.spyOn(r.db, "commit").mockImplementation((id, rows, o) => {
      events.push([rows.map((c) => c.entry.path), o?.scanDone]);
      return commit(id, rows, o);
    });
    await r.scan({ batchBytes: 80 });
    expect(events).toEqual([
      "a", "b", [["d2", "a", "b"], false],
      "c", "e", [["c", "e"], false],
      "f", [["f", "old"], true],
    ]);
    expect(await r.scannedSeq()).toBe(await r.head());
  });

  it("content that turns out unchanged doesn't count towards a commit", async () => {
    const r = await rig();
    for (const name of ["a", "b", "c"]) r.store.userWrite(name, "x".repeat(100));
    await r.scan();
    r.clock.now += 1000;
    for (const name of ["a", "b"]) r.store.userWrite(name, "x".repeat(100));
    const commit = vi.spyOn(r.db, "commit");
    await r.scan({ batchBytes: 80 });
    expect(commit).not.toHaveBeenCalled();
  });

  it("skips a new dir that is gone or has become a file after the settle wait", async () => {
    const r = await rig();
    await r.store.mkdir("gone");
    await r.store.mkdir("swapped");
    const settle = vi.fn(async () => {
      r.store.userDelete("gone");
      r.store.userDelete("swapped");
      r.write("swapped");
    });
    expect(await r.scan({ settle })).toEqual({ changed: 0, emptied: false, skipped: ["gone", "swapped"] });
    expect(settle).toHaveBeenCalledExactlyOnceWith(1000);
    expect(await r.journal()).toEqual([]);
  });

  it("skips a file whose stream fails partway", async () => {
    const r = await rig();
    r.write("a");
    vi.spyOn(r.store, "read").mockResolvedValue(
      new ReadableStream({ pull: (c) => c.error(new Error("disk")) }),
    );
    expect(await r.scan()).toEqual({ changed: 0, emptied: false, skipped: ["a"] });
  });

  it("does not report a failure to hash as an unreadable file", async () => {
    const r = await rig();
    r.write("a");
    vi.spyOn(crypto.subtle, "digest").mockRejectedValue(new Error("no memory"));
    await expect(r.scan()).rejects.toThrow("no memory");
  });

  it("rounds the journaled mtime but keeps the store's own in observed", async () => {
    const r = await rig();
    r.clock.now = 1_000_000.75;
    r.write("a");
    await r.scan();
    expect((await r.entry("a")).mtime).toBe(1_000_001);
    expect((await r.row("a")).observed!.mtime).toBe(1_000_000.75);
    const read = vi.spyOn(r.store, "read");
    await r.scan();
    expect(read).not.toHaveBeenCalled();
  });

  it("commits in batches of 200 and records the scan on the last one only", async () => {
    const r = await rig();
    for (let i = 0; i < 450; i++) await r.store.mkdir(`d${i}`);
    const commit = vi.spyOn(r.db, "commit");
    expect((await r.scan()).changed).toBe(450);
    expect(commit.mock.calls.map(([, rows, o]) => [rows.length, o?.scanDone])).toEqual([
      [200, false],
      [200, false],
      [50, true],
    ]);
    expect(await r.scannedSeq()).toBe(450);
  });

  it("10 000 unchanged files scan in under 2 s", async () => {
    const r = await rig();
    const rows = [];
    for (let i = 0; i < 10_000; i++) {
      r.store.userWrite(`f${i}`, "x");
      const observed = (await r.store.stat(`f${i}`))!;
      rows.push({
        entry: {
          path: `f${i}`,
          kind: "file" as const,
          size: 1,
          mtime: observed.mtime,
          hash: "h",
          chunks: [{ hash: "c", size: 1 }],
          vv: { [EPOCH]: 1 },
          modifiedBy: "me",
          deleted: false,
        },
        observed: { size: observed.size, mtime: observed.mtime },
      });
    }
    await r.db.commit(F, rows, { scanDone: true });
    const started = performance.now();
    expect((await r.scan()).changed).toBe(0);
    expect(performance.now() - started).toBeLessThan(2000);
  }, 60_000);
});

describe("what a scan journals is accepted by peers", () => {
  const me = "m".repeat(22);

  async function overWire(r: Awaited<ReturnType<typeof rig>>) {
    const rows = await r.db.journal(F, 0, 100_000);
    const reassembler = new Reassembler();
    let fromSeq = 1;
    const received: Entry[] = [];
    for (const batch of batchEntries(rows)) {
      const toSeq = batch.at(-1)!.localSeq;
      const frame = {
        t: "INDEX",
        folderId: "f".repeat(22),
        epoch: "e".repeat(22),
        fromSeq,
        toSeq,
        headSeq: rows.at(-1)!.localSeq,
        entries: batch.map((row) => row.entry),
      };
      let payload: Uint8Array | undefined;
      for (const piece of encodeControl(frame, 1)) payload = reassembler.push(piece)?.payload;
      const parsed = parseFrame(decodeControl(payload!));
      expect(parsed).toStrictEqual(frame);
      received.push(...frame.entries);
      fromSeq = toSeq + 1;
    }
    return received;
  }

  it("including tombstones and times outside the wire's range", async () => {
    const r = await rig();
    const writeAt = (mtime: number, path: string) => {
      r.clock.now = mtime;
      r.write(path);
    };
    writeAt(-5000.7, "old/pre-1970.txt");
    writeAt(1234.6, "fraction");
    writeAt(9e15, "far-future");
    r.clock.now = 1_000_000;
    await r.scan({ me });

    expect((await r.entry("old/pre-1970.txt")).mtime).toBe(0);
    expect((await r.entry("fraction")).mtime).toBe(1235);
    expect((await r.entry("far-future")).mtime).toBe(8.64e15);
    expect((await r.row("old/pre-1970.txt")).observed!.mtime).toBe((await r.store.stat("old/pre-1970.txt"))!.mtime);
    expect((await r.scan({ me })).changed).toBe(0);
    expect(await overWire(r)).toHaveLength(4);

    r.store.userDelete("old");
    await r.scan({ me });
    const received = await overWire(r);
    expect(received.filter((e) => e.deleted).map((e) => e.path).sort()).toEqual(["old", "old/pre-1970.txt"]);
  });

  it("skips a change that would give an entry more versions than a peer accepts", async () => {
    const r = await rig();
    r.write("full", "gone", "almost");
    await r.scan({ me });
    const others = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [String(i).padStart(22, "0"), 1]));
    for (const [path, n] of [["full", 1024], ["gone", 1024], ["almost", 1023]] as const) {
      const { entry, observed } = await r.row(path);
      await r.db.commit(F, [{ entry: { ...entry, vv: others(n) }, observed }]);
    }
    const before = await r.entry("full");
    r.store.userWrite("full", "edited");
    r.store.userWrite("almost", "edited");
    r.store.userDelete("gone");
    expect(await r.scan({ me })).toEqual({ changed: 1, emptied: false, skipped: ["full", "gone"] });
    expect(await r.entry("full")).toEqual(before);
    expect((await r.entry("gone")).deleted).toBe(false);
    expect(Object.keys((await r.entry("almost")).vv)).toHaveLength(1024);
    expect(await overWire(r)).toHaveLength(3);
  });

  it("clamps the mtime a tombstone copies from its row", async () => {
    const r = await rig();
    await r.apply("a");
    const row = await r.row("a");
    await r.db.commit(F, [{ entry: { ...row.entry, mtime: -1.5 }, observed: row.observed }]);
    r.store.userDelete("a");
    await r.scan({ me });
    expect(await r.entry("a")).toMatchObject({ deleted: true, mtime: 0 });
  });

  it("skips a file with more chunks than a peer accepts, keeping the version it had", async () => {
    const r = await rig();
    limit.chunks = 2;
    r.store.userWrite("big", new Uint8Array(2 * 1024 * 1024));
    expect((await r.scan({ me })).skipped).toEqual([]);
    const before = await r.entry("big");
    expect(before.chunks).toHaveLength(2);

    r.store.userWrite("big", new Uint8Array(3 * 1024 * 1024));
    r.store.userWrite("small", "x");
    expect(await r.scan({ me })).toEqual({ changed: 1, emptied: false, skipped: ["big"] });
    expect(await r.entry("big")).toEqual(before);
    expect(await overWire(r)).toHaveLength(2);
  });
});
