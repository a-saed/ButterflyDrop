/**
 * Lets the sync engine hold off the service-worker auto-reload (main.tsx) while a pairing is
 * in progress — a reload would throw away the code or the half-finished handshake. No imports,
 * so main.tsx can use it without pulling in the engine.
 */
let busy: () => boolean = () => false;
const waiting = new Set<() => void>();

export function setReloadBlocker(fn: () => boolean): void {
  busy = fn;
}

/** Call when the blocker's answer may have changed. */
export function notifyReloadGuard(): void {
  if (busy()) return;
  for (const fn of [...waiting]) {
    waiting.delete(fn);
    fn();
  }
}

export function whenReloadSafe(fn: () => void): void {
  if (busy()) waiting.add(fn);
  else fn();
}
