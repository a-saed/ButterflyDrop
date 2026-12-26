const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000];
const BACKOFF_CAP_MS = 30_000;

/** Reconnect delay for the given attempt number (0-based): 1 s doubling, capped at 30 s. */
export function nextBackoffMs(attempt: number): number {
  return BACKOFF_MS[attempt] ?? BACKOFF_CAP_MS;
}
