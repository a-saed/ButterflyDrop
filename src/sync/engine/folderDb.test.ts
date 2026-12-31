import "fake-indexeddb/auto";
import { nanoid } from "nanoid";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openFolderDb, type FolderDb } from "./folderDb";
import type { Entry, FolderRecord, Member, PendingRow } from "./types";

const DAY = 24 * 60 * 60 * 1000;
const F = "folder-1";
const opened: FolderDb[] = [];

async function open(name: string = nanoid()): Promise<FolderDb> {
  const db = await openFolderDb(name);
  opened.push(db);
  return db;
}

afterEach(() => {
  for (const db of opened.splice(0)) db.close();
  vi.restoreAllMocks();
});

const entry = (path: string, over: Partial<Entry> = {}): Entry => ({
  path,
  kind: "file",
  size: 3,
  mtime: 1,
  hash: `hash-${path}`,
  chunks: [{ hash: `chunk-${path}`, size: 3 }],
  vv: { me: 1 },
  modifiedBy: "me",
  deleted: false,
  ...over,
});

const tombstone = (path: string, deletedAt: number) =>
  entry(path, { deleted: true, deletedAt, hash: null, chunks: [], size: 0 });

const change = (e: Entry) => ({ entry: e, observed: { size: e.size, mtime: e.mtime } });

const member = (deviceId: string, over: Partial<Member> = {}): Member => ({
  deviceId,
  name: deviceId,
  publicKey: "key",
  addedBy: "me",
  addedAt: 1,
  acceptedAt: 1,
  updatedAt: 1,
  updatedBy: "me",
  ...over,
});

const folder = (over: Partial<FolderRecord> = {}): FolderRecord => ({
  folderId: F,
  name: "Photos",
  nameUpdatedAt: 1,
  nameUpdatedBy: "me",
  createdBy: "me",
  createdAt: 1,
  members: [],
  epoch: "e1",
  headSeq: 0,
  lastStamp: 0,
  scannedSeq: 0,
  status: "active",
  ...over,
});

async function setup(over: Partial<FolderRecord> = {}, name?: string) {
  const db = await open(name);
  await db.updateFolder(F, () => folder(over));
  return db;
}

const paths = async (db: FolderDb) => (await db.journal(F, 0, 100)).map((r) => r.entry.path);
const pendingOf = async (db: FolderDb) =>
  (await db.listPending(F)).map((p) => `${p.peerId}:${p.entry.path}`);

describe("folder records", () => {
  it("updateFolder starts the counters at 0 on a new record and protects them afterwards", async () => {
    const db = await open();
    const created = await db.updateFolder(F, (f) => {
      expect(f).toBeNull();
      return folder({ headSeq: 9, lastStamp: 9, scannedSeq: 9 });
    });
    expect(created).toMatchObject({ headSeq: 0, lastStamp: 0, scannedSeq: 0 });
    await db.commit(F, [change(entry("a"))], { lastStamp: 50, scanDone: true });

    const updated = await db.updateFolder(F, (f) => {
      // Mutating what was passed in must not get round the protection either.
      f!.headSeq = 100;
      f!.lastStamp = 0;
      f!.scannedSeq = 100;
      f!.name = "Renamed";
      return f!;
    });

    expect(updated).toMatchObject({ name: "Renamed", headSeq: 1, lastStamp: 50, scannedSeq: 1 });
    expect(await db.getFolder(F)).toEqual(updated);
    expect(await db.listFolders()).toEqual([updated]);
    expect(await db.getFolder("other")).toBeNull();
  });

  it("updateFolder writes nothing when the callback throws", async () => {
    const db = await setup();
    const boom = new Error("boom");

    await expect(
      db.updateFolder(F, (f) => {
        f!.name = "Lost";
        throw boom;
      }),
    ).rejects.toBe(boom);

    expect((await db.getFolder(F))!.name).toBe("Photos");
  });
});

describe("journal", () => {
  it("commit gives rows consecutive seqs, and a rewritten path moves to the end of the journal", async () => {
    const db = await setup();

    expect(await db.commit(F, [change(entry("a")), change(entry("b")), change(entry("c"))])).toBe(3);
    expect(await db.commit(F, [change(entry("a", { mtime: 2 }))])).toBe(4);

    const rows = await db.journal(F, 0, 100);
    expect(rows.map((r) => [r.entry.path, r.localSeq])).toEqual([["b", 2], ["c", 3], ["a", 4]]);
    expect((await db.journal(F, 2, 1)).map((r) => r.entry.path)).toEqual(["c"]);
    expect(await db.journal(F, 0, 0)).toEqual([]);
    expect((await db.getFolder(F))!.headSeq).toBe(4);
  });

  it("20 concurrent commits never share a seq", async () => {
    const db = await setup();

    const heads = await Promise.all(Array.from({ length: 20 }, (_, i) => db.commit(F, [change(entry(`f${i}`))])));

    const expected = Array.from({ length: 20 }, (_, i) => i + 1);
    expect([...heads].sort((a, b) => a - b)).toEqual(expected);
    expect((await db.journal(F, 0, 100)).map((r) => r.localSeq)).toEqual(expected);
  });

  it("commit rejects for a folder that doesn't exist and writes nothing", async () => {
    const db = await open();

    await expect(db.commit(F, [change(entry("a"))])).rejects.toThrow();

    expect(await db.getRow(F, "a")).toBeNull();
    expect(await db.getFolder(F)).toBeNull();
  });

  it("commit raises lastStamp, never lowers it, and marks a finished scan", async () => {
    const db = await setup();

    await db.commit(F, [change(entry("a"))], { lastStamp: 100 });
    expect(await db.getFolder(F)).toMatchObject({ lastStamp: 100, scannedSeq: 0 });
    await db.commit(F, [change(entry("b"))], { lastStamp: 40, scanDone: true });

    expect(await db.getFolder(F)).toMatchObject({ lastStamp: 100, headSeq: 2, scannedSeq: 2 });
  });

  it("contentSeq follows localSeq, except for a commit that did not change the store", async () => {
    const db = await setup();
    const seqs = async () => {
      const { localSeq, contentSeq } = (await db.getRow(F, "a"))!;
      return [localSeq, contentSeq];
    };
    await db.commit(F, [{ entry: entry("b"), observed: null }, { entry: entry("a"), observed: null, sameContent: true }]);
    expect(await seqs()).toEqual([2, 2]);
    await db.commit(F, [{ entry: entry("a"), observed: null, sameContent: true }]);
    expect(await seqs()).toEqual([3, 2]);
    await db.commit(F, [{ entry: entry("a"), observed: null }]);
    expect(await seqs()).toEqual([4, 4]);
  });

  it("returns rows without the internal columns and keeps folders apart", async () => {
    const db = await setup();
    await db.updateFolder("folder-2", () => folder({ folderId: "folder-2" }));
    await db.commit(F, [change(entry("a"))]);
    await db.commit("folder-2", [change(entry("z"))]);

    const row = { folderId: F, entry: entry("a"), localSeq: 1, contentSeq: 1, observed: { size: 3, mtime: 1 } };
    expect(await db.getRow(F, "a")).toStrictEqual(row);
    expect(await db.allRows(F)).toStrictEqual(new Map([["a", row]]));
    expect(await db.journal(F, 0, 100)).toStrictEqual([row]);
    expect(await db.getRow(F, "z")).toBeNull();
  });

  it("setObserved changes only the observed stamp", async () => {
    const db = await setup();
    await db.commit(F, [change(entry("a"))]);

    await db.setObserved(F, "a", { size: 3, mtime: 77 });
    await db.setObserved(F, "missing", { size: 1, mtime: 1 });

    expect(await db.getRow(F, "a")).toMatchObject({ localSeq: 1, observed: { size: 3, mtime: 77 } });
    expect((await db.getFolder(F))!.headSeq).toBe(1);
    expect(await db.getRow(F, "missing")).toBeNull();
  });

  it("hasLiveChild sees live descendants only, not siblings sharing a prefix", async () => {
    const db = await setup();
    const siblings = ["dir", "dir2/x", "dir-x/x", "dir0", "di"];
    await db.commit(F, [...siblings.map((p) => change(entry(p))), change(tombstone("dir/gone", 1))]);
    expect(await db.hasLiveChild(F, "dir")).toBe(false);

    await db.commit(F, [change(entry("dir/sub/\uffff"))]);

    expect(await db.hasLiveChild(F, "dir")).toBe(true);
    expect(await db.hasLiveChild(F, "dir/sub")).toBe(true);
    expect(await db.hasLiveChild("folder-2", "dir")).toBe(false);
  });
});

describe("receive and pending", () => {
  it("receive refuses a gap and a replay and writes nothing", async () => {
    const db = await setup();
    await db.resetCursor(F, "p", "r1");
    expect(await db.receive(F, "p", "r1", 1, 2, [entry("a")])).toBe(true);

    expect(await db.receive(F, "p", "r1", 4, 5, [entry("gap")])).toBe(false);
    expect(await db.receive(F, "p", "r1", 1, 2, [entry("replay")])).toBe(false);
    expect(await db.receive(F, "p", "other", 3, 3, [entry("epoch")])).toBe(false);
    expect(await db.receive(F, "p", "r1", 3, 2, [entry("backwards")])).toBe(false);
    expect(await db.receive(F, "q", "r1", 1, 1, [entry("no-cursor")])).toBe(false);

    expect(await pendingOf(db)).toEqual(["p:a"]);
    expect((await db.getCursor(F, "p")).receivedUpTo).toBe(2);
    expect((await db.getCursor(F, "q")).receivedUpTo).toBe(0);
  });

  it("receive refuses an empty epoch, which is what a missing cursor reads as", async () => {
    const db = await setup();

    expect(await db.receive(F, "p", "", 1, 1, [entry("a")])).toBe(false);

    expect(await db.listPending(F)).toEqual([]);
    expect((await db.getCursor(F, "p")).receivedUpTo).toBe(0);
  });

  it("receive accepts an empty batch that moves the cursor", async () => {
    const db = await setup();
    await db.resetCursor(F, "p", "r1");

    expect(await db.receive(F, "p", "r1", 1, 7, [])).toBe(true);

    expect((await db.getCursor(F, "p")).receivedUpTo).toBe(7);
  });

  it("receive writes entries and cursor together", async () => {
    const db = await setup();
    await db.resetCursor(F, "p", "r1");
    // Can't be cloned into IndexedDB, so the second write fails after the first ones were queued.
    const poisoned = { ...entry("b"), extra: () => 1 } as Entry;

    await expect(db.receive(F, "p", "r1", 1, 2, [entry("a"), poisoned])).rejects.toThrow();

    expect(await db.listPending(F)).toEqual([]);
    expect((await db.getCursor(F, "p")).receivedUpTo).toBe(0);
  });

  it("a newer pending row for a path replaces the old one and clears its error", async () => {
    const db = await setup();
    await db.resetCursor(F, "p", "r1");
    await db.receive(F, "p", "r1", 1, 1, [entry("a")]);
    await db.setPendingError((await db.listPending(F))[0], "disk full");
    expect((await db.listPending(F))[0].error).toBe("disk full");

    await db.receive(F, "p", "r1", 2, 2, [entry("a", { vv: { me: 2 } })]);

    expect(await db.listPending(F)).toStrictEqual([
      { folderId: F, peerId: "p", entry: entry("a", { vv: { me: 2 } }) },
    ]);
  });

  it("setPendingError sets and clears", async () => {
    const db = await setup();
    await db.resetCursor(F, "p", "r1");
    await db.receive(F, "p", "r1", 1, 1, [entry("a")]);
    const [row] = await db.listPending(F);

    await db.setPendingError(row, "nope");
    await db.setPendingError(row, undefined);

    expect(await db.listPending(F)).toStrictEqual([row]);
  });

  it("finishing an old pending row leaves a newer one from the same peer in place", async () => {
    const db = await setup();
    await db.resetCursor(F, "p", "r1");
    await db.receive(F, "p", "r1", 1, 1, [entry("a")]);
    const [old] = await db.listPending(F);
    await db.receive(F, "p", "r1", 2, 2, [entry("a", { vv: { me: 2 } })]);

    await db.commit(F, [change(old.entry)], { pendingDone: [old] });
    await db.dropPending(old);
    await db.setPendingError(old, "stale");

    const [newer] = await db.listPending(F);
    expect(newer.entry.vv).toEqual({ me: 2 });
    expect(newer.error).toBeUndefined();

    await db.commit(F, [change(newer.entry)], { pendingDone: [newer] });
    expect(await db.listPending(F)).toEqual([]);
  });

  it("dropPending removes only that peer's row for the path", async () => {
    const db = await setup();
    for (const peer of ["p", "q"]) {
      await db.resetCursor(F, peer, "r1");
      await db.receive(F, peer, "r1", 1, 1, [entry("a")]);
    }

    await db.dropPending((await db.listPending(F))[0]);

    expect(await pendingOf(db)).toEqual(["q:a"]);
  });

  it("a commit that fails keeps the pending row", async () => {
    const db = await setup();
    await db.resetCursor(F, "p", "r1");
    await db.receive(F, "p", "r1", 1, 1, [entry("a")]);
    const done: PendingRow[] = await db.listPending(F);
    const poisoned = { ...entry("b"), extra: () => 1 } as Entry;

    await expect(
      db.commit(F, [change(entry("a")), change(poisoned)], { pendingDone: done, lastStamp: 5 }),
    ).rejects.toThrow();

    expect(await pendingOf(db)).toEqual(["p:a"]);
    expect(await paths(db)).toEqual([]);
    expect(await db.getFolder(F)).toMatchObject({ headSeq: 0, lastStamp: 0 });
  });
});

describe("cursors", () => {
  it("a missing cursor reads as empty", async () => {
    const db = await setup();

    expect(await db.getCursor(F, "p")).toStrictEqual({ epoch: "", receivedUpTo: 0, ackEpoch: "", ackedUpTo: 0 });
  });

  it("setAck never lowers the value within an epoch", async () => {
    const db = await setup();

    await db.setAck(F, "p", "e1", 5);
    await db.setAck(F, "p", "e1", 3);
    expect(await db.getCursor(F, "p")).toMatchObject({ ackEpoch: "e1", ackedUpTo: 5 });
    await db.setAck(F, "p", "e2", 2);
    expect(await db.getCursor(F, "p")).toMatchObject({ ackEpoch: "e2", ackedUpTo: 2 });
  });

  it("resetCursor on a new epoch starts from 0 and clears that peer's pending only", async () => {
    const db = await setup();
    for (const peer of ["p", "q"]) {
      await db.resetCursor(F, peer, "r1");
      await db.receive(F, peer, "r1", 1, 4, [entry("a"), entry("b")]);
    }
    await db.setAck(F, "p", "e1", 9);

    await db.resetCursor(F, "p", "r2");

    expect(await db.getCursor(F, "p")).toStrictEqual({ epoch: "r2", receivedUpTo: 0, ackEpoch: "e1", ackedUpTo: 9 });
    expect(await pendingOf(db)).toEqual(["q:a", "q:b"]);
    expect((await db.getCursor(F, "q")).receivedUpTo).toBe(4);
  });
});

describe("chunk lookup", () => {
  it("findChunk returns offsets, including a chunk used twice in one file, and nothing for tombstones", async () => {
    const db = await setup();
    const twice = [
      { hash: "x", size: 10 },
      { hash: "y", size: 20 },
      { hash: "x", size: 10 },
    ];
    await db.commit(F, [
      change(entry("a", { chunks: twice })),
      change(entry("b", { chunks: [{ hash: "y", size: 20 }] })),
      change(entry("dead", { deleted: true, chunks: [{ hash: "z", size: 1 }] })),
    ]);

    expect(await db.findChunk(F, "x")).toEqual([
      { path: "a", offset: 0, size: 10 },
      { path: "a", offset: 30, size: 10 },
    ]);
    expect(await db.findChunk(F, "y")).toEqual([
      { path: "a", offset: 10, size: 20 },
      { path: "b", offset: 0, size: 20 },
    ]);
    expect(await db.findChunk(F, "z")).toEqual([]);
    expect(await db.findChunk("folder-2", "x")).toEqual([]);

    await db.commit(F, [change(tombstone("a", 1))]);
    expect(await db.findChunk(F, "x")).toEqual([]);
  });
});

describe("chunk lookup in large files", () => {
  const CHUNKS = 500;
  const large = (path: string, first = 0, over: Partial<Entry> = {}) => {
    const chunks = Array.from({ length: CHUNKS }, (_, i) => ({ hash: `c${first + i}`, size: 10 + i }));
    return entry(path, { size: chunks.reduce((n, c) => n + c.size, 0), chunks, ...over });
  };
  /** Counts the rows of the index that are read, each with its whole chunk list. */
  const countRows = () => {
    let rows = 0;
    const count = (proto: IDBObjectStore | IDBIndex, name: "get" | "getAll") => {
      const original = proto[name] as (...a: unknown[]) => IDBRequest;
      vi.spyOn(proto, name).mockImplementation(function (this: IDBObjectStore | IDBIndex, ...args: unknown[]) {
        const store = "objectStore" in this ? this.objectStore : this;
        const request = original.apply(this, args);
        if (store.name === "entries") {
          request.addEventListener("success", () => (rows += name === "get" ? 1 : (request.result as unknown[]).length));
        }
        return request;
      });
    };
    for (const proto of [IDBObjectStore.prototype, IDBIndex.prototype]) for (const n of ["get", "getAll"] as const) count(proto, n);
    return () => rows;
  };

  it("reads a file's row once, however many of its chunks are looked up", async () => {
    const db = await setup();
    await db.commit(F, [change(large("big")), change(large("copy"))]);
    const rows = countRows();
    let offset = 0;
    for (let i = 0; i < CHUNKS; i++) {
      const at = { offset, size: 10 + i };
      expect(await db.findChunk(F, `c${i}`)).toEqual([{ path: "big", ...at }, { path: "copy", ...at }]);
      offset += 10 + i;
    }
    expect(rows()).toBe(2);
  });

  it("hasChunk reads no row at all", async () => {
    const db = await setup();
    await db.commit(F, [change(large("big")), change(tombstone("gone", 1))]);
    const rows = countRows();
    expect(await db.hasChunk(F, "c0")).toBe(true);
    expect(await db.hasChunk(F, "nope")).toBe(false);
    expect(await db.hasChunk("folder-2", "c0")).toBe(false);
    expect(rows()).toBe(0);
  });

  it.each(["this", "another"])("sees at once that a file was changed, through %s connection", async (which) => {
    const name = nanoid();
    const db = await setup({}, name);
    const writer = which === "this" ? db : await open(name);
    await db.commit(F, [change(large("big"))]);
    expect(await db.findChunk(F, "c7")).toEqual([{ path: "big", offset: 91, size: 17 }]);

    // One chunk less in front, so all others move.
    await writer.commit(F, [change(large("big", 1))]);
    expect(await db.findChunk(F, "c7")).toEqual([{ path: "big", offset: 75, size: 16 }]);
    expect(await db.findChunk(F, "c0")).toEqual([]);

    // The new journal gives the file the same seq as the old one did.
    const { localSeq } = (await db.getRow(F, "big"))!;
    await writer.deleteFolderData(F);
    expect(await db.findChunk(F, "c7")).toEqual([]);
    for (let i = 1; i < localSeq; i++) await writer.commit(F, [change(entry("other"))]);
    await writer.commit(F, [change(large("big", 2))]);
    expect((await db.getRow(F, "big"))!.localSeq).toBe(localSeq);
    expect(await db.findChunk(F, "c7")).toEqual([{ path: "big", offset: 60, size: 15 }]);

    await writer.commit(F, [change(tombstone("big", 1))]);
    expect(await db.findChunk(F, "c7")).toEqual([]);
  });
});

describe("transactions", () => {
  it("flushes to disk before reporting writes that move seqs, cursors or the epoch", async () => {
    const db = await setup();
    await db.resetCursor(F, "p", "r1");
    await db.receive(F, "p", "r1", 1, 1, [entry("a")]);
    const [row] = await db.listPending(F);
    const spy = vi.spyOn(IDBDatabase.prototype, "transaction");
    const durability = async (write: () => Promise<unknown>) => {
      spy.mockClear();
      await write();
      expect(spy).toHaveBeenCalledTimes(1);
      return (spy.mock.results[0].value as IDBTransaction).durability;
    };

    const strict = [
      () => db.commit(F, [change(entry("a"))]),
      () => db.receive(F, "p", "r1", 2, 2, []),
      () => db.resetCursor(F, "p", "r2"),
      () => db.updateFolder(F, (f) => f!),
      () => db.pruneTombstones(F, "me", 0),
      () => db.deleteFolderData(F),
    ];
    for (const write of strict) expect(await durability(write)).toBe("strict");

    const relaxed = [
      () => db.setObserved(F, "a", { size: 1, mtime: 1 }),
      () => db.setPendingError(row, "x"),
      () => db.setAck(F, "p", "e1", 1),
      () => db.dropPending(row),
    ];
    for (const write of relaxed) expect(await durability(write)).toBe("default");
  });

  it("reports why a write failed, not the AbortError that followed", async () => {
    const db = await setup();
    await db.resetCursor(F, "p", "r1");
    await db.receive(F, "p", "r1", 1, 1, [entry("a")]);
    const pendingDone = await db.listPending(F);
    // add() on a taken key fails only once the request runs, like a full disk; the read of
    // pendingDone queued behind it then fails with a bare AbortError.
    vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, value) {
      return this.add(value);
    });

    await expect(
      db.commit(F, [change(entry("b")), change(entry("b"))], { pendingDone }),
    ).rejects.toMatchObject({ name: "ConstraintError" });
  });
});

describe("lifetime", () => {
  it("everything survives close and reopen", async () => {
    const name = nanoid();
    const db = await setup({}, name);
    await db.commit(F, [change(entry("a"))], { lastStamp: 7, scanDone: true });
    await db.resetCursor(F, "p", "r1");
    await db.receive(F, "p", "r1", 1, 1, [entry("b")]);
    await db.setAck(F, "p", "e1", 1);
    const snapshot = async (d: FolderDb) => [
      await d.listFolders(),
      await d.journal(F, 0, 10),
      await d.listPending(F),
      await d.getCursor(F, "p"),
      await d.findChunk(F, "chunk-a"),
    ];
    const before = await snapshot(db);
    db.close();

    expect(await snapshot(await open(name))).toEqual(before);
  });

  it("closes itself when a newer version of the database is opened", async () => {
    const name = nanoid();
    const db = await setup({}, name);

    const upgraded = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("blocked"));
    });
    upgraded.close();

    await expect(db.listFolders()).rejects.toThrow();
  });

  it("deleteFolderData restarts the journal under a new epoch and keeps lastStamp", async () => {
    const db = await setup();
    await db.updateFolder("folder-2", () => folder({ folderId: "folder-2" }));
    await db.commit("folder-2", [change(entry("z"))]);
    await db.commit(F, [change(entry("a"))], { lastStamp: 42, scanDone: true });
    await db.resetCursor(F, "p", "r1");
    await db.receive(F, "p", "r1", 1, 1, [entry("b")]);
    await db.setAck(F, "p", "e1", 1);
    await db.updateFolder(F, (f) => ({ ...f!, emptied: true }));

    await db.deleteFolderData(F);

    const record = (await db.getFolder(F))!;
    expect(record).toMatchObject({ name: "Photos", headSeq: 0, scannedSeq: 0, lastStamp: 42 });
    expect(record.emptied).toBeUndefined();
    expect(record.epoch).not.toBe("e1");
    expect(record.epoch).not.toBe("");
    expect(record.epoch).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(await db.allRows(F)).toEqual(new Map());
    expect(await db.listPending(F)).toEqual([]);
    expect(await db.findChunk(F, "chunk-a")).toEqual([]);
    expect(await db.getCursor(F, "p")).toEqual({ epoch: "", receivedUpTo: 0, ackEpoch: "", ackedUpTo: 0 });
    expect(await db.commit(F, [change(entry("c"))])).toBe(1);
    expect(await db.getRow("folder-2", "z")).not.toBeNull();
  });
});

describe("tombstone pruning", () => {
  const deletedAt = 1000;
  const after = (days: number) => deletedAt + days * DAY;

  async function withTombstone(members: Member[]) {
    const db = await setup({ members: [member("me"), ...members] });
    await db.commit(F, [change(entry("live")), change(tombstone("gone", deletedAt))]);
    return db;
  }

  it("a tombstone is kept while a member hasn't acknowledged it, at 89 days, or after an ack for an older epoch; pruned at 91 days with all acks", async () => {
    const db = await withTombstone([member("p"), member("q")]);

    await db.setAck(F, "p", "e1", 2);
    expect(await db.pruneTombstones(F, "me", after(91))).toBe(0);
    await db.setAck(F, "q", "e1", 1);
    expect(await db.pruneTombstones(F, "me", after(91))).toBe(0);
    await db.setAck(F, "q", "e0", 2);
    expect(await db.pruneTombstones(F, "me", after(91))).toBe(0);
    await db.setAck(F, "q", "e1", 2);
    expect(await db.pruneTombstones(F, "me", after(89))).toBe(0);
    expect(await db.pruneTombstones(F, "me", after(90))).toBe(0);
    expect(await paths(db)).toEqual(["live", "gone"]);

    expect(await db.pruneTombstones(F, "me", after(91))).toBe(1);

    expect(await paths(db)).toEqual(["live"]);
    expect((await db.getFolder(F))!.headSeq).toBe(2);
  });

  it("an invited member who never accepted blocks pruning; a removed one doesn't", async () => {
    const db = await withTombstone([member("p", { acceptedAt: undefined })]);
    expect(await db.pruneTombstones(F, "me", after(91))).toBe(0);

    await db.updateFolder(F, (f) => ({ ...f!, members: [member("me"), member("p", { removedAt: 5 })] }));

    expect(await db.pruneTombstones(F, "me", after(91))).toBe(1);
  });

  it("a folder with only us as a member prunes at 91 days", async () => {
    const db = await withTombstone([]);

    expect(await db.pruneTombstones(F, "me", after(91))).toBe(1);

    expect(await paths(db)).toEqual(["live"]);
  });

  it("prunes nothing for an unknown folder", async () => {
    const db = await open();

    expect(await db.pruneTombstones(F, "me", after(91))).toBe(0);
  });
});
