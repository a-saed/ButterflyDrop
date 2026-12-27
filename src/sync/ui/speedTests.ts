import { useCallback, useState } from "react";
import { DEFAULT_SPEED_TEST_BYTES, type SpeedResult, type SyncClient } from "../core/client";

export type SpeedState =
  | { kind: "idle" }
  | { kind: "running"; fraction: number }
  | { kind: "done"; result: SpeedResult }
  | { kind: "error" };

const IDLE: SpeedState = { kind: "idle" };

/**
 * Speed-test state per device, kept above the device sheet so closing and reopening it
 * mid-test still shows the running test and its result. Progress is batched to one update
 * per animation frame.
 */
export function useSpeedTests(client: SyncClient) {
  const [states, setStates] = useState<Record<string, SpeedState>>({});

  const run = useCallback(
    (deviceId: string) => {
      const bytes = DEFAULT_SPEED_TEST_BYTES;
      const set = (s: SpeedState) => setStates((all) => ({ ...all, [deviceId]: s }));
      let frame = 0;
      let sent = 0;
      set({ kind: "running", fraction: 0 });
      client
        .runSpeedTest(deviceId, bytes, (n) => {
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
        })
        .then(
          (result) => set({ kind: "done", result }),
          (err) => {
            console.warn("[sync] speed test failed", err);
            set({ kind: "error" });
          },
        )
        .finally(() => cancelAnimationFrame(frame));
    },
    [client],
  );

  const get = useCallback((deviceId: string): SpeedState => states[deviceId] ?? IDLE, [states]);
  return { get, run };
}
