/**
 * Hotspot connectivity detector.
 *
 * On cellular hotspots (iOS Personal Hotspot, Android tethering), the NAT is
 * aggressive: UDP mappings timeout in 30-60s, and signaling WebSocket drops
 * frequently. When this pattern is detected, we switch connection strategy:
 * relay-first, faster escalation, more aggressive keepalives.
 */

export class HotspotDetector {
  /** Timestamps of signaling reconnects in the past 30s */
  private reconnectHistory: number[] = [];

  /** Threshold: >2 reconnects in 30s signals hotspot */
  private readonly RECONNECT_THRESHOLD = 2;
  private readonly WINDOW_MS = 30_000;

  /** Whether we've switched to hotspot mode */
  private hotspotModeActive = false;

  /**
   * Record a signaling reconnect event (WebSocket closed and reconnecting).
   * Returns true if hotspot mode should be activated.
   */
  recordReconnect(now: number): boolean {
    // Prune old events
    this.reconnectHistory = this.reconnectHistory.filter((t) => now - t < this.WINDOW_MS);

    // Add this event
    this.reconnectHistory.push(now);

    // Activate hotspot mode if we see the pattern
    const wasActive = this.hotspotModeActive;
    this.hotspotModeActive = this.reconnectHistory.length > this.RECONNECT_THRESHOLD;

    if (this.hotspotModeActive && !wasActive) {
      console.warn(
        `[HotspotDetector] Hotspot mode activated (${this.reconnectHistory.length} reconnects in 30s)`,
      );
    }

    return this.hotspotModeActive;
  }

  /** True if we've detected hotspot pattern */
  isHotspot(): boolean {
    return this.hotspotModeActive;
  }

  /** Reset state (for testing or manual override) */
  reset(): void {
    this.reconnectHistory = [];
    this.hotspotModeActive = false;
  }
}
