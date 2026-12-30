import { useEffect, useSyncExternalStore } from "react";
import type { SyncClient, SyncSnapshot } from "../core/client";
import { getSyncClient, startSync } from "./runtime";

/** The tab's sync engine and its live snapshot. Starts the engine on first use. */
export function useSync(): { snapshot: SyncSnapshot; client: SyncClient } {
  const client = getSyncClient();
  const snapshot = useSyncExternalStore(client.subscribe, client.getSnapshot, client.getSnapshot);
  useEffect(() => startSync(), []);
  return { snapshot, client };
}
