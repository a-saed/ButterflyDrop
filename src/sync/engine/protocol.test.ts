import { describe, expect, it } from "vitest";
import { decodeControl, decodeHeader, encodeControl, Reassembler } from "./frames";
import { batchEntries, parseFrame, type EngineFrame, type SharedFolder } from "./protocol";
import type { Entry, LocalRow } from "./types";

const A = "A".repeat(22);
const B = "B".repeat(22);
const FOLDER = "f".repeat(22);
const EPOCH = "e".repeat(22);
const H = "h".repeat(43);
const KiB = 1024;
const MiB = 1024 * KiB;

const file = (over: Partial<Entry> = {}): Entry => ({
  path: "docs/a.txt",
  kind: "file",
  size: 64 * KiB + 1,
  mtime: 1000,
  hash: H,
  chunks: [
    { hash: H, size: 64 * KiB },
    { hash: H, size: 1 },
  ],
  vv: { [A]: 1 },
  modifiedBy: A,
  deleted: false,
  ...over,
});
const bare = { size: 0, hash: null, chunks: [] };
const dir = (over: Partial<Entry> = {}) => file({ ...bare, path: "docs", kind: "dir", ...over });
const tomb = (over: Partial<Entry> = {}) => file({ ...bare, deleted: true, deletedAt: 2000, ...over });

const member = (over: Record<string, unknown> = {}) => ({
  deviceId: A,
  name: "Laptop",
  publicKey: "MFkw_-Ab09",
  addedBy: A,
  addedAt: 1,
  updatedAt: 1,
  updatedBy: A,
  ...over,
});
const shared = (over: Record<string, unknown> = {}): SharedFolder => ({
  folderId: FOLDER,
  name: "Photos",
  nameUpdatedAt: 1,
  nameUpdatedBy: A,
  createdBy: A,
  createdAt: 1,
  members: [member(), member({ deviceId: B, acceptedAt: 2, removedAt: 3 })],
  ...over,
});

const index = (over: Record<string, unknown> = {}) => ({
  t: "INDEX",
  folderId: FOLDER,
  epoch: EPOCH,
  fromSeq: 1,
  toSeq: 3,
  headSeq: 3,
  entries: [file(), dir(), tomb({ path: "old" })],
  ...over,
});
const withEntry = (entry: unknown) => index({ entries: [file({ path: "fine" }), entry] });
const offer = (over: Record<string, unknown>) => ({ t: "FOLDER_OFFER", folder: shared(over) });
const hello = (folders: unknown) => ({ t: "HELLO", protocol: 2, folders });
const helloFolder = { folderId: FOLDER, epoch: EPOCH, headSeq: 0 };

const frames: EngineFrame[] = [
  { t: "HELLO", protocol: 2, folders: [helloFolder] },
  { t: "FOLDER_OFFER", folder: shared() },
  { t: "FOLDER_META", folder: shared() },
  { t: "FOLDER_ACCEPT", folderId: FOLDER },
  { t: "FOLDER_DECLINE", folderId: FOLDER },
  { t: "INDEX_REQ", folderId: FOLDER, epoch: EPOCH, sinceSeq: 0 },
  index() as EngineFrame,
  { t: "CHUNK_REQ", requestId: 1, folderId: FOLDER, hash: H, size: MiB },
  { t: "CHUNK_ERR", requestId: 0xffffffff, code: "NOT_AVAILABLE" },
  { t: "CHUNK_ERR", requestId: 2, code: "READ_ERROR" },
  { t: "CANCEL", requestId: 1 },
  { t: "SYNCED", folderId: FOLDER, epoch: EPOCH, withSeq: 0 },
];

function overWire(frame: object) {
  const reassembler = new Reassembler();
  let out: Uint8Array | null = null;
  for (const piece of encodeControl(frame as { t: string } & Record<string, unknown>, 1)) {
    decodeHeader(piece);
    out = reassembler.push(piece)?.payload ?? out;
  }
  return parseFrame(decodeControl(out!));
}

describe("parseFrame", () => {
  it.each(frames)("round-trips $t", (frame) => {
    expect(overWire(frame)).toStrictEqual(frame);
  });

  it("accepts the edges: an empty file, a dir tombstone, an empty final batch, no folders", () => {
    const empty = file({ size: 0, chunks: [] });
    for (const frame of [
      index({ entries: [empty, tomb({ path: "d", kind: "dir" })] }),
      index({ fromSeq: 3, entries: [] }),
      hello([]),
    ]) {
      expect(overWire(frame)).toStrictEqual(frame);
    }
  });

  it("drops deletedAt from a live entry", () => {
    const frame = parseFrame(index({ entries: [file({ deletedAt: 5 })] }));
    expect(frame).toStrictEqual(index({ entries: [file()] }));
  });

  it("unknown extra fields are dropped", () => {
    const extra = { junk: true };
    const noisy = {
      ...index({ entries: [{ ...file({ chunks: [{ hash: H, size: 5, ...extra }], size: 5 }), ...extra }] }),
      ...extra,
    };
    expect(parseFrame(noisy)).toStrictEqual(index({ entries: [file({ chunks: [{ hash: H, size: 5 }], size: 5 })] }));
    expect(
      parseFrame({ ...offer({ members: [member(extra)], epoch: EPOCH, headSeq: 9 }), ...extra }),
    ).toStrictEqual(offer({ members: [member()] }));
    expect(parseFrame(hello([{ ...helloFolder, ...extra }]))).toStrictEqual(hello([helloFolder]));
  });

  it("returns no references into the input", () => {
    const raw = index();
    const parsed = parseFrame(raw) as Extract<EngineFrame, { t: "INDEX" }>;
    const entry = raw.entries[0];
    expect(parsed.entries).not.toBe(raw.entries);
    expect(parsed.entries[0]).not.toBe(entry);
    expect(parsed.entries[0].vv).not.toBe(entry.vv);
    expect(parsed.entries[0].chunks).not.toBe(entry.chunks);
    expect(parsed.entries[0].chunks[0]).not.toBe(entry.chunks[0]);
    const rawOffer = offer({});
    const folder = (parseFrame(rawOffer) as Extract<EngineFrame, { t: "FOLDER_OFFER" }>).folder;
    expect(folder.members[0]).not.toBe(rawOffer.folder.members[0]);
  });

  const many = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
  const id = (i: number) => String(i).padStart(22, "0");

  it("accepts counts exactly at the limits", () => {
    for (const frame of [
      offer({ members: many(64, (i) => member({ deviceId: id(i) })) }),
      withEntry(file({ vv: Object.fromEntries(many(1024, (i) => [id(i), 0])) })),
      index({ entries: many(5000, (i) => dir({ path: `d${i}` })), toSeq: 5000, headSeq: 5000 }),
      hello(many(10_000, (i) => ({ ...helloFolder, folderId: id(i) }))),
      offer({ name: "n".repeat(100), createdAt: 8.64e15 }),
    ]) {
      expect(parseFrame(frame)).not.toBeNull();
    }
  });

  const bad: [string, () => { t: string } & Record<string, unknown>][] = [
    ["an unknown type", () => ({ t: "NOPE" })],
    ["a prototype key as type", () => ({ t: "__proto__" })],
    ["HELLO with protocol 1", () => ({ ...hello([]), protocol: 1 })],
    ["HELLO without folders", () => hello(undefined)],
    ["HELLO with a duplicate folder", () => hello([helloFolder, helloFolder])],
    ["HELLO with too many folders", () => hello(many(10_001, (i) => ({ ...helloFolder, folderId: id(i) })))],
    ["a short folder id", () => ({ t: "FOLDER_ACCEPT", folderId: "f" })],
    ["a folder id with a colon", () => ({ t: "FOLDER_DECLINE", folderId: `${"f".repeat(21)}:` })],
    ["an empty epoch", () => index({ epoch: "" })],
    ["a negative sinceSeq", () => ({ t: "INDEX_REQ", folderId: FOLDER, epoch: EPOCH, sinceSeq: -1 })],
    ["an unsafe withSeq", () => ({ t: "SYNCED", folderId: FOLDER, epoch: EPOCH, withSeq: 2 ** 53 })],
    ["fromSeq 0", () => index({ fromSeq: 0 })],
    ["toSeq below fromSeq", () => index({ fromSeq: 3, toSeq: 2 })],
    ["headSeq below toSeq", () => index({ headSeq: 2 })],
    ["a fractional seq", () => index({ toSeq: 2.5 })],
    ["too many entries", () => index({ entries: many(5001, (i) => dir({ path: `d${i}` })), headSeq: 6000, toSeq: 6000 })],
    ["a duplicate path", () => index({ entries: [file(), tomb()] })],
    ["a null entry", () => withEntry(null)],
    ["a parent path", () => withEntry(file({ path: "../x" }))],
    ["an absolute path", () => withEntry(file({ path: "/x" }))],
    ["an NFD path", () => withEntry(file({ path: "cafe\u0301" }))],
    ["an ignored path", () => withEntry(file({ path: "node_modules/x" }))],
    ["an unknown kind", () => withEntry(file({ kind: "link" as "file" }))],
    ["a negative size", () => withEntry(file({ size: -1, chunks: [] }))],
    ["a chunk-sum mismatch", () => withEntry(file({ size: 5 }))],
    ["a live file without a hash", () => withEntry(file({ hash: null }))],
    ["a padded hash", () => withEntry(file({ hash: `${"h".repeat(42)}=` }))],
    ["a bad chunk hash", () => withEntry(file({ size: 1, chunks: [{ hash: "x", size: 1 }] }))],
    ["an empty chunk", () => withEntry(file({ size: 0, chunks: [{ hash: H, size: 0 }] }))],
    ["a chunk over 1 MiB", () => withEntry(file({ size: MiB + 1, chunks: [{ hash: H, size: MiB + 1 }] }))],
    ["a small chunk that is not last", () => withEntry(file({ size: 2, chunks: [{ hash: H, size: 1 }, { hash: H, size: 1 }] }))],
    ["too many chunks", () => withEntry(file({ size: 200_001 * 64 * KiB, chunks: many(200_001, () => ({ hash: H, size: 64 * KiB })) }))],
    ["a dir with a size", () => withEntry(dir({ size: 1 }))],
    ["a dir with a hash", () => withEntry(dir({ hash: H }))],
    ["a tombstone with chunks", () => withEntry(tomb({ chunks: [{ hash: H, size: 1 }] }))],
    ["a tombstone without deletedAt", () => withEntry(tomb({ deletedAt: undefined }))],
    ["a non-boolean deleted", () => withEntry(file({ deleted: 0 as unknown as boolean }))],
    ["a timestamp out of range", () => withEntry(file({ mtime: 8.64e15 + 1 }))],
    ["a fractional timestamp", () => withEntry(file({ mtime: 1.5 }))],
    ["a __proto__ vv key", () => withEntry(file({ vv: JSON.parse('{"__proto__": 1}') }))],
    ["an array as vv", () => withEntry(file({ vv: [] as unknown as Entry["vv"] }))],
    ["a negative vv component", () => withEntry(file({ vv: { [A]: -1 } }))],
    ["too many vv components", () => withEntry(file({ vv: Object.fromEntries(many(1025, (i) => [id(i), 0])) }))],
    ["a bad modifiedBy", () => withEntry(file({ modifiedBy: "me" }))],
    ["an over-long member list", () => offer({ members: many(65, (i) => member({ deviceId: id(i) })) })],
    ["a duplicate member", () => offer({ members: [member(), member()] })],
    ["an empty folder name", () => offer({ name: "" })],
    ["an over-long member name", () => offer({ members: [member({ name: "n".repeat(101) })] })],
    ["a bad nameUpdatedBy", () => offer({ nameUpdatedBy: "x" })],
    ["a bad createdBy", () => offer({ createdBy: "x" })],
    ["a bad addedBy", () => offer({ members: [member({ addedBy: "x" })] })],
    ["a bad updatedBy", () => offer({ members: [member({ updatedBy: "x" })] })],
    ["a null removedAt", () => offer({ members: [member({ removedAt: null })] })],
    ["a standard base64 public key", () => offer({ members: [member({ publicKey: "ab+/=" })] })],
    ["an over-long public key", () => offer({ members: [member({ publicKey: "k".repeat(1025) })] })],
    ["requestId 0", () => ({ t: "CANCEL", requestId: 0 })],
    ["a requestId over u32", () => ({ t: "CANCEL", requestId: 2 ** 32 })],
    ["an unknown error code", () => ({ t: "CHUNK_ERR", requestId: 1, code: "OOPS" })],
    ["a chunk request over 1 MiB", () => ({ t: "CHUNK_REQ", requestId: 1, folderId: FOLDER, hash: H, size: MiB + 1 })],
  ];

  it("rejects a huge run of combining marks quickly", () => {
    const frame = withEntry(file({ path: "a" + "\u0301\u0316".repeat(200_000) }));
    const start = performance.now();
    expect(parseFrame(frame)).toBeNull();
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it.each(bad)("rejects %s", (_, make) => {
    expect(parseFrame(make())).toBeNull();
  });
});

describe("batchEntries", () => {
  const row = (path: string, over: Partial<Entry> = {}): LocalRow => ({
    folderId: FOLDER,
    entry: dir({ path, ...over }),
    localSeq: 1,
    contentSeq: 1,
    observed: null,
  });
  const jsonBytes = (batch: LocalRow[]) => new TextEncoder().encode(JSON.stringify(batch.map((r) => r.entry))).length;

  it("returns no batches for no rows", () => {
    expect(batchEntries([])).toEqual([]);
  });

  it("cuts on UTF-8 bytes of the entries array, keeping order", () => {
    const rows = Array.from({ length: 9 }, (_, i) => row(`é€${i}`));
    const limit = jsonBytes(rows.slice(0, 3));
    const batches = batchEntries(rows, limit);
    expect(batches.map((b) => b.length)).toEqual([3, 3, 3]);
    expect(batches.flat()).toEqual(rows);
    expect(batchEntries(rows, limit - 1).every((b) => b.length === 2 || b.length === 1)).toBe(true);
  });

  it("defaults to 48 KiB", () => {
    const rows = Array.from({ length: 1000 }, (_, i) => row(`d${i}`));
    const batches = batchEntries(rows);
    expect(batches.length).toBeGreaterThan(1);
    for (const batch of batches) expect(jsonBytes(batch)).toBeLessThanOrEqual(48 * KiB);
    expect(jsonBytes([...batches[0], batches[1][0]])).toBeGreaterThan(48 * KiB);
  });

  it("an entry over 48 KiB travels alone", () => {
    const chunks = Array.from({ length: 1000 }, () => ({ hash: H, size: 64 * KiB }));
    const big = row("big", { kind: "file", hash: H, chunks, size: 1000 * 64 * KiB });
    expect(batchEntries([big])).toEqual([[big]]);
    expect(batchEntries([row("a"), big, row("b")])).toEqual([[row("a")], [big], [row("b")]]);
  });

  it("never makes a batch that parseFrame would refuse for its length", () => {
    const rows = Array.from({ length: 5001 }, (_, i) => row(`d${i}`));
    expect(batchEntries(rows, 64 * MiB).map((b) => b.length)).toEqual([5000, 1]);
  });
});
