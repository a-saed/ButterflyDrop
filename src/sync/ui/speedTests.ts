import { useCallback, useEffect, useRef, useState } from "react";
import type { SpeedResult, SyncClient } from "../core/client";

export type SpeedState =
  | { kind: "idle" }
  | { kind: "running"; fraction: number }
  | { kind: "done"; result: SpeedResult }
  | { kind: "cancelled" }
  | { kind: "error" };

const IDLE: SpeedState = { kind: "idle" };

/**
 * Speed-test state per device, kept above the device sheet so closing and reopening it
 * mid-test still shows the running test and its result. Progress is batched to one update
 * per animation frame. `cancel` aborts through the client's AbortSignal.
 */
export function useSpeedTests(client: SyncClient) {
  const [states, setStates] = useState<Record<string, SpeedState>>({});
  const running = useRef(new Map<string, AbortController>());

  useEffect(() => {
    const map = running.current;
    return () => {
      for (const ac of map.values()) ac.abort();
      map.clear();
    };
  }, []);

  const run = useCallback(
    (deviceId: string, bytes: number) => {
      if (running.current.has(deviceId)) return;
      const ac = new AbortController();
      running.current.set(deviceId, ac);
      const set = (s: SpeedState) => setStates((all) => ({ ...all, [deviceId]: s }));
      let frame = 0;
      let sent = 0;
      set({ kind: "running", fraction: 0 });
      client
        .runSpeedTest(
          deviceId,
          bytes,
          (n) => {
            sent = n;
            if (frame) return;
            frame = requestAnimationFrame(() => {
              frame = 0;
              setStates((all) =>
                all[deviceId]?.kind === "running"
                  ? { ...all, [deviceId]: { kind: "running", fraction: Math.min(1, sent / bytes) } }
                  : all,
              );
            });
          },
          { signal: ac.signal },
        )
        .then(
          (result) => set({ kind: "done", result }),
          (err) => {
            if (ac.signal.aborted) return set({ kind: "cancelled" });
            console.warn("[sync] speed test failed", err);
            set({ kind: "error" });
          },
        )
        .finally(() => {
          cancelAnimationFrame(frame);
          if (running.current.get(deviceId) === ac) running.current.delete(deviceId);
        });
    },
    [client],
  );

  const cancel = useCallback((deviceId: string) => running.current.get(deviceId)?.abort(), []);

  const get = useCallback((deviceId: string): SpeedState => states[deviceId] ?? IDLE, [states]);
  return { get, run, cancel };
}
