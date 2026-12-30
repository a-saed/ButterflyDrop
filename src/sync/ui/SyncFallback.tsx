import { Component, type ReactNode } from "react";
import { useDelayedFlag } from "./hooks";
import { HomeSkeleton, StatusScreen, SyncShell } from "./StatusScreens";
import "./sync.css";

/**
 * Shown while the Sync tab's code loads: the same skeleton as engine start-up, after the same
 * 150 ms delay, so a fast load shows nothing and a slow one never flashes the empty state.
 */
export function SyncFallback() {
  const show = useDelayedFlag(true, 150);
  return <SyncShell>{show ? <HomeSkeleton /> : null}</SyncShell>;
}

/** If the Sync tab's code can't be fetched (offline, or a stale deploy), offer a reload. */
export class SyncLoadBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(err: unknown) {
    console.error("[sync] the Sync tab failed to load", err);
  }
  render() {
    return this.state.failed ? (
      <SyncShell>
        <StatusScreen status="error" />
      </SyncShell>
    ) : (
      this.props.children
    );
  }
}
