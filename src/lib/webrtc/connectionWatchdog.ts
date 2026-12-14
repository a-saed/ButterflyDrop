// ─── Connection watchdog ───
// Pure stall state machine for ICE negotiation. The WebRTC hook feeds it ICE
// state changes, remote description arrivals, manual retries and a once-per-second
// tick. It decides when to escalate through two automatic recovery attempts
// (a cheap in-place restart, then a relay-forced rebuild) and when to declare
// the peer stalled. No timers, no DOM, no React.

export const STALL_BUDGET_MS = 12_000;

export type WatchdogPhase = "idle" | "checking" | "restarting" | "stalled" | "connected";

export interface WatchdogState {
  phase: WatchdogPhase;
  since: number;
  restarts: number;
}

export type WatchdogAction = "none" | "restart" | "restart-relay" | "stall";

// ─── Transitions ───

export function createWatchdog(now: number): WatchdogState {
  return { phase: "idle", since: now, restarts: 0 };
}

export function onRemoteDescription(s: WatchdogState, now: number): WatchdogState {
  if (s.phase === "idle" || s.phase === "stalled") {
    return { phase: "checking", since: now, restarts: s.restarts };
  }
  return s;
}

export function onIceState(s: WatchdogState, ice: RTCIceConnectionState, now: number): WatchdogState {
  if (ice === "connected" || ice === "completed") {
    return { ...s, phase: "connected", since: now };
  }
  if (ice === "failed" || ice === "closed") {
    // Chrome reports failed ~30 s into a generation, after we already stalled;
    // keep the stall so the help card does not flap.
    if (s.phase === "stalled") return s;
    return { phase: "idle", since: now, restarts: 0 };
  }
  return s;
}

export function onManualRetry(s: WatchdogState, now: number): WatchdogState {
  return { ...s, phase: "restarting", since: now };
}

// ─── Clock ───

export function tick(
  s: WatchdogState,
  now: number,
): { state: WatchdogState; action: WatchdogAction } {
  const elapsed = now - s.since;
  if (s.phase === "checking" && elapsed >= STALL_BUDGET_MS) {
    if (s.restarts === 0) {
      return { state: { phase: "restarting", since: now, restarts: 1 }, action: "restart" };
    }
    return { state: { ...s, phase: "stalled", since: now }, action: "stall" };
  }
  if (s.phase === "restarting" && elapsed >= STALL_BUDGET_MS) {
    if (s.restarts === 1) {
      return { state: { ...s, phase: "restarting", since: now, restarts: 2 }, action: "restart-relay" };
    }
    return { state: { ...s, phase: "stalled", since: now }, action: "stall" };
  }
  return { state: s, action: "none" };
}
