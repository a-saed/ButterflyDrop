import { signJson, verifyJson, type Identity } from "./identity";
import type { TrustedDevice } from "./db";

/** The device with the lexicographically smaller deviceId makes the offers. */
export const isOfferer = (self: string, other: string) => self < other;

const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000];
const BACKOFF_CAP_MS = 30_000;

/** Reconnect delay for the given attempt number (0-based): 1 s doubling, capped at 30 s. */
export function nextBackoffMs(attempt: number): number {
  return BACKOFF_MS[attempt] ?? BACKOFF_CAP_MS;
}

// ── path detection ─────────────────────────────────────────────────────────

export type LinkPath = "lan" | "direct" | "relay";
type Stat = { id: string; type: string; [k: string]: unknown };

/**
 * The candidate pair ICE is actually using: the transport's `selectedCandidatePairId` (Chrome/Safari),
 * else the pair flagged `selected` (Firefox), else a nominated, succeeded pair.
 */
export function selectedCandidatePair(stats: Iterable<Stat>): Stat | null {
  const all = [...stats];
  const byId = new Map(all.map((s) => [s.id, s]));
  const pairs = all.filter((s) => s.type === "candidate-pair");
  for (const s of all) {
    if (s.type !== "transport" || typeof s.selectedCandidatePairId !== "string") continue;
    const p = byId.get(s.selectedCandidatePairId);
    if (p?.type === "candidate-pair") return p;
  }
  return (
    pairs.find((p) => p.selected === true) ??
    pairs.find((p) => p.nominated === true && p.state === "succeeded") ??
    null
  );
}

/** RFC 1918 / link-local IPv4, ULA / link-local IPv6. CGNAT (100.64.0.0/10) is deliberately not private. */
export function isPrivateAddress(addr: string): boolean {
  const a = addr.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(a);
  if (v4) {
    const [x, y] = [Number(v4[1]), Number(v4[2])];
    return x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 169 && y === 254);
  }
  if (!a.includes(":")) return false;
  return /^f[cd][0-9a-f]{2}:/.test(a) || /^fe[89ab][0-9a-f]:/.test(a);
}

function candidatePrivate(c: Stat): boolean {
  const addr = typeof c.address === "string" ? c.address : typeof c.ip === "string" ? c.ip : null;
  if (!addr) return false;
  if (addr.toLowerCase().endsWith(".local")) return c.candidateType === "host"; // mDNS-obfuscated host
  return isPrivateAddress(addr);
}

/**
 * relay on either side → relay; otherwise lan if both candidates are host, or both selected
 * addresses are private/link-local (e.g. host ↔ prflx on the same Wi-Fi); else direct.
 */
export function classifyPath(stats: Iterable<Stat>): LinkPath | null {
  const all = [...stats];
  const pair = selectedCandidatePair(all);
  if (!pair) return null;
  const byId = new Map(all.map((s) => [s.id, s]));
  const local = byId.get(pair.localCandidateId as string);
  const remote = byId.get(pair.remoteCandidateId as string);
  const lt = local?.candidateType;
  const rt = remote?.candidateType;
  if (!local || !remote || typeof lt !== "string" || typeof rt !== "string") return null;
  if (lt === "relay" || rt === "relay") return "relay";
  if (lt === "host" && rt === "host") return "lan";
  if (candidatePrivate(local) && candidatePrivate(remote)) return "lan";
  return "direct";
}

// ── signed signaling envelopes ─────────────────────────────────────────────

export type SignalBody =
  | { kind: "offer" | "answer"; connId: string; sdp: string }
  | { kind: "ice"; connId: string; candidate: RTCIceCandidateInit | null };

const MAX_CONN_ID = 64;
const MAX_SDP = 60_000;

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const optStr = (v: unknown) => v === undefined || v === null || typeof v === "string";

/** A clean copy with only known fields (undefined ones dropped), or null if the shape is wrong. */
function cleanBody(v: unknown): SignalBody | null {
  if (!isObj(v)) return null;
  const { kind, connId } = v;
  if (typeof connId !== "string" || connId.length === 0 || connId.length > MAX_CONN_ID) return null;
  if (kind === "offer" || kind === "answer") {
    if (Object.keys(v).length !== 3 || typeof v.sdp !== "string" || v.sdp.length > MAX_SDP) return null;
    return { kind, connId, sdp: v.sdp };
  }
  if (kind !== "ice") return null;
  const keys = Object.keys(v);
  if (keys.length !== 3 || !keys.includes("candidate")) return null;
  const c = v.candidate;
  if (c === null) return { kind, connId, candidate: null };
  if (!isObj(c) || typeof c.candidate !== "string" || c.candidate.length > 4096) return null;
  if (!optStr(c.sdpMid) || !optStr(c.usernameFragment)) return null;
  const idx = c.sdpMLineIndex;
  if (idx !== undefined && idx !== null && !(Number.isInteger(idx) && (idx as number) >= 0)) return null;
  if (Object.keys(c).some((k) => !["candidate", "sdpMid", "sdpMLineIndex", "usernameFragment"].includes(k))) {
    return null;
  }
  const candidate: RTCIceCandidateInit = { candidate: c.candidate };
  if (c.sdpMid !== undefined) candidate.sdpMid = c.sdpMid as string | null;
  if (idx !== undefined) candidate.sdpMLineIndex = idx as number | null;
  if (c.usernameFragment !== undefined) candidate.usernameFragment = c.usernameFragment as string | null;
  return { kind, connId, candidate };
}

/** Sign `{to, from, body}`; the envelope carries only `{body, sig}` (the hub supplies `from`). */
export async function sealSignal(
  id: Identity,
  to: string,
  body: SignalBody,
): Promise<{ body: SignalBody; sig: string }> {
  const clean = cleanBody(body);
  if (!clean) throw new Error("sealSignal: malformed body");
  const sig = await signJson(id, { to, from: id.deviceId, body: clean });
  return { body: clean, sig };
}

/** The verified body, or null if malformed, unsigned, addressed to someone else, or not signed by `trusted`. */
export async function openSignal(
  trusted: TrustedDevice,
  self: string,
  env: unknown,
): Promise<SignalBody | null> {
  if (!isObj(env) || typeof env.sig !== "string") return null;
  const body = cleanBody(env.body);
  if (!body) return null;
  const ok = await verifyJson(trusted.publicKeySpki, { to: self, from: trusted.deviceId, body }, env.sig);
  return ok ? body : null;
}
