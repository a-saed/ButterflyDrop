// ─── Hotspot candidate expansion ───
// Phone hotspots can't resolve the browser's mDNS (.local) host candidates.
// We synthesize extra candidates that point the same port at the predictable
// gateway addresses used by common hotspots.

export const HOTSPOT_GUESSES: readonly string[] = [
  "172.20.10.1",
  ...Array.from({ length: 13 }, (_, i) => `172.20.10.${i + 2}`),
  "192.168.43.1",
  "192.168.137.1",
  "10.42.0.1",
  "192.168.2.1",
];

// ─── Parsing ───

export interface ParsedCandidate {
  foundation: string;
  component: number;
  protocol: string;
  priority: number;
  address: string;
  port: number;
  type: string;
  rest: string;
}

const CANDIDATE_RE = /^candidate:(\S+) (\d+) (\S+) (\d+) (\S+) (\d+) typ (\S+)(?: (.*))?$/;

export function parseCandidate(candidate: string): ParsedCandidate | null {
  const m = CANDIDATE_RE.exec(candidate);
  if (!m) return null;
  return {
    foundation: m[1],
    component: Number(m[2]),
    protocol: m[3].toLowerCase(),
    priority: Number(m[4]),
    address: m[5],
    port: Number(m[6]),
    type: m[7],
    rest: m[8] ?? "",
  };
}

export function isMdnsHostCandidate(init: RTCIceCandidateInit): boolean {
  const p = parseCandidate(init.candidate ?? "");
  return !!p && p.protocol === "udp" && p.type === "host" && p.address.endsWith(".local");
}

// ─── Expansion ───

export function guessCandidates(
  init: RTCIceCandidateInit,
  guesses: readonly string[] = HOTSPOT_GUESSES,
): RTCIceCandidateInit[] {
  const p = parseCandidate(init.candidate ?? "");
  if (!p || !isMdnsHostCandidate(init)) return [];
  return guesses.map((address, n) => {
    const rest = p.rest ? ` ${p.rest}` : "";
    const candidate =
      `candidate:${p.foundation}h${n + 1} ${p.component} ${p.protocol} ` +
      `${Math.max(1, p.priority - 1 - n)} ${address} ${p.port} typ ${p.type}${rest}`;
    return { ...init, candidate };
  });
}

export function expandCandidate(
  init: RTCIceCandidateInit,
  guesses: readonly string[] = HOTSPOT_GUESSES,
): RTCIceCandidateInit[] {
  return [init, ...guessCandidates(init, guesses)];
}

// ─── SDP ───

export function candidatesFromSdp(sdp: string): RTCIceCandidateInit[] {
  const out: RTCIceCandidateInit[] = [];
  let index = -1;
  let mid: string | null = null;
  const pending: string[] = [];
  const flush = () => {
    for (const candidate of pending) out.push({ candidate, sdpMid: mid, sdpMLineIndex: index });
    pending.length = 0;
  };
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith("m=")) {
      flush();
      index++;
      mid = null;
    } else if (line.startsWith("a=mid:")) {
      mid = line.slice(6);
    } else if (line.startsWith("a=candidate:")) {
      pending.push(line.slice(2));
    }
  }
  flush();
  return out;
}
