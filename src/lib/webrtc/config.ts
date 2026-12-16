import type { WebRTCConfig } from "@/types/webrtc";
import { SIGNALING_URL } from "@/lib/signalingConfig";

/**
 * WebRTC peer connection configuration.
 *
 * Ice server strategy:
 *  - Cloudflare TURN (fetched from signaling server) — primary, battle-tested
 *  - ExpressTURN (from env vars) — fallback if Cloudflare is unreachable
 *  - Google / Cloudflare STUN — for direct candidates on LAN
 *
 * iceCandidatePoolSize: pre-gathers candidates before negotiation starts so
 * the first offer/answer round-trip can include candidates immediately,
 * reducing connection setup time noticeably on mobile.
 *
 * bundlePolicy "max-bundle": all media/data tracks share a single transport,
 * which means fewer ICE component pairs to check and faster connection.
 *
 * rtcpMuxPolicy "require": RTCP is multiplexed onto the RTP port — halves
 * the number of ports that need to be opened through the NAT.
 */
// Optional TURN server from environment (set VITE_TURN_SERVER, VITE_TURN_USERNAME,
// VITE_TURN_CREDENTIAL in Vercel / .env.local for a fallback TURN relay).
const envTurnServers: RTCIceServer[] = (() => {
  const url = import.meta.env.VITE_TURN_SERVER as string | undefined;
  const username = import.meta.env.VITE_TURN_USERNAME as string | undefined;
  const credential = import.meta.env.VITE_TURN_CREDENTIAL as string | undefined;
  if (url && username && credential) return [{ urls: url, username, credential }];
  return [];
})();

/**
 * Cloudflare TURN credentials fetched from the signaling server.
 * Cached in-memory for the session; refreshed on next page load.
 */
let cloudflareTurnServers: RTCIceServer[] = [];
let cloudflareFetchPromise: Promise<RTCIceServer[]> | null = null;

async function fetchCloudflareTurnServers(): Promise<RTCIceServer[]> {
  // Reuse in-flight request if one is already pending
  if (cloudflareFetchPromise) return cloudflareFetchPromise;
  if (cloudflareTurnServers.length > 0) return cloudflareTurnServers;

  // Convert WebSocket URL to HTTP(S) for the fetch
  const httpUrl = SIGNALING_URL.replace(/^ws/, "http");

  cloudflareFetchPromise = (async () => {
    try {
      const response = await fetch(`${httpUrl}/turn-credentials`);
      if (!response.ok) {
        console.warn(`[TURN] Cloudflare fetch failed: ${response.status}`);
        return [];
      }
      const data = (await response.json()) as { iceServers?: RTCIceServer | RTCIceServer[] };
      if (!data.iceServers) return [];
      // Cloudflare returns a single object; normalize to array
      const servers = Array.isArray(data.iceServers) ? data.iceServers : [data.iceServers];
      cloudflareTurnServers = servers;
      console.log(`[TURN] Loaded ${servers.length} Cloudflare TURN server(s)`);
      return servers;
    } catch (error) {
      console.warn("[TURN] Cloudflare fetch error:", error);
      return [];
    } finally {
      cloudflareFetchPromise = null;
    }
  })();

  return cloudflareFetchPromise;
}

// Kick off the fetch immediately so credentials are ready before any
// RTCPeerConnection is created (initial React mount takes >1s typically).
void fetchCloudflareTurnServers();

// Open Relay Project — Metered's public free TURN relay (no signup required).
// Credentials are intentionally public; usage is rate-limited per their fair-use policy.
const openRelayServers: RTCIceServer[] = [
  {
    urls: "stun:openrelay.metered.ca:80",
  },
  {
    urls: "turn:openrelay.metered.ca:80",
    username: "openrelayproject",
    credential: "openrelayproject",
  },
  {
    urls: "turn:openrelay.metered.ca:443",
    username: "openrelayproject",
    credential: "openrelayproject",
  },
  {
    urls: "turns:openrelay.metered.ca:443",
    username: "openrelayproject",
    credential: "openrelayproject",
  },
];

/**
 * Build the iceServers list, preferring Cloudflare TURN when available.
 * Order: Cloudflare TURN (primary) → ExpressTURN env (fallback) → Open Relay →
 * then STUN for direct candidates.
 */
function buildIceServers(): RTCIceServer[] {
  const servers: RTCIceServer[] = [
    // Google STUN — two separate anycast clusters for redundancy
    {
      urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"],
    },
    {
      urls: ["stun:stun2.l.google.com:19302", "stun:stun3.l.google.com:19302"],
    },
    // Cloudflare STUN — different network path, good global coverage
    { urls: "stun:stun.cloudflare.com:3478" },
  ];

  // Prefer Cloudflare TURN (loaded asynchronously, may be empty on first call)
  if (cloudflareTurnServers.length > 0) {
    servers.push(...cloudflareTurnServers);
  }

  // Fallback: ExpressTURN from env vars
  if (envTurnServers.length > 0) {
    servers.push(...envTurnServers);
  }

  // Last-ditch fallback: Open Relay Project (unreliable but free)
  if (cloudflareTurnServers.length === 0 && envTurnServers.length === 0) {
    servers.push(...openRelayServers);
  }

  return servers;
}

export const defaultWebRTCConfig: WebRTCConfig = {
  iceServers: buildIceServers(),
};

/**
 * Full RTCConfiguration used when creating peer connections.
 * Extends the base ICE servers with transport-level optimisations.
 */
export const rtcConfiguration: RTCConfiguration = {
  ...defaultWebRTCConfig,
  /**
   * Pre-gather 10 ICE candidates in the background as soon as the
   * RTCPeerConnection is created.  When createOffer() is called the
   * candidates are already available, so they travel in the first
   * signaling round-trip instead of trickling in afterwards.
   */
  iceCandidatePoolSize: 10,
  /**
   * Negotiate all tracks/channels over a single DTLS transport.
   * Fewer ICE component pairs → faster candidate checking.
   */
  bundlePolicy: "max-bundle",
  /**
   * Require RTCP multiplexing — halves the number of UDP ports that must
   * be punched through the NAT.
   */
  rtcpMuxPolicy: "require",
};

/**
 * Create an RTCPeerConnection with the optimised configuration.
 * Pass a partial override to customise for specific use-cases (e.g. tests).
 */
export function createPeerConnection(
  override?: Partial<RTCConfiguration>,
): RTCPeerConnection {
  // Rebuild iceServers on each call so we pick up Cloudflare TURN creds as
  // soon as they finish loading from /turn-credentials (async on page load).
  const config: RTCConfiguration = {
    ...rtcConfiguration,
    iceServers: buildIceServers(),
    ...(override ?? {}),
  };
  return new RTCPeerConnection(config);
}

/**
 * Create a reliable, ordered data channel for file transfer.
 *
 * "ordered: true"  — chunks arrive in sequence; no need for sequence-number
 *                    reassembly in the application layer.
 * No maxRetransmits / maxPacketLifeTime — defaults to TCP-like reliable mode.
 */
export function createDataChannel(
  peerConnection: RTCPeerConnection,
  label: string = "file-transfer",
): RTCDataChannel {
  return peerConnection.createDataChannel(label, {
    ordered: true,
    // Omitting maxRetransmits and maxPacketLifeTime keeps the channel in
    // fully-reliable mode (equivalent to TCP semantics over SCTP).
  });
}
