import { describe, it, expect } from "vitest";
import { STALL_BUDGET_MS, createWatchdog, onRemoteDescription, onIceState, onManualRetry, tick } from "@/lib/webrtc/connectionWatchdog";

describe("connectionWatchdog", () => {
  it("escalates restart -> restart-relay -> stall as checking drags on", () => {
    let s = onRemoteDescription(createWatchdog(0), 0);
    expect(tick(s, 11_999).action).toBe("none");
    const r = tick(s, 12_000); expect(r.action).toBe("restart"); expect(r.state).toEqual({ phase: "restarting", since: 12_000, restarts: 1 });
    s = onRemoteDescription(r.state, 12_500);                 // new answer arrives; stays restarting
    expect(s.phase).toBe("restarting");
    expect(tick(s, 23_999).action).toBe("none");
    const rr = tick(s, 24_000); expect(rr.action).toBe("restart-relay"); expect(rr.state).toEqual({ phase: "restarting", since: 24_000, restarts: 2 });
    expect(tick(rr.state, 35_999).action).toBe("none");
    const st = tick(rr.state, 36_000); expect(st.action).toBe("stall"); expect(st.state.phase).toBe("stalled");
    expect(tick(st.state, 50_000).action).toBe("none");       // reported once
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
    s = tick(tick(tick(s, 12_000).state, 24_000).state, 36_000).state;  // stalled, restarts 2
    s = onManualRetry(s, 40_000);
    expect(s).toEqual({ phase: "restarting", since: 40_000, restarts: 2 });
    expect(tick(s, 52_000).action).toBe("stall");
  });
  it("failed or closed resets to idle with restarts cleared", () => {
    let s = tick(onRemoteDescription(createWatchdog(0), 0), 12_000).state;
    s = onIceState(s, "failed", 13_000);
    expect(s).toEqual({ phase: "idle", since: 13_000, restarts: 0 });
    expect(onRemoteDescription(s, 14_000).phase).toBe("checking");
  });
  it("checking after a stall (restarts maxed) stalls again after 12 s without another restart", () => {
    let s = onRemoteDescription(createWatchdog(0), 0);
    s = tick(tick(tick(s, 12_000).state, 24_000).state, 36_000).state;  // stalled, restarts 2
    s = onRemoteDescription(s, 40_000);
    expect(s).toEqual({ phase: "checking", since: 40_000, restarts: 2 });
    expect(tick(s, 51_999).action).toBe("none");
    const r = tick(s, 52_000);
    expect(r.action).toBe("stall");
    expect(r.state).toEqual({ phase: "stalled", since: 52_000, restarts: 2 });
  });
  it("failed while stalled keeps the stalled state", () => {
    let s = onRemoteDescription(createWatchdog(0), 0);
    s = tick(tick(tick(s, 12_000).state, 24_000).state, 36_000).state;  // stalled, restarts 2
    s = onIceState(s, "failed", 40_000);
    expect(s).toMatchObject({ phase: "stalled", restarts: 2 });
  });
  it("failed while checking still resets to idle", () => {
    const s = onIceState(onRemoteDescription(createWatchdog(0), 0), "failed", 5_000);
    expect(s).toEqual({ phase: "idle", since: 5_000, restarts: 0 });
  });
  it("exports the budget", () => { expect(STALL_BUDGET_MS).toBe(12_000); });
});
