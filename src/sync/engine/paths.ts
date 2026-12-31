import type { Entry } from "./types";

const MAX_SEGMENT = 255;
export const MAX_PATH = 1024;
// NFC is quadratic on a long run of combining marks; nothing this long normalises to a valid path.
const MAX_RAW_PATH = 4096;
const MAX_EXTENSION = 32;

const IGNORED_NAMES = new Set([".DS_Store", "Thumbs.db", "desktop.ini", ".git", "node_modules"]);
const IGNORED_SUFFIXES = [".tmp", ".crdownload", ".part"];

const encoder = new TextEncoder();
const byteLength = (s: string) => encoder.encode(s).length;

export function normalisePath(raw: string): string | null {
  if (raw.length > MAX_RAW_PATH) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]|\p{Surrogate}/u.test(raw)) return null;
  const path = raw.normalize("NFC");
  if (byteLength(path) > MAX_PATH) return null;
  for (const segment of path.split("/")) {
    if (segment === "" || segment === "." || segment === "..") return null;
    if (byteLength(segment) > MAX_SEGMENT) return null;
  }
  return path;
}

export function isIgnored(path: string): boolean {
  return path.split("/").some((s) => IGNORED_NAMES.has(s) || IGNORED_SUFFIXES.some((x) => s.endsWith(x)));
}

function truncate(s: string, maxBytes: number): string {
  let out = "";
  let used = 0;
  for (const char of s) {
    used += byteLength(char);
    if (used > maxBytes) break;
    out += char;
  }
  return out;
}

// Every device must derive the same path from the same loser, so only replicated values go in.
// `n` counts up while the path is taken by something else.
export function conflictPath(x: Entry, shortName: string, n = 1): string {
  const slash = x.path.lastIndexOf("/");
  let dir = x.path.slice(0, slash + 1);
  const name = x.path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const cut = dot > 0 && byteLength(name.slice(dot)) <= MAX_EXTENSION ? dot : name.length;

  const when = new Date(x.mtime).toISOString().slice(0, 16).replace("T", " ").replace(":", "-");
  const tail = ` (conflict ${shortName} ${when} ${(x.hash ?? "").slice(0, 6)}${n > 1 ? ` ${n}` : ""})${name.slice(cut)}`;

  if (byteLength(dir) + byteLength(tail) > MAX_PATH) dir = "";
  const room = Math.min(MAX_SEGMENT, MAX_PATH - byteLength(dir)) - byteLength(tail);
  return dir + truncate(name.slice(0, cut), room) + tail;
}
