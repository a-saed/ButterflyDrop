// ─── Buffer drain ───
// Waits for an RTCDataChannel send buffer to fall to a threshold, but gives
// up if the channel closes or the buffer stops draining. No React.

export const DRAIN_STALL_MS = 10_000;
const DRAIN_POLL_MS = 10;

export interface DrainableChannel {
  readyState: RTCDataChannelState;
  bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  addEventListener(type: "bufferedamountlow" | "close" | "error", l: () => void): void;
  removeEventListener(type: "bufferedamountlow" | "close" | "error", l: () => void): void;
}

// ─── Errors ───

export class ChannelClosedError extends Error {
  constructor() {
    super("Connection lost");
    this.name = "ChannelClosedError";
  }
}

export class DrainStalledError extends Error {
  constructor() {
    super("Transfer stalled");
    this.name = "DrainStalledError";
  }
}

// ─── Wait ───

export function waitForBufferDrain(
  dc: DrainableChannel,
  lowThreshold: number,
  opts: { stallMs?: number; pollMs?: number } = {},
): Promise<void> {
  const stallMs = opts.stallMs ?? DRAIN_STALL_MS;
  const pollMs = opts.pollMs ?? DRAIN_POLL_MS;

  if (dc.bufferedAmount <= lowThreshold) return Promise.resolve();

  return new Promise<void>((resolve, reject) => {
    dc.bufferedAmountLowThreshold = lowThreshold;

    let lastAmount = dc.bufferedAmount;
    let lastProgressAt = Date.now();
    let done = false;

    const settle = (fn: () => void) => {
      if (done) return;
      done = true;
      dc.removeEventListener("bufferedamountlow", check);
      dc.removeEventListener("close", onClosed);
      dc.removeEventListener("error", onClosed);
      clearInterval(interval);
      fn();
    };

    function onClosed() {
      settle(() => reject(new ChannelClosedError()));
    }

    function check() {
      if (done) return;
      if (dc.readyState !== "open") return onClosed();
      const amount = dc.bufferedAmount;
      // "bufferedamountlow" fires once, at or below the threshold; missing the
      // equal case would leave only the poll, which background tabs slow down.
      if (amount <= lowThreshold) return settle(resolve);
      const now = Date.now();
      if (amount < lastAmount) {
        lastAmount = amount;
        lastProgressAt = now;
      } else if (now - lastProgressAt >= stallMs) {
        settle(() => reject(new DrainStalledError()));
      }
    }

    dc.addEventListener("bufferedamountlow", check);
    dc.addEventListener("close", onClosed);
    dc.addEventListener("error", onClosed);
    const interval = setInterval(check, pollMs);
  });
}
