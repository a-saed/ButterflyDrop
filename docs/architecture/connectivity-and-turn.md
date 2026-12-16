# Connectivity & TURN

How Butterfly Drop establishes peer-to-peer connections across different
network conditions.

## TL;DR

- **Same LAN** → direct WebRTC P2P (no server bandwidth used, WiFi speed)
- **Different networks / mobile hotspot** → relay through Cloudflare TURN
- **Cloudflare TURN unreachable** → fallback to ExpressTURN (env vars)

## The hotspot problem (why TURN exists)

iOS Personal Hotspot and Android tethering use **carrier-grade NAT** — a
multi-level NAT that does not hairpin, meaning two devices behind the same
carrier cannot connect directly even when they're on the same hotspot.
mDNS `.local` candidates (the default host candidate on Chromium) also
never resolve on cellular networks.

This is fundamental to mobile networks. Every WebRTC app (Google Meet,
Zoom, Discord, FaceTime) solves it the same way: a TURN relay.

## ICE server layering

The client builds its `iceServers` list in this order:

1. **STUN** (always included) — Google + Cloudflare anycast endpoints
2. **Cloudflare TURN** (primary) — fetched from `/turn-credentials` on load
3. **ExpressTURN** (fallback) — if Cloudflare unreachable, from Vite env vars
4. **Open Relay** (last ditch) — only if both above fail; unreliable

See `src/lib/webrtc/config.ts` → `buildIceServers()`.

## Cloudflare TURN flow

Cloudflare uses **short-lived credentials** generated via their REST API.
Exposing the API token to the browser would let anyone burn through the
account's quota, so the signaling server acts as a credential broker:

```
┌─────────┐   1. GET /turn-credentials    ┌─────────────────────┐
│ Browser │ ───────────────────────────▶  │ Signaling Server    │
│         │                                │ (Render)            │
│         │ ◀──── 2. iceServers JSON ───── │                     │
└─────────┘                                └──────────┬──────────┘
                                                      │ 3. POST generate-ice-servers
                                                      │    Authorization: Bearer <token>
                                                      ▼
                                           ┌─────────────────────┐
                                           │ Cloudflare Realtime │
                                           │ TURN API            │
                                           └─────────────────────┘
```

- Server caches credentials for 23h (TTL is 24h, 1h margin for refresh)
- Client fetches once on module load, before any `RTCPeerConnection` created
- If server returns 503, client falls back to ExpressTURN automatically

## Required env vars

### Render (signaling server)

| Key | Where to get it |
|---|---|
| `CLOUDFLARE_TURN_KEY_ID` | Cloudflare dashboard → Realtime → TURN Server → your app's ID |
| `CLOUDFLARE_TURN_API_TOKEN` | Cloudflare → Manage API tokens → Realtime:Edit permission |

### Vercel (frontend, fallback only)

| Key | Value / where to get it |
|---|---|
| `VITE_TURN_SERVER` | e.g. `turn:free.expressturn.com:3478` |
| `VITE_TURN_USERNAME` | from ExpressTURN dashboard |
| `VITE_TURN_CREDENTIAL` | from ExpressTURN dashboard |

> **Important:** Vercel env vars must be type **Config** not **Secret**.
> The `VITE_` prefix means Vite inlines them into the client bundle, which is
> intentional — TURN credentials must be in the browser to work. The "Secret"
> type prevents inlining, which would break TURN silently.

## Verifying TURN works

```bash
# Server endpoint
curl https://butterfly-drop-signaling.onrender.com/turn-credentials
# Expect: JSON with iceServers array containing turn.cloudflare.com URLs

# Browser-side verification
# 1. Open https://butterfly-drop.vercel.app on two devices
# 2. Open chrome://webrtc-internals in a new tab
# 3. Find the active connection → "Selected Candidate Pair"
# 4. When connected via hotspot, type should be `relay` with turn.cloudflare.com as the URL
# 5. When on LAN, type should be `host` or `srflx` (direct, no relay)
```

## Debugging "Connected → Connecting" loops

**First rule:** verify TURN works before changing WebRTC code.

1. Fetch `/turn-credentials` — if it 503s, Render env vars are missing
2. Check `chrome://webrtc-internals` `onicecandidateerror` events — these are
   TURN failures (401 = bad credentials, 701 = unreachable)
3. Only after confirming TURN works, investigate code

Historically: many "fixes" were attempted (hotspot detection, ACK protocol,
force-relay-on-mobile) that didn't help, because the real problem was the
previous free TURN provider being unreliable. Replacing TURN with Cloudflare
solved it immediately.

## Expected speeds

| Scenario | Typical speed |
|---|---|
| Same LAN (direct) | 50–100+ MB/s (WiFi-limited) |
| Same-carrier hotspot (relay) | 1–5 MB/s (cellular upload-limited) |
| Cross-network (relay) | Bottlenecked by slower side's upload |

The relay adds latency (~20-100ms depending on Cloudflare edge proximity)
but does NOT meaningfully affect bandwidth. Hotspot slowness is almost
entirely from cellular upload speeds, not TURN overhead.

## Cost

Cloudflare Realtime TURN: **1 TB/month free**, then $0.05/GB.
For a personal file-transfer app this is effectively free forever.
