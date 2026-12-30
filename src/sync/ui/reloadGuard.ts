/**
 * Lets the sync engine hold off the service-worker auto-reload (main.tsx) while a pairing is
 * in progress — a reload would throw away the code or the half-finished handshake. No imports,
 * so main.tsx can use it without pulling in the engine.
 */
let busy: () => boolean = () => false;
const holds = new Set<symbol>();
const waiting = new Set<() => void>();

export function setReloadBlocker(fn: () => boolean): void {
  busy = fn;
}

/**
 * Block reloads until the returned function is called. For the time before the engine has
 * loaded, when only the page knows there is something to lose (a pairing link held in memory).
 */
export function holdReload(): () => void {
  const key = Symbol();
  holds.add(key);
  return () => {
    if (holds.delete(key)) notifyReloadGuard();
  };
}

const blocked = () => holds.size > 0 || busy();

/** Call when the blocker's answer may have changed. */
export function notifyReloadGuard(): void {
  if (blocked()) return;
  for (const fn of [...waiting]) {
    waiting.delete(fn);
    fn();
  }
}

export function whenReloadSafe(fn: () => void): void {
  if (blocked()) waiting.add(fn);
  else fn();
}
