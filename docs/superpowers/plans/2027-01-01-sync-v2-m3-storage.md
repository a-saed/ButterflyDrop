# Sync v2 · Milestone 3 — Signed members, in-app storage, first folder screen Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The user can make a folder in the app, share it with a paired device, add files on either one and see them arrive on the other, in any browser; and a device that was removed from a folder can't get back in.

**Architecture:** Member records carry signatures of the devices that made them, and a pure function decides what each one counts for. File bytes live in the browser's private storage (OPFS) under random names; an IndexedDB table says which path each one is, so replacing, moving to the trash and restoring are single transactions. A worker does all writing and hashing. The engine is loaded lazily and shown on a plain folder screen.

**Tech Stack:** TypeScript 5.9, React 19, OPFS with `FileSystemSyncAccessHandle`, IndexedDB, WebCrypto, Vitest 3. New dev dependencies, exact versions: `@vitest/browser` 3.2.7, `playwright` 1.66.1. No new runtime dependency.

**Spec:** `docs/superpowers/specs/2026-10-17-sync-v2-design.md`: §4, §6.4, §6.5, §6.8, §6.9, §6.11. Not in M3: real folders, dropped folders, `watch` and periodic scans (M4); the finished folder UI, previews, ZIP, rename, activity, install nudges (M5); CI for the browser tests, 10 000-file tuning (M6).

## Changes to the spec (to approve with the plan)

| # | Spec says | This plan does | Why |
|---|---|---|---|
| S1 | Member records are unsigned (§6.11) | Each record has two signatures: the inviter's over the invitation, and `updatedBy`'s over the rest. A removal lists the devices the removed one had invited; its other invitations are void. | Signatures alone are not enough. A removed device could still sign an invitation with an old date for a device it made up, and have that one invite it back. |
| S2 | What counts depends on who **sent** a record | It depends on who **made** it | News then holds whoever carries it. This settles "a member added while you were away". |
| S3 | `OpfsStore` keeps files under their own paths, with `move()` or intent markers for atomic writes | Files have random names in one dir; IndexedDB maps paths to them | One transaction swaps the content, on every browser. There is nothing half-written to repair, no case-insensitive disk, no forbidden name, and a move or a restore copies nothing. People can't see OPFS either way. |
| S4 | Hash worker pool of up to 4, one storage worker | One worker that writes, one that hashes | Enough to keep the page smooth. A pool can come when M6 measures a need. |
| S5 | The cache is collected by size, least recently used first | A chunk that no pending file wants is deleted, at every start | The engine already deletes chunks as files finish, so only a crash leaves any behind. |
| S6 | Basic folder UI is M5, browser tests are M6 | A plain folder screen and browser tests of the storage now | So that the user can test on real devices, and because a fake can't prove that OPFS works. |

## Global Constraints

- Signatures: ECDSA P-256 with SHA-256 over `canonicalJson` (`signJson`, `verifyJson`), base64url. Every signed value has a `t` of its own, so that no signature can be used for anything else: `"butterfly-invite/1"`, `"butterfly-member/1"`.
- A device id is a hash of its key, so a key is checked with `isKeyOf`, never looked up by trust.
- Files only ever reach a device that **this** device trusts (is paired with) and that is an active member. Nothing here may weaken that.
- The wire protocol stays `protocol: 2`: nobody uses folders yet. Records without signatures are refused.
- `LocalStore`'s contract in `src/sync/engine/store.ts` holds for the new store, errors included; `write` resolves only after the bytes are flushed and the transaction has committed with `durability: "strict"`.
- Every OPFS call may return a promise or a value (older Safari): always `await` `getSize`, `truncate`, `flush`, `close`. No use of `createWritable` or `move`.
- Main thread: no file hashed there, no sync access handle there. Buffers go to workers as transferables. At most 4 MiB waits for a worker.
- Trash: 30 days. In-app deletes and files replaced by "Add files" go to the trash.
- The engine still never imports React, `RTCDataChannel` or `@/lib/webrtc`, nor anything from `src/sync/storage`.
- The engine and the storage are in chunks of their own: opening Drop must not load them.
- UI copy per §8.6: sentences a person would say, no protocol words. Works at 360 px width, by keyboard and with a screen reader, in light and dark, with reduced motion.
- `pnpm typecheck`, `pnpm lint` (0 errors) and `pnpm test` pass at every commit; from Task 1 on `pnpm test:browser` too, when `src/sync/storage` changed. Tests never sleep on real time for engine timers.
- `server/` is not touched.

## Review Focus

1. **The disk is full while files arrive or are added** — nothing is damaged, other folders go on, and the screen says that space is missing. (Task 6 `a write that runs out of space leaves the old file`; Task 10 `tells a full disk from other errors`.)
2. **The tab is closed or killed in the middle of a write or of adding 200 files** — every file is either the old or the new one; what was added is synced after the next start. (Task 6 `a write that never committed leaves no trace`; Task 12 reload scenario.)
3. **The browser deleted part of the storage** (bytes gone, index still there, or the other way round) — nothing is deleted on other devices without asking. (Task 6 `rows whose bytes are gone are not listed`; Task 9 `bytes gone at start pause the folder`.)
4. **The same file is added again with new content, or two files with one name are added at once** — the newest wins, the replaced one is in the trash. (Task 9 `adding over a file keeps the old one in the trash`.)
5. **An iPhone photo or a name with odd characters** (`IMG 1.HEIC`, `é`, emoji, `a:b?.txt`, `.DS_Store`) — it syncs under the same name, or the user is told it was left out. (Task 6 contract `odd names`; Task 9 `names that can't be synced are reported`.)

---

## File structure

```
src/sync/engine/
  proofs.ts        signing and checking member records
  membership.ts    hear(): what a record counts for, by its author
src/sync/core/
  idb.ts           openIdb: a database that opens again by itself
src/sync/storage/
  blobs.ts         BlobDir interface, QuotaError
  opfsBlobs.ts     BlobDir on OPFS, through the workers
  blobs.worker.ts  writes files
  hash.worker.ts   cuts and hashes files
  shelf.ts         Shelf: stores of all in-app folders, and the trash
  chunkCache.ts    OpfsChunkCache
  folders.ts       AppFolders: engine and shelf together, as the UI uses them
  createEngine.ts  builds all of it for SyncClient
src/sync/testing/
  memoryBlobs.ts   BlobDir in memory
  storeContract.ts tests that every LocalStore must pass
src/sync/ui/folders/
  FoldersSection.tsx  FolderScreen.tsx  NewFolderDialog.tsx  ShareDialog.tsx  TrashDialog.tsx
  copy.ts  useFolders.ts
e2e/folders.mjs    two real browsers, one server
```

---

### Task 1: Bring in `main`, and run tests in real browsers

**Files:** Create `vitest.browser.config.ts`, `src/sync/storage/opfs.browser.test.ts`. Modify `package.json`, `pnpm-lock.yaml`, `tsconfig.node.json`.

- [ ] **Step 1:** `git merge origin/main` (brings the first-connection fix, b710137; no conflicts expected). `pnpm test`: all pass.
- [ ] **Step 2:** `pnpm add -DE @vitest/browser@3.2.7 playwright@1.66.1`; `pnpm exec playwright install firefox chromium-headless-shell`.
- [ ] **Step 3:** Script `"test:browser": "vitest run --config vitest.browser.config.ts"`: provider `playwright`, headless, instances `chromium` and `firefox`, include `src/**/*.browser.test.ts`. The normal config must exclude `*.browser.test.ts`.
- [ ] **Step 4:** One test, `a worker can write a file that the page reads back`, with an inline worker and `createSyncAccessHandle`. Passes in both browsers.
- [ ] **Step 5:** Commit `test: run storage tests in real Chromium and Firefox`.

WebKit needs system libraries that this machine lacks. iPhone and Safari are checked by hand in Task 12.

---

### Task 2: Signing and checking a member record

**Files:** Create `src/sync/engine/proofs.ts`, `proofs.test.ts`. Modify `types.ts`.

**Interfaces — Produces:**

```ts
// types.ts: Member gains
inviteSig: string;        // by addedBy
sig: string;              // by updatedBy
/** In a removal by another device: whom the removed one had invited, as far as the remover knew. Sorted. */
invited?: DeviceId[];

// proofs.ts
type Sign = (value: unknown) => Promise<string>;
type Verify = (publicKey: string, value: unknown, sig: string) => Promise<boolean>;
type Unsigned = Omit<Member, "inviteSig" | "sig">;
function signInvitation(folderId: string, m: Unsigned, sign: Sign): Promise<string>;
function signRecord(folderId: string, m: Omit<Member, "sig">, sign: Sign): Promise<Member>;
class ProofChecker {
  constructor(verify: Verify);
  /** The records whose authors are in `known` or `f` and whose signatures are right. `forged`: one was wrong. */
  check(f: SharedFolder, known: readonly Member[]): Promise<{ members: Member[]; forged: boolean }>;
}
```

Signed values, exactly:
- invitation: `{t: "butterfly-invite/1", folderId, deviceId, name, publicKey, addedBy, addedAt}`
- record: `{t: "butterfly-member/1", folderId, deviceId, addedBy, addedAt, updatedBy, updatedAt, acceptedAt?, removedAt?, invited?}`, absent fields left out.

A record whose author's key is not to be found is left out and is **not** forged: the author may simply be unknown here. `ProofChecker` remembers the last 4096 signatures it has found right (key: hash of public key, value and signature), as the same records come again on every connect.

- [ ] **Step 1: Failing tests** (real WebCrypto keys): `a signed record checks out`; `changing any one field makes it forged` (loop over every field of `Member`); `a signature for another folder is forged`; `an invitation signature is not accepted as a record's`; `a record by an unknown author is left out, not forged`; `a right signature is verified once` (count calls of `verify`).
- [ ] **Step 2:** Run, see them fail. **Step 3:** Implement. **Step 4:** Pass. **Step 5:** Commit `feat(sync-engine): sign and check member records`.

---

### Task 3: A record counts for what its author may say

**Files:** Modify `membership.ts`, `protocol.ts` (parse the three fields; `invited` at most `MAX_MEMBER_RECORDS` unique ids; a signature matches `/^[A-Za-z0-9_-]{86}$/`), `sharing.ts`, `session.ts`, `engine.ts`, `testing/engineRig.ts`, and their tests.

**Interfaces — Produces:** `EngineOptions` gains `sign: Sign` and `verify: Verify`. `hear(mine, theirs, {me, now, from, offer})` stays pure and synchronous, and gets only checked records. Where it must speak for us it returns what to sign: `hear(...): { folder: SharedFolder; unsigned: Unsigned | null }`, which `Sharing` signs before saving. The rig signs with SHA-256 of `"<secret of the device>" + canonicalJson(value)`, padded to 86 characters, and can sign as any device, so tests can forge only what an attacker could.

**Who may say what.** `X` counts as *standing* if it is the founder (`addedBy === deviceId === createdBy`), or its invitation counts.
1. An invitation by `X` counts if `X` stands and is active, or has left by its own record, or was removed by another device whose removal lists the invitee in `invited`.
2. A removal of `Y` by `X` counts if `X` stands and (a) is active or has left, or (b) was itself removed by `Y`, or by a device whose chain of invitations passes through `Y`.
3. Accepting and leaving count only from the device itself, within the invitation they name.
4. Within one invitation a removal is final. A new invitation (another `addedAt`) replaces a removal if it is the later record.
5. When a removal of `Y` is taken, `Y`'s unlisted invitations are void, and so is everything that rests only on them: further invitations, and removals made by void devices. A void record gives way to any record that counts, whatever the times.
6. If our own invitation becomes void, we are out: status `left`, files kept.
7. Apply all records of a frame until nothing changes, so their order does not matter.
8. We have left, were removed, or are not in yet, and get an offer with a **newer** invitation of us: the sender's copy is judged by itself and replaces ours. The user decides; a device's earlier view of the sender doesn't hide the offer. (Settles "B removed A, then left; A's offers are ignored".)
9. The folder's name goes on counting by sender: only from an active member. It gives nobody access, so it stays unsigned.

A frame with a forged record ends the session, as a wrong key does now. `hasRightKeys` moves into the checker's path.

- [ ] **Step 1: Failing tests in `membership.test.ts`:**
  - `a removed device can't come back through one that hasn't heard` — L removes T; P still has T. T sends P: an old-dated invitation of made-up C′, C′'s acceptance, C′ inviting T again, and C′ removing L. Then L and P exchange copies both ways until nothing changes. Assert on both: T and C′ not active, L and P active.
  - the same with `T removes L` instead of `C′ removes L`: T not active on either; L needs a new invitation (rule 2b: both are out).
  - `a member added while we were away counts, whoever brings the news` (A adds C, A never returns, C connects to B).
  - `whom a removed device had invited stays, if the remover knew of it`, and `is out, if not`.
  - `two devices inviting different people at once keeps both`; `a removal is final within its invitation`; `a new invitation brings a device back` (existing ones, now signed).
  - `the order of frames does not matter` — 300 seeds: 5 devices making honest changes, copies exchanged in random order until nothing changes; then all active devices that are connected have the same set of active members. **Every run also has one device that keeps forging after its removal; it is never active anywhere at the end.**
- [ ] **Step 2:** Implement `hear` and make these pass.
- [ ] **Step 3: Integration tests in `sharing.integration.test.ts`:** both parked cases end to end, files included; `a removed device that forges gets no file sent afterwards` (assert no `CHUNK` and no `INDEX` to it after P has heard L); `a forged signature ends the session`; one test with real keys through `signJson`/`verifyJson`.
- [ ] **Step 4:** Existing tests that assert the old sender-based rules (`an offer from a device we know as removed counts only if…`, `strangers and removed members change nothing`) change to rules 1–8; list each changed assertion in the report. All others pass unchanged except for signing their records.
- [ ] **Step 5:** `convergence.test.ts`, 1 000 seeds once. Commit `feat(sync-engine): members count by what their signers may say`.

---

### Task 4: Removing a device also removes it from folders

**Files:** Modify `engine.ts`, `core/client.ts`, `ui/SyncHome.tsx`, `ui/DeviceSheet.tsx`, `engine/folderRunner.ts` (`FolderStatus` gains `members: { deviceId; name; state: "active" | "invited" }[]`, without us), tests.

**Interfaces — Produces:** `SyncClient.removeDevice(deviceId, o?: { fromFolders?: boolean })`. With it, `engine.removeMember` runs for every active folder the device is in **before** the link is dropped, so that the device hears of it; a folder that fails is logged and doesn't stop the removal of trust, and the promise resolves to `{ failedFolders: string[] }`.

- [ ] **Step 1: Failing tests:** `removes the device from its folders, then drops the link`; `trust goes even if a folder can't be written`; `without fromFolders the membership stays`.
- [ ] **Step 2:** Implement. In the sheet, when the device shares folders, a checkbox that is on: "Also stop sharing 2 folders with it", with "Everyone else stays in sync. The files already on it stay there." beneath.
- [ ] **Step 3:** Commit `feat(sync): removing a device can also take it out of shared folders`.

---

### Task 5: Databases that open again by themselves

**Files:** Create `src/sync/core/idb.ts`, `idb.test.ts` (in `core/`, as the engine may not import from `storage/`). Modify `engine/folderDb.ts`.

**Interfaces — Produces:**

```ts
interface Idb {
  /** As `transact` in folderDb.ts today: resolves once committed; "durable" is strict. */
  transact<T>(mode: IDBTransactionMode | "durable", stores: readonly string[], body: (tx: IDBTransaction) => Promise<T>): Promise<T>;
  close(): void;
}
function openIdb(name: string, version: number, upgrade: (db: IDBDatabase, from: number) => void): Promise<Idb>;
```

`transact` moves here from `folderDb.ts` unchanged. If the browser closes the connection (`onclose`), or `db.transaction()` throws `InvalidStateError`, the next call opens it again, once per call; calls at the same time share one opening. After `close()` or `onversionchange` it stays closed. A transaction that was under way fails and is **not** repeated: whether it committed is unknown, and the callers already handle failure.

- [ ] **Step 1: Failing tests:** `opens again after the browser closed it`; `ten calls at once open it once`; `stays closed after close()`; `a transaction cut off is not repeated`.
- [ ] **Step 2:** Implement; `folderDb.ts` uses it. All engine tests pass unchanged. Commit `feat(sync): databases reopen after the browser closes them`.

---

### Task 6: The shelf: in-app folders over a bag of bytes

**Files:** Create `storage/blobs.ts`, `storage/shelf.ts`, `testing/memoryBlobs.ts`, `testing/storeContract.ts`, `storage/shelf.test.ts`. Modify `testing/memoryStore.test.ts` (uses the contract), `engine/store.ts`, `engine/scanner.ts`, `engine/content.ts`.

**Interfaces — Produces:**

```ts
// blobs.ts: files without names. A blob never changes once written.
interface BlobDir {
  /** Flushed when it resolves. On any failure, also of `chunks`, nothing is left. Rejects with QuotaError. */
  write(id: string, chunks: AsyncIterable<Uint8Array>): Promise<number>;   // size
  file(id: string): Promise<Blob | null>;
  hash(id: string, maxChunks: number): Promise<HashedFile>;
  remove(ids: string[]): Promise<void>;   // a missing one is fine
  list(): Promise<Set<string>>;
}
class QuotaError extends Error {}

// store.ts: LocalStore gains, optional, used by scanner.ts and hashAt when there
hash?(path: string, maxChunks: number): Promise<HashedFile>;   // HashedFile = { size; hash; chunks }

// shelf.ts
function openShelf(o: { blobs: BlobDir; now: () => number; dbName?: string }): Promise<Shelf>;
interface Shelf {
  store(folderId: string): LocalStore;
  file(folderId: string, path: string): Promise<Blob>;              // NotFoundError
  subscribe(folderId: string, fn: () => void): () => void;          // files or trash changed
  listTrash(folderId: string): Promise<TrashItem[]>;                // newest first
  restore(trashId: string): Promise<string>;                        // the path it is at now
  purgeTrash(folderId: string): Promise<void>;
  expireTrash(): Promise<number>;
  close(): void;
}
interface TrashItem { id: string; folderId: string; path: string; size: number; trashedAt: number }
```

Database `butterfly-sync-files`, version 1: `files` `{folderId, path, kind, size, mtime, blob}` with key `[folderId, path]`; `trash` `{id, folderId, path, size, trashedAt, blob}` with key `id` and index `byFolder`.

- **write:** checks the parents, then writes a new blob (`randomB64url(16)`); then **one durable transaction** checks `expected` and the parents again, makes missing parent dirs and puts the row. Only then is the old blob deleted. If the transaction fails, the new blob is deleted.
- **mtime:** `max(now, old + 1)`, where `old` is the last mtime this path had here, also if it was deleted since. Kept in the row; for deleted paths the trash row or, without one, a time above every mtime ever given out in the folder: store `lastMtime` per folder in a third object store `meta` and use `max(now, lastMtime + 1)` for every write. (One rule, no per-path history.)
- **trash:** a file's row moves to `trash` in one transaction; a dir must have no rows under it.
- **restore:** back to its path; if that is taken, `name (restored).ext`, then ` 2`, …. Makes parent dirs.
- **expireTrash:** 30 days.
- **openShelf:** lists the blobs once. Blobs without a row in `files` or `trash` are deleted; rows without a blob are deleted. This must be finished before `openShelf` resolves, and nothing else may write then.
- Deleting a blob that is being read: the read fails, the caller sees `NotFoundError` and asks again.

- [ ] **Step 1:** `storeContract.ts`: `describeStore(name, make: () => Promise<LocalStore>)`, with the tests `memoryStore.test.ts` has for the contract, moved, plus: `reading a file while it is replaced gives all of the old or an error`; `two writes at once that both expect nothing: one wins, the other is a ChangedError`; `odd names` (`IMG 1.HEIC`, `é.txt`, `🦋.png`, `a:b?.txt`, `CON`, a 255-byte segment, and `a.txt` beside `A.txt`); `a path is never given the same mtime twice, also after a delete`. `MemoryStore` passes.
- [ ] **Step 2:** Failing shelf tests over `MemoryBlobs`: the contract; `a write that never committed leaves no trace` (new shelf on the same database and blobs, after the blob was written and the transaction failed); `a write that runs out of space leaves the old file`; `rows whose bytes are gone are not listed`; `trash, then restore, gives back the bytes`; `restore beside a new file of that name`; `expires after 30 days, not before`; `no blob is left over` (random operations, 200 seeds: blobs in the dir equal the ones in `files` and `trash`).
- [ ] **Step 3:** Implement. **Step 4:** `hash` used by the scanner and by `hashAt`; test `a store that hashes by itself is not read for it`.
- [ ] **Step 5:** Run `convergence.test.ts` and `engine.integration.test.ts` once with the rig's stores replaced by shelves (`RIG_STORE=shelf`): 200 seeds pass. Commit `feat(sync): in-app folders with a trash`.

---

### Task 7: Real bytes: OPFS and the workers

**Files:** Create `storage/opfsBlobs.ts`, `blobs.worker.ts`, `hash.worker.ts`, `opfsBlobs.browser.test.ts`, `shelf.browser.test.ts`.

**Interfaces — Produces:** `openOpfsBlobs(dir = "sync/files"): Promise<BlobDir & { close(): void }>`. Workers made with `new Worker(new URL("./blobs.worker.ts", import.meta.url), { type: "module" })`.

Messages to the writer: `{op: "open" | "data" | "finish" | "abort", id, …}`, each answered by `{id, error?: {name, message}}`; `data` is answered once written, and at most 4 MiB may be unanswered. A handle is closed in every case, also after an error. `QuotaExceededError`, or a `write` that returns fewer bytes than given, becomes `QuotaError`. Small writes cost about 14 ms in Firefox (measured 2027-01-01), so up to 4 files may be open at once. Hashing reads `getFile()` in slices of 4 MiB inside the worker, one file at a time. If a worker dies (`error`, `messageerror`), everything waiting is rejected and the next call starts a new one.

- [ ] **Step 1: Failing browser tests,** Chromium and Firefox: the store contract over `openShelf` with real blobs; `hashes like hashFile` for sizes 0, 1, 64 KiB, 1 MiB and 20 MiB of random bytes; `an input that fails leaves no file`; `a worker that dies is replaced`; `10 writes at once all arrive`.
- [ ] **Step 2:** Implement, pass in both. **Step 3:** Measure and write into the report: 256 MiB written and hashed; 500 files of 2 KB. Commit `feat(sync): store files in the browser's private storage`.

---

### Task 8: Chunk cache on OPFS

**Files:** Create `storage/chunkCache.ts`, `chunkCache.test.ts`, and a case in `opfsBlobs.browser.test.ts`.

**Interfaces — Produces:** `openChunkCache(blobs: BlobDir, wanted: ReadonlySet<Hash>): Promise<ChunkCache>`. Uses its own dir `sync/cache`, the hash as the id. The names are listed once at the start: those not in `wanted` are deleted, the rest stay in a `Set`, so that `has` never touches the disk. Cached chunks need no flush, as `content()` checks every one it reads: `BlobDir.write` gets an option `{ flush?: boolean }`. `put` of a chunk it has does nothing; two `put`s of one hash at once write it once.

- [ ] **Step 1: Failing tests:** `keeps what pending files want, deletes the rest`; `has() after put() and after delete()`; `two puts of one chunk write once`; `a chunk whose file is gone is null and no longer had`; `a failed put is not had`.
- [ ] **Step 2:** Implement; commit `feat(sync): keep received chunks across reloads`.

---

### Task 9: The engine in the app

**Files:** Create `storage/folders.ts`, `storage/createEngine.ts`, `folders.test.ts`. Modify `ui/runtime.ts`, `core/client.ts`, `ui/reloadGuard.ts` if needed.

**Interfaces — Produces:**

```ts
class AppFolders {
  readonly engine: SyncEngine; readonly shelf: Shelf;
  /** Adds one after the other, then scans once. Over an existing file: the old one goes to the trash. */
  addFiles(folderId: string, files: { path: string; data: Blob }[], o?: { onProgress?: (done: number) => void; signal?: AbortSignal }):
    Promise<{ added: number; leftOut: { path: string; why: "name" | "space" | "unreadable" }[] }>;
  deleteItem(folderId: string, path: string): Promise<void>;   // a dir with everything in it
  restore(folderId: string, trashId: string): Promise<string>;
  list(folderId: string): Promise<{ path: string; kind: "file" | "dir"; size: number; mtime: number }[]>;
}
// client.ts
createEngine?: (id: Identity) => Promise<SyncEngine>;     // as now
retryEngine(): Promise<void>;                             // after a failed start
// SyncSnapshot gains
folders: "off" | "starting" | "ready" | "failed";
```

`createEngine.ts`, in this order: folder database → shelf (`openShelf` repairs) → all pending rows of all folders → cache with the chunks they want → `SyncEngine` with `sign`/`verify` from the identity. `runtime.ts` loads it with `import()`. `shelf.expireTrash()` runs after the start and every 24 h. `navigator.storage.persist()` is asked for after the first folder is created or accepted, and its answer is ignored. Reloads by the service worker wait while files are being added. On `stop()`: engine first, then cache, shelf, databases. Paths are normalised with `normalisePath`; what it refuses or `isIgnored` matches is `leftOut` with `"name"`.

If space runs out, `addFiles` stops, scans what it has and reports the rest with `"space"`.

- [ ] **Step 1: Failing tests** (memory blobs, fake IndexedDB, two devices over the fake channel): `a file added on one device arrives on the other and back`; `adding over a file keeps the old one in the trash`; `names that can't be synced are reported`; `no space: what fitted is synced, the rest reported`; `deleting a dir deletes it on both, and both can restore`; `bytes gone at start pause the folder` (3 files, blobs deleted, database kept: attention `emptied`, nothing deleted on the peer); `a failed start can be tried again`; `a pending download goes on after a restart without asking for chunks it has`.
- [ ] **Step 2:** Implement. **Step 3:** `pnpm build`: the chunk loaded for Drop must not contain `FOLDER_OFFER` or `createSyncAccessHandle`; put the check and the chunk sizes in the report.
- [ ] **Step 4:** Commit `feat(sync): run the folder engine in the app`.

---

### Task 10: Folders on the Sync page

**Files:** Create `ui/folders/FoldersSection.tsx`, `NewFolderDialog.tsx`, `useFolders.ts`, `copy.ts`, `copy.test.ts`. Modify `ui/SyncHome.tsx` (replaces "Shared folders are on the way").

- List: name, members, and one status line from `copy.ts`. **New folder**: name, then paired devices, all ticked; works without any device.
- Offers on top: "*Pixel 8* wants to share **Photos**" with **Accept** and **Decline**.
- `folderStatus(f: FolderStatus, names: Map<DeviceId, string>): { tone; text }`, exact copy, first match:
  - emptied: `"Files are missing here. Nothing was deleted elsewhere."`
  - store: `"This folder couldn't be opened"`; errors with a full disk: `"Not enough space for 3 files"`; other errors: `"1 file needs attention"`
  - syncing: `"Getting 12 files · 48 MB/s · 0:40 left"`; without files left: `"Checking for changes…"`
  - nobody else in it: `"Only on this device"`; only invited ones: `"Waiting for Pixel 8 to accept"`
  - offline: `"Waiting for Pixel 8"`, several: `"Waiting for your other devices"`
  - up to date: `"Up to date"`
- The engine needs to name a full disk: `FolderStatus.errors[]` gains `kind?: "space"`, set when a write fails with an error whose `name` is `"QuotaError"`.
- `folders: "failed"` shows "Folders couldn't be opened" with **Try again**.

- [ ] **Step 1: Failing tests** in `copy.test.ts`: every line above with singular and plural; `tells a full disk from other errors`. **Step 2:** Implement with the app's own components and `sync.css` motion; skeleton rows while `starting`.
- [ ] **Step 3:** Look at it at 360 px and 1280 px, light and dark, with 0, 1 and 8 folders. Commit `feat(sync): folders on the sync page`.

---

### Task 11: The folder screen

**Files:** Create `ui/folders/FolderScreen.tsx`, `ShareDialog.tsx`, `TrashDialog.tsx`. Modify `ui/SyncHome.tsx`.

- Opened with `history.pushState({ ...history.state, syncFolder: folderId }, "")` and no change of the URL, as Drop reads every hash as a session id. Back closes it. An unknown folder goes back to the list. `/sync/f/…` links stay with M5.
- Header: name, status line, members. Breadcrumbs for subfolders; dirs first, then files by name (`localeCompare`, numeric); size and date. Lists of more than 200 rows are cut with "Show more".
- **Add files** (`<input multiple>`), **Add folder** (`webkitdirectory`, only where supported), and dropping files. Progress "Adding 3 of 20".
- A file: **Open** (new tab with an object URL, only for images, video, audio, PDF and plain text; never HTML or SVG, which would run in our origin), **Save** (download), **Delete** (toast with Undo = restore).
- **Share**: members with "Invited" or a **Remove** button; paired devices that aren't in it, with **Invite**. **Trash**: items with **Restore**, "Deleted files are kept for 30 days". **Leave folder**, which says that the files stay here.
- Banner for `emptied`: "Files are missing on this device. Your other devices still have them." with **Delete them everywhere** (asks once more, then `confirmEmptied`) and **Leave folder**, with "To get them back, leave the folder and have it shared with this device again." A list of `errors`, `skipped` and `conflicts` with names, under "Needs attention", with **Try again** (`engine.scan`).

- [ ] **Step 1: Failing tests** for the pure parts (`folderRows(items, dir)`, `canOpen(type)`): `dirs first, numbers in order`; `html and svg are never opened`. **Step 2:** Implement. **Step 3:** Look at it as in Task 10, and by keyboard only. Commit `feat(sync): a screen for each folder`.

---

### Task 12: Two real browsers, and the docs

**Files:** Create `e2e/folders.mjs`. Modify the spec (§4, §6.4, §6.5, §6.8, §6.9, §6.11, §12), `README.md` if it describes sync.

- [ ] **Step 1:** `e2e/folders.mjs` starts `server/` and `vite preview` on free ports, and two contexts, Chromium and Firefox; pairs them by the link; then checks by SHA-256 of what each one saves:
  1. new folder in Chromium, shared, accepted in Firefox, 20 files and one of 30 MB arrive;
  2. a file added in Firefox arrives in Chromium; a delete goes over and is restored;
  3. the same path changed on both while apart: both contents on both devices;
  4. Firefox is reloaded in the middle of the 30 MB file: it finishes, and fewer bytes are sent after the reload than the file has;
  5. Firefox is removed from the folder: a new file does not arrive.
- [ ] **Step 2:** Run it three times in a row, all green; `pnpm test:e2e`.
- [ ] **Step 3:** Spec amendments S1–S6 dated, §6.11 cut down to what is still open.
- [ ] **Step 4:** Give the user a checklist for phone and laptop: share, add a photo from the iPhone, lock the phone in the middle of a transfer, reload, delete and restore, remove the device. State that the iPhone is the only test of Safari so far.
- [ ] **Step 5:** Full gate, final review of the whole branch range. Commit `test(sync): folders between two real browsers`.

## Order

1 → 2 → 3 → 4 settle who is in a folder. 5 → 6 → 7 → 8 build the storage and don't depend on 2–4. 9 needs all of them, then 10 → 11 → 12.

## After this plan

Milestone 4: real folders on the computer, dropped folders, periodic scans. Still open from §6.11 afterwards: conflict list only in memory, 10 000 files on a phone, the 60 s wait after a rapid rename.
