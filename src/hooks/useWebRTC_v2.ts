import { useEffect, useRef, useCallback, useState } from "react";
import { createPeerConnection, createDataChannel } from "@/lib/webrtc/config";
import { SignalingClient } from "@/services/signaling";
import { useSession } from "@/contexts/SessionContext";
import { useConnection } from "@/contexts/ConnectionContext";
import {
  getDeviceName,
  detectDeviceType,
  generatePeerId,
} from "@/lib/deviceUtils";
import type { PeerDiagnostics, SignalingMessage } from "@/types/webrtc";
import {
  addCandidateWithGuesses,
  addSdpGuesses,
  createCounters,
  type CandidateCounters,
} from "@/lib/webrtc/applyCandidates";
import {
  createWatchdog,
  onIceState,
  onRemoteDescription,
  tick,
  type WatchdogState,
} from "@/lib/webrtc/connectionWatchdog";
import {
  revealLocalAddress,
  type RevealResult,
} from "@/lib/webrtc/revealLocalAddress";
import { parseCandidate } from "@/lib/webrtc/hotspotCandidates";
import { SIGNALING_URL } from "@/lib/signalingConfig";
import { HotspotDetector } from "@/lib/webrtc/hotspotDetector";

// ─── Types ────────────────────────────────────────────────────────────────────

interface PeerConnectionState {
  pc: RTCPeerConnection;
  dataChannel: RTCDataChannel | null;
  isConnected: boolean;
  isOfferer: boolean;
  iceCandidateQueue: RTCIceCandidateInit[];
  /** Messages buffered before the app-level handler is registered. */
  messageQueue: MessageEvent[];
  hasMessageHandler: boolean;
  /** True while a local offer is being created/applied (perfect negotiation). */
  makingOffer: boolean;
  /** ICE stall watchdog (auto-restart once, then mark stalled). */
  watchdog: WatchdogState;
  /** Counts of hidden (mDNS) remote host candidates and synthesized guesses. */
  counters: CandidateCounters;
  /** True once this PeerConnection gathered a host candidate with a real IP. */
  localRevealed: boolean;
  /** True when this PeerConnection was built with iceTransportPolicy "relay". */
  forceRelay: boolean;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Returns true when the connection is fully established and healthy. */
function isConnectionHealthy(state: PeerConnectionState): boolean {
  const { pc } = state;
  return (
    (pc.connectionState === "connected" ||
      pc.iceConnectionState === "connected" ||
      pc.iceConnectionState === "completed") &&
    state.dataChannel?.readyState === "open"
  );
}

/** Returns the `a=fingerprint:` value of an SDP, or null when absent. */
function sdpFingerprint(sdp: string | undefined): string | null {
  const m = /^a=fingerprint:(.+)$/m.exec(sdp ?? "");
  return m ? m[1].trim() : null;
}

/**
 * Returns true when a connection exists in the map but is clearly broken and
 * should be torn down and re-established.
 */
function isConnectionBroken(state: PeerConnectionState): boolean {
  const { pc } = state;
  return (
    pc.connectionState === "failed" ||
    pc.connectionState === "closed" ||
    pc.iceConnectionState === "failed" ||
    pc.iceConnectionState === "closed"
  );
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

/**
 * useWebRTC
 *
 * Manages the full WebRTC lifecycle:
 *  - Connects to the signaling server and joins the session
 *  - Auto-establishes peer connections when remote peers appear
 *  - Implements the "perfect negotiation" pattern to handle offer glare
 *  - Debounces transient ICE "disconnected" events (5 s grace) so the UI
 *    doesn't flicker yellow during brief network hiccups
 *  - Falls back to self-initiation when the "polite" peer hasn't received an
 *    offer within 6 s (covers the case where the first message was lost)
 *  - Runs a periodic health scan every 30 s to re-initiate broken connections
 *  - Cleans up all resources deterministically when the session ends
 *
 * ⚠️  This hook must be instantiated exactly ONCE via <WebRTCProvider>.
 *     Do NOT call useWebRTC() directly in components or other hooks — use
 *     useWebRTCContext() instead to share the single instance.
 */
export function useWebRTC() {
  const {
    session,
    setIsConnected: setSessionConnected,
    setPeers,
    setMyPeerId,
  } = useSession();
  const { setConnectionState, setError: setConnectionError } = useConnection();

  // ─── Refs ───────────────────────────────────────────────────────────────────

  /** Map of peerId → per-peer WebRTC state. */
  const peerConnectionsRef = useRef<Map<string, PeerConnectionState>>(
    new Map(),
  );
  const [readyPeers, setReadyPeers] = useState<Set<string>>(new Set());
  /** Peers whose ICE checking stalled even after the automatic restart. */
  const [stalledPeers, setStalledPeers] = useState<Set<string>>(new Set());
  /** Mirror of `stalledPeers` so async callbacks read the current set. */
  const stalledPeersRef = useRef<Set<string>>(new Set());
  /** True once the user granted the camera-permission address reveal. */
  const localRevealedRef = useRef(false);

  const signalingRef = useRef<SignalingClient | null>(null);

  // Stable device identity — generated/retrieved from localStorage once.
  const peerIdRef = useRef<string>(generatePeerId());
  const deviceNameRef = useRef<string>(getDeviceName());
  const deviceTypeRef = useRef<string>(detectDeviceType());

  /** Prevents initialize() from running more than once per session. */
  const hasInitializedRef = useRef(false);
  /**
   * Tracks the last session ID we acted on so the main useEffect only fires
   * when the *value* of the session ID changes, not when the session object
   * reference is replaced.
   */
  const previousSessionIdRef = useRef<string | null>(null);

  /**
   * Ref-stored callback for reconnecting to a peer.
   * Stored as a ref to break the circular dep:
   *   initiateConnectionToPeer → handlePeerListUpdate → initiateConnectionToPeer
   */
  const reconnectPeerRef = useRef<
    | ((
        peerId: string,
        options?: { forceRestart?: boolean; forceRelay?: boolean },
      ) => void)
    | null
  >(null);

  /**
   * Per-peer timers that cancel a polite-peer fallback initiation if the
   * expected offer arrives before the timeout fires.
   */
  const politeTimeoutsRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map(),
  );

  /**
   * Per-peer timers that debounce the ICE "disconnected" → readyPeers removal.
   * ICE "disconnected" is transient and often self-heals within a few seconds,
   * so we wait 5 s before actually marking the peer as not-ready.
   */
  const iceDisconnectTimersRef = useRef<
    Map<string, ReturnType<typeof setTimeout>>
  >(new Map());

  /**
   * Last-known name/deviceType per peer, so a peer we still have a live data
   * channel to can stay in the session list after signaling drops them.
   */
  const peerMetaRef = useRef<
    Map<
      string,
      { id: string; name: string; deviceType: string; isOnline: boolean }
    >
  >(new Map());

  /** Handle for the 1-second watchdog tick interval. */
  const watchdogIntervalRef = useRef<ReturnType<typeof setInterval> | null>(
    null,
  );

  /** Handle for the 30-second periodic health-scan interval. */
  const healthScanIntervalRef = useRef<ReturnType<typeof setInterval> | null>(
    null,
  );

  /** Hotspot detector tracks signaling instability. */
  const hotspotDetectorRef = useRef(new HotspotDetector());

  /**
   * Returns true if the connection to this peer should force relay-only
   * transport. On mobile devices (iOS Personal Hotspot, Android tethering),
   * direct peer-to-peer rarely works because the carrier NAT doesn't hairpin
   * and mDNS candidates don't resolve. Going straight to TURN relay bypasses
   * NAT entirely — slightly slower bandwidth but reliable connection in ~2s
   * instead of 20+ seconds of failed direct attempts.
   */
  const shouldForceRelayForPeer = useCallback((peerId: string): boolean => {
    const myType = deviceTypeRef.current;
    const peerType = peerMetaRef.current.get(peerId)?.deviceType;
    const isMobile = (t: string | undefined) => t === "mobile" || t === "tablet";
    return isMobile(myType) || isMobile(peerType);
  }, []);

  /** Drops a peer's state and clears it from the ready and stalled sets. */
  const forgetPeer = useCallback((peerId: string) => {
    peerConnectionsRef.current.delete(peerId);
    const without = (prev: Set<string>) => {
      if (!prev.has(peerId)) return prev;
      const next = new Set(prev);
      next.delete(peerId);
      return next;
    };
    setReadyPeers(without);
    setStalledPeers(without);
  }, []);

  // ─── createPeerConnectionForPeer ────────────────────────────────────────────

  const createPeerConnectionForPeer = useCallback(
    (
      peerId: string,
      isOfferer: boolean,
      forceRelay = false,
    ): PeerConnectionState => {
      const pc = createPeerConnection(
        forceRelay ? { iceTransportPolicy: "relay" } : undefined,
      );
      const state: PeerConnectionState = {
        pc,
        dataChannel: null,
        isConnected: false,
        isOfferer,
        iceCandidateQueue: [],
        messageQueue: [],
        hasMessageHandler: false,
        makingOffer: false,
        watchdog: createWatchdog(Date.now()),
        counters: createCounters(),
        localRevealed: false,
        forceRelay,
      };

      // ── ICE candidate forwarding ─────────────────────────────────────────
      pc.onicecandidate = (event) => {
        if (event.candidate) {
          // A host candidate with an IP literal (not an mDNS .local name)
          // means the browser is exposing this device's real local address.
          const parsed = parseCandidate(event.candidate.candidate);
          if (
            parsed?.type === "host" &&
            !parsed.address.endsWith(".local")
          ) {
            state.localRevealed = true;
          }
        }
        if (event.candidate && signalingRef.current && session) {
          signalingRef.current.send({
            type: "ice-candidate",
            sessionId: session.id,
            peerId,
            data: event.candidate,
          });
        }
      };

      // ── Connection state ─────────────────────────────────────────────────
      // We use onconnectionstatechange as the primary signal for DTLS/SCTP
      // connection health, and oniceconnectionstatechange for ICE-level events.
      pc.onconnectionstatechange = () => {
        const connState = pc.connectionState;

        if (connState === "connected") {
          // Cancel any pending ICE-disconnect debounce timer — we're back
          const timer = iceDisconnectTimersRef.current.get(peerId);
          if (timer !== undefined) {
            clearTimeout(timer);
            iceDisconnectTimersRef.current.delete(peerId);
          }
          state.isConnected = true;
          setReadyPeers((prev) => new Set(prev).add(peerId));
        } else if (connState === "failed" || connState === "closed") {
          state.isConnected = false;
          setReadyPeers((prev) => {
            const next = new Set(prev);
            next.delete(peerId);
            return next;
          });

          // A stalled peer waits for Try again / Allow camera and retry —
          // auto-reconnecting on a connection the watchdog has already given
          // up on just reproduces the infinite "Connecting…" loop.
          if (connState === "failed" && state.watchdog.phase !== "stalled") {
            // An in-place restart repeats the same candidate types that just
            // failed — on hotspot/cellular NAT that fails again for the same
            // reason. Go straight to a relay-forced rebuild instead.
            setTimeout(() => {
              const current = peerConnectionsRef.current.get(peerId);
              if (current?.pc.connectionState === "failed") {
                reconnectPeerRef.current?.(peerId, { forceRelay: true });
              }
            }, 3_000);
          }
        }
        // "connecting" / "disconnected" — let ICE state machine handle it
      };

      // ── ICE connection state ─────────────────────────────────────────────
      pc.oniceconnectionstatechange = () => {
        const iceState = pc.iceConnectionState;
        state.watchdog = onIceState(state.watchdog, iceState, Date.now());

        if (iceState === "connected" || iceState === "completed") {
          setStalledPeers((prev) => {
            if (!prev.has(peerId)) return prev;
            const next = new Set(prev);
            next.delete(peerId);
            return next;
          });
          // Cancel any pending disconnect debounce
          const timer = iceDisconnectTimersRef.current.get(peerId);
          if (timer !== undefined) {
            clearTimeout(timer);
            iceDisconnectTimersRef.current.delete(peerId);
          }
          state.isConnected = true;
          setReadyPeers((prev) => new Set(prev).add(peerId));
        } else if (iceState === "disconnected") {
          // ── Debounced removal ────────────────────────────────────────────
          // "disconnected" is transient on mobile (screen lock, brief network
          // drop, Wi-Fi roam).  Give ICE 5 s to self-heal before removing
          // the peer from readyPeers, preventing the false yellow-spinner flash.
          if (!iceDisconnectTimersRef.current.has(peerId)) {
            const timer = setTimeout(() => {
              iceDisconnectTimersRef.current.delete(peerId);
              const current = peerConnectionsRef.current.get(peerId);
              if (current?.pc.iceConnectionState === "disconnected") {
                state.isConnected = false;
                setReadyPeers((prev) => {
                  const next = new Set(prev);
                  next.delete(peerId);
                  return next;
                });
              }
            }, 5_000);
            iceDisconnectTimersRef.current.set(peerId, timer);
          }
        } else if (iceState === "failed") {
          // Clear any disconnect debounce — it's definitely gone now
          const timer = iceDisconnectTimersRef.current.get(peerId);
          if (timer !== undefined) {
            clearTimeout(timer);
            iceDisconnectTimersRef.current.delete(peerId);
          }
          state.isConnected = false;
          setReadyPeers((prev) => {
            const next = new Set(prev);
            next.delete(peerId);
            return next;
          });

          // Go straight to a relay-forced rebuild, unless the peer is
          // stalled (it waits for Try again / Allow camera and retry). A
          // same-policy restart would just fail the same way again.
          if (state.watchdog.phase !== "stalled") {
            setTimeout(() => {
              const current = peerConnectionsRef.current.get(peerId);
              if (current?.pc.iceConnectionState === "failed") {
                reconnectPeerRef.current?.(peerId, { forceRelay: true });
              }
            }, 2_000);
          }
        } else if (iceState === "closed") {
          const timer = iceDisconnectTimersRef.current.get(peerId);
          if (timer !== undefined) {
            clearTimeout(timer);
            iceDisconnectTimersRef.current.delete(peerId);
          }
          state.isConnected = false;
          setReadyPeers((prev) => {
            const next = new Set(prev);
            next.delete(peerId);
            return next;
          });
        }
      };

      // ── Data channel setup ───────────────────────────────────────────────
      const setupDataChannelHandlers = (channel: RTCDataChannel) => {
        channel.binaryType = "arraybuffer";

        // Carrier/hotspot NATs often drop the UDP mapping for this peer
        // connection well before the browser's own ICE consent-freshness
        // checks would notice — on iOS Personal Hotspot specifically this
        // can be well under a minute. Left alone, that silently kills the
        // path: ICE eventually sees it as disconnected/failed and the
        // watchdog rebuilds — which is the "Connected" -> "Connecting" flap.
        // A small app-level ping every 5 s generates enough outbound
        // traffic to keep the NAT mapping refreshed independent of transfer
        // activity. The peer filters it out before it reaches file-transfer
        // parsing (useFileTransfer's "__keepalive" check).
        let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

        channel.onopen = () => {
          state.isConnected = true;
          setReadyPeers((prev) => new Set(prev).add(peerId));

          keepaliveTimer = setInterval(() => {
            if (channel.readyState !== "open") return;
            try {
              channel.send(JSON.stringify({ type: "__keepalive" }));
            } catch (error) {
              console.warn(`Keepalive send failed for ${peerId}:`, error);
            }
          }, 5_000);
        };

        channel.onclose = () => {
          if (keepaliveTimer !== null) {
            clearInterval(keepaliveTimer);
            keepaliveTimer = null;
          }
          state.isConnected = false;
          setReadyPeers((prev) => {
            const next = new Set(prev);
            next.delete(peerId);
            return next;
          });
        };

        channel.onerror = (error) => {
          console.error(`Data channel error with ${peerId}:`, error);
        };

        // Buffer messages until the app-level handler (setupReceiver) installs
        // its own onmessage — avoids losing the first chunk of a transfer.
        channel.onmessage = (event) => {
          if (!state.hasMessageHandler) {
            state.messageQueue.push(event);
          }
        };
      };

      if (isOfferer) {
        const channel = createDataChannel(pc, "file-transfer");
        state.dataChannel = channel;
        setupDataChannelHandlers(channel);
      } else {
        pc.ondatachannel = (event) => {
          const channel = event.channel;
          state.dataChannel = channel;
          setupDataChannelHandlers(channel);
        };
      }

      peerConnectionsRef.current.set(peerId, state);
      return state;
    },
    [session],
  );

  // ─── initiateConnectionToPeer ────────────────────────────────────────────────

  /**
   * (Re)connects to `peerId`.
   *
   * Idempotent — skips silently if a healthy connection already exists.
   *
   * With `forceRestart: true` and an existing, not-yet-dead peer connection,
   * prefers an ICE restart (`createOffer({ iceRestart: true })`) on the SAME
   * RTCPeerConnection/data channel over a full teardown+recreate. This is
   * the standard WebRTC recovery pattern: it re-gathers ICE candidates and
   * re-negotiates without destroying the data channel, so recovery is much
   * faster and less visible to the user than starting completely from
   * scratch. Falls back to a full teardown+recreate if the restart itself
   * fails, or if there's no existing connection to restart.
   */
  const initiateConnectionToPeer = useCallback(
    (
      peerId: string,
      options?: { forceRestart?: boolean; forceRelay?: boolean },
    ) => {
      if (!session || !signalingRef.current) {
        console.error("Cannot initiate connection: no session or signaling");
        return;
      }

      const existingState = peerConnectionsRef.current.get(peerId);

      if (existingState) {
        if (isConnectionHealthy(existingState)) return;

        // iceTransportPolicy can only be set at construction time, so a
        // relay-forced recovery always needs a brand-new RTCPeerConnection —
        // skip the cheap in-place ICE restart and fall through to teardown.
        const canIceRestart =
          !options?.forceRelay &&
          options?.forceRestart &&
          existingState.pc.signalingState !== "closed" &&
          existingState.pc.connectionState !== "closed";

        if (canIceRestart) {
          existingState.isOfferer = true;

          existingState.pc
            .createOffer({ iceRestart: true })
            .then((offer) => existingState.pc.setLocalDescription(offer))
            .then(() => {
              const localDescription = existingState.pc.localDescription;
              if (!localDescription) {
                throw new Error("localDescription is null");
              }
              signalingRef.current!.send({
                type: "offer",
                sessionId: session!.id,
                peerId,
                data: localDescription,
              });
            })
            .catch((error) => {
              console.warn(
                `ICE restart failed for ${peerId}, falling back to full reconnect:`,
                error,
              );
              existingState.dataChannel?.close();
              existingState.pc.close();
              peerConnectionsRef.current.delete(peerId);
              setReadyPeers((prev) => {
                const next = new Set(prev);
                next.delete(peerId);
                return next;
              });
              // Use the ref (not a direct self-call) — this callback can run
              // after the component re-rendered and this closure is stale.
              reconnectPeerRef.current?.(peerId);
            });
          return;
        }

        // No restart possible (already closed, or a fresh connection was
        // requested) — tear down before creating a brand new one.
        existingState.dataChannel?.close();
        existingState.pc.close();
        forgetPeer(peerId);
      }

      const state = createPeerConnectionForPeer(
        peerId,
        true,
        options?.forceRelay,
      );

      state.makingOffer = true;
      state.pc
        .createOffer()
        .then(async (offer) => {
          // A remote offer was applied while ours was being created (the
          // polite side of a collision): abandon ours, keep the live state.
          if (state.pc.signalingState !== "stable") return;
          await state.pc.setLocalDescription(offer);

          const localDescription = state.pc.localDescription;
          if (!localDescription) throw new Error("localDescription is null");

          signalingRef.current!.send({
            type: "offer",
            sessionId: session!.id,
            peerId,
            data: localDescription,
          });
        })
        .catch((error) => {
          console.error(`Failed to create/send offer to ${peerId}:`, error);
          // Only drop the state if it is still ours and not mid-answer
          if (
            peerConnectionsRef.current.get(peerId) === state &&
            state.pc.signalingState !== "have-remote-offer"
          ) {
            state.dataChannel?.close();
            state.pc.close();
            forgetPeer(peerId);
          }
        })
        .finally(() => {
          state.makingOffer = false;
        });
    },
    [session, createPeerConnectionForPeer, forgetPeer],
  );

  // ─── rebuildPeer ────────────────────────────────────────────────────────────

  /**
   * Tears down the peer's PeerConnection and builds a brand-new one. Needed for
   * manual retries: Chromium decides mDNS address hiding when a PeerConnection
   * is created, so an ICE restart after the camera grant still yields `.local`.
   */
  const rebuildPeer = useCallback(
    (peerId: string, options?: { forceRelay?: boolean }) => {
      const state = peerConnectionsRef.current.get(peerId);
      if (!state) return;
      state.dataChannel?.close();
      state.pc.close();
      forgetPeer(peerId);
      initiateConnectionToPeer(peerId, { forceRelay: options?.forceRelay });
    },
    [forgetPeer, initiateConnectionToPeer],
  );

  // ─── handleOffer — perfect negotiation ──────────────────────────────────────

  /**
   * Handles an incoming SDP offer using the "perfect negotiation" pattern:
   *
   *  - The "polite" peer (higher string ID) is willing to roll back its own
   *    pending offer and accept the incoming one.
   *  - The "impolite" peer (lower string ID) ignores incoming offers when it
   *    already has one in flight (collision → impolite side wins).
   *
   * This eliminates glare without any external coordination.
   */
  const handleOffer = useCallback(
    async (peerId: string, offer: RTCSessionDescriptionInit) => {
      if (!session || !signalingRef.current) {
        console.error("Cannot handle offer: no session or signaling");
        return;
      }

      // Cancel the polite-peer fallback timeout if it's pending — the remote
      // side did send us an offer, so we no longer need to self-initiate.
      const politeTimer = politeTimeoutsRef.current.get(peerId);
      if (politeTimer !== undefined) {
        clearTimeout(politeTimer);
        politeTimeoutsRef.current.delete(peerId);
      }

      // Perfect negotiation: are we the "polite" peer for this pair?
      const myId = peerIdRef.current;
      const isPolite = myId > peerId;

      let state = peerConnectionsRef.current.get(peerId);

      // Detect offer collision (glare): we have a pending offer of our own
      const offerCollision =
        offer.type === "offer" &&
        state &&
        (state.makingOffer || state.pc.signalingState !== "stable");

      if (offerCollision) {
        if (!isPolite) {
          // Impolite: our offer wins — discard the incoming offer
          return;
        }
        // Polite: roll back our pending offer so we can accept theirs
        if (state!.pc.signalingState === "have-local-offer") {
          try {
            await state!.pc.setLocalDescription({ type: "rollback" });
          } catch {
            // Some browsers don't support explicit rollback; tear down and redo
            state!.dataChannel?.close();
            state!.pc.close();
            forgetPeer(peerId);
            state = undefined;
          }
        }
      }

      // Force relay if either peer is mobile — carrier NAT rarely allows direct
      const forceRelay = shouldForceRelayForPeer(peerId);

      // The far side rebuilt its PeerConnection (camera reveal or Try again):
      // a new DTLS fingerprint means our old connection can never match it,
      // so replace it with a fresh answerer.
      if (state) {
        const previous = sdpFingerprint(state.pc.remoteDescription?.sdp);
        const incoming = sdpFingerprint(offer.sdp);
        if (previous !== null && previous !== incoming) {
          state.dataChannel?.close();
          state.pc.close();
          forgetPeer(peerId);
          state = createPeerConnectionForPeer(peerId, false, forceRelay);
        }
      }

      // Create the peer connection (as answerer) if it doesn't exist yet
      if (!state) {
        state = createPeerConnectionForPeer(peerId, false, forceRelay);
      }

      const current = state;
      try {
        await state.pc.setRemoteDescription(new RTCSessionDescription(offer));
        state.watchdog = onRemoteDescription(state.watchdog, Date.now());
        await addSdpGuesses(state.pc, offer.sdp ?? "", state.counters);

        // Flush any ICE candidates that arrived before the remote description
        for (const candidate of state.iceCandidateQueue) {
          await addCandidateWithGuesses(state.pc, candidate, state.counters);
        }
        state.iceCandidateQueue = [];

        const answer = await state.pc.createAnswer();
        await state.pc.setLocalDescription(answer);

        signalingRef.current.send({
          type: "answer",
          sessionId: session.id,
          peerId,
          data: answer,
        });
      } catch (error) {
        console.error(`Failed to handle offer from ${peerId}:`, error);
        // Close what we forget, and never forget a newer replacement state
        if (peerConnectionsRef.current.get(peerId) === current) {
          current.dataChannel?.close();
          current.pc.close();
          forgetPeer(peerId);
        }
      }
    },
    [session, createPeerConnectionForPeer, forgetPeer, shouldForceRelayForPeer],
  );

  // ─── handleAnswer ────────────────────────────────────────────────────────────

  const handleAnswer = useCallback(
    async (peerId: string, answer: RTCSessionDescriptionInit) => {
      const state = peerConnectionsRef.current.get(peerId);
      if (!state) return;

      // Guard against stale answers (e.g. from a previous negotiation round)
      if (state.pc.signalingState !== "have-local-offer") return;

      try {
        await state.pc.setRemoteDescription(new RTCSessionDescription(answer));
        state.watchdog = onRemoteDescription(state.watchdog, Date.now());
        await addSdpGuesses(state.pc, answer.sdp ?? "", state.counters);

        // Flush queued ICE candidates
        for (const candidate of state.iceCandidateQueue) {
          await addCandidateWithGuesses(state.pc, candidate, state.counters);
        }
        state.iceCandidateQueue = [];
      } catch (error) {
        console.error(`Failed to handle answer from ${peerId}:`, error);
      }
    },
    [],
  );

  // ─── handleIceCandidate ──────────────────────────────────────────────────────

  const handleIceCandidate = useCallback(
    async (peerId: string, candidate: RTCIceCandidateInit) => {
      const state = peerConnectionsRef.current.get(peerId);
      if (!state) return;

      if (state.pc.remoteDescription) {
        await addCandidateWithGuesses(state.pc, candidate, state.counters);
      } else {
        // Queue until setRemoteDescription is called
        state.iceCandidateQueue.push(candidate);
      }
    },
    [],
  );

  // ─── handlePeerListUpdate ────────────────────────────────────────────────────

  /**
   * Called whenever the signaling server sends a peer-list or session-join.
   *
   * For each remote peer:
   *  1. If a healthy connection exists → do nothing.
   *  2. If a broken connection exists → tear it down and re-initiate.
   *  3. If no connection exists:
   *     - Impolite peer (lower ID) → initiate immediately.
   *     - Polite peer   (higher ID) → wait 6 s for the remote offer, then
   *       self-initiate as a fallback (handles lost messages / asymmetric joins).
   */
  const handlePeerListUpdate = useCallback(
    (peers: Array<{ id: string; name: string; deviceType: string }>) => {
      const myId = peerIdRef.current;

      const otherPeers = peers
        .filter((peer) => peer.id !== myId)
        .map((peer) => ({
          id: peer.id,
          name: peer.name,
          deviceType: peer.deviceType,
          isOnline: true,
        }));

      otherPeers.forEach((peer) => peerMetaRef.current.set(peer.id, peer));

      // ── Signaling presence is not connection truth ────────────────────────
      // Once a data channel is open it needs no signaling at all — it can keep
      // carrying files perfectly while the signaling socket is down. The
      // server still drops a peer whose socket lapses past its grace period
      // and broadcasts a shortened list; taking that at face value removed a
      // peer we were actively connected to, and the UI showed the transfer
      // path dying ("Connected" -> "Connecting") when nothing had happened to
      // it. So: re-add any peer the server left out that we still hold an
      // open data channel to. A peer that genuinely left closes its channel,
      // which drops it from here on its own.
      const listed = new Set(otherPeers.map((peer) => peer.id));
      const connectedButUnlisted: typeof otherPeers = [];

      peerConnectionsRef.current.forEach((state, peerId) => {
        if (listed.has(peerId)) return;
        if (state.dataChannel?.readyState !== "open") return;
        const meta = peerMetaRef.current.get(peerId);
        if (meta) connectedButUnlisted.push(meta);
      });

      setPeers([...otherPeers, ...connectedButUnlisted]);

      if (otherPeers.length === 0) return;

      otherPeers.forEach((peer) => {
        const existingState = peerConnectionsRef.current.get(peer.id);

        // A peer we already have state for — healthy, negotiating, or
        // recovering from a failure — is owned entirely by the watchdog
        // tick and the connection's own event handlers (onconnectionstate-
        // change / oniceconnectionstatechange), both of which already
        // escalate through restart -> relay-rebuild -> stall. The server
        // re-broadcasts the peer list on every signaling reconnect, which
        // on a flaky network can be every few seconds — independently
        // tearing down and reconnecting here on top of that raced the
        // watchdog's own recovery and reset its progress before it ever
        // got a chance to stabilize. Only a genuinely new peer gets
        // initiated from here.
        if (existingState) return;

        // ── New peer ─────────────────────────────────────────────────────
        const isPolite = myId > peer.id;
        // Force relay if either side is mobile — direct rarely works on hotspot
        const forceRelay = shouldForceRelayForPeer(peer.id);

        if (!isPolite) {
          // Impolite: send the offer right away
          initiateConnectionToPeer(peer.id, { forceRelay });
        } else {
          // Polite: give the remote side 6 s to send us an offer first.
          // If it doesn't arrive (lost message, asymmetric join, etc.) we
          // self-initiate as a fallback so we're never stuck waiting forever.
          if (!politeTimeoutsRef.current.has(peer.id)) {
            const timer = setTimeout(() => {
              politeTimeoutsRef.current.delete(peer.id);
              // Only self-initiate if we still don't have a connection
              if (!peerConnectionsRef.current.has(peer.id)) {
                initiateConnectionToPeer(peer.id, { forceRelay });
              }
            }, 2_000);
            politeTimeoutsRef.current.set(peer.id, timer);
          }
        }
      });
    },
    [setPeers, initiateConnectionToPeer, shouldForceRelayForPeer],
  );

  // ─── Public accessors ────────────────────────────────────────────────────────

  const getDataChannelForPeer = useCallback(
    (peerId: string): RTCDataChannel | null => {
      const state = peerConnectionsRef.current.get(peerId);
      if (!state?.dataChannel || state.dataChannel.readyState !== "open") {
        return null;
      }
      return state.dataChannel;
    },
    [],
  );

  const getQueuedMessagesForPeer = useCallback(
    (peerId: string): MessageEvent[] => {
      const state = peerConnectionsRef.current.get(peerId);
      if (!state) return [];

      state.hasMessageHandler = true;
      const messages = [...state.messageQueue];
      state.messageQueue = [];
      return messages;
    },
    [],
  );

  const isPeerReady = useCallback(
    (peerId: string): boolean => readyPeers.has(peerId),
    [readyPeers],
  );

  // ─── initialize ──────────────────────────────────────────────────────────────

  const initialize = useCallback(async () => {
    if (!session || hasInitializedRef.current) return;

    hasInitializedRef.current = true;
    const myId = peerIdRef.current;

    try {
      setConnectionState("connecting");

      // Register our peer ID with the session context *before* the first
      // async operation so it's available when the peer-list arrives.
      setMyPeerId(myId);

      // ── Build signaling client ───────────────────────────────────────────
      // Constructed and published to the ref BEFORE any await. The visibility/
      // focus recovery path reads a null signalingRef as "no client at all"
      // and responds by clearing hasInitializedRef and calling initialize()
      // again — so every await before this line is a window in which one of
      // those events (which fire constantly on mobile) spawns a SECOND client
      // and socket for this same tab. The loser of that race is orphaned:
      // still open, still joined under the same peer ID, referenced by
      // nothing and so never closed, until the server supersedes it. That is
      // the duplicate same-peer-ID join churn in the logs.
      const signaling = new SignalingClient(SIGNALING_URL);
      signalingRef.current = signaling;

      // Wire hotspot detector to track reconnect events
      signaling.setOnReconnectAttempt((now) => {
        hotspotDetectorRef.current.recordReconnect(now);
      });

      // Tiny yield so the state update above can propagate before we send
      // the session-join (avoids a "myPeerId not set yet" warning).
      await new Promise((resolve) => setTimeout(resolve, 50));

      // ── session-join helper ──────────────────────────────────────────────
      // Defined before any connect() call so the "open" handler below can
      // reference it at the exact moment the socket opens (eliminating the
      // race where the server's confirmation arrives before our "message"
      // handler is registered).
      const sendJoin = () => {
        signaling.send({
          type: "session-join",
          sessionId: session.id,
          peerId: myId,
          peerName: deviceNameRef.current,
          deviceType: deviceTypeRef.current,
        });
      };

      // ── Register ALL event handlers BEFORE calling connect() ─────────────
      //
      // Critical ordering guarantee:
      //   1. Handlers are registered.
      //   2. connect() opens the WebSocket.
      //   3. ws.onopen fires → emit("open") → sendJoin() is called
      //      (synchronously, before connect()'s Promise even resolves).
      //   4. Server processes join and immediately sends back the
      //      session-join confirmation.
      //   5. ws.onmessage fires → our "message" handler is already in the
      //      map → confirmation is processed without being lost.
      //
      // With the old ordering (connect() first, handlers second) there was a
      // microtask window between connect() resolving and the "message" handler
      // being registered where the server's fast response could arrive and be
      // emitted to nobody, leaving the UI stuck on the first page load until
      // a manual reload.

      // "open" fires on initial connect AND on every successful reconnect.
      //
      // IMPORTANT: this must NEVER touch peerConnectionsRef. The signaling
      // WebSocket and the WebRTC peer connections are independent layers —
      // once ICE/DTLS is established, a peer connection doesn't need the
      // signaling socket at all. On a flaky network (mobile hotspot, carrier
      // NAT) the signaling socket can cycle every few seconds while the P2P
      // link itself is perfectly fine; tearing down "not currently healthy"
      // peers on every such reconnect was literally the bug — it forced a
      // brand new offer/ICE/answer cycle on every signaling hiccup, which
      // looked like an infinite "Connected → Connecting" loop. Peer-connection
      // health is managed entirely by the watchdog below (staleness timeout +
      // ICE restart), not by signaling reconnect events.
      signaling.on("open", () => {
        sendJoin();
        setConnectionState("connecting");
      });

      signaling.on("close", () => {
        setConnectionState("connecting");
      });

      // ── Signaling message dispatcher ─────────────────────────────────────
      signaling.on("message", async (data: unknown) => {
        const message = data as SignalingMessage;

        if (message.type === "offer" && message.peerId && message.data) {
          await handleOffer(
            message.peerId,
            message.data as RTCSessionDescriptionInit,
          );
        } else if (
          message.type === "answer" &&
          message.peerId &&
          message.data
        ) {
          await handleAnswer(
            message.peerId,
            message.data as RTCSessionDescriptionInit,
          );
        } else if (
          message.type === "ice-candidate" &&
          message.peerId &&
          message.data
        ) {
          await handleIceCandidate(
            message.peerId,
            message.data as RTCIceCandidateInit,
          );
        } else if (message.type === "session-join" && message.peers) {
          handlePeerListUpdate(message.peers);
          setConnectionState("connected");
          setSessionConnected(true);
        } else if (message.type === "peer-list" && message.peers) {
          handlePeerListUpdate(message.peers);
        } else if (message.type === "error") {
          // Log the error for debugging, but do NOT set connectionState to
          // "failed" for transient signaling errors — doing so would show the
          // error UI while the WebRTC peer connection itself is still healthy.
          console.error("Signaling error:", message.error);
          setConnectionError(message.error ?? "Unknown signaling error");
          // Only escalate to "failed" if we have no active peer connections.
          const hasActivePeers = Array.from(
            peerConnectionsRef.current.values(),
          ).some(isConnectionHealthy);
          if (!hasActivePeers) {
            setConnectionState("failed");
          }
        }
      });

      // ── Now connect — sendJoin() will be called by the "open" handler ────
      try {
        await signaling.connect();
      } catch (error) {
        console.error("Failed to connect to signaling server:", error);
        throw error;
      }

      // ── Periodic health scan ──────────────────────────────────────────────
      // Every 30 s: re-initiate any connection that's gone broken without
      // triggering a state-change event (happens on some mobile browsers).
      // This is just a safety net — the per-second watchdog tick below is
      // the real recovery mechanism and already handles stuck/stalled peers.
      healthScanIntervalRef.current = setInterval(() => {
        if (!signalingRef.current?.isConnected()) return;

        peerConnectionsRef.current.forEach((state, peerId) => {
          // A stalled peer waits for a manual retry; no automatic reconnect loop
          if (state.watchdog.phase === "stalled") return;
          if (isConnectionBroken(state)) {
            reconnectPeerRef.current?.(peerId, { forceRelay: true });
          }
        });
      }, 30_000);

      // ── Watchdog tick ────────────────────────────────────────────────────
      // Every 1 s: two escalating auto-recovery attempts for peers stuck in
      // checking, then mark them stalled so the UI can offer a retry.
      //
      //  Tier 1 ("restart", at 12 s): cheap in-place ICE restart — handles a
      //  brief, ordinary network hiccup without discarding the connection.
      //  Tier 2 ("restart-relay", at 24 s): if still stuck, a plain restart
      //  is repeating candidate types that already failed to connect — most
      //  often because mDNS never resolves on this network (iOS Personal
      //  Hotspot) or carrier-NAT pairs don't hairpin. A relay-forced rebuild
      //  sidesteps that entirely by going straight to TURN, which works
      //  through any NAT independent of local address resolution.
      //  36 s with neither tier working → "stall" and hand off to the help
      //  card's manual retry (also relay-forced).
      //
      // Both sides run this same watchdog independently, starting their
      // "checking" clock at roughly the same real-world moment — so without
      // arbitration, both hit each threshold together, each sends a
      // competing offer, and the offerer role flips back and forth every
      // cycle. Fix: apply the SAME polite/impolite split already used for
      // the initial connection (handlePeerListUpdate) — only the impolite
      // peer (lower id) is allowed to proactively send a restart offer. The
      // polite peer just waits for it; perfect negotiation (handleOffer)
      // already applies that offer correctly when it arrives. If it never
      // arrives, this peer's own watchdog still reaches "stalled" on
      // schedule and the help card's manual retry ignores politeness.
      watchdogIntervalRef.current = setInterval(() => {
        if (!signalingRef.current?.isConnected()) return;
        const now = Date.now();
        const myId = peerIdRef.current;
        const isHotspot = hotspotDetectorRef.current.isHotspot();

        peerConnectionsRef.current.forEach((state, peerId) => {
          // One peer's failure must not skip the others
          try {
            const result = tick(state.watchdog, now);
            state.watchdog = result.state;

            // On hotspot, if checking for >6s, escalate to relay immediately
            if (
              isHotspot &&
              state.watchdog.phase === "checking" &&
              now - state.watchdog.since >= 6_000 &&
              state.watchdog.restarts === 0
            ) {
              const isPolite = myId > peerId;
              if (!isPolite) {
                console.warn(
                  `[Hotspot] Peer ${peerId} stuck checking for 6s on hotspot — fast-escalating to relay`,
                );
                reconnectPeerRef.current?.(peerId, { forceRelay: true });
              }
              return;
            }

            if (result.action === "restart" || result.action === "restart-relay") {
              const isPolite = myId > peerId;
              if (!isPolite) {
                reconnectPeerRef.current?.(peerId, {
                  forceRestart: result.action === "restart",
                  forceRelay: result.action === "restart-relay",
                });
              }
            } else if (result.action === "stall") {
              setStalledPeers((prev) => new Set(prev).add(peerId));
            }
          } catch (error) {
            console.error(`Watchdog tick failed for ${peerId}:`, error);
          }
        });
      }, 1_000);
    } catch (error) {
      console.error("WebRTC init failed:", error);
      setConnectionError("Failed to connect to signaling server");
      setConnectionState("failed");
      hasInitializedRef.current = false;
    }
  }, [
    session,
    setConnectionState,
    setSessionConnected,
    setConnectionError,
    setMyPeerId,
    handleOffer,
    handleAnswer,
    handleIceCandidate,
    handlePeerListUpdate,
  ]);

  // ─── cleanup ─────────────────────────────────────────────────────────────────

  const cleanup = useCallback(() => {
    // Stop health scan
    if (healthScanIntervalRef.current !== null) {
      clearInterval(healthScanIntervalRef.current);
      healthScanIntervalRef.current = null;
    }

    // Stop watchdog tick
    if (watchdogIntervalRef.current !== null) {
      clearInterval(watchdogIntervalRef.current);
      watchdogIntervalRef.current = null;
    }

    // Cancel all polite-peer fallback timers
    politeTimeoutsRef.current.forEach((timer) => clearTimeout(timer));
    politeTimeoutsRef.current.clear();

    // Cancel all ICE-disconnect debounce timers
    iceDisconnectTimersRef.current.forEach((timer) => clearTimeout(timer));
    iceDisconnectTimersRef.current.clear();

    // Clear stuck-connection staleness tracking

    // Close all peer connections
    peerConnectionsRef.current.forEach((state) => {
      state.dataChannel?.close();
      state.pc.close();
    });
    peerConnectionsRef.current.clear();
    setReadyPeers(new Set());
    setStalledPeers(new Set());

    // Disconnect signaling (intentional — suppresses reconnect loop)
    if (signalingRef.current) {
      if (session) {
        signalingRef.current.send({
          type: "session-leave",
          sessionId: session.id,
          peerId: peerIdRef.current,
        });
      }
      signalingRef.current.disconnect();
      signalingRef.current = null;
    }

    hasInitializedRef.current = false;
    setConnectionState("disconnected");
    setSessionConnected(false);
  }, [session, setConnectionState, setSessionConnected]);

  // ─── Effects ─────────────────────────────────────────────────────────────────

  // Keep the reconnect ref in sync without adding it to dependency arrays.
  useEffect(() => {
    reconnectPeerRef.current = initiateConnectionToPeer;
  }, [initiateConnectionToPeer]);

  useEffect(() => {
    stalledPeersRef.current = stalledPeers;
  }, [stalledPeers]);

  // ── Visibility / focus recovery ─────────────────────────────────────────────
  // When the user returns to the tab (mobile lock/unlock, alt-tab, etc.),
  // check whether the signaling and peer connections are still alive and
  // recover any that dropped while the page was hidden.
  useEffect(() => {
    const recover = () => {
      if (document.visibilityState !== "visible") return;

      const sig = signalingRef.current;

      if (!sig || !sig.isConnected()) {
        // Signaling is gone — reset the initialized flag so initialize()
        // will actually run (the guard check is hasInitializedRef.current).
        if (sig) {
          // SignalingClient exists but is not connected; let its own internal
          // reconnect loop handle it — don't double-initialize.
          return;
        }
        // No client at all: full re-init
        hasInitializedRef.current = false;
        initialize();
        return;
      }

      // Signaling is up — inspect individual peer connections. Anything not
      // healthy (broken, or stuck mid-negotiation from while the tab was
      // hidden) gets a nudge rather than waiting for the next periodic
      // health-scan tick. A peer that already escalated past the first
      // auto-restart gets the relay-forced rebuild instead of repeating the
      // same restart again; a fresh/early-stage one gets the cheap restart.
      peerConnectionsRef.current.forEach((state, peerId) => {
        if (!isConnectionHealthy(state)) {
          const alreadyEscalated = state.watchdog.restarts >= 1;
          setTimeout(() => {
            reconnectPeerRef.current?.(peerId, alreadyEscalated ? { forceRelay: true } : { forceRestart: true });
          }, 1_000);
        }
      });
    };

    document.addEventListener("visibilitychange", recover);
    window.addEventListener("focus", recover);

    return () => {
      document.removeEventListener("visibilitychange", recover);
      window.removeEventListener("focus", recover);
    };
  }, [initialize]);

  // ── Session lifecycle ────────────────────────────────────────────────────────
  // Only re-initialize (or cleanup) when the session *ID* actually changes.
  // Using previousSessionIdRef prevents spurious re-runs caused by the session
  // object reference being replaced while the ID stays the same.
  useEffect(() => {
    const currentSessionId = session?.id ?? null;

    if (currentSessionId === previousSessionIdRef.current) return;
    previousSessionIdRef.current = currentSessionId;

    if (!session) {
      // Session ended — defer cleanup out of the synchronous effect body
      const t = setTimeout(() => cleanup(), 0);
      return () => clearTimeout(t);
    }

    initialize();
    return () => {
      cleanup();
    };
  }, [session, cleanup, initialize]);

  // ─── Manual retry / reveal / diagnostics ────────────────────────────────────

  /** Manual retry: rebuild the connection for a stalled or checking peer (no-op if connected). */
  const retryPeer = useCallback(
    (peerId: string) => {
      const state = peerConnectionsRef.current.get(peerId);
      if (!state || state.watchdog.phase === "connected") return;
      // By the time a user reaches for manual retry, automatic escalation
      // already tried a plain restart — go straight to relay-forced.
      rebuildPeer(peerId, { forceRelay: true });
    },
    [rebuildPeer],
  );

  /**
   * Asks for camera permission so the browser reveals real host candidates,
   * then retries every stalled peer if it was granted.
   */
  const revealAndRetry = useCallback(async (): Promise<RevealResult> => {
    const result = await revealLocalAddress(
      navigator.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices),
    );
    if (result.granted) {
      localRevealedRef.current = true;
      // A fresh PeerConnection is required for the reveal to take effect
      stalledPeersRef.current.forEach((peerId) => rebuildPeer(peerId));
    }
    return result;
  }, [rebuildPeer]);

  const getPeerDiagnostics = useCallback(
    (peerId: string): PeerDiagnostics | null => {
      const state = peerConnectionsRef.current.get(peerId);
      if (!state) return null;
      return {
        iceState: state.pc.iceConnectionState,
        connectionState: state.pc.connectionState,
        hiddenRemoteHost: state.counters.hiddenRemoteHost,
        guessesAdded: state.counters.guessesAdded,
        restarts: state.watchdog.restarts,
        phase: state.watchdog.phase,
        localRevealed: state.localRevealed,
      };
    },
    [],
  );

  // ─── Return ──────────────────────────────────────────────────────────────────

  return {
    getDataChannelForPeer,
    getQueuedMessagesForPeer,
    isPeerReady,
    readyPeers: Array.from(readyPeers),
    stalledPeers: Array.from(stalledPeers),
    retryPeer,
    revealAndRetry,
    getPeerDiagnostics,
  };
}
