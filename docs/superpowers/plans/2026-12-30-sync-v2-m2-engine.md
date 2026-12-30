# Sync v2 · Milestone 2 — Sync engine Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Folders shared between trusted devices converge to the same files on every device — through edits, deletes, moves, conflicts, dropped connections and reloads — proven entirely in tests over an in-memory file store.

**Architecture:** A framework-free `src/sync/engine`. Each folder has an index in IndexedDB that doubles as a journal; peers exchange journal ranges, then pull missing chunks. Pure modules (versions, chunking, validation) sit under a per-folder serialized lane that scans, applies and resolves conflicts; `SyncEngine` runs one session per connected peer. File bytes are reached only through `LocalStore` and `ChunkCache`, which are in-memory here and become OPFS in M3.

**Tech Stack:** TypeScript 5.9, IndexedDB, WebCrypto SHA-256, Vitest 3, `fake-indexeddb` 6.2.9 (new dev dependency, exact version). No new runtime dependency.

**Spec:** `docs/superpowers/specs/2026-10-17-sync-v2-design.md` — §4 Folder, §6.1–6.8, §6.10, §11. Not in M2: OPFS/FSAPI stores, workers, trash expiry and restore, cache GC (M3); placements (M4); folder UI (M5).

## Changes to the spec (approved with the plan, 2026-12-30)

The spec is followed except here. Each item closes a case where it would lose data or cannot work as written.

| # | Spec says | This plan does | Why |
|---|---|---|---|
| D1 | A local edit sets `vv[me] + 1` | `vv[me] = max(now, lastStamp + 1, vv[me] + 1)`; `lastStamp` is stored per folder | Once a tombstone is pruned, or a device leaves and rejoins, counters restart. A new file at an old path would look *older* than the old delete and vanish on other devices. |
| D2 | Cursors only, no index id | Each local journal has a random `epoch`, sent in `HELLO`, `INDEX_REQ`, `INDEX`, `SYNCED`. A new epoch resets that cursor to 0. | After leave and rejoin a journal starts again at 1; an old cursor of 500 would skip everything. |
| D3 | Every missing file becomes a delete | If a scan finds the store **empty** and the index had ≥ 3 live files, nothing is deleted; the folder pauses in `attention: 'emptied'` until the user confirms | Cleared browser storage or an unmounted folder would otherwise delete the folder on every device. |
| D4 | Dir vs. file: the dir loses | The **file** loses: it moves to its conflict-copy path and the dir stays | Moving a dir means moving every child, including children other devices are adding right now. |
| D5 | `members` is one last-writer-wins field | Each member record is last-writer-wins on its own `(updatedAt, updatedBy)` | Two people inviting different devices at once would drop one invite. |
| D6 | `HELLO` lists all accepted folders | Lists only folders the receiving device is a member of | Otherwise a device learns the ids of folders not shared with it. |
| D7 | `pending` is per path | Keyed by `(folderId, peerId, path)` | The same file may be on offer from two peers; losing one must not lose the other. |
| D8 | The losing side adopts the winner's entry with the winner's `vv` | The losing side stores the winner with the **joined** `vv` (greatest of each component). If two entries have equal `vv` but differ, the same tie-break applies. The winning side still does nothing. | "Edit beats delete" plus "newest wins" can form a loop between three devices (A beats B, B beats C, C beats A), so they would never agree. Joining makes every resolution final. Only the side that has saved the conflict copy joins, so no version is dropped before it is copied. |

## Global Constraints

- Chunking: FastCDC, min **64 KiB**, target **256 KiB**, max **1 MiB**, identical on all devices. Chunk hash = SHA-256; file hash = SHA-256 over the concatenated raw chunk hashes. `Hash` is base64url (43 chars). An empty file has `chunks: []` and the SHA-256 of zero bytes.
- **Pull only.** File bytes move only in answer to a `CHUNK_REQ`. At most **8** requests and **8 MiB** outstanding per peer.
- Uploader sends pieces only while `bufferedAmount < 1 MiB`, resumes on `bufferedamountlow` (threshold 256 KiB). `send()` exceptions are errors, never swallowed.
- Every DataChannel message ≤ 64 KiB (existing codec). `INDEX` batches are cut at ≈ **48 KiB** of JSON; one oversized entry travels alone.
- An `INDEX` batch is accepted only if `fromSeq === cursor + 1`; entries and the new cursor are written in **one** IndexedDB transaction.
- Only applied entries are journaled. A half-received file is never visible in a store or to other peers.
- Frames from one peer are processed one at a time; that queue never awaits the network.
- Folder-scoped frames are honoured only from a member with `acceptedAt` and no `removedAt`. For `FOLDER_OFFER`, the sender must be an accepted member in the offer and we must be listed.
- Remote data is hostile until validated: paths, sizes, counts, ids (Task 1, Task 6). Use `Map`, never plain objects, for path-keyed lookups.
- Paths: relative, `/`-separated, NFC. Ignore list: `.DS_Store`, `Thumbs.db`, `desktop.ini`, `*.tmp`, `*.crdownload`, `*.part`, `.git/`, `node_modules/`.
- Links can be as slow as **0.2 MB/s with 200 ms RTT** (measured 2026-12-30). No fixed per-request deadline; a peer is stuck only after 60 s without receiving any chunk while requests are outstanding.
- The engine never imports React, `RTCDataChannel`, or `@/lib/webrtc`.
- `pnpm typecheck`, `pnpm lint` (0 errors) and `pnpm test` pass at every commit. Tests never sleep on real time for engine timers; clocks are injected as `now: () => number`.

## Review Focus

1. **A file is edited while a newer version of it is being written** — the local edit survives as a conflict copy, never overwritten. (Task 7 `a local edit made after the last scan is not overwritten`.)
2. **The store comes back empty** (cleared storage, missing folder) — nothing is deleted elsewhere. (Task 5 `an emptied store deletes nothing until confirmed`.)
3. **The link drops halfway through a large file on a slow connection, repeatedly** — each reconnect continues; no chunk that arrived is fetched again. (Task 9 `resumes across five drops without refetching a chunk it has`.)
4. **One file can't be read or written** (locked, disk full) — it is marked errored; every other file still syncs, and the folder does not claim to be up to date. (Task 9 `one unwritable file doesn't block the rest`.)
5. **Names that differ only by Unicode form, or that try to escape the folder** (`../x`, `/x`) — the first are one file; the second are refused. (Task 1 `normalisePath`.)

---

## File structure

```
src/sync/engine/
  types.ts        Hash, ChunkRef, Entry, LocalRow, FolderRecord, Member, FolderStatus
  paths.ts        normalisePath, isIgnored, conflictPath
  versions.ts     compareVv, bumpVv, resolve
  fastcdc.ts      GEAR, Chunker
  hasher.ts       hashFile, sha256, verifyChunk
  store.ts        LocalStore, ChunkCache interfaces and their error classes
  folderDb.ts     FolderDb over IndexedDB: folders, journal, pending, cursors
  lane.ts         Lane — serial async queue
  scanner.ts      scanFolder
  protocol.ts     frame types, parseFrame, batchEntries
  membership.ts   mergeFolder, isActiveMember
  applier.ts      applyPending
  transfer.ts     Downloader, Uploader
  session.ts      PeerSession
  engine.ts       SyncEngine
src/sync/testing/
  memoryStore.ts  MemoryStore, MemoryChunkCache
  engineRig.ts    makeRig: N engines joined by fake channels
```

Modify: `package.json`; `src/sync/core/client.ts` and `src/sync/core/speedTest.ts` (Task 11 only). `frames.ts` is unchanged.

---

### Task 1: Types, paths and the version rule

**Files:** Create `types.ts`, `paths.ts`, `versions.ts`; tests `paths.test.ts`, `versions.test.ts`.

**Interfaces — Produces:**

```ts
type Hash = string; type DeviceId = string; type Vv = Record<DeviceId, number>;
interface ChunkRef { hash: Hash; size: number }
interface Entry { path: string; kind: "file" | "dir"; size: number; mtime: number; hash: Hash | null;
  chunks: ChunkRef[]; vv: Vv; modifiedBy: DeviceId; deleted: boolean; deletedAt?: number }
interface Observed { size: number; mtime: number }

normalisePath(raw: string): string | null      // null = refuse
isIgnored(path: string): boolean
conflictPath(x: Entry, shortName: string): string
compareVv(a: Vv, b: Vv): "equal" | "a" | "b" | "concurrent"   // "a" = a dominates
bumpVv(vv: Vv, me: DeviceId, now: number, lastStamp: number): { vv: Vv; stamp: number }
type Decision = "keep" | "take" | "take-and-copy-local";
joinVv(a: Vv, b: Vv): Vv                        // greatest of each component
resolve(local: Entry | null, remote: Entry): Decision
```

`resolve`: no local → `take`; by vv dominance → `take`/`keep`; equal vv and same content → `keep`. Concurrent, or equal vv with different content: delete vs. live → the live one wins; two deletes, two dirs, or equal hashes → greater `(mtime, modifiedBy)` wins with no copy; file vs. dir → the dir wins, and a losing local file gives `take-and-copy-local`; different files → greater `(mtime, modifiedBy)` wins, a losing local file gives `take-and-copy-local`. If `(mtime, modifiedBy)` ties, the greater `hash` wins; if that ties too and the `vv` are concurrent, both sides `take` (metadata only: both end on the joined `vv`).

`conflictPath`: `<dir>/<stem> (conflict <shortName> <UTC YYYY-MM-DD HH-mm of mtime> <first 6 of hash>)<ext>`. `shortName` is the loser's device id's first 6 characters, **not** its display name: names can be edited, so devices would disagree on the path. The result must always pass `normalisePath`, or peers would refuse the frame that carries it: shorten the stem at a code-point boundary until the segment is ≤ 255 bytes and the path ≤ 1024 bytes; if the directory leaves no room, put the copy in the folder root. An "extension" over 32 bytes counts as part of the stem.

- [ ] **Step 1: Write failing tests**

```ts
expect(normalisePath("a/b.txt")).toBe("a/b.txt");
expect(normalisePath("cafe\u0301.txt")).toBe("caf\u00e9.txt");
for (const bad of ["", "/a", "a/", "a//b", ".", "../a", "a/../b", "a\\b", "a\u0000b", "x".repeat(256), "a/".repeat(600) + "b"])
  expect(normalisePath(bad)).toBeNull();
expect(isIgnored("x/.git/config")).toBe(true);
expect(isIgnored("notes.tmp.md")).toBe(false);
expect(conflictPath({ ...file("docs/a.tar.gz"), mtime: Date.UTC(2026, 11, 30, 20, 5), hash: "Ab3dEf…" }, "k3Jx9a"))
  .toBe("docs/a.tar (conflict k3Jx9a 2026-12-30 20-05 Ab3dEf).gz");
expect(conflictPath(file(".env"), "k3Jx9a")).toMatch(/^\.env \(conflict /);   // a leading dot is not an extension

expect(compareVv({ a: 2, b: 1 }, { a: 1, b: 1 })).toBe("a");
expect(compareVv({ a: 1 }, { b: 1 })).toBe("concurrent");
expect(compareVv({ a: 0 }, {})).toBe("equal");
expect(bumpVv({ me: 5 }, "me", 1000, 0)).toEqual({ vv: { me: 1000 }, stamp: 1000 });
expect(bumpVv({ me: 5 }, "me", 3, 9)).toEqual({ vv: { me: 10 }, stamp: 10 });   // clock went back
```

  Plus one table test, `every concurrent pair resolves the same way from both sides`: for all pairs from {file h1, file h2, file h1 with later mtime, dir, tombstone}, exactly one side says `keep` and the other `take`/`take-and-copy-local`; the winner relation has no cycles; a copy happens only when a live local file loses to different content or to a dir. Also: `same mtime and author, different hash: one side wins`; `concurrent but identical: both take`; `conflictPath of a 255-byte name, of a multi-byte name and of a 1020-byte path passes normalisePath`.
- [ ] **Step 2:** `pnpm exec vitest run src/sync/engine/paths.test.ts src/sync/engine/versions.test.ts` — FAIL (modules missing).
- [ ] **Step 3:** Implement. Segment limit 255 UTF-8 bytes, whole path 1024 bytes. Refuse control characters (U+0000–U+001F, U+007F) and lone surrogates.
- [ ] **Step 4:** Run again — PASS.
- [ ] **Step 5:** Commit `feat(sync-engine): paths, version vectors and the conflict rule`.

### Task 2: Chunking and hashing

**Files:** Create `fastcdc.ts`, `hasher.ts`; tests alongside.

**Interfaces — Produces:**

```ts
class Chunker { push(data: Uint8Array): Uint8Array[]; finish(): Uint8Array | null }   // pushes may split anywhere
sha256(data: Uint8Array): Promise<Hash>
hashFile(s: ReadableStream<Uint8Array>): Promise<{ size: number; hash: Hash; chunks: ChunkRef[] }>
verifyChunk(data: Uint8Array, ref: ChunkRef): Promise<boolean>
```

The cut rule is wire format, so it is fixed here:

```ts
// GEAR[i]: 256 successive outputs of mulberry32 seeded with 0x42445032, as uint32.
// Per chunk: h = 0. Skip the first MIN bytes without hashing. For each byte at position i ≥ MIN:
//   h = ((h << 1) + GEAR[byte]) >>> 0
//   mask = i < TARGET ? 0xfffff000 : 0xffff0000   // 20 bits before the target, 16 after
//   if ((h & mask) === 0) cut after this byte
// Cut unconditionally at MAX.
```

- [ ] **Step 1: Write failing tests:** `split points don't depend on how input is fed` (one 5 MiB seeded-random buffer pushed whole, in 1-byte to 70 KB random slices, and in 64 KiB slices → identical chunk hashes); `all chunks but the last are within 64 KiB–1 MiB, mean 200–450 KiB` (32 MiB of seeded random); `inserting 10 bytes in the middle changes at most 3 chunks`; `all-zero input cuts at 1 MiB or earlier, consistently`; `golden` — the chunk sizes and file hash of a fixed 3 MiB seeded buffer as literals, so nobody can change the format by accident; `empty file`; `verifyChunk rejects one flipped bit and a wrong size`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement (fill in the golden literals from the first passing run). **Step 4:** Run — PASS.
- [ ] **Step 5:** Commit `feat(sync-engine): content-defined chunking and file hashing`.

### Task 3: Store interfaces and the in-memory store

**Files:** Create `store.ts`, `testing/memoryStore.ts`; test `testing/memoryStore.test.ts`.

**Interfaces — Produces:**

```ts
interface LocalStore {
  list(): AsyncIterable<{ path: string; kind: "file" | "dir" } & Observed>;
  stat(path: string): Promise<({ kind: "file" | "dir" } & Observed) | null>;
  read(path: string): Promise<ReadableStream<Uint8Array>>;                    // NotFoundError
  readRange(path: string, offset: number, size: number): Promise<Uint8Array>; // NotFoundError
  /** Atomic. expected: undefined = don't check, null = must not exist. Creates parent dirs. */
  write(path: string, chunks: AsyncIterable<Uint8Array>, expected?: Observed | null): Promise<Observed>; // ChangedError
  mkdir(path: string): Promise<void>;
  /** Move a file to the trash, or remove an empty dir. */
  trash(path: string, expected?: Observed): Promise<void>;                    // ChangedError, NotEmptyError
  watch?(cb: () => void): () => void;
}
interface ChunkCache { has(h: Hash): Promise<boolean>; get(h: Hash): Promise<Uint8Array | null>;
  put(h: Hash, data: Uint8Array): Promise<void>; delete(h: Hash): Promise<void> }
class MemoryStore implements LocalStore {
  constructor(now: () => number);
  userWrite(path: string, data: Uint8Array | string): void;  userDelete(path: string): void;
  files(): Map<string, string>;       // path → sha-256 hex; dirs → "dir"
  trashed: string[];
  failOn: { write?: (path: string) => Error | null; read?: (path: string) => Error | null };
}
class MemoryChunkCache implements ChunkCache { size: number }
```

This differs from the spec's `LocalStore`: `trash` replaces `remove` and `rename` (a peer's delete is never a hard delete), `write` takes bytes instead of hashes (the store doesn't know the cache), and `readRange` serves single chunks.

- [ ] **Step 1: Write failing tests:** `write is atomic: a failing chunk source leaves the old file`; `write with a stale expected throws ChangedError and changes nothing`; `expected null refuses to replace an existing file`; `trash of a non-empty dir throws NotEmptyError`; `list reports parent dirs before their children`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5:** Commit `feat(sync-engine): store interfaces and in-memory store`.

### Task 4: Folder database — journal, pending, cursors

**Files:** Create `folderDb.ts`, extend `types.ts`; test `folderDb.test.ts`; modify `package.json` (`fake-indexeddb` 6.2.9, dev).

**Interfaces — Produces:**

```ts
interface LocalRow { folderId: string; entry: Entry; localSeq: number; observed: Observed | null; error?: string }
interface Member { deviceId: DeviceId; name: string; publicKey: string; addedBy: DeviceId; addedAt: number;
  acceptedAt?: number; removedAt?: number; updatedAt: number; updatedBy: DeviceId }
interface FolderRecord { folderId: string; name: string; nameUpdatedAt: number; nameUpdatedBy: DeviceId;
  createdBy: DeviceId; createdAt: number; members: Member[];
  epoch: string; headSeq: number; lastStamp: number; scannedSeq: number; status: "offered" | "active" | "left"; offeredBy?: DeviceId }
interface PendingRow { folderId: string; peerId: DeviceId; entry: Entry; error?: string }
interface Cursor { epoch: string; receivedUpTo: number; ackEpoch: string; ackedUpTo: number }
type RowChange = { entry: Entry; observed: Observed | null };

openFolderDb(name?: string): Promise<FolderDb>       // default "butterfly-sync-folders"
interface FolderDb {
  listFolders(): Promise<FolderRecord[]>;  getFolder(id: string): Promise<FolderRecord | null>;
  /** Read-modify-write in one transaction. Never touches headSeq, lastStamp or scannedSeq. */
  updateFolder(id: string, fn: (f: FolderRecord | null) => FolderRecord): Promise<FolderRecord>;
  deleteFolderData(id: string): Promise<void>;       // rows, pending, cursors; keeps the record and lastStamp, resets headSeq and scannedSeq to 0, sets a new random epoch
  getRow(id: string, path: string): Promise<LocalRow | null>;
  allRows(id: string): Promise<Map<string, LocalRow>>;
  hasLiveChild(id: string, dir: string): Promise<boolean>;
  /** One transaction: gives each row the next localSeq, clears pendingDone, raises lastStamp; scanDone sets scannedSeq = headSeq. */
  commit(id: string, rows: RowChange[], o?: { lastStamp?: number; scanDone?: boolean; pendingDone?: PendingRow[] }): Promise<number>;
  setObserved(id: string, path: string, o: Observed): Promise<void>;      // no new seq
  journal(id: string, afterSeq: number, limit: number): Promise<LocalRow[]>;  // by localSeq
  /** One transaction. false (nothing written) unless epoch matches and fromSeq === receivedUpTo + 1. */
  receive(id: string, peerId: DeviceId, epoch: string, fromSeq: number, toSeq: number, entries: Entry[]): Promise<boolean>;
  listPending(id: string): Promise<PendingRow[]>;
  dropPending(row: PendingRow): Promise<void>;
  setPendingError(row: PendingRow, error: string | undefined): Promise<void>;
  getCursor(id: string, peerId: DeviceId): Promise<Cursor>;
  resetCursor(id: string, peerId: DeviceId, epoch: string): Promise<void>;    // also clears that peer's pending
  setAck(id: string, peerId: DeviceId, epoch: string, seq: number): Promise<void>;
  findChunk(id: string, hash: Hash): Promise<{ path: string; offset: number; size: number }[]>;
  pruneTombstones(id: string, now: number): Promise<number>;
  close(): void;
}
```

Object stores: `folders` (`folderId`); `entries` (`[folderId, path]`, index `bySeq` on `[folderId, localSeq]`, multi-entry index `byChunk` on `chunkKeys: "<folderId>:<hash>"[]`); `pending` (`[folderId, peerId, path]`); `cursors` (`[folderId, peerId]`). `pendingDone`, `dropPending` and `setPendingError` act only if the stored pending entry still has the same `vv` as the row passed in: `receive` can replace a row while the applier works on the old one, and the newer one must survive. A missing cursor reads as `{ epoch: "", receivedUpTo: 0, ackEpoch: "", ackedUpTo: 0 }`. `setAck` never lowers the value within an epoch.

The chunk map is the `byChunk` index, so it cannot drift from the entries. It is a separate database from the identity one, so its schema can change without touching keys.

`pruneTombstones` removes a tombstone only if `deletedAt` is over 90 days old and every member that is active **or invited** has `ackEpoch === epoch && ackedUpTo ≥ localSeq`.

- [ ] **Step 1: Write failing tests:** `commit gives rows consecutive seqs, and a rewritten path moves to the end of the journal`; `20 concurrent commits never share a seq`; `receive refuses a gap and a replay and writes nothing`; `receive writes entries and cursor together` (abort the transaction → neither is there); `resetCursor on a new epoch starts from 0 and clears that peer's pending only`; `findChunk returns offsets, including a chunk used twice in one file, and nothing for tombstones`; `everything survives close and reopen`; `a tombstone is kept while a member hasn't acknowledged it, at 89 days, or after an ack for an older epoch; pruned at 91 days with all acks`; `an invited member who never accepted blocks pruning; a removed one doesn't`; `finishing an old pending row leaves a newer one from the same peer in place`; `deleteFolderData restarts the journal under a new epoch and keeps lastStamp`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement; inside a transaction await only IndexedDB requests. **Step 4:** Run — PASS.
- [ ] **Step 5:** Commit `feat(sync-engine): folder index, journal and cursors in IndexedDB`.

### Task 5: Scanner

**Files:** Create `lane.ts`, `scanner.ts`; tests alongside.

**Interfaces — Consumes:** Tasks 1–4. **Produces:**

```ts
class Lane { run<T>(fn: () => Promise<T>): Promise<T> }   // FIFO; one failure doesn't stop later work
interface ScanDeps { db: FolderDb; store: LocalStore; me: DeviceId; now: () => number;
  settle: (ms: number) => Promise<void>; allowEmpty?: boolean }
interface ScanResult { changed: number; emptied: boolean; skipped: string[] }
scanFolder(folderId: string, d: ScanDeps): Promise<ScanResult>      // the caller holds the folder's lane
```

- Compare `(size, mtime)` with `observed` only, never with `entry.mtime`. Unchanged files are not read.
- Changed or new files: stat, `settle(1000)` once for the whole batch, stat again. Skip the ones still changing. Stat again after hashing; if it moved, skip (the next scan gets it).
- Same hash as the index → `setObserved` only.
- Commit new dirs, then files, then tombstones (so a moved file's new path reaches peers before the delete of its old one), and all of one scan's rows in batches of 200. Missing paths become tombstones (`hash: null`, `chunks: []`, `size: 0`, `deletedAt: now`), children before parents.
- D3: `emptied: true`, and nothing committed, if not `allowEmpty` and either (a) the store lists nothing and the index has ≥ 3 live files, or (b) `FolderRecord.scannedSeq` is `headSeq` at the end of the last completed scan, and ≥ 3 live files have `localSeq ≤ scannedSeq`, none of them is in the store, everything that *is* there was written by the applier since (row with `localSeq > scannedSeq`). Without (b), one file arriving from a peer into a wiped store would hide the wipe.
- If `list()` throws, commit nothing and rethrow. Two raw names with the same normalised path: keep the first in code-unit order, report the other in `skipped`. Names `normalisePath` refuses are skipped too. A file that is listed but cannot be read is reported in `skipped` and keeps its index row: only a path that is absent from the listing becomes a tombstone. Round `mtime` to an integer.

- [ ] **Step 1: Write failing tests:** `first scan journals dirs before the files in them`; `an untouched folder is not read again` (count reads); `touching mtime without changing content makes no new version`; `an edit bumps only my vv component and sets modifiedBy to me`; `a delete becomes a tombstone that dominates the old version`; `recreating a deleted file dominates the tombstone, even after the tombstone was pruned and the clock moved back` (via `lastStamp`); `a file still being written is skipped, then picked up`; `an emptied store deletes nothing until confirmed`; `a store wiped after a first sync, before any later scan, counts as emptied`; `an unreadable file is skipped, not deleted`; `a wiped store that then received one file from a peer still counts as emptied`; `deleting the only file of a one-file folder is a normal delete`; `a list() failure halfway deletes nothing`; `10 000 unchanged files scan in under 2 s`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5:** Commit `feat(sync-engine): scan a store into the journal`.

### Task 6: Wire frames, validation and membership

**Files:** Create `protocol.ts`, `membership.ts`; tests alongside.

**Interfaces — Produces:**

```ts
interface SharedFolder { folderId: string; name: string; nameUpdatedAt: number; nameUpdatedBy: DeviceId;
  createdBy: DeviceId; createdAt: number; members: Member[] }
type EngineFrame =
  | { t: "HELLO"; protocol: 2; folders: { folderId: string; epoch: string; headSeq: number }[] }
  | { t: "FOLDER_OFFER"; folder: SharedFolder } | { t: "FOLDER_META"; folder: SharedFolder }
  | { t: "FOLDER_ACCEPT"; folderId: string } | { t: "FOLDER_DECLINE"; folderId: string }
  | { t: "INDEX_REQ"; folderId: string; epoch: string; sinceSeq: number }
  | { t: "INDEX"; folderId: string; epoch: string; fromSeq: number; toSeq: number; headSeq: number; entries: Entry[] }
  | { t: "CHUNK_REQ"; requestId: number; folderId: string; hash: Hash; size: number }
  | { t: "CHUNK_ERR"; requestId: number; code: "NOT_AVAILABLE" | "READ_ERROR" }
  | { t: "CANCEL"; requestId: number }
  | { t: "SYNCED"; folderId: string; epoch: string; withSeq: number };
parseFrame(raw: { t: string } & Record<string, unknown>): EngineFrame | null   // clean copy, or null
batchEntries(rows: LocalRow[], maxBytes?: number): LocalRow[][]                // default 48 * 1024
mergeFolder(mine: SharedFolder, theirs: SharedFolder): SharedFolder           // commutative, associative, idempotent
isActiveMember(f: SharedFolder, id: DeviceId): boolean
```

`INDEX_REQ.epoch` is the epoch the requester believes the *sender's* journal has. If it is wrong, the sender answers with a fresh `HELLO`. `requestId` is a u32 ≥ 1 and is the chunk's `streamId`.

Limits: device ids match `/^[A-Za-z0-9_-]{22}$/`; ≤ 64 members; ≤ 64 vv components, each a safe integer ≥ 0; folder and member names 1–100 characters; ≤ 200 000 chunks per entry; each chunk size 1–1 MiB, and only the last may be under 64 KiB; for a file, chunk sizes sum to `size`; tombstones and dirs have `hash: null`, `chunks: []`, `size: 0`; the path must equal its own `normalisePath` and not be `isIgnored` (we would apply it, never list it, and so delete it for everyone); every timestamp is an integer in 0–8.64e15. **One bad entry rejects the whole frame**: skipping it while moving the cursor would lose it silently.

- [ ] **Step 1: Write failing tests:** a round-trip through `encodeControl`/`decodeControl` for each frame type; a table of ≥ 25 malformed frames, all `null`, including `../x`, an NFD path, a negative size, a chunk-sum mismatch, `vv: {"__proto__": 1}` and an over-long member list; `unknown extra fields are dropped`; `an entry over 48 KiB travels alone`; `mergeFolder converges in every order` (3 replicas, 200 seeded random edit sequences); `two devices inviting different people at once keeps both`; `remove then re-invite: the later one wins`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5:** Commit `feat(sync-engine): wire frames, validation and membership merge`.

### Task 7: Applying remote entries

**Files:** Create `applier.ts`; test `applier.test.ts`.

**Interfaces — Consumes:** Tasks 1–5. **Produces:**

```ts
interface ApplyDeps extends ScanDeps { cache: ChunkCache }
interface ApplyResult { applied: number; conflicts: string[]; missing: { row: PendingRow; chunks: ChunkRef[] }[]; rescan: boolean }
applyPending(folderId: string, d: ApplyDeps): Promise<ApplyResult>   // the caller holds the folder's lane
```

For each pending row, decide again against the *current* index row with `resolve`, in this order: dirs (parents first), files whose chunks are all here, tombstones (children first).

- `keep` → drop the pending row.
- **File:** chunks come from the cache or from `findChunk` + `readRange` + `verifyChunk`; a local chunk that fails verification counts as missing and sets `rescan`. Write with `expected` = our `observed` (or `null`). Then hash the result; on a mismatch, set the row's error. Commit the remote entry with the new `observed` and `vv = joinVv(local, remote)` (for a plain newer version that is the remote `vv`, unchanged). If the content is already the same, commit without writing the file.
- **`take-and-copy-local`:** write the copy at `conflictPath` first and commit it as a new local version, then overwrite. A crash in between leaves both versions. If the copy path already holds the same hash, reuse it.
- **`ChangedError`:** someone edited the file since the last scan. Leave the row pending and set `rescan`; the scan turns the edit into a version and the next pass resolves it as a conflict.
- **Tombstone:** before trashing, put into the cache every chunk of that file that another pending row needs (this is what makes a move free). A dir that still has live children is not removed; re-commit it as a new local version.
- **Structure (D4):** a file arriving where live children exist, or a child arriving under a live local file: the *file* goes to its conflict path and the path becomes a dir.
- Any other store error sets that row's `error`, and the loop goes on. After a file is applied, delete its cached chunks that no other pending row lists.

- [ ] **Step 1: Write failing tests:** `applies a new file and keeps the sender's vv`; `our own write is not seen as an edit by the next scan`; `reports missing chunks and leaves the store untouched`; `a move reuses local chunks: nothing missing, in either arrival order`; `losing side keeps its version as a conflict copy; winning side does nothing`; `both devices and a third one end with the same two files`; `a three-way loop converges: X {a:1} mtime 10, delete of X {a:2}, Z {b:1} mtime 5, in all 6 arrival orders`; `the winner's entry never dominates the loser's until the conflict copy is committed`; `equal content from two devices makes no copy`; `delete vs. edit keeps the edit on both sides`; `a local edit made after the last scan is not overwritten`; `crash after the conflict copy, before the overwrite: a rerun ends in the same state` (make `store.write` throw once); `a file and a dir at the same path converge from both sides`; `a remote delete of a dir with a new local child keeps the child`; `a remote delete goes to the trash`; `a corrupt local chunk is reported missing, not used`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5:** Commit `feat(sync-engine): apply remote changes and resolve conflicts`.

### Task 8: Chunk transfer

**Files:** Create `transfer.ts`; test `transfer.test.ts`.

**Interfaces — Consumes:** Tasks 2–4, 6; `Channel`; `encodePieces`, `KIND_CHUNK`. **Produces:**

```ts
interface PeerLink { peerId: DeviceId; channel: Channel; send(f: EngineFrame): void }
class Downloader {
  constructor(o: { link: PeerLink; cache: ChunkCache; now: () => number;
    onChunk: () => void; onFailed: (folderId: string, hash: Hash) => void; onStuck: () => void });
  want(folderId: string, chunks: ChunkRef[]): void;     // replaces that folder's wish list; duplicates requested once
  onData(requestId: number, data: Uint8Array): boolean; // false = not ours
  onError(requestId: number): void;
  readonly stats: { outstanding: number; bytes: number };
  close(): void;
}
class Uploader {
  constructor(o: { link: PeerLink; db: FolderDb; storeFor: (folderId: string) => LocalStore | null;
    mayRead: (folderId: string) => boolean; onStale: (folderId: string) => void });
  request(f: Extract<EngineFrame, { t: "CHUNK_REQ" }>): void;  cancel(requestId: number): void;  close(): void;
}
```

The uploader serves requests in order, one chunk at a time, verifying the hash before sending; a mismatch answers `NOT_AVAILABLE` and calls `onStale`. More than 64 queued requests from one peer is a protocol error (`READ_ERROR`). A chunk that fails verification on arrival is requested once more, then `onFailed`. `onStuck` fires after 60 s with requests outstanding and no chunk received.

- [ ] **Step 1: Write failing tests** (over `createFakeChannelPair`): `never more than 8 requests or 8 MiB outstanding`; `a slow reader keeps the sender's bufferedAmount under 1 MiB + one piece` (`bytesPerMs: 200`); `a 0.2 MB/s, 200 ms link moves 4 MiB without being called stuck` (`bytesPerMs: 210, latencyMs: 200`, fake timers); `60 s of silence is stuck`; `a corrupt chunk is requested again once, then failed`; `a peer that may not read the folder gets NOT_AVAILABLE and no bytes`; `a file changed since the scan is not served`; `unsolicited chunks are ignored`; `the same chunk in two files is requested once`; `cancel stops a chunk that hasn't started`; `close during a send leaves no listeners`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5:** Commit `feat(sync-engine): pull chunks with back-pressure`.

### Task 9: Engine and peer sessions

**Files:** Create `session.ts`, `engine.ts`, `testing/engineRig.ts`; test `engine.integration.test.ts`.

**Interfaces — Consumes:** all of the above. **Produces:**

```ts
interface FolderStatus { folderId: string; name: string; state: "offline" | "syncing" | "up-to-date" | "attention";
  attention?: "emptied" | "errors" | "store"; filesRemaining: number; bytesRemaining: number; bytesPerSec: number;
  errors: { path: string; message: string }[]; conflicts: string[];
  peers: { deviceId: DeviceId; state: "disconnected" | "exchanging-index" | "transferring" | "up-to-date" }[] }
interface EngineOptions { me: DeviceId; self: () => { name: string; publicKey: string }; db: FolderDb; cache: ChunkCache;
  openStore: (folderId: string) => Promise<LocalStore>; now?: () => number; settle?: (ms: number) => Promise<void> }
class SyncEngine {
  constructor(o: EngineOptions);
  start(): Promise<void>;  stop(): Promise<void>;
  peerUp(link: PeerLink): void;  peerDown(peerId: DeviceId): void;
  onFrame(peerId: DeviceId, raw: { t: string } & Record<string, unknown>): boolean;  // false = not an engine frame
  onChunk(peerId: DeviceId, streamId: number, data: Uint8Array): boolean;
  createFolder(name: string): Promise<string>;
  scan(folderId: string): Promise<void>;  confirmEmptied(folderId: string): Promise<void>;
  getSnapshot(): FolderStatus[];  subscribe(fn: () => void): () => void;
}
// testing
makeRig(n: number, o?: FakeChannelPairOptions): Promise<Rig>
interface Rig { devices: { id: DeviceId; engine: SyncEngine; store(folderId: string): MemoryStore; restart(): Promise<void> }[];
  connect(i: number, j: number): void; disconnect(i: number, j: number): void;
  share(folderId: string, ...to: number[]): Promise<void>;   // writes accepted members directly; Task 10 tests the real flow
  settle(): Promise<void>;                                   // no work left anywhere
  expectConverged(folderId: string): void;                   // same files() everywhere
  bytesSent(i: number, j: number): number }
```

Session behaviour:
- `peerUp` → `HELLO`. On the peer's `HELLO`, for each folder both hold: reset the cursor if the epoch is new, scan, then send one `INDEX_REQ`.
- Outgoing index: one pump per (peer, folder) reads the journal after `sentUpTo`, sends batches, and is woken by commits. An `INDEX_REQ` sets `sentUpTo`. Live changes and catch-up are the same code, so there is no gap between them. A batch's `fromSeq` is `sentUpTo + 1` and its `toSeq` its last row's `localSeq`; the last batch has `toSeq = headSeq`, even with no entries, because pruning can leave the end of the journal without a row. The pump waits while `bufferedAmount ≥ 1 MiB`.
- Incoming `INDEX`: `db.receive`. If refused, send one new `INDEX_REQ` and ignore batches until one fits.
- After `receive`, a chunk or a scan: run `applyPending` in the folder's lane. While a folder is `emptied`, neither scan results nor remote entries are applied. `rescan` → scan and apply again (at most 3 times, then wait for the next trigger). Give each `missing` list to that peer's downloader. A chunk that failed from one peer is asked of another peer that has a pending row listing it.
- Send `SYNCED {epoch, withSeq: cursor}` (the peer's epoch) when nothing from that peer is pending and the value changed.
- *Up to date with P*: our cursor equals P's `headSeq`, nothing from P is pending, and P's `SYNCED` for our epoch is ≥ our `headSeq`. Errored rows stay pending, so they block it. Errors are retried on `peerUp`.
- A frame that fails `parseFrame` closes that peer's session with a console error; it never crashes the engine.
- Snapshot updates are batched to at most 4 per second, plus one at the end.

- [ ] **Step 1: Write the rig and failing integration tests:** `first sync copies files, folders and empty folders`; `an edit moves only the changed chunks` (8 MiB file, 10-byte insert → `bytesSent` < 3 MiB); `a move sends no file data`; `delete, and concurrent delete vs. edit`; `concurrent edits converge with exactly one conflict copy, whichever side connects first`; `three devices in a line converge (A–B–C, A and C never connected)`; `three devices converge after all three edit the same file offline`; `resumes across five drops without refetching a chunk it has` (20 MiB; no `CHUNK_REQ` for a hash already in the cache or store); `a restart mid-transfer resumes from pending and cache`; `changes made while the index is being exchanged arrive`; `one unwritable file doesn't block the rest`, and the state is `attention`; `never says up to date while a change is unacknowledged`; `an emptied store does not delete the folder elsewhere; confirmEmptied does`; `a malformed frame ends that session only`; `a member removed while connected gets no more chunks`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS; then `for i in 1 2 3 4 5; do pnpm exec vitest run src/sync/engine/engine.integration.test.ts || break; done` — 5 clean runs.
- [ ] **Step 5:** Commit `feat(sync-engine): sessions, index exchange and convergence`.

### Task 10: Sharing folders

**Files:** Modify `engine.ts`, `session.ts`; test `sharing.integration.test.ts`.

**Interfaces — Produces** (on `SyncEngine`):

```ts
offerFolder(folderId: string, to: { deviceId: DeviceId; name: string; publicKey: string }): Promise<void>;
listOffers(): { folderId: string; name: string; from: DeviceId }[];     // stored, survives reloads
acceptFolder(folderId: string): Promise<void>;  declineFolder(folderId: string): Promise<void>;
renameFolder(folderId: string, name: string): Promise<void>;
removeMember(folderId: string, deviceId: DeviceId): Promise<void>;
leaveFolder(folderId: string): Promise<void>;    // keeps the local files
```

- After anything that changes which folders two connected devices share (accept, leave, removal), send a fresh `HELLO`.
- An offer reaches the invitee from any accepted member connected to it, on `peerUp` and right away if already connected. Nothing about contents is sent before acceptance.
- Accepting sets `acceptedAt` on our member record, creates a new `epoch`, opens the store, scans what is already there, and starts syncing. Declining or leaving sets our own `removedAt`.
- `FOLDER_META` goes to connected members after any change and on `peerUp`; received metadata is merged with `mergeFolder` and passed on only if it changed ours. `updatedAt = max(now, previous + 1)`.
- `FOLDER_ACCEPT`/`FOLDER_DECLINE` are honoured only for the sending device's own record. They are immediate hints; the durable form is `FOLDER_META`, which a device also sends on `peerUp` for folders it has left or declined, so an answer given while the inviter was away still arrives and a later re-invite still wins by time. From a listed member that isn't active in our copy, `FOLDER_META` may change only the sender's own record, and only to set `acceptedAt` or `removedAt`, never to clear `removedAt`. Metadata cannot remove **us** on the word of a device that isn't an active member in our copy.
- When we learn we were removed: status `left`, stop syncing, keep files, `deleteFolderData`.

- [ ] **Step 1: Write failing tests:** `offer, accept, sync`; `nothing but the offer is sent before acceptance` (inspect frames: no `INDEX`, no file names); `an offer survives a restart of the invitee and of the inviter`; `an offer made by A is delivered by B when A is away`; `declining tells the inviter and nothing syncs`; `accepting with files already there merges both sides`; `leave, change files, rejoin: nothing on either side is lost` (D1, D2); `a removed device stops receiving and keeps its files`; `a removed device can't re-add itself`; `declining while the inviter is away still reaches it`; `re-inviting after a decline works`; `a stranger's folder frames are ignored` (each frame type); `HELLO doesn't list folders the peer isn't in` (D6); `renames on both sides converge`; `A and C both share with B but don't trust each other: both converge through B`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5:** Commit `feat(sync-engine): offer, accept, leave and remove`.

### Task 11: Wire into SyncClient and prove it under stress

**Files:** Modify `src/sync/core/client.ts`, `src/sync/core/speedTest.ts`; tests `client.test.ts` (add), `engine/convergence.test.ts`.

**Interfaces — Consumes:** `SyncEngine`. **Produces:** `SyncClientOptions.createEngine?: (id: Identity) => Promise<SyncEngine>`; `SyncClient.engine: SyncEngine | null`. The app does not pass `createEngine` until M3 brings a real store, so users see no change.

Stream ids must not collide in the shared reassembler: engine `requestId`s count up from 1 and stay below 2^31; `randomStreamId()` in `src/sync/core/speedTest.ts` always sets the top bit.

Order of routing: frames go to the speed test first, then the engine; chunks go to the speed-test receiver first, then the engine. `peerUp` when a link connects, `peerDown` when it drops. Removing a device calls `peerDown` and stops any folder traffic with it. `stop()` stops the engine before the peers.

- [ ] **Step 1: Write failing tests.** In `client.test.ts`, over the real `SyncHub`: `two paired clients sync a folder end to end`; `a broken link mid-transfer relinks and finishes`; `a speed test during a transfer works and corrupts nothing`; `removing a device stops its folder traffic`.

  In `convergence.test.ts`, a seeded random test, `random edits, drops and restarts always converge`: 3 devices, 60 steps each choosing among write, edit, delete, move, mkdir, connect, disconnect, restart and clock skew of ± 10 min; then connect all and `settle()`. Assert `expectConverged`, and that **every content ever written is still in some file, in some trash, or was overwritten or deleted by a device that had seen it**. Print the seed on failure. Run 40 seeds in the normal suite, within 20 s.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement.
- [ ] **Step 4:** `pnpm test`, `pnpm typecheck`, `pnpm lint` — pass. Then `SYNC_SEEDS=1000 pnpm exec vitest run src/sync/engine/convergence.test.ts` once — no failures. Any failing seed becomes a named regression test before it is fixed.
- [ ] **Step 5:** Update the spec with D1–D8 and commit `feat(sync): run the folder engine over real peer links`.

---

## Done when

- All tasks' tests pass, and 1000 random seeds converge without losing content.
- Two `SyncClient`s paired through the real hub sync a folder, including across a broken link.
- The app's behaviour is unchanged: Folders still says "on the way". M3 adds real storage, and that is the first version a person can use.

## Spec coverage

§4 membership → 6, 10. §6.1 journal → 4. §6.2 conflicts → 1, 7. §6.3 → 2. §6.4 chunk lookup → 4, 7 (cache GC is M3). §6.5 interface → 3. §6.6 scans → 5, 9; the timed, focus and watch triggers and the per-folder Web Lock are M3, where a real store exists (until then one engine tab plus the lane is enough). §6.7 rules 1–10 → 6, 8, 9, 10 (rule 8, protocol version, is already enforced by the frame header from M1). §6.8 trash on delete → 3, 7; tombstone pruning → 4 (called daily from M3). §6.9 workers → M3. §6.10 → 9.
