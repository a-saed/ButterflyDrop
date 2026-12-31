import type { Entry, Vv } from "./types";

export type Decision = "keep" | "take" | "take-and-copy-local";

// Epochs come from peers, so "__proto__" or "toString" must behave like any other key.
const count = (vv: Vv, epoch: string) => (Object.hasOwn(vv, epoch) ? vv[epoch] : 0);
const epochs = (a: Vv, b: Vv) => [...new Set([...Object.keys(a), ...Object.keys(b)])];

export function compareVv(a: Vv, b: Vv): "equal" | "a" | "b" | "concurrent" {
  let aAhead = false;
  let bAhead = false;
  for (const epoch of epochs(a, b)) {
    if (count(a, epoch) > count(b, epoch)) aAhead = true;
    if (count(a, epoch) < count(b, epoch)) bAhead = true;
  }
  if (aAhead && bAhead) return "concurrent";
  return aAhead ? "a" : bAhead ? "b" : "equal";
}

/** `epoch` is that of our own index. */
export function bumpVv(vv: Vv, epoch: string, now: number, lastStamp: number): { vv: Vv; stamp: number } {
  const stamp = Math.max(now, lastStamp + 1, count(vv, epoch) + 1);
  return { vv: { ...vv, [epoch]: stamp }, stamp };
}

export function joinVv(a: Vv, b: Vv): Vv {
  return Object.fromEntries(epochs(a, b).map((epoch) => [epoch, Math.max(count(a, epoch), count(b, epoch))]));
}

/** Peers refuse an entry with more components. */
export const MAX_VV = 1024;
export const isTooLong = (vv: Vv) => Object.keys(vv).length > MAX_VV;

export const sameContent = (a: Entry, b: Entry) =>
  a.deleted || b.deleted ? a.deleted === b.deleted : a.kind === b.kind && a.hash === b.hash;

// > 0 when a beats b; 0 only if mtime, author and hash all tie.
function newer(a: Entry, b: Entry): number {
  if (a.mtime !== b.mtime) return a.mtime - b.mtime;
  if (a.modifiedBy !== b.modifiedBy) return a.modifiedBy > b.modifiedBy ? 1 : -1;
  const x = a.hash ?? "";
  const y = b.hash ?? "";
  return x === y ? 0 : x > y ? 1 : -1;
}

export function resolve(local: Entry | null, remote: Entry): Decision {
  if (!local) return "take";
  const order = compareVv(local.vv, remote.vv);
  if (order === "a") return "keep";
  if (order === "b") return "take";
  if (order === "equal" && sameContent(local, remote)) return "keep";

  if (local.deleted !== remote.deleted) return local.deleted ? "take" : "keep";

  if (!local.deleted && local.kind !== remote.kind) {
    return local.kind === "dir" ? "keep" : "take-and-copy-local";
  }

  if (newer(local, remote) > 0) return "keep";
  const losesContent = !local.deleted && local.kind === "file" && local.hash !== remote.hash;
  return losesContent ? "take-and-copy-local" : "take";
}
