# Butterfly Sync v2 — Design

Status: approved · Date: 2026-10-17, amended 2026-12-26 (sync anywhere via TURN fallback; Render hosting; reuse of newer app pieces) and 2026-12-31 (§4 and §6 as the engine was built) · Supersedes `BDP_PROTOCOL.md` and `BDP_IMPLEMENTATION.md`

---

## 1. Intent

Butterfly Drop already moves files between two browsers once. Sync v2 makes two or more of a person's own devices **keep folders identical, automatically, whenever the app is open on them**, with no cloud, no account, no install, and the same experience on every modern browser.

The existing BDP code was a promising spec with an implementation that cannot work (duplicate transfers, early completion, no flow control, messages above the DataChannel limit, relay key derivable by the server). This design replaces its engine and simplifies its model while keeping the parts that were sound (content-addressed storage in OPFS, per-file version vectors, browser-native crypto).

The one-shot "drop" feature stays exactly as it is. Sync is a second mode beside it.

## 2. Goals, non-goals, anti-goals

**Goals**
1. Trust a device once (QR scan); afterwards, devices find each other and sync without any user action beyond opening the app — on the same Wi‑Fi or on different networks (amended 2026-12-26).
2. Any folder can be shared to any trusted device; the synced copy on every device converges to the same content, and where the browser can write to the user's own folder it is mirrored both ways.
3. Identical mental model and UI on Chrome, Edge, Firefox, Safari, Android and iOS. Platform differences surface as a small "where this folder lives" detail, never as a missing feature.
4. LAN-speed transfers: the Wi‑Fi link, not the app, is the bottleneck.
5. Only the devices you scanned can ever connect. The signaling server sees routing metadata only, never file names or content.
6. Nothing is ever silently lost: concurrent edits keep both versions; deletes go to a trash first; interrupted transfers resume.
7. Correctness proven by tests that run two engines against each other without a browser, plus end-to-end tests across real Chromium, Firefox and WebKit.

**Non-goals (v1)**
- Syncing while the app is closed or in the background.
- A store-and-forward relay (server holding data for an offline device). Both devices must be online at the same time. TURN is used only as a live path (§5.3).
- File version history.
- Selective-sync UI (include/exclude patterns beyond a built-in ignore list).
- A native helper for a real-folder mirror on desktop Firefox/Safari. (Designed for, not built.)
- Migrating data from the old BDP tables.

**Anti-goals (would make this a failure even if it works)**
- A conflict dialog that blocks sync.
- A browser or platform presented as "limited mode".
- Any path where the server could reconstruct a file name or file content.
- A transfer protocol whose correctness depends on timing.

## 3. Constraints (verified 2026-10-17; sources in `docs/superpowers/specs/2026-10-17-browser-capabilities.md`)

| Fact | Consequence |
|---|---|
| Writable access to a user-chosen folder exists only in Chromium (desktop 86+, **Android 132+**). Firefox has a negative standards position; Safari (incl. 26) has none. | Real-folder mirror is a Chromium feature. Everywhere else the folder lives in OPFS. |
| `FileSystemObserver` exists only on Chrome desktop 133+ and may emit `unknown`/`errored` records. | Watching is an accelerator; scanning on focus/interval is the baseline everywhere. |
| Dropped `FileSystemDirectoryEntry` objects can be re-enumerated later with live disk reads (WebKit and Gecko source; Chromium inferred). | Desktop Firefox/Safari get live change detection from a dropped folder while the tab is open. |
| Chromium throws `NotReadableError` reading a `File` whose disk file changed; Firefox silently reads new bytes with a possibly stale `lastModified`. | Never cache `File` objects. Re-open from the handle/entry immediately before reading; record size+mtime at that moment. |
| Folder picking via `<input webkitdirectory>`: iOS 18.4+ (Files app), Chrome Android 132+, Firefox Android 142+. | Mobile can import a folder snapshot everywhere. |
| Quota: Chrome/Safari ≈60% of disk per origin. Firefox ≈10 GiB until `persist()` is granted (prompt), then 50% of disk. Chrome grants 0 when disk has <10%/2 GB free. | Request persistent storage when the first folder is created; show quota and usage. |
| Safari deletes a site's storage after 7 days without interaction; a Home Screen web app is exempt and has its own store. iOS 26 opens every Home Screen site as an app. | iOS install nudge is mandatory UX. Uninstalled-Safari storage is treated as a cache that can vanish; the other device always holds a copy. |
| Chromium and WebKit hard-reject DataChannel messages >256 KiB. Multiple channels on one connection share one congestion window. | Wire pieces are 64 KiB. One channel per peer, driven with `bufferedAmountLowThreshold`. More bandwidth later means more PeerConnections, not more channels. |
| `FileSystemSyncAccessHandle` in a dedicated worker exists on all four engines. `createWritable()` on OPFS only reaches Safari in 26. | All vault writes go through sync access handles in a storage worker. |
| Web Share with files: iOS unrestricted; Chromium 10 files / 50 MiB / whitelisted extensions (no .zip); **absent on desktop Linux Chromium** (probe); Firefox none. Web Share Target: Chromium only. | Share sheet is a convenience path. "Save out" on Android and desktop uses downloads. Share-into-app is Android/desktop Chromium. |
| `beforeinstallprompt` is Chromium-only. | Install UX is per-platform copy, not one button. |
| Brave ships with the File System Access API disabled (probe, Brave/Chromium 153); it works once `brave://flags/#file-system-access-api` is enabled. | Feature-detect `showDirectoryPicker` at runtime, never the UA. On Brave, show a one-line hint under the hidden "Folder on this device" option explaining the flag. |
| WebCrypto Ed25519 is not universal; ECDSA P-256 and ECDH P-256 are. | Identity keys are ECDSA P-256. |
| Cloudflare TURN is live (since 2026-12-17), brokered by the signaling server's `/turn-credentials` endpoint and assembled client-side by `buildIceServers()` in `src/lib/webrtc/config.ts`; it carries only DTLS-encrypted bytes. Relayed traffic is metered on the Cloudflare account. | Sync reuses the same ICE server list. Direct paths are preferred by ICE automatically; TURN is the fallback. The UI shows when a peer is connected through the relay. |
| Phone hotspots (iOS Personal Hotspot verified; Android likely) do not answer mDNS on the tethering interface, so mDNS-hidden host candidates never resolve and same-NAT srflx pairs do not hairpin. | Add predictable hotspot addresses as extra remote candidates; offer camera permission to reveal real addresses when stalled. See 2026-10-19-hotspot-connectivity-design.md. |

Existing stack constraints: React 19, TypeScript, Vite, Tailwind + shadcn/ui, pnpm, Node `ws` signaling server on Render (free plan: cold starts, handled by the existing `useServerWarmup`; behind a proxy, so the real client IP must be read from the forwarded-for header, verified on Render before relying on it), frontend on Vercel. Keep these.

## 4. Model

Three nouns. Everything else derives from them.

**Device.** This browser profile on this machine. Has a `deviceId` (the first 22 base64url characters of the SHA-256 of its public key), a non-extractable ECDSA P-256 keypair stored in IndexedDB, a display name (editable; default like "Abdulrhman's Pixel 8 · Chrome"), a platform descriptor, and a capability set detected at startup.

**Trusted device.** Another device whose public key this device has verified through pairing. Trust is symmetric and stored on both sides: `{deviceId, publicKey (SPKI), name, platform, trustedAt, lastSeenAt}`. Removing trust is local and immediate.

**Folder.** A named set of files shared among a set of devices: `{folderId (22 base64url characters: 16 random bytes), name, members: Member[], createdBy, createdAt}`. Each member additionally has a *local placement* for it (§7). A folder can contain one file; "sync anything" is covered by this.

Membership rules (my call):
- A device becomes a member only after it **accepts** an offer (§6.7 `FOLDER_OFFER`). Until then nothing about the folder is downloaded.
- Any member may offer the folder to a device **it** trusts. Sync of a folder between two devices happens only if those two devices trust each other pairwise; a member that is not paired with you shows in the folder's member list with a "Pair" shortcut and no data flows until you pair. Trust is therefore never transitive.
- Folder metadata is replicated between members. The name is last-writer-wins on `(nameUpdatedAt, nameUpdatedBy)`, and **each member record on its own** `(updatedAt, updatedBy)`, so two invitations made at once both survive. `members` is a set of `{deviceId, name, publicKey, addedBy, addedAt, acceptedAt?, removedAt?, updatedAt, updatedBy}`; removal is a tombstone. (Amended 2026-12-31.) A removed device, or one that revokes trust, keeps its local copy, stops syncing, and sees "No longer shared with this device".
- Offers and metadata travel only over DataChannels between members; an offer to C can be delivered by any member that is online with C and has C in `members` with no `acceptedAt`. Pending offers are persisted on the receiving side.
- **Who may say what** (added 2026-12-31). An active member's word counts for the name and for everyone else. Whether a device has accepted or left is its own to say; about us, others can only invite or remove. An invited device can only accept or leave, a removed or unknown one can say nothing, except that a valid offer reaches a device that is not active. An acceptance never undoes the removal of the same invitation; a new invitation has a new `addedAt`. An offer from a device we know as removed is ignored, unless we have left the folder and the offer shows a newer invitation of that device.
- A removed device is told only its own record. A device that leaves keeps its files, deletes its index and gets a new `epoch` (§6.1) if it joins again.
- **Limits** (added 2027-01-01). A folder has at most 64 members that are active or invited; inviting another is refused. The records of removed devices stay and don't use up those places. Up to 1024 records in all are accepted from peers; at that number nobody new can be invited.

Pairs, sessions and relays from the old design no longer exist as concepts.

## 5. Identity, pairing and connection security

### 5.1 Pairing (one time per device pair)

1. Inviter taps **Add device → Show code**. It creates an `invite = {inviteId, secret (32 random bytes), expiresAt (+10 min)}`, registers `inviteId` with the server, and shows a QR encoding `https://<origin>/pair#<inviteId>.<base64url secret>` plus the same link for copy/paste. The secret never reaches the server (fragment).
2. Joiner scans or opens the link, connects to the server, and the server relays signaling between the two by `inviteId`.
3. Both sides exchange `{deviceId, publicKey, name, platform, nonce}` over signaling. Each side computes a **role-bound** `tag = HMAC-SHA-256(secret, canonical({by: <own role>, inviter, joiner}))` and sends it; the receiver checks it against the tag for the *other* role, so a tag reflected back by the server fails. A mismatch aborts pairing. The later "Trust this device" confirmation is sent as `HMAC-SHA-256(secret, canonical({confirm: <own role>, inviter, joiner}))`, so the server cannot forge it either. (Amended 2026-12-26.) This binds the exchange to the QR secret, so the server (or anyone on the path) cannot substitute keys.
4. Each device shows the other's name and platform ("Trust *Abdulrhman's Pixel 8 · Chrome*?") with **Trust this device**. Trust is stored only after both have confirmed; the confirmation is the user's check that the right device scanned the code (a leaked link would show an unexpected name). No emoji/safety-number display: it would derive from the same secret and could not distinguish that case.
5. Pairing is complete without any folder being shared. Invites are single-use; the server deletes the invite as soon as a second join is attempted.

### 5.2 Presence and discovery

On open, each device connects to the server and sends `device-register {deviceId, publicKey, name, platform, trusted: deviceId[]}` followed by a signed response to a server nonce (proves key possession; prevents presence spoofing). The server keeps `{deviceId → socket, publicKey, netKey, name, platform}` in memory.

`netKey` is computed by the server from the client's public address (first hop of the proxy's forwarded-for header on Render): the full IPv4 address, or the /64 prefix for IPv6, hashed with a server secret. Devices with equal `netKey` are **nearby**. Devices behind carrier-grade NAT or VPNs may fail to be grouped; trust-based connection covers them.

The server pushes `presence {online: [{deviceId, nearby: bool}]}` to each device, listing only devices where trust is **mutual** (both have declared each other). Nothing is revealed for one-sided declarations.

Untrusted nearby devices are shown only while **both** devices are in *discoverable* mode, which is on exactly while the **Add device** screen is open (and for 2 minutes after). In that window the server sends `nearby-untrusted: [{deviceId, name, platform}]` for same-`netKey` discoverable devices, so the Add device screen can offer "Pixel 8 is nearby — pair" as a shortcut that starts the normal invite flow. Outside that window strangers behind the same carrier or office NAT learn nothing about this device (my call; full-IPv4 grouping over-groups on CGNAT).

### 5.3 Connecting

When a trusted device is online, both sides want one PeerConnection. Glare is avoided deterministically: the device with the lexicographically smaller `deviceId` is the offerer. Signaling goes by `device-signal {to, from, payload}`; the server relays it only between mutually trusted devices. Every signaling payload (SDP offer/answer, ICE candidates) is signed with the sender's identity key over a deterministic canonical form, and the receiver verifies the signature against the stored trusted key before passing it to `RTCPeerConnection`. Because the SDP carries the `a=fingerprint` of the sender's DTLS certificate and the browser refuses a DTLS handshake whose certificate does not match the SDP, a signed SDP already binds the connection to the identity key; no separate post-connect certificate check is needed. One DataChannel per peer, `ordered: true`, labelled `sync`.

Reconnection: on ICE failure or channel close, back off (1 s, 2 s, 4 s, … max 30 s) and retry while the peer stays online. Presence loss cancels retries.

ICE servers: the app's existing list from `buildIceServers()` (STUN, then Cloudflare TURN, then the configured fallbacks). Direct host/srflx pairs win when they exist (same Wi‑Fi, most home networks); otherwise the connection runs through TURN, which only ever sees DTLS-encrypted bytes. The engine reads the selected candidate pair and exposes `path: 'direct' | 'relay'` per peer; the UI shows it as a quiet detail ("via relay") in the device card and diagnostics, never as a warning. Relayed syncs are not throttled in v1 (my call); the Settings diagnostics show bytes sent through the relay this session so heavy use is visible.

### 5.4 What the server knows

Device IDs, public keys, display names, platform strings, a hash of the network bucket, which devices trust which, and when they are online. Never: folder names, file names, sizes, hashes, or content. Folder IDs are not sent to the server. When a connection is relayed, the TURN provider sees encrypted traffic volume and both endpoints' IP addresses, nothing else.

## 6. Sync engine

### 6.1 Index and journal

Per folder, each device keeps an **index**: one entry per path. An entry has a replicated part (what goes on the wire) and a local part (never sent).

```ts
interface Entry {                       // replicated
  path: string;            // relative, '/' separated, NFC-normalised
  kind: 'file' | 'dir';
  size: number;            // 0 for dirs and tombstones
  mtime: number;           // ms; the modifying device's observation (informational; never used for change detection)
  hash: Hash | null;       // SHA-256 over the concatenated chunk hashes; null for dirs/tombstones
  chunks: { hash: Hash; size: number }[];   // content-defined (§6.3); [] for dirs/tombstones
  vv: Record<string, number>;               // version vector, one component per index epoch (§6.2)
  modifiedBy: DeviceId;
  deleted: boolean;
  deletedAt?: number;
}

interface LocalEntryState {             // local only, keyed by (folderId, path)
  localSeq: number;        // this device's journal position for the current entry
  contentSeq: number;      // the localSeq at which the stored content was last written or scanned here (§6.6)
  observed: { size: number; mtime: number } | null;  // what the local store reported the last time we wrote or scanned this path
  sourceObserved?: { size: number; mtime: number };  // dropped-source placement only (§7)
}
```

(Amended 2026-12-31: there is no `state` here; a received entry waits in `pending` with its `error`, if any.)

Every write of a replicated entry to the local index, whether caused by a local change or by applying a remote entry, assigns it a fresh `localSeq` from a per-folder monotonic counter. The index therefore doubles as a **journal**: "everything with `localSeq > N`" is exactly what a peer that last saw position N still needs, including entries this device learned from third devices. Only **applied** entries are journaled; an entry whose bytes are still being fetched sits in a persisted `pending` table (keyed by folder, peer and path, as the same file may be on offer from two peers) and is not visible to other peers until applied, so a third device is never told about content this device cannot serve.

Each journal has a random `epoch`, renewed when the index is deleted; it also names our versions (§6.2). Peers store a cursor per `(folderId, peerDeviceId)`: `{epoch, receivedUpTo}`; another epoch resets it to 0. (Amended 2026-12-31: after leaving and joining again a journal starts at 1, and an old cursor would skip everything.) The cursor advances only when a contiguous `INDEX` batch (`fromSeq === cursor + 1`) has been durably written to `pending`/index; see §6.7 rule 9.

This replaces the Merkle tree and `indexId`. First contact asks from 0; every later connection asks from the cursor. Correctness does not depend on both sides agreeing about history; it depends only on the local counter being monotonic within an epoch, which IndexedDB transactions guarantee. Transactions that add to the journal, take in a batch or move a cursor use `durability: 'strict'`: a peer must never be told of something that a power cut can take back.

### 6.2 Versions and conflicts

On a local modification, `vv[epoch] = max(now, lastStamp + 1, (vv[epoch] ?? 0) + 1)` (other components unchanged), where `epoch` is that of our own index (§6.1), **not our device id**. After leaving and joining again the new index does not know our old versions; under the device id its first scan would count as later than all of them, and an old file put back would silently replace a newer one everywhere. Under a new epoch the two are concurrent, so both are kept. `modifiedBy`, tie-breaks and conflict names still use the device id. `lastStamp` is kept per folder and survives leaving it; a plain counter would restart after a pruned tombstone, and a new file would look older than the old delete. A `vv` grows by one component for each rejoin that is followed by an edit. It holds at most 1024: a local change that would exceed that is skipped by the scan, and a received entry gets an error. On applying a remote entry that dominates, the remote `vv` is stored as-is. An entry whose component of our current epoch is beyond anything we can have issued ends the session. (Amended 2026-12-31.)

Comparing local `L` and remote `R` for the same path:
- `R` dominates `L` → apply `R` (download, or apply delete).
- `L` dominates `R` → do nothing (the peer will pull from us).
- Equal → nothing. (Equal but with different content is treated as concurrent.)
- Concurrent → **conflict**, resolved deterministically and symmetrically so that any number of devices converge to the same result:
  - Delete vs. modify: the modify wins; the file lives. The deleting device adopts the modify entry.
  - Concurrent entries with **equal hash** (same content reached independently, or the same conflict copy created by two resolvers): no copy is made; the entry with the greater `(mtime, modifiedBy)` is adopted.
  - Modify vs. modify with different content: the winner `W` is the entry with the greater `(mtime, modifiedBy)`; the loser is `X`. The device **holding X's content** (a) writes a conflict copy at a path derived only from X: `<stem> (conflict <X.modifiedBy short name> <X.mtime as UTC YYYY-MM-DD HH-mm> <first 6 hex of X.hash>)<ext>`, recorded as a new local modification (fresh `vv` increment); (b) once the copy is committed, adopts `W` at the original path. Any third device holding `X` runs the same rule and produces the same copy path; because the copy's hash equals X's, the equal-hash rule merges the duplicate entries without another copy. Result everywhere: `W` at the original path, exactly one conflict copy.
    If something else is stored at that path, most likely an earlier copy of `X` that was edited since, the copy takes the next free name: ` 2` after the hash, then ` 3`. (Added 2026-12-31.)
  - Dir vs. file at one path: the dir stays and the **file** moves to its conflict-copy path. Moving a dir would mean moving every child, including ones being added elsewhere right now. (Amended 2026-12-31.)
  - **The losing side joins** (added 2026-12-31): in every concurrent case it stores the winner with the greatest of each `vv` component, no increment. With the winner's own `vv`, "edit beats delete" and "newest wins" could go round between three devices for ever. Only the side that has saved the copy joins, so nothing is dominated before it is safe. The exception is a dir that is kept in the place of a file, because it still has live children or something must go into it: that is a new version of ours, joined **and** incremented, as it has to replace a file entry that may dominate.
  - **The winning side announces again** (added 2026-12-31): it journals its unchanged entry with a fresh `localSeq` and the same `vv`, because the peer may have refused it earlier for a version it has since replaced. This ends, as only one side of a pair wins.
- Rename and move are delete + create. A moved file costs no bytes because its chunks are already present locally (§6.4).

Conflicts are surfaced in the UI as a non-blocking notice listing the conflict copies, with "keep this one" shortcuts that simply delete the other.

### 6.3 Chunking and hashing

Files are cut with **FastCDC** (content-defined chunking): minimum 64 KiB, target 256 KiB, maximum 1 MiB, standard gear table. Each chunk is hashed with SHA-256 (`crypto.subtle`) in a worker pool; the file hash is SHA-256 over the concatenated chunk hashes, so a file is never read twice. Chunking and hashing of one file stream in a single pass, and transfer of already-hashed chunks may begin before the file is fully hashed.

Rationale: an insertion in the middle of a document changes one or two chunks instead of every chunk after it; a 1 MiB cap keeps per-chunk retry cost bounded; the 64 KiB floor keeps metadata small. The builder may tune these within 32 KiB–4 MiB after measuring, but the defaults must be the same on all devices (chunk boundaries must match for dedup to work).

### 6.4 Chunk cache (CAS) and chunk lookup

Files are stored **once**, as ordinary files in their store (§6.5). Chunks are located by a per-folder **chunk map** in IndexedDB: `hash → [{path, offset, size}]`, maintained whenever an entry is applied or scanned. Serving a `CHUNK_REQ` means reading `size` bytes at `offset` from `path` and verifying the hash before sending; a mismatch (the file changed since the last scan) answers `CHUNK_ERR NOT_AVAILABLE` and schedules a scan. Dedup across files and moves therefore cost no extra storage.

The **CAS** at `/sync/cas/<first 2 hex>/<rest>` is a **transit cache only**: chunks land there as they are received and verified, and are removed once the file they belong to has been assembled and verified. Rules:
- Writing an existing hash is a no-op; a chunk already present locally (per the chunk map or the CAS) is never requested.
- Garbage collection removes cached chunks that belong to no in-flight transfer, least-recently-used first, once the cache exceeds `min(2 GiB, 10 % of quota)`, and removes orphans on startup.
- Storage cost is therefore ≈ 1× the folder plus in-flight data, on every placement (my call: the earlier draft double-stored in-app folders).

### 6.5 Local stores

A folder's bytes live behind one interface with two implementations:

```ts
interface LocalStore {                                    // amended 2026-12-31
  list(): AsyncIterable<{ path; kind; size; mtime }>;
  stat(path): Promise<{ kind; size; mtime } | null>;
  read(path): Promise<ReadableStream<Uint8Array>>;         // re-opens the underlying file each call
  readRange(path, offset, size): Promise<Uint8Array>;
  write(path, chunks: AsyncIterable<Uint8Array>, expected?: { size; mtime } | null): Promise<{ size; mtime }>; // atomic; makes parents; null = must not exist
  mkdir(path): Promise<void>;
  trash(path, expected?: { size; mtime }): Promise<void>;  // a file goes to the trash; a dir must be empty
  watch?(cb): () => void;                                 // optional accelerator
}
```

`stat` must match the stored name **exactly**, case included, on case-insensitive file systems too, while an NFC path still finds a name stored as NFD; otherwise a rename that changes only case is lost.

What else every store must keep to (added 2027-01-01):
- **All methods resolve names as `stat` does.** `write` and `mkdir` reject with a plain error if they would open an entry under another name: one that differs only by case, in a parent segment too. Otherwise a peer's rename of `a.txt` to `A.txt` would end with the file gone under both names, and a peer's different `A.txt` would replace our `a.txt`. The renamed file waits, and is written in the same pass as soon as the delete of the old name is applied. A different one stays an error until one of the two is renamed.
- `write` resolves only once the bytes are flushed. A store is handed to the engine only after half-written files are repaired.
- Errors are instances of the engine's classes (`NotFoundError`, `ChangedError`, `NotEmptyError`), also those that come from a worker or began as a `DOMException`. Any other error means "try again later".
- **A file that can't be written** (or trashed, or a dir that can't be made) gets an error and is tried again after 60 s, not at every apply, as each try writes all of it. It is tried at once for a new version of it, after a new link, or when a scan is asked for. Changes of the user's at that path are still noticed meanwhile.

- **`OpfsStore`** (every browser): files under `/sync/folders/<folderId>/…`, written by a storage worker through `FileSystemSyncAccessHandle`. Atomicity: where `FileSystemFileHandle.move()` exists, write to `/sync/tmp/<id>` and move into place; where it does not (WebKit), write an **intent marker** `{folderId, path, hash}` to IndexedDB, write the final file in place (`truncate(0)`, write all, `flush`), then clear the marker. On startup any remaining marker causes the file to be re-verified against `hash` and re-assembled from the CAS (chunks are retained in the CAS until the marker clears). Deletes move into `/sync/trash/<folderId>/<timestamp>-<path>` (§6.8) using `move()` or copy+remove.
- **`FsapiStore`** (Chromium with a granted handle): reads via `getFile()` at call time; writes via `createWritable()` (atomic on `close()` in Chromium) directly on the target handle; `watch` wraps `FileSystemObserver` when present. If `queryPermission()` is not `granted` at launch, the folder enters a **Reconnect folder** state (a button; `requestPermission()` needs a user gesture) and does not sync until granted.

Both stores report `{size, mtime}` after every write; the engine records it as `observed` (§6.1) so the next scan does not mistake its own write for a user edit. One folder has exactly one store at a time. On Chromium with a real folder, files are **not** duplicated into OPFS.

### 6.6 Change detection

Per folder, a **scan** lists the store, compares each path's `(size, mtime)` against the local `observed` record (never against the replicated `mtime`, which belongs to another device's clock and filesystem), and re-chunks only paths that differ or are new; missing paths become tombstones, except in a wiped store (below). A re-chunked path whose hash is unchanged only updates `observed` (no new version). A path with no `observed` record (first scan after folder add) is treated as new. Scans run: on folder add, on peer connect, when the tab becomes visible or focused, every 30 s while any peer is connected and the tab is visible, and on `watch` events (debounced 500 ms). A scan runs under a Web Lock per folder so two cannot overlap. Scans skip the built-in ignore list (`.DS_Store`, `Thumbs.db`, `desktop.ini`, `*.tmp`, `*.crdownload`, `*.part`, `.git/` contents, `node_modules/`), and skip files that are still growing (size changed between two stat calls 1 s apart). What a scan has hashed is saved after every 200 changes, and before the next file once 256 MiB have been hashed since the last save, so that a killed tab does not start over. (Amended 2027-01-01.)

**Wiped store** (added 2026-12-31). Cleared browser storage or an unmounted folder must not delete the folder everywhere. If at least 3 live files are missing, and no file is left except ones the applier has written since (by `contentSeq`), nothing is changed and the folder pauses with `attention: 'emptied'`. Only files count, as writing one file brings its parent dirs back. The pause is stored and survives restarts; it ends when the user confirms the deletes, or by itself when fewer than 3 files are missing. The price is a question to a user who deletes everything on purpose.

A local change updates the index (new vv, new `localSeq`) and immediately sends an `INDEX` frame with the changed entries to every connected peer for that folder.

### 6.7 Wire protocol

One DataChannel per peer carries all folders. Every DataChannel message is **at most 64 KiB in total** (payload ≤ 65 520 bytes after the 16-byte header), which is below every engine's negotiation-free floor.

Binary message header (little-endian):

```
[u8 version=2][u8 kind][u16 reserved][u32 streamId][u32 pieceIndex][u32 pieceCount][payload]
kind 0x01 = JSON control frame (UTF-8), pieced when > 1 piece
kind 0x02 = chunk data
```

Control frames are JSON objects `{ t: <type>, id: <nanoid>, ...payload }` serialised to UTF-8 and sent as kind `0x01`; a frame larger than one piece is split across pieces with the same `streamId` and reassembled before parsing, so **no control frame has a size limit**. Chunk data uses kind `0x02` with `streamId = requestId`. Types:

| Frame | Direction | Payload |
|---|---|---|
| `HELLO` | both, on connect and when the shared folders change | `{protocol: 2, folders: [{folderId, epoch, headSeq}]}` — only folders the **receiving** device is an active member of, so it learns no other folder ids; the intersection is what syncs |
| `FOLDER_OFFER` | member → invitee | `{folder: {folderId, name, nameUpdatedAt, nameUpdatedBy, members, createdBy, createdAt}}` |
| `FOLDER_META` | both | `{folder}` as in `FOLDER_OFFER` — merged per §4; sent on connect and after each change. An invited device accepts or declines with it, by its own record |
| `INDEX_REQ` | both, per folder | `{folderId, epoch, sinceSeq}` |
| `INDEX` | both | `{folderId, epoch, fromSeq, toSeq, headSeq, entries: Entry[]}` — a contiguous range of the sender's journal; batches cut at ≈ 48 KiB of JSON (chunk lists make entries large); live changes are sent the same way with `fromSeq = previous toSeq + 1` |
| `CHUNK_REQ` | downloader | `{requestId, folderId, hash, size}` |
| `CHUNK` (binary 0x02) | uploader | pieces in order; `pieceCount = ceil(size / 65 520)` |
| `CHUNK_ERR` | uploader | `{requestId, code: 'NOT_AVAILABLE' \| 'READ_ERROR'}` |
| `CANCEL` | downloader | `{requestId}` |
| `SYNCED` | both | `{folderId, epoch, withSeq}` — "I have applied everything of yours up to `withSeq`" |
| `PING`/`PONG` | both | `{t}` every 20 s; no `PONG` in 15 s → tear down and reconnect |

(Table amended 2026-12-31: `epoch`, `HELLO`, the folder frames; 2027-01-01: no `FOLDER_ACCEPT` and `FOLDER_DECLINE`, as a late decline could cancel a newer invitation. Control frames carry no `id`. `requestId`s count up from 1 and stay below 2^31; the speed test's stream ids have the top bit set, as both share one reassembler.)

Rules that make this correct regardless of timing:
1. **Pull only.** Bytes move only in answer to a `CHUNK_REQ`. Nobody pushes file data.
2. **Index first, then bytes.** A downloader applies an entry only after every chunk it lists is in the CAS (or already in the local store with matching hash) and the assembled file verifies.
3. **Pipelining with back-pressure.** A downloader keeps at most 8 chunk requests (≤ 8 MiB) outstanding per peer. An uploader sends pieces only while `bufferedAmount < 1 MiB` and resumes on `bufferedamountlow`; `send()` exceptions are errors, never swallowed. The speed test, which shares the channel, fills it only to 512 KiB: both resume on the same event, and whoever hears of it first would otherwise leave the other no room. (Amended 2026-12-31.)
4. **Order of processing.** Frames from one peer are processed sequentially through a single async queue per peer; the queue never awaits network, only local storage.
5. **Idempotence.** Receiving an entry whose vv is dominated by or equal to the local one is a no-op. Receiving a chunk already present is a no-op. Replaying any frame is safe.
6. **Completion is observed, not assumed.** A folder is *up to date with peer P* when: our cursor for P equals P's advertised `headSeq`, nothing from P is in `pending`, and P has sent `SYNCED` with `withSeq ≥` our `headSeq`. The UI shows "Up to date" only in that state. There is no end-of-session frame; the connection stays open and idle.
7. **Resume.** Chunks land in the CAS as they verify; `pending` survives reloads; a reconnect re-requests only missing chunks. Partial files are never visible in a store.
8. **Version check.** A `HELLO` with a different `protocol` ends the connection with a visible "update the app on <device>" message. Any frame that is refused ends the engine's session on that link; the peer's `problem` in the folder status says so until a link works again. (Amended 2027-01-01.)
9. **Contiguous cursors.** A receiver accepts an `INDEX` batch only if `fromSeq === cursor + 1`; it then writes the entries (to `pending` or applies them) in one IndexedDB transaction together with `cursor = toSeq`. Any other `fromSeq` (a live frame arriving mid catch-up, a batch lost to a reconnect) is discarded and answered with a fresh `INDEX_REQ {sinceSeq: cursor}`. Gaps are therefore impossible.
10. **Authorisation.** Every folder-scoped frame is honoured only if the sending device is a member of that folder with `acceptedAt` set (for `FOLDER_OFFER`, only if the sender is a member and we are listed as invited). Who may change what in the metadata: §4.

Chunk verification happens in the storage worker as the last piece arrives; a mismatch discards the chunk, retries once, then marks the file as errored (visible in the UI). A chunk that failed or was refused is asked for again after 60 s, or on the next connect. A peer that answers nothing for 60 s while requests are outstanding is disconnected. (Amended 2026-12-31.)

### 6.8 Deletes and trash

Applying a remote tombstone moves the file to the folder's trash (OPFS; for FSAPI-placed folders the file is first copied into OPFS trash, then removed from the real folder). Trash entries expire after 30 days. Restore creates a fresh local modification. A local delete is recorded as a tombstone at the next scan. A dir is removed only when empty; one that still holds files is journaled as alive again. (Amended 2026-12-31.)

Tombstones are kept in the index until **every current member** has acknowledged them (its latest `SYNCED.withSeq ≥` the tombstone's `localSeq`, in the current epoch; our own record needs none) **and** 90 days have passed; a member that never returns blocks pruning until it is removed from the folder. Pruning earlier would let a long-offline device resurrect the file everywhere.

### 6.9 Concurrency and workers

- **Main thread:** UI, PeerConnections and DataChannels (not available in workers), the per-peer frame queues, and the engine state machine.
- **Storage worker (one per origin):** owns all OPFS sync access handles; receives transferable `ArrayBuffer`s; serialises writes per folder.
- **Hash worker pool (`min(4, hardwareConcurrency - 1)`):** FastCDC + SHA-256 over streams.
- **Web Locks:** `sync-engine` elects one tab as the engine; other tabs render state received over a `BroadcastChannel` and show "Syncing in another tab". Per-folder scan locks as in §6.6.

### 6.10 Engine state (per folder, per peer)

`disconnected → connecting → exchanging-index → transferring → up-to-date`, plus `attention` when any file is errored or conflicted. The UI derives folder status from the worst peer state and transfer counters (files remaining, bytes/s over a 2 s window, ETA).

### 6.11 Known limits, for M3 (added 2026-12-31)

- **Member records are unsigned.** A removed but still trusted device can forge its way back through a member that has not heard of the removal. A member added while you were away is unknown to you until you meet the one who added it, or invite it yourself. After a mutual removal both sides must invite. Two that left and then invited each other back can't tell a third one, which knows both as gone; nor can the inviter if it has itself left and been invited again, and has not answered. A device that left and was invited again counts as a member for those who have not heard of its leaving, until it answers. Records signed with `updatedBy`'s identity key would settle most of this; recommended before anyone uses folders.
- **Trust and membership are separate.** Removing a trusted device ends its link and all traffic with it, but it stays a member and can still get the folder through a third device. M3 must offer to remove it from the folders too.
- **A new path is not safe until another device has it.** If a device moves a file or saves a conflict copy and loses its storage before the new path has reached the others, the content is left only in their trash, for 30 days.
- `LocalStore.stat` must match names exactly (§6.5); every real store needs a test for it.
- A dir that holds only ignored files (§6.6) can't be deleted by a peer: it stays, and is announced as alive again.
- Chunks in the cache that no pending file wants any more are only collected by the GC of §6.4, which does not exist yet.
- The list of conflict copies in a folder's status is kept in memory, on the device that made them, until a restart.
- Name exactness on case-insensitive disks applies to `write` and `mkdir` as well as `stat`. The random convergence test does not cover case-insensitive stores yet.
- The folder database must be opened again if the browser closes it unexpectedly, and the app must retry (`reloadFolders()` or a restart) if the engine's `start()` rejects.
- The periodic 30 s scan needs its own call: `engine.scan` also clears the 60 s wait after a failed write.
- Speed on phones is unmeasured: strict commits per file (try 10 000 files), and the set of cached hashes, which should be kept in memory. Hashing workers need a place to be injected.
- After a rapid rename a file can show "can't provide" for up to 60 s before it is asked for again.

## 7. Placements (where a folder lives on a device)

Each member device chooses one placement per folder. The UI copy is identical across platforms; only the available options differ.

| Placement | Store | Available on | Change detection | Lifetime |
|---|---|---|---|---|
| **In app** | `OpfsStore` | all | in-app actions (add files, delete, rename, import) | persistent (subject to §3 eviction rules) |
| **Folder on this device** | `FsapiStore` | Chromium desktop & Android 132+ | `FileSystemObserver` (desktop 133+) + scans | persistent; permission re-requested on launch (Chrome 122+ "allow on every visit") |
| **Dropped folder (live while open)** | `OpfsStore` as the synced copy + a **source adapter** that re-enumerates the dropped `FileSystemDirectoryEntry` on each scan and imports *changed* source files as local modifications | desktop Firefox/Safari (and Chromium, but Chromium offers the better option) | scans of the dropped entry (15 s + focus) | tab session; the app remembers the folder name and asks to drop it again next launch |

Dropped-folder semantics (my call, chosen to never lose a peer's edit): the in-app copy is the synced truth. A source file is imported only when its `(size, mtime)` differs from `sourceObserved` (§6.1), so an unchanged source file never overwrites a newer version received from a peer. Files that are newer in the app than in the dropped folder are counted and shown as "*N* files changed by other devices — Save them to your folder" with a one-click save (per-file download or ZIP of just those files). If both the source and a peer changed the same file, the normal conflict rule applies.
| **Import** | `OpfsStore` + one-shot copy from `<input webkitdirectory>` or multi-file input | all, primary on mobile | none (re-import to update) | persistent |

Getting bytes **out** of an in-app folder: open/preview in app; **Save** (per file: download; many files: streamed ZIP via a `ReadableStream` response, no memory spike); **Share** (Web Share where files are supported, hidden otherwise); on Chromium, **Move to a folder on this device** converts placement to FSAPI.

Getting bytes **in** on mobile: "Add files" (photo/file picker), "Import folder" (iOS 18.4+/Android 132+), and on Android/desktop Chromium the app is a **Web Share Target** that offers "Add to folder…".

## 8. UX

Visual language continues the current app (butterfly, ambient background, shadcn components, light/dark). Motion follows existing `ButterflyProgress`. Everything works at phone width. Reuse what the app gained since October: the file preview modal (`src/lib/filePreview.ts` and its portal modal) for the Folder screen's previews, the existing Share Target (`src/lib/shareTarget.ts`) for "Add to folder…", and the QR scanner. The bar is a polished, modern experience: optimistic UI, skeletons instead of spinners, smooth list transitions, no layout jumps while syncing.

### 8.1 Navigation

The top bar gains a segmented control **Drop | Sync**. Drop is untouched. Sync has three screens: Home, Folder, Device/Pairing. Deep links: `/sync`, `/sync/f/<folderId>`, `/pair#…`.

### 8.2 Sync Home

- **Devices row:** cards for trusted devices (platform glyph, name, status dot: *nearby* green, *online* blue, *offline* grey, last seen) and an **Add device** card. Nearby untrusted devices appear as a dismissible suggestion ("Pixel 8 is nearby — pair?").
- **Folders list:** each row shows name, placement badge ("Also in ~/Documents/Notes", "In app", "Live from dropped folder"), member avatars, and one status line driven by §6.10: "Up to date · 2 min ago", "Syncing 12 files · 48 MB/s · 0:40 left" with a progress bar, "Waiting for Pixel 8" (member offline), "3 conflicts" / "1 file needs attention" (tap goes to the list).
- **Add folder** opens a sheet offering the placements available on this device, in this order: Folder on this device (Chromium), Drop a folder (desktop), Import a folder, Create empty in app. Then: name, and which trusted devices to share with (all pre-selected).
- First folder on a device triggers `navigator.storage.persist()` and, where needed, the install nudge (§8.5).

### 8.3 Folder screen

File browser: breadcrumbs, list/grid toggle, sort, search-as-you-type, multi-select. Per item: preview (images, video, audio, PDF, text/code, with graceful "no preview"), Open/Share, Save, Rename, Delete, info (size, modified, by which device, chunks deduped). Toolbar: Add files, Import folder (mobile), New folder, Save all as ZIP, Trash, Activity. **Activity** lists recent changes with device and time; **Trash** lists deleted items with Restore. Conflicts show as a banner at the top of the folder with the conflict copies.

Receiving a folder shared by another device shows a notice on Home with **Accept** (choose placement) or **Decline**; until accepted nothing is downloaded.

### 8.4 Pairing

**Show code:** large QR, the link beneath with Copy, countdown (10 min); while this screen is open the device is discoverable and nearby devices that also have Add device open appear beneath the QR as a one-tap shortcut. **Scan:** existing `QRScanner`; also "Paste link". Both devices then show the other device's name and platform with **Trust this device**; trust is stored once both have confirmed. Errors are specific: expired or already-used code, mismatch ("The codes don't match — someone may be interfering. Start over."), network.

### 8.5 Install and storage nudges

- iOS Safari, not installed: because the installed app has a **separate storage** from the Safari tab, identity, trust and folders created in Safari would be invisible after installing. So on iOS the Sync mode's first screen is **Install first**: the two-step illustration (Share → Add to Home Screen), with a secondary "Continue in Safari anyway" that warns that files may be deleted after 7 days and that pairing will need to be redone after installing. After install, no banner is needed.
- Chromium: an **Install** button in the top bar when `beforeinstallprompt` fired.
- Firefox desktop: no banner; when `persist()` is requested the browser shows its own prompt, preceded by our one-line explanation.
- Settings page shows storage used vs. quota, persistence state, this device's name and key fingerprint, trusted devices (remove), and a diagnostics panel (connection type, current speeds, engine tab).

### 8.6 Copy principles

Status lines are sentences a person would say. Never show protocol words (seq, vv, CAS, DTLS). Platform differences are stated as what the device can do, not what it can't ("On this device the folder lives in the app; you can save files out any time").

## 9. Server changes

Add to the existing `ws` server (keep sessions for Drop):
- Messages: `device-register`, `device-challenge`/`device-prove`, `discoverable {on}`, `presence`, `nearby-untrusted`, `device-signal`, `invite-create`, `invite-join`, `invite-signal`.
- In-memory maps: devices by id (with declared-trusted set and discoverable flag), invites by id (TTL 10 min, single use), netKey buckets.
- Fan-out and relay are gated on **mutual** trust (§5.2, §5.3); `nearby-untrusted` only between discoverable devices on one `netKey`.
- `netKey = HMAC(serverSecret, ipv4 | ipv6/64)` from the forwarded-for header (Render), falling back to the socket address in development.
- Rate limits per device and per IP; max message size 64 KiB; presence fan-out only to trusted-or-nearby.
- Remove `bdpRelay.ts` and `/relay/*`.

## 10. Code organisation

Remove `src/bdp/`, `src/services/syncProtocol.ts`, `src/hooks/useFolderSync.ts`, `src/components/sync/*` (old), `src/types/bdp.ts`, `src/types/sync.ts`, `server/src/bdpRelay.ts`, `BDP_*.md`, `SYNC_IMPLEMENTATION.md`, `FOLDER_SYNC_PLAN.md`. Delete the `bdp-v1` IndexedDB database on first run.

New tree (indicative; the builder may adjust):

```
src/sync/
  core/        identity.ts  trust.ts  pairing.ts  presence.ts  peer.ts (PeerConnection + channel)
  engine/      index.ts  journal.ts  versions.ts  planner.ts  transfer.ts  engine.ts  protocol.ts (frames)
  storage/     idb.ts  cas.ts  opfsStore.ts  fsapiStore.ts  droppedSource.ts  importSource.ts  trash.ts  gc.ts
  workers/     storage.worker.ts  hash.worker.ts  fastcdc.ts
  platform/    capabilities.ts  install.ts  share.ts  zip.ts
  ui/          SyncHome/  Folder/  Pairing/  Settings/  hooks/
  testing/     fakeChannelPair.ts  memoryStore.ts  memoryIdb (fake-indexeddb)
server/src/    index.ts (sessions, unchanged)  devices.ts  invites.ts  presence.ts
```

The engine depends on `LocalStore`, a `Channel` interface (`send`, `onmessage`, `bufferedAmount`, events) and an IndexedDB wrapper only, never on React or on `RTCDataChannel` directly.

## 11. Testing

- **Unit (Vitest):** FastCDC determinism and boundary stats; version-vector algebra; conflict rule symmetry (both orders give identical results); index/journal cursors; frame encode/decode round-trips; planner.
- **Engine integration (Vitest, Node):** two engines joined by `fakeChannelPair` (configurable latency, reordering is not allowed since channels are ordered, but delayed delivery and drops-then-reconnect are) and `memoryStore`, with `fake-indexeddb`. Scenarios: first sync, incremental, concurrent edit, delete vs edit, move, interrupted transfer resumed, three devices converging, slow consumer back-pressure, hash mismatch retry, protocol version mismatch.
- **End-to-end (Playwright):** real Chromium and Firefox contexts against the local signaling server: pair two contexts via the link, create a folder, verify convergence, including an OPFS-placed Firefox context syncing with an FSAPI-placed Chromium context using a temp directory. WebKit is included **if** Playwright's Linux WebKit build supports DataChannels and OPFS sync access handles (to be verified in milestone 6); otherwise WebKit coverage is a documented manual checklist run on real Safari, and the CI matrix is Chromium + Firefox.
- **Performance check (manual, documented):** 1 GB single file and 10 000 small files over LAN between two real machines; targets: ≥ 60 MB/s on gigabit Wi‑Fi 6 for the large file, scan of 10 000 unchanged files < 2 s.

CI runs unit, integration and the Chromium e2e on every PR; Firefox and WebKit e2e nightly or on demand.

## 12. Milestones (for the plan to break down)

1. Identity, trust, pairing, presence, connection — two devices connect and show each other online.
2. Engine over `memoryStore` with the full integration suite green.
3. `OpfsStore` + storage worker + CAS + trash + GC; in-app folders sync across all browsers.
4. `FsapiStore`, dropped-folder source, import source; placements UI.
5. Sync UI complete; install/storage nudges; share/save/zip.
6. Playwright cross-engine e2e; performance pass; remove old code; docs.

## 13. Decisions already made (do not reopen without the owner)

- Trust devices, then share folders. No pairs.
- No store-and-forward relay. Sync works anywhere both devices are online: direct P2P first, Cloudflare TURN fallback through the existing ICE config (amended 2026-12-26).
- Pull-only transfer; ≤ 64 KiB messages; one channel per peer; control frames pieced, never size-limited.
- FastCDC chunks, SHA-256, file hash over chunk hashes.
- Journal via `localSeq` with contiguous cursors; pending table for received-not-applied entries; no Merkle tree.
- Conflicts: keep both, deterministic loser copy named from the loser's own metadata, equal-hash merge, never a blocking dialog.
- Deletes go to trash; 30-day trash; tombstones pruned only after all members acknowledge and 90 days.
- ECDSA P-256 identity; pairing bound to the QR secret by HMAC; signed SDP (no separate certificate pinning); mutual-trust gating on the server.
- Files stored once on every placement; CAS is a transit cache.
- Dropped-folder placement: in-app copy is the truth; unchanged source files never overwrite peer edits.
- Untrusted nearby devices visible only while both are on the Add device screen.
- All platforms equal priority; iOS Sync mode starts with Install first.

## 14. Left to the builder

Exact IndexedDB schema and indexes; worker message protocol; FastCDC parameter tuning within §6.3 bounds; ZIP streaming implementation; preview component choices; animation details; GC thresholds within §6.4; how `move()` availability is detected; the signed-message canonical form (must be deterministic JSON); rate-limit numbers on the server; the default device-name heuristic; the "short name" used in conflict-copy paths (must be derived from the device record, stable, and filesystem-safe); how the Drop feature's DataChannel handler and the Sync engine share or separate PeerConnections (the Drop path currently multiplexes old BDP frames via `registerBDPHandler`, which goes away).

## 15. Open items to confirm with the probe (do not block planning)

Results so far are in `docs/superpowers/specs/2026-10-17-browser-capabilities.md` §9.

Confirmed on desktop Chromium (Brave 153, Linux): `SyncAccessHandle` writes at ~755 MB/s (storage-worker path is right); `sctp.maxMessageSize` 262,144 and >256 KiB sends throw (64 KiB pieces are right); FSAPI incl. `FileSystemObserver` works once Brave's flag is on; desktop Linux has no Web Share.

Still open: (1) **LAN throughput between two real machines.** Single-tab loopback measured only 18 MB/s, which is not representative but means the 60 MB/s target in §11 is unverified. Milestone 1 must include a two-device throughput spike using the real frame codec and back-pressure; if one PeerConnection cannot reach the target, the engine opens N PeerConnections per peer (already allowed by §3). Hotspot sub-case diagnosed 2026-10-19; handled by the hotspot-connectivity design. (2) Measured OPFS write speed and quota on iPhone, Android and Firefox. (3) Whether Safari re-reads a modified `File` from a dropped entry without error (design does not depend on it). (4) Whether the iPhone Files picker returns `webkitRelativePath` for nested folders. (5) Why Chromium reported a flat 2 GiB quota on the test machine; the quota/usage display in Settings must cope with small quotas either way.
