import { FAILURE_MEMORY_MS, isFailureOver } from "./transfer";

/** The versions that could lately not be written here, so that a large file is not written again at every apply. */
export class WriteFailures {
  private readonly now: () => number;
  private readonly onRetry: () => void;
  /** In the order they happened. */
  private readonly failures = new Map<string, { at: number; message: string }>();
  /** Runs whenever there is a failure, so none is kept for longer than the timer allows. */
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** `onRetry` is called when something may be tried again. */
  constructor(now: () => number, onRetry: () => void) {
    this.now = now;
    this.onRetry = onRetry;
  }

  /** Why `key` must wait, or undefined if it may be tried. */
  messageFor(key: string): string | undefined {
    const failure = this.failures.get(key);
    return failure && !isFailureOver(failure.at, this.now()) ? failure.message : undefined;
  }

  add(key: string, message: string): void {
    this.failures.delete(key);
    this.failures.set(key, { at: this.now(), message });
    if (this.timer === undefined) this.startTimer(FAILURE_MEMORY_MS);
  }

  delete(key: string): void {
    this.failures.delete(key);
  }

  clear(): void {
    this.failures.clear();
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private startTimer(ms: number): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const now = this.now();
      const before = this.failures.size;
      let oldest = Infinity;
      for (const [key, { at }] of this.failures) {
        if (isFailureOver(at, now)) this.failures.delete(key);
        else oldest = Math.min(oldest, at);
      }
      // `now` may be a wall clock that was changed.
      if (this.failures.size) {
        this.startTimer(Math.min(FAILURE_MEMORY_MS, Math.max(1000, oldest + FAILURE_MEMORY_MS - now)));
      }
      if (this.failures.size < before) this.onRetry();
    }, ms);
  }
}
