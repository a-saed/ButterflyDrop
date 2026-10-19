# Hotspot Connectivity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Butterfly Drop connect and transfer over a phone hotspot (phone = access point, laptop = client) with no relay, surface stalls instead of spinning forever, and stop sends from hanging on a dead channel.

**Architecture:** Three pure modules under `src/lib/webrtc/` (candidate expansion, stall watchdog, buffer drain) carry all the logic and all the unit tests. `useWebRTC_v2` and `useFileTransfer` call them; a new `ConnectionHelpCard` plus small copy changes expose the state. Vitest is introduced with the first module.

**Tech Stack:** React 19, TypeScript 5.9, Vite 7, Vitest 3 (node environment), pnpm, shadcn/ui + Tailwind 4, lucide-react.

**Spec:** `docs/superpowers/specs/2026-10-19-hotspot-connectivity-design.md`

## Global Constraints

- Work on a branch `feat/hotspot-connectivity` off `main`; never commit to `main` directly.
- No new runtime dependencies. Dev dependencies: `vitest` only (no jsdom, no testing-library). All tests run with `environment: "node"`.
- No TURN, no signaling-server changes.
- Guess list (exact, in order): `172.20.10.1`, `172.20.10.2` … `172.20.10.14`, `192.168.43.1`, `192.168.137.1`, `10.42.0.1`, `192.168.2.1` (19 addresses).
- Stall budget 12 000 ms; exactly one automatic ICE restart; then `stalled`.
- Send drain stall budget 10 000 ms.
- Camera permission is requested only from the help card, never automatically.
- Copy is fixed where the spec quotes it (§4.3, §4.5); match it verbatim.
- Imports use the `@/` alias; files use the existing `// ─── Section ───` comment style.
- `pnpm exec tsc -b --noEmit`, `pnpm lint`, `pnpm test` must all pass before every commit.

## Review Focus

1. A remote candidate string with `typ host` but `tcp` transport, or an IPv6 `.local` literal, must be left untouched (no guesses). Pinned in Task 1.
2. A candidate whose priority is already tiny (for example `3`) must not produce negative or zero priorities. Pinned in Task 1 (clamp at 1).
3. ICE reaching `connected` 11.9 s in, then `disconnected` briefly, must not trigger the stall path or a restart. Pinned in Task 2.
4. A data channel that closes *during* the drain wait must reject immediately, not after the 10 s stall timer. Pinned in Task 3.
5. `getUserMedia` resolving with a stream whose tracks throw on `stop()` must still report `granted`. Pinned in Task 4.

---

### Task 1: Hotspot candidate expansion + Vitest setup

**Files:**
- Create: `src/lib/webrtc/hotspotCandidates.ts`
- Create: `src/lib/webrtc/hotspotCandidates.test.ts`
- Create: `vitest.config.ts`
- Modify: `package.json` (devDependency `vitest`, scripts `test`, `test:watch`)
- Modify: `tsconfig.app.json:12` (`"types": ["vite/client", "vitest/globals"]` is **not** needed; tests import from `vitest` explicitly)
- Modify: `.github/workflows/frontend.yml:53` (add a `pnpm test` step after lint)

**Interfaces:**
- Produces:
  ```ts
  export const HOTSPOT_GUESSES: readonly string[];            // the 19 addresses, in spec order
  export interface ParsedCandidate { foundation: string; component: number; protocol: string; priority: number; address: string; port: number; type: string; rest: string }
  export function parseCandidate(candidate: string): ParsedCandidate | null;   // null on malformed
  export function isMdnsHostCandidate(init: RTCIceCandidateInit): boolean;     // typ host, udp, address ends with ".local"
  export function guessCandidates(init: RTCIceCandidateInit, guesses?: readonly string[]): RTCIceCandidateInit[]; // [] unless mDNS host udp
  export function expandCandidate(init: RTCIceCandidateInit, guesses?: readonly string[]): RTCIceCandidateInit[]; // [init, ...guessCandidates(init)]
  export function candidatesFromSdp(sdp: string): RTCIceCandidateInit[];       // every a=candidate line with sdpMid / sdpMLineIndex of its m-section
  ```
- Synthesized candidate `n` (0-based): foundation `${orig}h${n + 1}`, priority `Math.max(1, orig.priority - 1 - n)`, address replaced, everything else (component, protocol, port, `typ`, trailing attributes, `sdpMid`, `sdpMLineIndex`, `usernameFragment`) preserved.

- [ ] **Step 1: Add Vitest**

Run: `pnpm add -D vitest@^3`
Create `vitest.config.ts`:
```ts
import { defineConfig } from "vitest/config";
import path from "path";
export default defineConfig({
  resolve: { alias: { "@": path.resolve(__dirname, "./src") } },
  test: { environment: "node", include: ["src/**/*.test.ts"] },
});
```
Add scripts `"test": "vitest run"` and `"test:watch": "vitest"`. Add to `.github/workflows/frontend.yml` after the lint step:
```yaml
      - name: Test
        run: pnpm test
```

- [ ] **Step 2: Write the failing tests** in `src/lib/webrtc/hotspotCandidates.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { HOTSPOT_GUESSES, parseCandidate, isMdnsHostCandidate, guessCandidates, expandCandidate, candidatesFromSdp } from "@/lib/webrtc/hotspotCandidates";

const mdns = { candidate: "candidate:1 1 udp 2113937151 abcd-1234.local 61234 typ host generation 0 ufrag Xk9Q network-cost 999", sdpMid: "0", sdpMLineIndex: 0 };
const ip   = { candidate: "candidate:1 1 udp 2113937151 192.168.1.20 61234 typ host generation 0", sdpMid: "0", sdpMLineIndex: 0 };
const tcp  = { candidate: "candidate:2 1 tcp 1518280447 abcd-1234.local 9 typ host tcptype active", sdpMid: "0", sdpMLineIndex: 0 };
const srflx= { candidate: "candidate:3 1 udp 1677729535 203.0.113.5 61234 typ srflx raddr 0.0.0.0 rport 0", sdpMid: "0", sdpMLineIndex: 0 };
const v6   = { candidate: "candidate:4 1 udp 2113937151 fe80::1 61234 typ host", sdpMid: "0", sdpMLineIndex: 0 };

describe("HOTSPOT_GUESSES", () => {
  it("has the 19 spec addresses in order", () => {
    expect(HOTSPOT_GUESSES[0]).toBe("172.20.10.1");
    expect(HOTSPOT_GUESSES.slice(1, 14)).toEqual(Array.from({ length: 13 }, (_, i) => `172.20.10.${i + 2}`));
    expect(HOTSPOT_GUESSES.slice(14)).toEqual(["192.168.43.1", "192.168.137.1", "10.42.0.1", "192.168.2.1"]);
    expect(HOTSPOT_GUESSES).toHaveLength(19);
  });
});

describe("parseCandidate", () => {
  it("parses fields and keeps trailing attributes", () => {
    expect(parseCandidate(mdns.candidate)).toEqual({ foundation: "1", component: 1, protocol: "udp", priority: 2113937151, address: "abcd-1234.local", port: 61234, type: "host", rest: "generation 0 ufrag Xk9Q network-cost 999" });
  });
  it("returns null for malformed input", () => {
    expect(parseCandidate("")).toBeNull();
    expect(parseCandidate("candidate:1 1 udp notanumber host")).toBeNull();
  });
});

describe("isMdnsHostCandidate", () => {
  it("is true only for udp host .local", () => {
    expect(isMdnsHostCandidate(mdns)).toBe(true);
    expect(isMdnsHostCandidate(ip)).toBe(false);
    expect(isMdnsHostCandidate(tcp)).toBe(false);
    expect(isMdnsHostCandidate(srflx)).toBe(false);
    expect(isMdnsHostCandidate(v6)).toBe(false);
    expect(isMdnsHostCandidate({ candidate: "" })).toBe(false);
  });
});

describe("guessCandidates", () => {
  it("produces one candidate per guess with address swapped and the rest preserved", () => {
    const out = guessCandidates(mdns);
    expect(out).toHaveLength(19);
    expect(parseCandidate(out[0].candidate!)).toMatchObject({ address: "172.20.10.1", port: 61234, protocol: "udp", type: "host", rest: "generation 0 ufrag Xk9Q network-cost 999" });
    expect(out[0].sdpMid).toBe("0"); expect(out[0].sdpMLineIndex).toBe(0);
  });
  it("lowers priority by 1+n, clamped at 1, and gives distinct foundations", () => {
    const out = guessCandidates(mdns, ["10.0.0.1", "10.0.0.2"]);
    expect(parseCandidate(out[0].candidate!)).toMatchObject({ foundation: "1h1", priority: 2113937150 });
    expect(parseCandidate(out[1].candidate!)).toMatchObject({ foundation: "1h2", priority: 2113937149 });
    const low = guessCandidates({ ...mdns, candidate: mdns.candidate.replace("2113937151", "2") }, ["10.0.0.1", "10.0.0.2", "10.0.0.3"]);
    expect(low.map((c) => parseCandidate(c.candidate!)!.priority)).toEqual([1, 1, 1]);
  });
  it("returns [] for non-mDNS, tcp, srflx, IPv6 and malformed candidates", () => {
    for (const c of [ip, tcp, srflx, v6, { candidate: "garbage" }]) expect(guessCandidates(c)).toEqual([]);
  });
});

describe("expandCandidate", () => {
  it("returns the original first, then the guesses", () => {
    const out = expandCandidate(mdns);
    expect(out[0]).toBe(mdns);
    expect(out).toHaveLength(20);
    expect(expandCandidate(ip)).toEqual([ip]);
  });
});

describe("candidatesFromSdp", () => {
  const sdp = ["v=0", "o=- 1 1 IN IP4 127.0.0.1", "s=-", "t=0 0", "a=group:BUNDLE 0 1",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "a=mid:0", `a=${mdns.candidate}`, `a=${srflx.candidate}`,
    "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=mid:1", `a=${ip.candidate}`, ""].join("\r\n");
  it("extracts every candidate with the mid and index of its m-section", () => {
    expect(candidatesFromSdp(sdp)).toEqual([
      { candidate: mdns.candidate, sdpMid: "0", sdpMLineIndex: 0 },
      { candidate: srflx.candidate, sdpMid: "0", sdpMLineIndex: 0 },
      { candidate: ip.candidate, sdpMid: "1", sdpMLineIndex: 1 },
    ]);
  });
  it("returns [] when there are none", () => { expect(candidatesFromSdp("v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:0\r\n")).toEqual([]); });
});
```

- [ ] **Step 3: Run tests to verify they fail**

Run: `pnpm test`
Expected: FAIL, "Cannot find module '@/lib/webrtc/hotspotCandidates'".

- [ ] **Step 4: Implement `src/lib/webrtc/hotspotCandidates.ts`**

`parseCandidate` uses one regex over `^candidate:(\S+) (\d+) (\S+) (\d+) (\S+) (\d+) typ (\S+)(?: (.*))?$`; protocol compared case-insensitively; `rest` defaults to `""`. `isMdnsHostCandidate` is `parsed && protocol === "udp" && type === "host" && address.endsWith(".local")`. `candidatesFromSdp` splits on `\r?\n`, increments the m-section index on lines starting with `m=`, records `a=mid:` for the current section, and emits each `a=candidate:` line (string without the `a=` prefix).

- [ ] **Step 5: Run tests, typecheck, lint**

Run: `pnpm test && pnpm exec tsc -b --noEmit && pnpm lint`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git checkout -b feat/hotspot-connectivity
git add vitest.config.ts package.json pnpm-lock.yaml .github/workflows/frontend.yml src/lib/webrtc/hotspotCandidates.ts src/lib/webrtc/hotspotCandidates.test.ts docs/superpowers/specs/2026-10-19-hotspot-connectivity-design.md docs/superpowers/plans/2026-10-19-hotspot-connectivity.md
git commit -m "feat(webrtc): expand mDNS host candidates with hotspot address guesses; add vitest"
```

---

### Task 2: Connection watchdog (pure stall state machine)

**Files:**
- Create: `src/lib/webrtc/connectionWatchdog.ts`
- Create: `src/lib/webrtc/connectionWatchdog.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export const STALL_BUDGET_MS = 12_000;
  export type WatchdogPhase = "idle" | "checking" | "restarting" | "stalled" | "connected";
  export interface WatchdogState { phase: WatchdogPhase; since: number; restarts: number }
  export type WatchdogAction = "none" | "restart" | "stall";
  export function createWatchdog(now: number): WatchdogState;                                // { phase: "idle", since: now, restarts: 0 }
  export function onRemoteDescription(s: WatchdogState, now: number): WatchdogState;         // idle|stalled → checking(since=now); restarting/checking/connected unchanged
  export function onIceState(s: WatchdogState, ice: RTCIceConnectionState, now: number): WatchdogState; // connected|completed → connected; failed|closed → idle (restarts reset); others unchanged
  export function onManualRetry(s: WatchdogState, now: number): WatchdogState;               // any → restarting(since=now), restarts unchanged
  export function tick(s: WatchdogState, now: number): { state: WatchdogState; action: WatchdogAction };
  ```
- `tick` rules: `checking` and `now - since >= 12_000` and `restarts === 0` → `{ restarting, since: now, restarts: 1 }`, action `restart`. `checking` with `restarts >= 1`, or `restarting`, and `now - since >= 12_000` → `stalled`, action `stall`. Everything else → unchanged, `none`. A `stall` is reported once (stalled → stalled yields `none`).

- [ ] **Step 1: Write the failing tests** in `src/lib/webrtc/connectionWatchdog.test.ts`

```ts
import { describe, it, expect } from "vitest";
import { STALL_BUDGET_MS, createWatchdog, onRemoteDescription, onIceState, onManualRetry, tick } from "@/lib/webrtc/connectionWatchdog";

describe("connectionWatchdog", () => {
  it("restarts once after 12 s of checking, then stalls after another 12 s", () => {
    let s = onRemoteDescription(createWatchdog(0), 0);
    expect(tick(s, 11_999).action).toBe("none");
    const r = tick(s, 12_000); expect(r.action).toBe("restart"); expect(r.state).toEqual({ phase: "restarting", since: 12_000, restarts: 1 });
    s = onRemoteDescription(r.state, 12_500);                 // new answer arrives; stays restarting
    expect(s.phase).toBe("restarting");
    expect(tick(s, 23_999).action).toBe("none");
    const st = tick(s, 24_000); expect(st.action).toBe("stall"); expect(st.state.phase).toBe("stalled");
    expect(tick(st.state, 40_000).action).toBe("none");       // reported once
  });
  it("does not restart or stall once connected, even after a brief disconnected", () => {
    let s = onRemoteDescription(createWatchdog(0), 0);
    s = onIceState(s, "connected", 11_900); expect(s.phase).toBe("connected");
    s = onIceState(s, "disconnected", 12_100);
    expect(tick(s, 30_000).action).toBe("none");
    expect(s.phase).toBe("connected");
  });
  it("manual retry enters restarting from stalled and keeps the restart count", () => {
    let s = onRemoteDescription(createWatchdog(0), 0);
    s = tick(tick(s, 12_000).state, 24_000).state;            // stalled, restarts 1
    s = onManualRetry(s, 30_000);
    expect(s).toEqual({ phase: "restarting", since: 30_000, restarts: 1 });
    expect(tick(s, 42_000).action).toBe("stall");
  });
  it("failed or closed resets to idle with restarts cleared", () => {
    let s = tick(onRemoteDescription(createWatchdog(0), 0), 12_000).state;
    s = onIceState(s, "failed", 13_000);
    expect(s).toEqual({ phase: "idle", since: 13_000, restarts: 0 });
    expect(onRemoteDescription(s, 14_000).phase).toBe("checking");
  });
  it("exports the budget", () => { expect(STALL_BUDGET_MS).toBe(12_000); });
});
```

- [ ] **Step 2: Run to verify failure** — `pnpm test src/lib/webrtc/connectionWatchdog.test.ts` → FAIL, module not found.

- [ ] **Step 3: Implement `src/lib/webrtc/connectionWatchdog.ts`** per the Interfaces block. Pure functions returning new objects; no timers.

- [ ] **Step 4: Run tests, typecheck, lint** — `pnpm test && pnpm exec tsc -b --noEmit && pnpm lint` → pass.

- [ ] **Step 5: Commit** — `git add src/lib/webrtc/connectionWatchdog.ts src/lib/webrtc/connectionWatchdog.test.ts && git commit -m "feat(webrtc): add pure connection watchdog for ICE stall detection"`

---

### Task 3: Buffer drain with exits + early send progress

**Files:**
- Create: `src/lib/webrtc/waitForBufferDrain.ts`
- Create: `src/lib/webrtc/waitForBufferDrain.test.ts`
- Modify: `src/hooks/useFileTransfer.ts:209-240` (replace `waitForBuffer`), `:646-830` (`sendFiles`: early progress, error mapping)

**Interfaces:**
- Produces:
  ```ts
  export const DRAIN_STALL_MS = 10_000;
  export interface DrainableChannel {
    readyState: RTCDataChannelState; bufferedAmount: number; bufferedAmountLowThreshold: number;
    addEventListener(type: "bufferedamountlow" | "close" | "error", l: () => void): void;
    removeEventListener(type: "bufferedamountlow" | "close" | "error", l: () => void): void;
  }
  export class ChannelClosedError extends Error { name = "ChannelClosedError" }   // message "Connection lost"
  export class DrainStalledError extends Error { name = "DrainStalledError" }     // message "Transfer stalled"
  export function waitForBufferDrain(dc: DrainableChannel, lowThreshold: number, opts?: { stallMs?: number; pollMs?: number }): Promise<void>;
  ```
- Behaviour: resolves immediately if `bufferedAmount < lowThreshold`; otherwise sets `bufferedAmountLowThreshold = lowThreshold`, resolves on `bufferedamountlow` or when a 10 ms poll (`pollMs`, default 10) sees it below threshold; rejects `ChannelClosedError` immediately on `close`/`error` or when a poll sees `readyState !== "open"`; rejects `DrainStalledError` when `bufferedAmount` has not decreased for `stallMs` (default 10 000; the stall clock resets whenever `bufferedAmount` drops). Always removes its listeners and clears its timers before settling.
- `sendFiles` keeps its signature. After the metadata frame it sets `sendProgress` to `{ fileId: files[0] meta id, fileName: files[0].name, bytesTransferred: 0, totalBytes, percentage: 0, speed: 0, eta: 0 }`. It calls `waitForBufferDrain(dataChannel, BUFFER_LOW)` where it used `waitForBuffer`. The catch maps `ChannelClosedError` → `sendError: "Connection lost"` and `DrainStalledError` → `sendError: "Transfer stalled — check the connection and try again"`, other errors unchanged.

- [ ] **Step 1: Write the failing tests** in `src/lib/webrtc/waitForBufferDrain.test.ts` (use `vi.useFakeTimers()` in `beforeEach`, `vi.useRealTimers()` in `afterEach`)

```ts
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { waitForBufferDrain, ChannelClosedError, DrainStalledError, DRAIN_STALL_MS, type DrainableChannel } from "@/lib/webrtc/waitForBufferDrain";

function fakeChannel(init: Partial<DrainableChannel> = {}) {
  const listeners = new Map<string, Set<() => void>>();
  const dc = {
    readyState: "open", bufferedAmount: 500_000, bufferedAmountLowThreshold: 0,
    addEventListener: (t: string, l: () => void) => { (listeners.get(t) ?? listeners.set(t, new Set()).get(t)!).add(l); },
    removeEventListener: (t: string, l: () => void) => { listeners.get(t)?.delete(l); },
    ...init,
  } as DrainableChannel;
  const fire = (t: string) => listeners.get(t)?.forEach((l) => l());
  const count = () => [...listeners.values()].reduce((n, s) => n + s.size, 0);
  return { dc, fire, count };
}

describe("waitForBufferDrain", () => {
  beforeEach(() => vi.useFakeTimers()); afterEach(() => vi.useRealTimers());
  it("resolves immediately when already below threshold", async () => {
    const { dc } = fakeChannel({ bufferedAmount: 10 });
    await expect(waitForBufferDrain(dc, 64 * 1024)).resolves.toBeUndefined();
  });
  it("sets the threshold and resolves on bufferedamountlow, removing listeners", async () => {
    const { dc, fire, count } = fakeChannel();
    const p = waitForBufferDrain(dc, 64 * 1024);
    expect(dc.bufferedAmountLowThreshold).toBe(64 * 1024);
    dc.bufferedAmount = 0; fire("bufferedamountlow");
    await expect(p).resolves.toBeUndefined(); expect(count()).toBe(0);
  });
  it("resolves when a poll sees the buffer drained", async () => {
    const { dc } = fakeChannel();
    const p = waitForBufferDrain(dc, 64 * 1024);
    dc.bufferedAmount = 1; await vi.advanceTimersByTimeAsync(20);
    await expect(p).resolves.toBeUndefined();
  });
  it("rejects ChannelClosedError at once when the channel closes mid-wait", async () => {
    const { dc, fire } = fakeChannel();
    const p = waitForBufferDrain(dc, 64 * 1024);
    dc.readyState = "closed"; fire("close");
    await expect(p).rejects.toBeInstanceOf(ChannelClosedError);
    await expect(p).rejects.toThrow("Connection lost");
  });
  it("rejects ChannelClosedError when a poll sees readyState leave open", async () => {
    const { dc } = fakeChannel();
    const p = waitForBufferDrain(dc, 64 * 1024);
    dc.readyState = "closing"; await vi.advanceTimersByTimeAsync(20);
    await expect(p).rejects.toBeInstanceOf(ChannelClosedError);
  });
  it("rejects DrainStalledError after 10 s with no progress, but not while the buffer keeps dropping", async () => {
    const { dc } = fakeChannel({ bufferedAmount: 1_000_000 });
    const p = waitForBufferDrain(dc, 64 * 1024);
    await vi.advanceTimersByTimeAsync(9_000); dc.bufferedAmount = 900_000;   // progress resets the stall clock
    await vi.advanceTimersByTimeAsync(9_000); expect(DRAIN_STALL_MS).toBe(10_000);
    await vi.advanceTimersByTimeAsync(1_100);
    await expect(p).rejects.toBeInstanceOf(DrainStalledError);
    await expect(p).rejects.toThrow("Transfer stalled");
  });
});
```

- [ ] **Step 2: Run to verify failure** — `pnpm test src/lib/webrtc/waitForBufferDrain.test.ts` → FAIL, module not found.

- [ ] **Step 3: Implement `src/lib/webrtc/waitForBufferDrain.ts`** per Interfaces. One `settle(fn)` closure that removes the three listeners, clears the poll interval and the stall timeout, then resolves/rejects once.

- [ ] **Step 4: Run tests to verify they pass** — `pnpm test src/lib/webrtc/waitForBufferDrain.test.ts` → PASS.

- [ ] **Step 5: Wire into `useFileTransfer.ts`**: delete the local `waitForBuffer` callback; import `waitForBufferDrain`, `ChannelClosedError`, `DrainStalledError`; replace both call sites; add the early `sendProgress` set right after the `📋 Sent metadata` log; map the two error classes in the `catch` as specified; update the `useCallback` dependency array (remove `waitForBuffer`).

- [ ] **Step 6: Verify** — `pnpm test && pnpm exec tsc -b --noEmit && pnpm lint` → pass. Then `pnpm build` → succeeds.

- [ ] **Step 7: Commit** — `git add src/lib/webrtc/waitForBufferDrain.ts src/lib/webrtc/waitForBufferDrain.test.ts src/hooks/useFileTransfer.ts && git commit -m "fix(transfer): drain wait exits on closed or stalled channel; show progress from first chunk"`

---

### Task 4: Reveal-local-address helper (camera permission)

**Files:**
- Create: `src/lib/webrtc/revealLocalAddress.ts`
- Create: `src/lib/webrtc/revealLocalAddress.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type RevealResult =
    | { granted: true; kind: "video" | "audio" }
    | { granted: false; reason: "denied" | "unavailable" | "unsupported" };
  export type GetUserMedia = (c: MediaStreamConstraints) => Promise<{ getTracks(): Array<{ stop(): void }> }>;
  export async function revealLocalAddress(getUserMedia: GetUserMedia | undefined): Promise<RevealResult>;
  ```
- Behaviour: `undefined` → `unsupported`. Try `{ video: true }`; on success stop every track (ignore a throwing `stop`) and return `{ granted: true, kind: "video" }`. If it rejects with `name` `NotFoundError` or `OverconstrainedError` or `NotReadableError`, try `{ audio: true }` the same way with kind `audio`. `NotAllowedError` or `SecurityError` at any point → `denied`. Any other failure (including audio `NotFoundError`) → `unavailable`.

- [ ] **Step 1: Write the failing tests**

```ts
import { describe, it, expect, vi } from "vitest";
import { revealLocalAddress } from "@/lib/webrtc/revealLocalAddress";
const err = (name: string) => Object.assign(new Error(name), { name });
const stream = (stop = vi.fn()) => ({ getTracks: () => [{ stop }, { stop }] });

describe("revealLocalAddress", () => {
  it("is unsupported without getUserMedia", async () => { expect(await revealLocalAddress(undefined)).toEqual({ granted: false, reason: "unsupported" }); });
  it("grants with video and stops every track", async () => {
    const stop = vi.fn(); const gum = vi.fn().mockResolvedValue(stream(stop));
    expect(await revealLocalAddress(gum)).toEqual({ granted: true, kind: "video" });
    expect(gum).toHaveBeenCalledWith({ video: true }); expect(stop).toHaveBeenCalledTimes(2);
  });
  it("falls back to audio when no camera exists", async () => {
    const gum = vi.fn().mockRejectedValueOnce(err("NotFoundError")).mockResolvedValueOnce(stream());
    expect(await revealLocalAddress(gum)).toEqual({ granted: true, kind: "audio" });
    expect(gum).toHaveBeenNthCalledWith(2, { audio: true });
  });
  it("reports denied on NotAllowedError without trying audio", async () => {
    const gum = vi.fn().mockRejectedValue(err("NotAllowedError"));
    expect(await revealLocalAddress(gum)).toEqual({ granted: false, reason: "denied" }); expect(gum).toHaveBeenCalledTimes(1);
  });
  it("reports unavailable when neither device exists", async () => {
    const gum = vi.fn().mockRejectedValue(err("NotFoundError"));
    expect(await revealLocalAddress(gum)).toEqual({ granted: false, reason: "unavailable" });
  });
  it("still grants when a track's stop() throws", async () => {
    const gum = vi.fn().mockResolvedValue(stream(vi.fn(() => { throw new Error("boom"); })));
    expect(await revealLocalAddress(gum)).toEqual({ granted: true, kind: "video" });
  });
});
```

- [ ] **Step 2: Run to verify failure** → module not found.
- [ ] **Step 3: Implement** per Interfaces.
- [ ] **Step 4: Verify** — `pnpm test && pnpm exec tsc -b --noEmit && pnpm lint` → pass.
- [ ] **Step 5: Commit** — `git commit -m "feat(webrtc): add revealLocalAddress helper (camera permission → unhidden host candidates)"`

---

### Task 5: Wire expansion, watchdog, restart and diagnostics into `useWebRTC_v2`

**Files:**
- Create: `src/lib/webrtc/applyCandidates.ts`
- Create: `src/lib/webrtc/applyCandidates.test.ts`
- Modify: `src/hooks/useWebRTC_v2.ts` (types `:16-26`; ICE state handler `:200-262`; `initiateConnectionToPeer` `:325-383`; `handleOffer` `:431-458`; `handleAnswer` `:464-488`; `handleIceCandidate` `:491-508`; health scan `:749-756`; cleanup `:780-786`; return `:893-898`)

**Interfaces:**
- Produces (`applyCandidates.ts`):
  ```ts
  export interface CandidateSink { addIceCandidate(c: RTCIceCandidateInit): Promise<void> }
  export interface CandidateCounters { hiddenRemoteHost: number; guessesAdded: number }
  export function createCounters(): CandidateCounters;
  export async function addCandidateWithGuesses(pc: CandidateSink, init: RTCIceCandidateInit, counters: CandidateCounters): Promise<void>; // adds expandCandidate(init) in order; a rejected add is swallowed; counters updated (hidden +1 if mDNS host, guesses += number of guesses)
  export async function addSdpGuesses(pc: CandidateSink, sdp: string, counters: CandidateCounters): Promise<void>; // guessCandidates for each candidatesFromSdp(sdp); originals are NOT re-added
  ```
- Produces (hook return, added):
  ```ts
  stalledPeers: string[];
  retryPeer(peerId: string): void;                       // onManualRetry + restartIceForPeer
  revealAndRetry(): Promise<RevealResult>;               // revealLocalAddress(navigator.mediaDevices?.getUserMedia bound) then retryPeer for every stalled peer if granted
  getPeerDiagnostics(peerId: string): PeerDiagnostics | null;
  ```
  ```ts
  export interface PeerDiagnostics { iceState: RTCIceConnectionState; connectionState: RTCPeerConnectionState; hiddenRemoteHost: number; guessesAdded: number; restarts: number; phase: WatchdogPhase; localRevealed: boolean }
  ```
- `PeerConnectionState` gains `watchdog: WatchdogState` and `counters: CandidateCounters`. The hook keeps `localRevealedRef: boolean` (set when `revealAndRetry` is granted) and `stalledPeers: Set<string>` state.
- `restartIceForPeer(peerId)`: `state.pc.restartIce()`, set `state.isOfferer = true`, `createOffer` → `setLocalDescription` → send `offer` through signaling (same shape as `initiateConnectionToPeer`). The remote handles it via the existing offer path.
- A 1 000 ms interval (started in `initialize`, cleared in `cleanup`) runs `tick(state.watchdog, Date.now())` for every peer; `restart` → `restartIceForPeer`; `stall` → add to `stalledPeers`. `onIceState` is called from `oniceconnectionstatechange`; `connected`/`completed` also removes the peer from `stalledPeers`. `onRemoteDescription` is called after each successful `setRemoteDescription` in `handleOffer` and `handleAnswer`, followed by `addSdpGuesses(pc, desc.sdp, counters)` and the existing queue flush, which now uses `addCandidateWithGuesses`. `handleIceCandidate` uses `addCandidateWithGuesses` for the immediate path.
- Health scan treats `watchdog.phase === "stalled"` as not-broken (no automatic reconnect loop); `retryPeer` is the only way out besides a state change.

- [ ] **Step 1: Write the failing tests** in `src/lib/webrtc/applyCandidates.test.ts`

```ts
import { describe, it, expect, vi } from "vitest";
import { addCandidateWithGuesses, addSdpGuesses, createCounters } from "@/lib/webrtc/applyCandidates";
const mdns = { candidate: "candidate:1 1 udp 2113937151 abcd.local 61234 typ host generation 0", sdpMid: "0", sdpMLineIndex: 0 };
const ip = { candidate: "candidate:1 1 udp 2113937151 192.168.1.20 61234 typ host", sdpMid: "0", sdpMLineIndex: 0 };

describe("addCandidateWithGuesses", () => {
  it("adds the original then 19 guesses for an mDNS host candidate and counts them", async () => {
    const pc = { addIceCandidate: vi.fn().mockResolvedValue(undefined) }; const c = createCounters();
    await addCandidateWithGuesses(pc, mdns, c);
    expect(pc.addIceCandidate).toHaveBeenCalledTimes(20);
    expect(pc.addIceCandidate.mock.calls[0][0]).toBe(mdns);
    expect(pc.addIceCandidate.mock.calls[1][0].candidate).toContain(" 172.20.10.1 61234 ");
    expect(c).toEqual({ hiddenRemoteHost: 1, guessesAdded: 19 });
  });
  it("adds only the original for an IP candidate", async () => {
    const pc = { addIceCandidate: vi.fn().mockResolvedValue(undefined) }; const c = createCounters();
    await addCandidateWithGuesses(pc, ip, c);
    expect(pc.addIceCandidate).toHaveBeenCalledTimes(1); expect(c).toEqual({ hiddenRemoteHost: 0, guessesAdded: 0 });
  });
  it("keeps going when one add rejects", async () => {
    const pc = { addIceCandidate: vi.fn().mockRejectedValueOnce(new Error("bad")).mockResolvedValue(undefined) };
    await expect(addCandidateWithGuesses(pc, mdns, createCounters())).resolves.toBeUndefined();
    expect(pc.addIceCandidate).toHaveBeenCalledTimes(20);
  });
});

describe("addSdpGuesses", () => {
  it("adds guesses, not originals, for mDNS candidates embedded in SDP", async () => {
    const sdp = `v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:0\r\na=${mdns.candidate}\r\na=${ip.candidate}\r\n`;
    const pc = { addIceCandidate: vi.fn().mockResolvedValue(undefined) }; const c = createCounters();
    await addSdpGuesses(pc, sdp, c);
    expect(pc.addIceCandidate).toHaveBeenCalledTimes(19);
    expect(pc.addIceCandidate.mock.calls.every(([x]) => !x.candidate.includes(".local"))).toBe(true);
    expect(c).toEqual({ hiddenRemoteHost: 1, guessesAdded: 19 });
  });
});
```

- [ ] **Step 2: Run to verify failure** → module not found.
- [ ] **Step 3: Implement `src/lib/webrtc/applyCandidates.ts`** per Interfaces, on top of Task 1's exports.
- [ ] **Step 4: Run tests to verify they pass** — `pnpm test src/lib/webrtc/applyCandidates.test.ts` → PASS.
- [ ] **Step 5: Wire the hook** as described in Interfaces. Keep the existing perfect-negotiation code intact; `restartIceForPeer` is a new `useCallback` placed next to `initiateConnectionToPeer` and exposed through `reconnectPeerRef`-style ref if needed by the tick interval. Add `PeerDiagnostics` to `src/types/webrtc.ts`.
- [ ] **Step 6: Verify** — `pnpm test && pnpm exec tsc -b --noEmit && pnpm lint && pnpm build` → all pass. Then `pnpm dev`, open two tabs on `http://localhost:5173` with the same session hash, confirm in the console that both connect and that no `Failed to add ICE candidate` error is logged for the synthesized candidates (a harmless failed pair is fine; an *exception* on add is not).
- [ ] **Step 7: Commit** — `git add src/lib/webrtc/applyCandidates.ts src/lib/webrtc/applyCandidates.test.ts src/hooks/useWebRTC_v2.ts src/types/webrtc.ts && git commit -m "feat(webrtc): hotspot guess candidates, stall watchdog with one ICE restart, reveal-and-retry API"`

---

### Task 6: UI — help card, peer "Can't reach" state, honest status copy

**Files:**
- Create: `src/components/connection/ConnectionHelpCard.tsx`
- Modify: `src/components/peer/PeerAvatar.tsx:22-30` (props), `:225-240` (label)
- Modify: `src/components/peer/PeerNetwork.tsx:27`, `:191`, `:204-213` (pass `isStalled`)
- Modify: `src/components/connection/ConnectionStatus.tsx` (add `serverState` prop and line)
- Modify: `src/App.tsx:68-73` (destructure new hook values), `:362-365` (send-guard toast), `:553` (ConnectionStatus props), `:581-600` (render help card under `PeerNetwork`)

**Interfaces:**
- `ConnectionHelpCard` props:
  ```ts
  { peerName: string; diagnostics: PeerDiagnostics | null; onReveal: () => Promise<RevealResult>; onRetry: () => void }
  ```
  Renders a shadcn `Card` with: title `Can't reach {peerName} directly.`; body `This happens on phone hotspots, which hide device addresses. Allow camera access on either device so the browser can share its local address. The camera turns off immediately and nothing is recorded.`; buttons `Allow camera and retry` (primary; disabled while pending) and `Try again` (outline); a `Details` disclosure (native `<details>`) listing `ICE: {iceState}`, `Hidden peer addresses: {hiddenRemoteHost}`, `Guesses tried: {guessesAdded}`, `Restarts: {restarts}`, `Local address revealed: yes|no`. After `onReveal` resolves `{granted:false}` show inline, in `text-destructive text-xs`: `Camera not allowed. Try on the other device, or join a Wi‑Fi router instead.` (for `denied`) or `No camera or microphone available here. Try on the other device.` (for `unavailable`/`unsupported`).
- `PeerAvatar` gains `isStalled?: boolean`. Label precedence: `isReady` → existing; else `isStalled` → `Can't reach` in `text-orange-500`, status dot `bg-orange-500`, title `Can't reach directly — see help below`; else existing `Connecting…`.
- `PeerNetwork` gains `stalledPeers?: string[]` and passes `isStalled={stalledPeers.includes(peer.id)}`.
- `ConnectionStatus` gains `serverState: "online" | "reconnecting"`; the popover gets a first line `Server: online` / `Server: reconnecting…` (icon `Wifi` green when online, `text-yellow-500` when reconnecting). The `peerCount` line stays. `App` maps `connectionState === "connected"` → `online`, else `reconnecting`.
- `App.handleSend`: when `!isPeerReady(selectedPeerId)` and `stalledPeers.includes(selectedPeerId)` → `toast.info(\`${peerName} isn't reachable yet — see the help card below\`)`; otherwise existing toast.
- `App` renders `<ConnectionHelpCard>` for the first stalled peer directly below `PeerNetwork` (same column, `mt-4`), only when `stalledPeers.length > 0`.

- [ ] **Step 1: Implement the four component changes and the App wiring** exactly as in Interfaces (no unit tests for presentational code in this repo; the behaviour under them is tested in Tasks 2, 4, 5).
- [ ] **Step 2: Verify** — `pnpm exec tsc -b --noEmit && pnpm lint && pnpm build` → pass.
- [ ] **Step 3: Manual check in the browser** — `pnpm dev`, two tabs: avatar shows `Connected`; header popover shows `Server: online`. Temporarily set `STALL_BUDGET_MS` to `2_000` in a scratch edit, reload one tab with DevTools "Offline" after signaling connects to force a stall: avatar shows `Can't reach`, help card appears, `Try again` re-offers, `Allow camera and retry` prompts and then (after re-enabling network) the card disappears once connected. Revert the scratch edit (`git checkout src/lib/webrtc/connectionWatchdog.ts`).
- [ ] **Step 4: Commit** — `git add src/components/connection/ConnectionHelpCard.tsx src/components/connection/ConnectionStatus.tsx src/components/peer/PeerAvatar.tsx src/components/peer/PeerNetwork.tsx src/App.tsx && git commit -m "feat(ui): connection help card with camera fallback; 'Can't reach' peer state; honest server status"`

---

### Task 7: Device test script, spec follow-up, branch wrap-up

**Files:**
- Create: `docs/superpowers/specs/2026-10-19-hotspot-connectivity-test.md`
- Modify: `docs/superpowers/specs/2026-10-17-sync-v2-design.md` (§3 table: add a row; §15 item 1: add the hotspot sub-case as resolved by this design)

**Interfaces:** none.

- [ ] **Step 1: Write the manual test script** with these scenarios, each with steps and a pass condition:
  1. iPhone hotspot + Linux laptop client, laptop opens the session first, iPhone joins by QR: avatar reaches `Connected` within 15 s without any prompt; send 5 photos iPhone → laptop and 5 laptop → iPhone; each shows progress within 2 s of pressing send.
  2. Same, but iPhone opens first and laptop joins.
  3. Android hotspot + laptop client (expect: either automatic connect, or `Can't reach` within ~25 s followed by a successful connect after `Allow camera and retry` on **either** device).
  4. Both devices on a normal router (regression): `Connected` within 5 s, 50 MB file both ways.
  5. Mid-send failure: start a 200 MB send, turn Wi‑Fi off on the receiver; sender shows `Connection lost` or `Transfer stalled` within 15 s and the Send button is usable again.
  6. Help card copy and `Details` values match the spec; `Try again` re-offers (webrtc-internals shows a new `setLocalDescription`).
  Record for each: browser versions, pass/fail, and the `Details` readout on failure.
- [ ] **Step 2: Add the sync v2 spec row** under §3: `| Phone hotspots (iOS Personal Hotspot verified; Android likely) do not answer mDNS on the tethering interface, so mDNS-hidden host candidates never resolve and same-NAT srflx pairs do not hairpin. | Add predictable hotspot addresses as extra remote candidates; offer camera permission to reveal real addresses when stalled. See 2026-10-19-hotspot-connectivity-design.md. |` and append to §15 item 1: `Hotspot sub-case diagnosed 2026-10-19; handled by the hotspot-connectivity design.`
- [ ] **Step 3: Full verification** — `pnpm test && pnpm exec tsc -b --noEmit && pnpm lint && pnpm build` → all pass.
- [ ] **Step 4: Commit** — `git add docs/ && git commit -m "docs: hotspot connectivity device test script; note hotspot mDNS constraint in sync v2 spec"`
- [ ] **Step 5: Push the branch** — `git push -u origin feat/hotspot-connectivity` so Vercel produces a preview URL for the real-device test. Report the preview URL and the test script path.
