import { useEffect, useState, useSyncExternalStore } from "react";
import type { SyncClient, SyncSnapshot } from "../core/client";
import { getSyncClient, startSync } from "./runtime";

/** The tab's sync engine and its live snapshot. Starts the engine on first use. */
export function useSync(): { snapshot: SyncSnapshot; client: SyncClient } {
  const client = getSyncClient();
  const snapshot = useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot);
  useEffect(() => startSync(), []);
  return { snapshot, client };
}

/** Date.now(), refreshed every `intervalMs`. */
export function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

/** True once `flag` has stayed true for `delayMs` — hides blips and fast loads. */
export function useDelayedFlag(flag: boolean, delayMs: number): boolean {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    if (!flag) return;
    const t = setTimeout(() => setElapsed(true), delayMs);
    return () => {
      clearTimeout(t);
      setElapsed(false);
    };
  }, [flag, delayMs]);
  return flag && elapsed;
}

const REDUCED = "(prefers-reduced-motion: reduce)";

function subscribeReduced(fn: () => void): () => void {
  const mq = window.matchMedia(REDUCED);
  mq.addEventListener("change", fn);
  return () => mq.removeEventListener("change", fn);
}

export function useReducedMotion(): boolean {
  return useSyncExternalStore(
    subscribeReduced,
    () => window.matchMedia(REDUCED).matches,
    () => false,
  );
}
