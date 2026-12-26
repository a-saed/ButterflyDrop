# Sync v2 · Milestone 1 — Devices: identity, pairing, presence, connection

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Two of a person's devices pair once by QR/link, then — every time the app is open on both, on any network — find each other, open a signed, encrypted WebRTC connection, and show each other as connected, with a built-in speed test that measures the real link.

**Architecture:** A framework-free `src/sync/core` (identity keys, trust store, signaling client, pairing state machine, peer connection, `SyncClient` orchestrator exposing a snapshot) driven by a new `sync-*` message family on the existing `ws` server, implemented as a pure `SyncHub` class in `server/src/sync/`. React UI in `src/sync/ui` replaces the old BDP Sync tab, reading `SyncClient` through `useSyncExternalStore`. The old BDP v1 code and relay are deleted.

**Tech Stack:** React 19, TypeScript 5.9, Vite 7, Tailwind 4 + shadcn/ui (Radix dialog), lucide-react, react-qr-code, html5-qrcode (existing `QRScanner`), WebCrypto (ECDSA P-256, HMAC-SHA-256, SHA-256), Node 22 `ws` server, Vitest 3.

**Spec:** `docs/superpowers/specs/2026-10-17-sync-v2-design.md` (§4 Device/Trusted device, §5 all, §6.7 header layout + PING/PONG, §8.1, §8.4, §8.6, §9, §10, §15 open item 1). Later milestones get their own plans: M2 engine over memory store, M3 OPFS store, M4 placements, M5 sync UI/nudges, M6 e2e/perf/docs.

## Global Constraints

- Identity keys are **ECDSA P-256**, generated non-extractable for the private key, stored in IndexedDB. Signatures are WebCrypto's raw `r‖s` (64 bytes), base64url, over UTF-8 of canonical JSON.
- Canonical JSON: object keys sorted by UTF-16 code unit order recursively, no whitespace, arrays in order; `undefined`, functions, `NaN`/`±Infinity` throw. Client and server copies must produce byte-identical output.
- Pairing invite: `inviteId` = 16 random bytes, secret = 32 random bytes, both base64url; TTL **10 min**; single use — the server deletes/marks the invite on the second join attempt. Secret never reaches the server.
- Pairing tags are **role-bound**: `tag(role) = HMAC-SHA-256(secret, canonical({by: role, inviter: introI, joiner: introJ}))`; each side sends `tag(ownRole)` and verifies the peer's against `tag(otherRole)` (a reflected own tag must fail); mismatch aborts. Confirms are authenticated: `confirm(role) = HMAC-SHA-256(secret, canonical({confirm: role, inviter: introI, joiner: introJ}))`, verified the same way. Trust is stored only after **both** users confirm. (Amended 2026-12-26 after review found tag reflection.)
- Server relays `sync-signal` only between devices that **mutually** declare trust; presence lists only mutually trusted devices. Server never receives folder IDs, file names, or content.
- Offerer is the device with the lexicographically smaller `deviceId`. One PeerConnection per peer, one DataChannel `ordered: true`, label `sync`. Every SDP/ICE payload signed by sender, verified against the stored trusted key before use.
- ICE servers come from the existing `createPeerConnection()` in `src/lib/webrtc/config.ts` (STUN → Cloudflare TURN → fallbacks). Never a separate list.
- Reconnect backoff: 1 s, 2 s, 4 s, … capped at **30 s**, while the peer stays online; presence loss cancels retries but never tears down an open DataChannel.
- DataChannel messages ≤ **64 KiB**: 16-byte header `[u8 version=2][u8 kind][u16 reserved][u32 streamId][u32 pieceIndex][u32 pieceCount]`, little-endian, payload ≤ **65 520** bytes; kind `0x01` JSON control (pieced), `0x02` chunk data.
- Link keepalive: `PING` every **20 s**; no `PONG` within **15 s** → tear down and reconnect.
- Speed test sender keeps `bufferedAmount < 1 MiB`, `bufferedAmountLowThreshold = 256 KiB`, resumes on `bufferedamountlow`; `send()` exceptions are errors, never swallowed.
- Server: `maxPayload` 64 KiB on the WebSocket server; per-socket rate limit; invite-create ≤ 10/min per socket.
- Copy (§8.6): sentences a person would say; never "seq", "vv", "SDP", "ICE", "DTLS", "TURN", "key" in user-facing text except the Settings fingerprint line. Platform differences stated as what the device can do.
- UI works at 360 px width, light and dark, uses existing shadcn components, `AmbientBackground`/butterfly visual language; no layout shift when statuses change (fixed-height status lines); skeletons instead of spinners for loading lists; respects `prefers-reduced-motion`.
- The branch `sync-v2` is not merged to `main` until M3 (folders) lands; M1 may show a Folders placeholder.

### Decisions made in this plan (builder calls, flag in review)

- **`deviceId` = first 22 chars of base64url(SHA-256(SPKI))** instead of nanoid. Binds the id to the key so nobody can register someone else's id; makes the server's challenge meaningful.
- **Pair link is `https://<origin>/#pair=<inviteId>.<secret>`** (hash route) instead of `/pair#…`, because the Vercel deploy has no SPA rewrite and the app already routes by hash.
- **Nearby-untrusted discovery and `netKey` are deferred.** Without the QR secret there is no way to bind a nearby shortcut to a key the server can't swap; and the "same Wi‑Fi" label now comes from the selected ICE pair (host↔host), which is more accurate than IP bucketing. Revisit after M5.
- **Sync uses its own WebSocket** to `SIGNALING_URL`, separate from Drop's session socket, so Drop is untouched.
- **One engine tab:** Web Lock `butterfly-sync-engine`; other tabs show "Sync is running in another tab." (BroadcastChannel mirroring comes in M5.)
- Server keeps a device "online" for a **12 s grace** after its socket closes (same as Drop's `PEER_REMOVAL_GRACE_MS`) before announcing it offline.

## Review Focus

1. **Signaling server restarts / Render cold start while two devices are connected** — the open DataChannel must stay up and the device keeps showing "Connected"; after the socket comes back, presence re-registers without tearing down the link. (Test: Task 7 `keeps an open link when presence drops`.)
2. **Both devices open the same invite twice / a third device opens a leaked link** — second join gets "This code was already used", the original pairing continues unaffected. (Test: Task 3 `second join is rejected as used and does not disturb the pair`.)
3. **User scans their own code (same device, or a second tab of it)** — clear "That's this device's own code" error, no trust stored. (Test: Task 5 `rejects joining own invite`.)
4. **Removing a device while it's connected** — link closes on both sides within one presence round; the other side shows it as no longer trusted after its own trust-update and never reconnects. (Test: Task 3 `trust removal stops presence and signal relay`, Task 7 `removeDevice closes link`.)
5. **Offer/answer glare and stale signals after reconnect** — an answer or candidates from an old `connId` are ignored; a new offer with a new `connId` replaces the answerer's PeerConnection. (Test: Task 6 `ignores signals for a stale connId`.)

---

## File structure

```
src/sync/
  core/encoding.ts          b64url <-> bytes, randomB64url(n)
  core/canonical.ts         canonicalJson(value): string
  core/identity.ts          Identity type, createIdentity, deviceIdFromSpki, signJson, verifyJson, defaultDeviceName, detectPlatform
  core/db.ts                SyncDb interface, openIdbSyncDb(), createMemorySyncDb()
  core/signal.ts            SyncSignal — WebSocket client for sync-* messages (reconnect, register, events)
  core/pairing.ts           PairingSession — invite/join state machine over SyncSignal
  core/pairLink.ts          buildPairLink, parsePairLink
  core/peerLogic.ts         isOfferer, nextBackoffMs, classifyPath, signal envelopes
  core/peer.ts              SyncPeer — RTCPeerConnection + DataChannel lifecycle, keepalive
  core/speedTest.ts         runSpeedTest / answerSpeedTest over a Channel
  core/client.ts            SyncClient — orchestrator + snapshot store
  engine/frames.ts          header codec, encodePieces, encodeControl, Reassembler
  testing/fakeChannelPair.ts in-memory ordered channel pair with bufferedAmount
  testing/fakeSocket.ts     fake WebSocket wired to a SyncHub
  ui/useSync.ts             useSyncExternalStore hook + SyncClient singleton
  ui/SyncHome.tsx           devices row, empty state, folders placeholder
  ui/DeviceCard.tsx         one trusted device
  ui/DeviceSheet.tsx        device detail, speed test, remove
  ui/ThisDeviceChip.tsx     own name + rename
  ui/AddDeviceDialog.tsx    Show code / Scan code tabs, confirm, success, errors
  ui/PlatformIcon.tsx       platform glyph
  ui/copy.ts                all user-facing status strings (single source)
server/src/sync/
  canonical.ts              copy of client canonicalJson (server package can't import src/)
  verify.ts                 verifyJson(spkiB64, value, sigB64), deviceIdFromSpki
  rateLimit.ts              token bucket
  hub.ts                    SyncHub — devices, presence, invites, signal relay
```

Modify: `server/src/index.ts` (route `sync-*` messages, `maxPayload`, remove relay), `src/components/connection/QRScanner.tsx` (generic `parse` prop), `src/App.tsx` (Sync tab → `<SyncHome/>`, drop BDP), `src/hooks/useFileTransfer.ts`, `src/hooks/useSession.ts`, `src/lib/sessionUtils.ts`, `src/contexts/WebRTCContext.tsx` (remove BDP/legacy-sync hooks), `vitest.config.ts` (include `server/src/**/*.test.ts`).

Delete (Task 1): `src/bdp/`, `src/types/bdp.ts`, `src/types/sync.ts`, `src/services/syncProtocol.ts`, `src/hooks/useFolderSync.ts`, `src/components/sync/`, `src/lib/syncEngine.ts`, `src/lib/folderScanner.ts` (if only the old sync uses it), `server/src/bdpRelay.ts`, `BDP_PROTOCOL.md`, `BDP_IMPLEMENTATION.md`, `SYNC_IMPLEMENTATION.md`, `FOLDER_SYNC_PLAN.md`, `docs/superpowers/SYNC_IMPLEMENTATION.md`.

---

### Task 1: Remove BDP v1 and the old folder sync

**Files:** delete the list above; modify `src/App.tsx`, `src/hooks/useFileTransfer.ts`, `src/hooks/useSession.ts`, `src/lib/sessionUtils.ts`, `src/contexts/WebRTCContext.tsx`, `server/src/index.ts`, `src/lib/chatMessage.ts`/`clipboardMessage.ts` (comments only).

**Interfaces:** Produces: Sync tab renders a temporary `<div data-testid="sync-placeholder" />` (replaced in Task 9). `useFileTransfer` no longer exports `registerBDPHandler` or the legacy sync handler registration.

- [ ] **Step 1:** Record the old DB name: `grep -n "IDB_DB_NAME" src/types/bdp.ts`. Add to `src/main.tsx` a one-shot `indexedDB.deleteDatabase("<that name>")` guarded by `localStorage["bdp-v1-cleared"]`.
- [ ] **Step 2:** Delete the files. Remove every import/usage until `pnpm exec tsc -b` is clean: in `useFileTransfer.ts` delete the BDP fast path (≈ line 363) and the legacy sync-manifest branch (≈ line 439) so every DataChannel message goes down the normal Drop path; delete `?bdp=` handling in `useSession.ts`/`sessionUtils.ts`; in `App.tsx` delete `useBDP`, BDP dialogs, `BDPProtocolInfo`, conflict/vault/progress components and BDP counts; keep the Drop | Sync tab control.
- [ ] **Step 3:** In `server/src/index.ts` remove `bdpRelay` imports, `configureRelay`, `handleBDPRelayRequest`, and the `bdpRelay` block of `/health`.
- [ ] **Step 4:** Verify: `pnpm exec tsc -b && pnpm lint && pnpm test && (cd server && pnpm exec tsc --noEmit)` all pass; `grep -rni "bdp" src server/src` returns only nothing or harmless comments you then reword.
- [ ] **Step 5:** Manual: `pnpm dev` + `cd server && pnpm dev`, two tabs, send a file and a chat message via Drop — works as before.
- [ ] **Step 6:** Commit `chore(sync): remove BDP v1, relay and legacy folder sync`.

### Task 2: Encoding, canonical JSON, identity crypto, frames

**Files:** Create `src/sync/core/{encoding,canonical,identity}.ts`, `src/sync/engine/frames.ts`, `server/src/sync/{canonical,verify}.ts`; tests `src/sync/core/canonical.test.ts`, `src/sync/core/identity.test.ts`, `src/sync/engine/frames.test.ts`. Modify `vitest.config.ts` include to `["src/**/*.test.ts", "server/src/**/*.test.ts"]`.

**Interfaces — Produces:**
```ts
// encoding.ts
export function toB64url(b: Uint8Array): string; export function fromB64url(s: string): Uint8Array;
export function randomB64url(nBytes: number): string;
// canonical.ts (identical in server/src/sync/canonical.ts)
export function canonicalJson(v: unknown): string;
// identity.ts
export type Os = "ios"|"android"|"macos"|"windows"|"linux"|"chromeos"|"other";
export type Browser = "chrome"|"edge"|"firefox"|"safari"|"brave"|"samsung"|"other";
export interface Platform { os: Os; browser: Browser; form: "phone"|"tablet"|"desktop" }
export interface Identity { deviceId: string; publicKeySpki: string; privateKey: CryptoKey; name: string; platform: Platform; createdAt: number }
export async function createIdentity(name: string, platform: Platform): Promise<Identity>;
export async function deviceIdFromSpki(spkiB64: string): Promise<string>;        // 22 chars
export async function signJson(id: Identity, v: unknown): Promise<string>;
export async function verifyJson(spkiB64: string, v: unknown, sig: string): Promise<boolean>; // false on any error
export function detectPlatform(ua: string, opts?: { brave?: boolean; maxTouchPoints?: number }): Platform;
export function defaultDeviceName(p: Platform): string;   // "Pixel 8 · Chrome", "Mac · Safari", "iPhone · Safari"
export function keyFingerprint(spkiB64: string): Promise<string>; // "AB12 CD34 EF56 7890" (first 8 bytes SHA-256, hex groups)
// frames.ts
export const PROTOCOL_VERSION = 2, HEADER_SIZE = 16, MAX_MESSAGE = 65536, MAX_PAYLOAD = 65520;
export const KIND_CONTROL = 0x01, KIND_CHUNK = 0x02;
export interface Header { version: number; kind: number; streamId: number; pieceIndex: number; pieceCount: number }
export function encodePieces(kind: number, streamId: number, payload: Uint8Array): ArrayBuffer[];
export function encodeControl(frame: { t: string } & Record<string, unknown>, streamId: number): ArrayBuffer[];
export function decodeHeader(buf: ArrayBuffer): Header & { payload: Uint8Array };
export class ProtocolVersionError extends Error { constructor(public got: number) }
export class FrameError extends Error {}
export class Reassembler { push(buf: ArrayBuffer): { kind: number; streamId: number; payload: Uint8Array } | null }
export function decodeControl(payload: Uint8Array): { t: string } & Record<string, unknown>;
```
`server/src/sync/verify.ts` exports `verifyJson` and `deviceIdFromSpki` with the same contracts, using `globalThis.crypto.subtle`.

- [ ] **Step 1: Write failing tests.**
  - `canonical`: `canonicalJson({b:1,a:[{d:2,c:3}],e:"x"}) === '{"a":[{"c":3,"d":2}],"b":1,"e":"x"}'`; throws on `{a: undefined}`, `NaN`, `Infinity`; unicode strings escaped exactly as `JSON.stringify`; **client and server copies return identical strings** for 20 fixtures including nested empty objects/arrays and `"\u2028"`.
  - `identity`: sign→verify true; verify with tampered value false; verify with another identity's key false; garbage sig returns false (no throw); `deviceIdFromSpki` deterministic, length 22, matches `identity.deviceId`; server `verifyJson` accepts a client signature.
  - `detectPlatform` table: iPhone Safari UA → `{ios, safari, phone}`; iPad desktop-mode UA (Macintosh + maxTouchPoints 5) → `{ios, safari, tablet}`; Pixel Chrome → `{android, chrome, phone}`; Edge Windows → `{windows, edge, desktop}`; Firefox Linux; `brave: true` → `brave`. `defaultDeviceName({ios,safari,phone}) === "iPhone · Safari"`.
  - `frames`: header round-trip with max u32 values; `encodePieces` of 0 bytes → 1 piece; of 65 520 → 1; of 65 521 → 2; every piece ≤ 65 536; `Reassembler` reassembles a 300 000-byte control frame; out-of-order pieceIndex throws `FrameError`; version 3 throws `ProtocolVersionError` with `got === 3`; interleaved streams (control between chunk pieces of different streamIds) reassemble independently.
- [ ] **Step 2:** Run `pnpm test src/sync server/src` — FAIL (modules missing).
- [ ] **Step 3:** Implement. `createIdentity`: `generateKey({name:"ECDSA",namedCurve:"P-256"}, false, ["sign","verify"])`, export public SPKI. ECDSA sign/verify with `{name:"ECDSA",hash:"SHA-256"}`.
- [ ] **Step 4:** Run tests — PASS.
- [ ] **Step 5:** Commit `feat(sync): identity keys, canonical JSON, frame codec`.

### Task 3: Server `SyncHub` — register, presence, trust, signal relay, invites

**Files:** Create `server/src/sync/{rateLimit,hub}.ts`, test `server/src/sync/hub.test.ts`. Modify `server/src/index.ts`.

**Wire messages (JSON over the existing WS).** Client → server:
```
sync-hello {}
sync-register {deviceId, publicKey, name, platform, trusted: string[], nonce, sig}   sig = sign({t:"sync-register",deviceId,publicKey,nonce})
sync-trust {trusted: string[]}
sync-signal {to, payload}                          payload is opaque to the server
sync-invite-create {inviteId}
sync-invite-join {inviteId}
sync-invite-signal {inviteId, payload}
sync-invite-close {inviteId}
```
Server → client:
```
sync-challenge {nonce}                              32 random bytes b64url, one per socket
sync-registered {deviceId}
sync-presence {online: string[]}                    full list each time, mutual-trust only
sync-signal {from, payload}
sync-invite-created {inviteId, expiresAt}
sync-invite-joined {inviteId, role: "inviter"|"joiner"}
sync-invite-signal {inviteId, payload}
sync-invite-error {inviteId, code: "expired"|"used"|"unknown"|"duplicate"}
sync-invite-closed {inviteId}
sync-error {code: "bad-signature"|"not-registered"|"rate-limited"|"bad-message"}
```

**Interfaces — Produces:**
```ts
export interface HubConn { send(msg: object): void; close(code: number, reason: string): void }
export interface HubOptions { now?: () => number; graceMs?: number; inviteTtlMs?: number; setTimer?: (fn: () => void, ms: number) => unknown; clearTimer?: (h: unknown) => void }
export class SyncHub {
  constructor(opts?: HubOptions);
  attach(conn: HubConn): void;
  handle(conn: HubConn, msg: { type: string } & Record<string, unknown>): Promise<void>;
  detach(conn: HubConn): void;     // socket closed
  stats(): { devices: number; invites: number };
}
export class TokenBucket { constructor(capacity: number, refillPerSec: number, now?: () => number); take(n?: number): boolean }
```
Rules: register requires the socket's own nonce, a valid `sig`, and `deviceIdFromSpki(publicKey) === deviceId`; a second register for the same `deviceId` replaces the old conn (old one closed with 4001 "replaced"). Every other `sync-*` message from an unregistered conn → `sync-error not-registered`. Presence for X = online devices D where X∈D.trusted and D∈X.trusted; recompute and push to every affected device on register, trust change, and offline (after `graceMs`, default 12 000, cancelled by re-register). `sync-signal` forwarded only on mutual trust, silently dropped otherwise. Invites: create rejects duplicate id; expire after `inviteTtlMs` (600 000); first join binds joiner and sends `sync-invite-joined` to both; any further join → `used`; join after expiry → `expired`; join own invite → allowed by server (client detects self); `invite-signal` relayed only between the two bound conns; either side's disconnect or `invite-close` → `sync-invite-closed` to the other and invite deleted. Rate limits: 100-burst/50 per s per conn for all messages; invite-create 10/min per conn.

- [ ] **Step 1: Write failing tests** (fake conns recording sent messages, fake clock/timers, real `Identity` from Task 2 for signatures):
  - `registers with a valid signature`; `rejects wrong nonce / bad sig / deviceId not matching key`.
  - `presence is mutual only`: A trusts B, B doesn't trust A → neither sees the other; B adds A via `sync-trust` → both get presence with each other.
  - `offline after grace, not before`: detach A → B still sees A at 11 s; at 12 s B gets presence without A; re-register within grace → no offline push.
  - `relays signal only on mutual trust`.
  - `trust removal stops presence and signal relay`.
  - `second join is rejected as used and does not disturb the pair`: A creates, B joins, C joins → C gets `used`; A↔B invite-signal still flows.
  - `invite expires after 10 minutes`; `disconnect closes invite for the other side`.
  - `replaces an older connection for the same deviceId`.
  - `rate limits a flood with sync-error rate-limited`.
- [ ] **Step 2:** Run `pnpm test server/src` — FAIL.
- [ ] **Step 3:** Implement `SyncHub` and `TokenBucket`.
- [ ] **Step 4:** Wire into `index.ts`: one `SyncHub`; on connection `hub.attach(conn)`; in the message handler, `type.startsWith("sync-")` → `hub.handle`; on close `hub.detach`; `new WebSocketServer({ ..., maxPayload: 64 * 1024 })`; `/health` adds `sync: hub.stats()`. Do not log signal payloads.
- [ ] **Step 5:** Tests PASS; `(cd server && pnpm exec tsc --noEmit)` clean.
- [ ] **Step 6:** Commit `feat(server): sync hub — device presence, mutual-trust signaling, invites`.

### Task 4: Client storage and `SyncSignal`

**Files:** Create `src/sync/core/db.ts`, `src/sync/core/signal.ts`, `src/sync/testing/fakeSocket.ts`; test `src/sync/core/signal.test.ts`.

**Interfaces — Produces:**
```ts
// db.ts — IndexedDB "butterfly-sync" v1, stores: "meta" (key "identity"), "trusted" (keyPath "deviceId")
export interface TrustedDevice { deviceId: string; publicKeySpki: string; name: string; platform: Platform; trustedAt: number; lastSeenAt: number | null }
export interface SyncDb {
  getIdentity(): Promise<Identity | null>; putIdentity(i: Identity): Promise<void>;
  listTrusted(): Promise<TrustedDevice[]>; putTrusted(d: TrustedDevice): Promise<void>; removeTrusted(id: string): Promise<void>;
}
export function openIdbSyncDb(): Promise<SyncDb>;
export function createMemorySyncDb(): SyncDb;
// signal.ts
export type ServerState = "connecting" | "online" | "offline";
export interface SignalEvents {
  state: ServerState; presence: string[]; signal: { from: string; payload: unknown };
  "invite-created": { inviteId: string; expiresAt: number }; "invite-joined": { inviteId: string; role: "inviter"|"joiner" };
  "invite-signal": { inviteId: string; payload: unknown }; "invite-error": { inviteId: string; code: string }; "invite-closed": { inviteId: string };
}
export interface SocketLike { readyState: number; send(s: string): void; close(): void; onopen: (() => void) | null; onclose: (() => void) | null; onmessage: ((e: { data: string }) => void) | null }
export class SyncSignal {
  constructor(opts: { url: string; identity: Identity; getTrusted: () => string[]; createSocket?: (url: string) => SocketLike; backoff?: (attempt: number) => number });
  start(): void; stop(): void;
  on<K extends keyof SignalEvents>(k: K, fn: (v: SignalEvents[K]) => void): () => void;
  updateTrust(): void;                                   // sends sync-trust with getTrusted()
  sendSignal(to: string, payload: unknown): void;
  createInvite(inviteId: string): void; joinInvite(inviteId: string): void;
  sendInviteSignal(inviteId: string, payload: unknown): void; closeInvite(inviteId: string): void;
}
```
`state` becomes `online` only after `sync-registered`. On close: `offline`, reconnect with `nextBackoffMs` (Task 6, inject default), re-hello/re-register. Messages sent while not online are dropped except `sync-trust` (re-sent on register anyway). `fakeSocket.ts` exports `connectFakeSocket(hub: SyncHub): SocketLike` (async-delivers via `queueMicrotask`, JSON round-trip) and `hubSocketFactory(hub)`.

- [ ] **Step 1: Write failing tests** (`SyncSignal` against a real `SyncHub` through `fakeSocket`): `goes online after hello/challenge/register`; `two clients with mutual trust receive presence`; `reconnects and re-registers after the socket closes` (state sequence `connecting→online→offline→connecting→online`); `memory db round-trips identity and trusted devices`.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5:** Commit `feat(sync): client signaling and device storage`.

### Task 5: Pairing — links and the invite state machine

**Files:** Create `src/sync/core/pairLink.ts`, `src/sync/core/pairing.ts`; tests `src/sync/core/pairLink.test.ts`, `src/sync/core/pairing.test.ts`.

**Interfaces — Produces:**
```ts
export function buildPairLink(origin: string, inviteId: string, secret: string): string;   // `${origin}/#pair=${inviteId}.${secret}`
export function parsePairLink(text: string): { inviteId: string; secret: string } | null;   // accepts full URL, "#pair=…", or bare "id.secret"; validates lengths 22/43 and b64url charset
export interface PeerIntro { deviceId: string; publicKey: string; name: string; platform: Platform; nonce: string }
export type PairingErrorCode = "expired" | "used" | "unknown" | "mismatch" | "network" | "cancelled" | "self";
export type PairingState =
  | { phase: "idle" } | { phase: "creating" }
  | { phase: "showing"; link: string; expiresAt: number }
  | { phase: "joining" } | { phase: "verifying" }
  | { phase: "confirm"; peer: PeerIntro; selfConfirmed: boolean }
  | { phase: "done"; peer: PeerIntro }
  | { phase: "error"; code: PairingErrorCode; peerName?: string };
export class PairingSession {
  constructor(opts: { signal: SyncSignal; identity: Identity; onTrusted: (d: TrustedDevice) => Promise<void>; now?: () => number; origin: string });
  readonly state: PairingState; onChange(fn: (s: PairingState) => void): () => void;
  startInvite(): void; join(link: string): void; confirm(): void; cancel(): void; dispose(): void;
}
```
Payloads on `invite-signal`: `{type:"intro", ...PeerIntro}`, `{type:"tag", tag}`, `{type:"confirm"}`, `{type:"cancel"}`. Order: on `invite-joined` both send intro; after own+other intro both send tag; on matching tag → `confirm`; mismatch → `error mismatch` + `closeInvite`. Intro with `deviceId` ≠ `deviceIdFromSpki(publicKey)` → `mismatch`. Intro with own deviceId → `self`. `done` only after own confirm **and** peer's confirm; then `onTrusted` (which saves and calls `signal.updateTrust()`), then `closeInvite`. `invite-closed` before `done` → `error cancelled` with `peerName` if known. Local countdown: at `expiresAt` in `showing` → `error expired`. Server going offline mid-pairing → `error network`.

- [ ] **Step 1: Write failing tests** (two `SyncSignal`s on one `SyncHub`, memory dbs):
  - `pairs two devices after both confirm` — both reach `done`, both `onTrusted` called with the other's deviceId/key; neither stored before the second confirm.
  - `mismatched secret aborts on both sides with mismatch` (joiner's link has a different secret).
  - `rejects joining own invite` → `self`, nothing stored.
  - `used link shows used`; `expired code shows expired` (fake clock 10 min).
  - `cancel on one side shows cancelled with peer name on the other`.
  - `parsePairLink` accepts the three forms, rejects wrong lengths, `+`/`/` chars, and Drop session links.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement; HMAC via `crypto.subtle` (import secret as raw HMAC SHA-256 key); compare tags with a length-checked XOR loop. **Step 4:** Run — PASS.
- [ ] **Step 5:** Commit `feat(sync): QR pairing bound to invite secret`.

### Task 6: Peer logic and `SyncPeer`

**Files:** Create `src/sync/core/peerLogic.ts`, `src/sync/core/peer.ts`, `src/sync/testing/fakeChannelPair.ts`; tests `src/sync/core/peerLogic.test.ts`, `src/sync/core/peer.test.ts`.

**Interfaces — Produces:**
```ts
// peerLogic.ts
export const isOfferer = (self: string, other: string) => self < other;
export function nextBackoffMs(attempt: number): number;          // 0→1000, 1→2000, 2→4000, … ≥5→30000
export type LinkPath = "lan" | "direct" | "relay";
export function classifyPath(stats: Iterable<{ id: string; type: string; [k: string]: unknown }>): LinkPath | null;
export type SignalBody = { kind: "offer" | "answer"; connId: string; sdp: string } | { kind: "ice"; connId: string; candidate: RTCIceCandidateInit | null };
export function sealSignal(id: Identity, to: string, body: SignalBody): Promise<{ body: SignalBody; sig: string }>; // signs {to, from, body}
export function openSignal(trusted: TrustedDevice, self: string, env: unknown): Promise<SignalBody | null>; // null if malformed/unsigned/wrong recipient
// fakeChannelPair.ts — also used by M2
export interface Channel { readonly readyState: "connecting"|"open"|"closing"|"closed"; readonly bufferedAmount: number; bufferedAmountLowThreshold: number; send(d: ArrayBuffer): void; close(): void; addEventListener(t: "open"|"close"|"message"|"bufferedamountlow"|"error", fn: (e?: { data: ArrayBuffer }) => void): void; removeEventListener(t: string, fn: (...a: never[]) => void): void }
export function createFakeChannelPair(opts?: { bytesPerMs?: number; latencyMs?: number }): [Channel, Channel] & { breakLink(): void };
// peer.ts
export type LinkState = "idle" | "connecting" | "connected";
export class SyncPeer {
  constructor(opts: { identity: Identity; remote: TrustedDevice; signal: SyncSignal; createPc?: () => RTCPeerConnection; onFrame: (f: { t: string } & Record<string, unknown>) => void; onChunk?: (streamId: number, payload: Uint8Array) => void });
  readonly state: LinkState; readonly path: LinkPath | null; readonly rttMs: number | null; readonly channel: Channel | null;
  onChange(fn: () => void): () => void;
  setOnline(online: boolean): void;            // presence; offline cancels retries, never closes an open channel
  handleSignal(env: unknown): Promise<void>;
  sendControl(frame: { t: string } & Record<string, unknown>): void;
  close(): void;                               // permanent (trust removed / dispose)
}
```
`classifyPath`: pick the candidate-pair referenced by the `transport` stat's `selectedCandidatePairId`; if absent (Firefox), the `candidate-pair` with `selected === true`, else `nominated && state === "succeeded"`. Look up its `local-candidate`/`remote-candidate` `candidateType`: any `relay` → `relay`; both `host` → `lan`; otherwise `direct`. `SyncPeer`: offerer creates a fresh `connId` (`randomB64url(9)`), PC via `createPeerConnection()`, DC `sync`; answerer accepts an offer with a new `connId` by replacing its PC; signals for any other `connId` are ignored; ICE before remote description is queued. On DC open: `connected`, read stats → `path` (re-read every 10 s, `rttMs` from `currentRoundTripTime`), start keepalive (`PING` every 20 s with `{t:"PING",at}`, reply `PONG`; no `PONG` in 15 s → teardown). On PC `failed`/DC close → teardown, then (offerer, while online) retry after `nextBackoffMs(attempt)`; attempt resets on `connected`. Binary messages go through a `Reassembler`; control frames other than PING/PONG go to `onFrame`; version mismatch → close with `sync-error`-style frame `{t:"BYE", reason:"protocol"}` and state `idle` without retry.

- [ ] **Step 1: Write failing tests.**
  - `peerLogic`: `isOfferer` both orders; backoff table `[1000,2000,4000,8000,16000,30000,30000]`; `classifyPath` fixtures for Chrome (transport stat), Firefox (selected flag), host/host → lan, srflx/host → direct, relay/anything → relay, empty → null; `sealSignal`→`openSignal` round-trip; tampered sdp → null; envelope addressed to another device → null; signed by untrusted key → null.
  - `peer` (with a fake `RTCPeerConnection` factory that pairs two fakes in-process and hands `createFakeChannelPair` channels to `createDataChannel`/`ondatachannel`): `connects and exchanges a control frame`; `ignores signals for a stale connId`; `retries with backoff after the link breaks`; `keepalive tears down after 15 s without PONG` (fake timers); `setOnline(false) keeps an open channel`.
  - `fakeChannelPair`: `bufferedAmount` rises on send and `bufferedamountlow` fires when it drains below threshold; `send` after `breakLink()` throws.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5:** Commit `feat(sync): signed peer connection with path detection and keepalive`.

### Task 7: `SyncClient` orchestrator and speed test

**Files:** Create `src/sync/core/client.ts`, `src/sync/core/speedTest.ts`; tests `src/sync/core/client.test.ts`, `src/sync/core/speedTest.test.ts`.

**Interfaces — Produces:**
```ts
export interface DeviceView { deviceId: string; name: string; platform: Platform; trustedAt: number; lastSeenAt: number | null; online: boolean; link: LinkState; path: LinkPath | null; rttMs: number | null }
export interface SyncSnapshot {
  status: "starting" | "other-tab" | "ready" | "unsupported";
  server: ServerState; self: { deviceId: string; name: string; platform: Platform; fingerprint: string } | null;
  devices: DeviceView[];          // sorted: connected first, then online, then by lastSeenAt desc
  pairing: PairingState;
}
export interface SpeedResult { bytes: number; ms: number; mbPerSec: number }
export class SyncClient {
  constructor(opts: { db: SyncDb; signalUrl: string; origin: string; createSocket?: (u: string) => SocketLike; createPc?: () => RTCPeerConnection; lock?: (name: string, fn: () => Promise<void>) => Promise<void> });
  start(): Promise<void>; stop(): void;
  getSnapshot(): SyncSnapshot; subscribe(fn: () => void): () => void;   // useSyncExternalStore contract: same object until something changes
  startInvite(): void; joinLink(link: string): void; confirmPairing(): void; cancelPairing(): void; resetPairing(): void;
  renameSelf(name: string): Promise<void>; removeDevice(deviceId: string): Promise<void>;
  runSpeedTest(deviceId: string, bytes?: number, onProgress?: (sent: number) => void): Promise<SpeedResult>;  // default 64 MiB
}
// speedTest.ts
export function runSpeedTest(peer: Pick<SyncPeer, "channel" | "sendControl">, bytes: number, onProgress?: (n: number) => void): Promise<SpeedResult>;
export class SpeedTestReceiver { onFrame(f: { t: string }): boolean; onChunk(streamId: number, payload: Uint8Array): void }
```
Startup: `status:"unsupported"` if `crypto.subtle`, `indexedDB` or `RTCPeerConnection` missing. Acquire Web Lock `butterfly-sync-engine` (`navigator.locks.request`, `ifAvailable: true`; if not granted → `other-tab`, and wait for the lock in the background to take over when the other tab closes). Load or create identity (`defaultDeviceName(detectPlatform(navigator.userAgent, …))`), open `SyncSignal`, keep one `SyncPeer` per trusted device; presence → `peer.setOnline`; `lastSeenAt` updated (and persisted at most once per minute) while connected or on presence-offline. A trusted device's name/platform shown is the one stored at pairing. `removeDevice`: delete from db, `peer.close()`, `signal.updateTrust()`. Speed test protocol: `{t:"SPEED_START", id, bytes}` → receiver acks `{t:"SPEED_READY", id}`; sender streams `KIND_CHUNK` pieces of 65 520 bytes on `streamId = id` with backpressure per Global Constraints; receiver replies `{t:"SPEED_DONE", id, bytes, ms}` measured from first to last byte; sender returns that.

- [ ] **Step 1: Write failing tests** (hub + fake sockets + fake PC factory from Task 6):
  - `pairs then connects`: two clients pair through `startInvite`/`joinLink`/`confirmPairing`; within the test's fake time both snapshots show the other with `online:true, link:"connected"`.
  - `keeps an open link when presence drops`: kill both sockets (hub `detach`) — devices stay `link:"connected"`; after sockets return, still connected, no new `connId`.
  - `removeDevice closes link` on both sides and the removed device never reconnects (advance 60 s).
  - `second tab reports other-tab` (shared fake lock).
  - `getSnapshot returns a stable object between changes`.
  - `speedTest`: over `createFakeChannelPair({bytesPerMs: 1000})`, 4 MiB → `bytes === 4*1024*1024`, sender never observed `bufferedAmount > 1 MiB + 65 536`; a `send()` throw rejects the promise.
- [ ] **Step 2:** Run — FAIL. **Step 3:** Implement. **Step 4:** Run — PASS.
- [ ] **Step 5:** Commit `feat(sync): SyncClient orchestrator and link speed test`.

### Task 8: Real-server integration test

**Files:** Create `server/src/sync/hub.integration.test.ts`.

- [ ] **Step 1:** Write the test: start an `http` server on port 0 with a `WebSocketServer` wired to a `SyncHub` exactly as `index.ts` does (extract `attachSyncHub(wss, hub)` from `index.ts` into `server/src/sync/attach.ts` so both use it); two `SyncSignal`s using Node 22's global `WebSocket` and real `createIdentity`; run full pairing via `PairingSession`; assert both `done`, then both receive presence of each other. Second test: a message > 64 KiB closes the socket (1009).
- [ ] **Step 2:** Run `pnpm test server/src/sync/hub.integration` — FAIL until `attach.ts` exists; implement; PASS.
- [ ] **Step 3:** Commit `test(sync): pairing and presence against the real ws server`.

### Task 9: Sync UI — home, devices, pairing

**Files:** Create everything under `src/sync/ui/`; modify `src/components/connection/QRScanner.tsx`, `src/App.tsx`. Test `src/sync/ui/copy.test.ts`.

**Interfaces:** Consumes `SyncClient`/`SyncSnapshot` (Task 7), `parsePairLink` (Task 5). `QRScanner` gains optional `parse?: (text: string) => string | null` (default: current session-id logic) and passes the parsed value to `onScanSuccess`. `useSync()` returns `{ snapshot, client }`; the singleton `SyncClient` is created lazily on first Sync-tab mount with `openIdbSyncDb()`, `SIGNALING_URL`, `window.location.origin`, and is never torn down by tab switches. `App.tsx`: render `<SyncHome/>` in the Sync tab; on load, if `location.hash` starts with `#pair=`, switch to the Sync tab, open `AddDeviceDialog` on the joining flow with that link, and `history.replaceState` the hash away immediately (the secret must not linger in history).

`copy.ts` — exact strings (single source; test asserts the mapping):
```ts
export function deviceStatus(d: DeviceView, now: number): string
// connected+lan    → "Connected · same Wi‑Fi"
// connected+direct → "Connected · over the internet"
// connected+relay  → "Connected · via relay"
// connected+null   → "Connected"
// online, not connected → "Connecting…"
// offline, lastSeenAt   → "Last seen " + relative ("just now" <1 min, "5 min ago", "3 h ago", "yesterday", "12 Dec")
// offline, never        → "Not seen yet"
export const pairingErrorText: Record<PairingErrorCode, { title: string; body: string }> = {
  expired:   { title: "This code expired",            body: "Codes last 10 minutes. Make a new one and scan it again." },
  used:      { title: "This code was already used",   body: "Each code works once. Make a new one on the other device." },
  unknown:   { title: "That code isn't valid",        body: "Check you scanned the code from Butterfly Drop, or make a new one." },
  mismatch:  { title: "The codes don't match",        body: "Someone may be interfering. Start over." },
  network:   { title: "Couldn't reach the other device", body: "Check both devices are online, then try again." },
  cancelled: { title: "Pairing was cancelled",        body: "{peer} stopped pairing. You can start again any time." },
  self:      { title: "That's this device's own code", body: "Scan it from the device you want to add." },
};
```

**Screens (what the builder must produce):**
- **SyncHome, no trusted devices** — centered hero over `AmbientBackground`: butterfly mark, "Keep your devices in sync", "Pair a device once. After that, the folders you share stay the same on both — no cloud, no account.", primary **Show my code**, secondary **Scan a code**. Small `ThisDeviceChip` below ("This device: iPhone · Safari ✎").
- **SyncHome, with devices** — header row "Your devices" + `ThisDeviceChip` + server dot only when not online ("Reconnecting…", subtle). Responsive grid (1 col <480 px, 2 cols sm, 3 cols md) of `DeviceCard`s + a dashed **Add device** card (last). Below, a **Folders** section card: "Shared folders are on the way" placeholder (removed in M3/M5).
- **DeviceCard** — `PlatformIcon` (phone/tablet/laptop/monitor from `form`, small browser label), name (truncate), fixed-height status line from `deviceStatus`, status dot: green connected, pulsing amber connecting, grey offline. Status changes cross-fade (150 ms), no reflow. Tap → `DeviceSheet`.
- **DeviceSheet** (Dialog) — large icon, name, "Paired {date}", status line + latency ("12 ms") when connected; **Test speed** button (disabled unless connected) showing a live progress bar then "84 MB/s"; destructive **Remove device** with inline confirm ("Remove {name}? It will stop syncing with this device. You can pair again later.").
- **ThisDeviceChip** — inline rename (input, Enter saves, Esc cancels, max 40 chars); hover/long-press shows fingerprint "Security code AB12 CD34 EF56 7890".
- **AddDeviceDialog** — full-height on mobile, 440 px card on desktop. Segmented **Show code | Scan code**.
  - Show code: white rounded QR (react-qr-code, ≥ 220 px), countdown "Expires in 9:41" with a thin draining ring, link field with **Copy** (toast "Link copied"), helper "Scan this with the camera on your other device, or open the link there." Skeleton square while `creating`.
  - Scan code: existing `QRScanner` with `parse={(t) => parsePairLink(t) ? t : null}`, plus "Or paste a link" input that validates live.
  - `verifying` — "Checking it's really {device}…" with a subtle shimmer (≤ 1 s usually).
  - `confirm` — the other device's icon and name large; "Trust {name}?"; "Make sure this is the device you just paired with. It will be able to sync folders you share with it."; **Trust this device** / **Cancel**. After own confirm: button becomes "Waiting for {name}…" (disabled).
  - `done` — check-mark morph + butterfly flutter (reduced-motion: static check), "Paired with {name}", auto-close after 1.6 s; the new DeviceCard animates in.
  - `error` — title/body from `pairingErrorText`, **Try again** (resets to the tab the user started on) and **Close**.

- [ ] **Step 1:** Write `copy.test.ts` asserting every `deviceStatus` branch with fixed `now`, and that every `PairingErrorCode` has text. Run — FAIL.
- [ ] **Step 2:** Implement `copy.ts`; run — PASS.
- [ ] **Step 3:** Build the components and wire `App.tsx` + `QRScanner`. Run `pnpm exec tsc -b && pnpm lint && pnpm test` — clean.
- [ ] **Step 4:** Manual check in `pnpm dev` (with `cd server && pnpm dev`) in Chromium and Firefox windows side by side: empty state → Show code / paste link in the other → verify → both confirm → success → both cards "Connected · same Wi‑Fi" → speed test returns a number → rename self updates the own chip (peers keep the name stored at pairing, by design) → remove device → card disappears on the remover; the other side drops to "Last seen just now" (presence is mutual-only) and never shows "Connected" again. Check 360 px width and dark mode. Screenshot both states for the review.
- [ ] **Step 5:** Commit `feat(sync): devices home, pairing dialog, device sheet`.

### Task 10: Two-device verification and throughput record

**Files:** Modify `docs/superpowers/specs/2026-10-17-browser-capabilities.md` (append §10 "M1 link measurements").

- [ ] **Step 1:** Deploy the branch preview (Vercel preview for the frontend; run the server locally reachable on LAN, or a Render preview service) — confirm with the owner before deploying anything shared.
- [ ] **Step 2:** On real devices, record for each pair: path shown, RTT, speed test MB/s (64 MiB, three runs): laptop↔laptop same Wi‑Fi; laptop↔Android phone same Wi‑Fi; laptop↔iPhone same Wi‑Fi; phone on mobile data ↔ laptop at home (expect "via relay" or "over the internet"); iPhone hotspot with laptop tethered.
- [ ] **Step 3:** If same-Wi‑Fi laptop↔laptop is below 60 MB/s, note it as an input to M2 (multiple PeerConnections per peer, spec §3/§15). Commit `docs(sync): M1 real-device link measurements`.

---

## Self-review notes

- Spec §5.2 `netKey`/nearby-untrusted: deliberately deferred (see Decisions); "same Wi‑Fi" comes from `classifyPath`.
- Spec §6.7 frame header and PING/PONG: Task 2 / Task 6. JSON control frame types beyond PING/PONG/BYE/SPEED_* belong to M2.
- Spec §8.5 install/storage nudges, §8.2 folders list, §6.9 BroadcastChannel mirroring: later milestones.
- Spec §9 server items covered in Task 3 except `discoverable`/`nearby-untrusted`/`netKey` (deferred) and relay removal (Task 1).
