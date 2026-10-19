# Hotspot Connectivity — Design

Status: approved by owner ("go ahead", 2026-10-19; design calls made by Claude) · Date: 2026-10-19 · Scope: the existing Drop feature (`useWebRTC_v2`, `useFileTransfer`). Sync v2 inherits the same modules.

## 1. Intent

Two of the owner's devices share one phone's hotspot: the phone is the access point and the laptop is its client. Butterfly Drop shows "Connected" (the signaling socket) but the WebRTC link never opens, and a send from the phone sits on "Preparing transfer…" forever. The owner wants file sharing to work over a hotspot with no relay, and is happy for bugs found along the way to be fixed.

## 2. Diagnosis (verified 2026-10-19 on the owner's laptop, Linux, Brave 153, tethered to an iPhone running iOS 18)

| Observation | Evidence |
|---|---|
| Laptop is on `172.20.10.4/28`, gateway `172.20.10.1` (iPhone). Unicast works both ways. | `ip addr`, `ping 172.20.10.1`, DNS over UDP answered by `172.20.10.1:53`. |
| The iPhone never answers mDNS on the hotspot interface, neither multicast nor unicast to `172.20.10.1:5353`. No mDNS traffic from it is seen in 6 s. Avahi on the laptop is healthy on that interface; no firewall (ufw disabled). | Raw mDNS probes, `avahi-resolve-address`, `avahi-browse`, journal. |
| Chrome and Safari replace host-candidate IPs with `<uuid>.local` names. The laptop therefore cannot resolve the iPhone's host candidates, and vice versa. | webrtc-internals dump: all pairs `waiting`, `transport iceState=checking dtlsState=new`, data channel `connecting`. |
| Both devices' server-reflexive candidates sit behind the same carrier NAT, which does not hairpin. | Same dump; srflx pairs never succeeded. |
| The iPhone's trickle candidates arrived 60 s late (Safari backgrounded while picking photos). The app then did an ICE restart at 67 s, which again had nothing to work with. | Dump timeline 2:44:10 → 2:45:09 → 2:45:17. |
| Browsers reveal real host IPs when the origin holds camera or microphone permission (Chromium: permission; WebKit: after a successful `getUserMedia`, per document, reset on reload). | discuss-webrtc PSA on mDNS (2019), WebKit r226804, W3C webrtc-extensions issue 87. |
| The sender's drain wait polls `bufferedAmount` forever and never checks channel or connection state, so a send on a half-dead channel hangs on "Preparing transfer…". | `src/hooks/useFileTransfer.ts` `waitForBuffer`. |

Root cause of the connection failure: no resolvable direct path. Root cause of the hang: no exit condition in the send loop.

## 3. Goals, non-goals, anti-goals

**Goals**
1. Phone-as-hotspot + laptop-as-client connects directly, at Wi‑Fi speed, with no user action on iPhone hotspots and most Android hotspots.
2. When the automatic path cannot work, the app says so within ~12 s and offers a one-tap fix that works on every browser (camera permission), instead of "Connecting…" forever.
3. A send never hangs: a dead or stalled channel surfaces "Connection lost" within seconds, and the UI shows real progress from the first chunk.
4. Status copy never says "Connected" for a peer that cannot receive data.
5. Everything above is covered by unit tests that run in Vitest without a browser; the real-device check is a scripted manual test.

**Non-goals**
- TURN/relay. Cross-network traffic stays unpromised.
- Changing the signaling server.
- Sync v2 work beyond reusing these modules.

**Anti-goals**
- Asking for camera permission before the automatic path has been tried.
- Any extra candidate that could connect to the wrong peer (impossible by ICE credentials, but the design must not weaken that).
- Blocking UI while connecting.

## 4. Mechanism

### 4.1 Hotspot guess candidates (automatic path)

For every remote ICE candidate whose address ends in `.local` and whose type is `host` and transport is `udp`, the app adds the original candidate **and** a set of synthesized copies with the address replaced by a predictable hotspot address, keeping the port, component, protocol, ufrag and generation. ICE connectivity checks carry the peer's ICE credentials, so a wrong address simply fails; a right one succeeds, and the far side learns our address as a peer-reflexive candidate from the first probe. Only one direction needs a hit.

Guess list, in priority order (my call; a pure constant, easy to extend):

| Address | Why |
|---|---|
| `172.20.10.1` | iOS Personal Hotspot gateway (fixed on every iOS version) |
| `172.20.10.2`–`172.20.10.14` | iOS hotspot client range (/28): covers the case where *we* are the iPhone and the peer is a client |
| `192.168.43.1` | Android tethering gateway up to Android 10 and many OEM builds |
| `192.168.137.1` | Windows Mobile Hotspot |
| `10.42.0.1` | Linux NetworkManager hotspot |
| `192.168.2.1` | macOS Internet Sharing |

Android 11+ randomizes the hotspot subnet; that case falls through to §4.3. Guessing the whole 192.168.0.0/16 is rejected (256+ pairs, 10 s+ of checks, noisy).

Details:
- Synthesized candidates get a distinct foundation (`<orig>h<n>`) and priority `orig − 1 − n` so the real mDNS pair, when resolvable, is tried first and ICE can tell pairs apart.
- Candidates can arrive two ways: trickled (`ice-candidate` messages) and embedded in the remote SDP (`a=candidate:` lines, which happen with `iceCandidatePoolSize: 10`). Both paths feed the expander; for SDP-embedded ones only the synthesized copies are added after `setRemoteDescription`.
- Applied to queued candidates too (the pre-remote-description queue).
- Module: `src/lib/webrtc/hotspotCandidates.ts` exporting `isMdnsHostCandidate`, `expandCandidate(init): RTCIceCandidateInit[]`, `candidatesFromSdp(sdp): RTCIceCandidateInit[]`, and the `HOTSPOT_GUESSES` constant. Pure functions, no DOM.

### 4.2 Stall detection and restart

Per peer, the app records when the remote description was set. A pure state machine (`src/lib/webrtc/connectionWatchdog.ts`, injected clock) decides:
- `checking` or `new` for 12 s with no success → one ICE restart (`pc.restartIce()` + renegotiate through the existing offer path). Guess candidates are re-applied for the new generation.
- Still not connected 12 s after the restart → status `stalled` for that peer. No further automatic restarts; the UI takes over (§4.3). A later candidate or state change that reaches `connected` clears `stalled`.
- `disconnected` keeps the existing 5 s debounce. `failed` keeps the existing reconnect **unless the peer is `stalled`**, in which case nothing automatic happens until the user presses Try again or Allow camera and retry.

The existing 30 s health scan stays and skips `stalled` peers; Try again and Allow camera and retry rebuild the connection from scratch.

### 4.3 Reveal-address fallback (camera permission)

When any peer is `stalled`, a `ConnectionHelpCard` appears under the peer network:

> **Can't reach *iPhone* directly.** This happens on phone hotspots, which hide device addresses. Allow camera access on either device so the browser can share its local address. The camera turns off immediately and nothing is recorded.
> [Allow camera and retry]  [Try again]  [Details ▾]

- "Allow camera and retry" calls `navigator.mediaDevices.getUserMedia({ video: true })`, falling back to `{ audio: true }` if video is unavailable, stops every track at once, then restarts ICE for every stalled peer in the same document. On Chromium the permission alone switches off mDNS; on WebKit the successful capture does, until reload.
- Denied or unavailable → inline message "Camera not allowed. Try on the other device, or join a Wi‑Fi router instead."
- "Try again" → ICE restart for stalled peers.
- "Details" shows ICE state, how many host candidates are hidden (`.local`), how many guesses were tried, and whether local candidates are revealed. This is the information the owner needs to report a failure.

### 4.4 Send loop hardening

In `useFileTransfer`:
- `waitForBuffer(dc)` rejects with `Connection lost` when `dc.readyState !== "open"`, and with `Transfer stalled` when `bufferedAmount` has not decreased for 10 s. It listens for `close` and `error` on the channel as well as `bufferedamountlow`.
- `sendFiles` sets `sendProgress` to 0 % immediately after the metadata frame so the panel shows file name and size instead of "Preparing transfer…" (that label stays only for the metadata send itself).
- The chunk loop checks the peer connection's `connectionState` (passed in, or read via `dc`'s owning connection through a small accessor) in addition to `readyState`.
- Errors clear `isSending` and surface through the existing `sendError` toast path.

### 4.5 Status honesty

- `ConnectionStatus` (header) labels the signaling socket as **Server: online / reconnecting**, never "Connected".
- The peer avatar's three states become: **Connected** (data channel open), **Connecting…** (first 12 s / during restart), **Can't reach** (stalled; links to the help card).
- The `App.handleSend` guard already blocks sending when not ready; its toast copy becomes "iPhone isn't reachable yet — see the help card below" when stalled.

## 5. Testing

Vitest is added (`vitest`, `@vitest/coverage-v8` optional, `jsdom` only for the hook test). Scripts: `test`, `test:watch`; CI runs `pnpm test` before build.

Unit tests (no browser):
- `hotspotCandidates`: mDNS detection, expansion count and ordering, priority/foundation rewriting, non-mDNS and non-UDP and srflx candidates untouched, SDP candidate extraction, IPv6 and malformed candidate strings ignored.
- `connectionWatchdog`: timeline tests with a fake clock for restart-once, stalled-after-second-window, clear-on-connected, no-restart-when-connected-early.
- `waitForBuffer`: fake `RTCDataChannel` object; resolves on drain, rejects on close, rejects on 10 s no-progress, cleans up listeners.
- `useWebRTC_v2` candidate path: mocked `RTCPeerConnection` records `addIceCandidate` calls; asserts guesses are added for trickled and SDP-embedded `.local` candidates, and not for IP candidates.

Manual device script (`docs/superpowers/specs/2026-10-19-hotspot-connectivity-test.md`, written with the plan): iPhone hotspot + laptop client, Android hotspot + laptop client, both on a router (regression), camera fallback on each side, send 5 photos each direction, kill Wi‑Fi mid-send and confirm "Connection lost" within 15 s.

## 6. Code organisation

```
src/lib/webrtc/hotspotCandidates.ts      pure: detection, expansion, SDP parsing, guess list
src/lib/webrtc/connectionWatchdog.ts     pure: per-peer stall state machine
src/lib/webrtc/revealLocalAddress.ts     getUserMedia → stop tracks; returns {granted, reason}
src/hooks/useWebRTC_v2.ts                wires expander, watchdog, stalled set, restartIce path
src/hooks/useFileTransfer.ts             waitForBuffer with exits; early progress
src/components/connection/ConnectionHelpCard.tsx
src/components/connection/ConnectionStatus.tsx   copy change
src/components/peer/PeerAvatar.tsx       third state
src/App.tsx                              renders help card; send-guard copy
vitest.config.ts, package.json, .github workflow
```

## 7. Decisions made (do not reopen without the owner)

- No TURN. Hotspot support is direct-path only.
- Guess list is fixed and small (≈18 addresses); Android random subnets rely on the camera fallback.
- Camera permission is offered only after the automatic path has stalled, never pre-emptively.
- Stall budget: 12 s, one automatic restart, then user-driven.
- Send stall budget: 10 s of no buffer drain.

## 8. Left to the builder

Exact candidate-string parsing (use `RTCIceCandidate` fields where available, string fallback for SDP lines); how `restartIce` renegotiation threads through the polite/impolite offer logic; help card visual design within the existing shadcn/Tailwind style; whether `ConnectionStatus` already has a tooltip to carry the "Server" wording; jsdom vs node environment split in the Vitest config.

## 9. Follow-ups outside this scope

- Add this constraint to `2026-10-17-sync-v2-design.md` §3 (mDNS absent on phone hotspots; guess list + reveal fallback are the answer) and close §15 item 1's "hotspot" sub-case.
- Consider a server-side pong-driven idle reaper so a frozen client socket is dropped and rebuilt faster.
