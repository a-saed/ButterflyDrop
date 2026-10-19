import {
  candidatesFromSdp,
  expandCandidate,
  guessCandidates,
  isMdnsHostCandidate,
} from "@/lib/webrtc/hotspotCandidates";

export interface CandidateSink {
  addIceCandidate(c: RTCIceCandidateInit): Promise<void>;
}

export interface CandidateCounters {
  hiddenRemoteHost: number;
  guessesAdded: number;
}

export function createCounters(): CandidateCounters {
  return { hiddenRemoteHost: 0, guessesAdded: 0 };
}

async function addAll(pc: CandidateSink, list: RTCIceCandidateInit[]): Promise<void> {
  for (const c of list) {
    try {
      await pc.addIceCandidate(c);
    } catch {
      // A failed add (e.g. unusable synthesized address) must not stop the rest.
    }
  }
}

// Adds the candidate plus hotspot address guesses when it is an mDNS host candidate.
export async function addCandidateWithGuesses(
  pc: CandidateSink,
  init: RTCIceCandidateInit,
  counters: CandidateCounters,
): Promise<void> {
  const list = expandCandidate(init);
  if (isMdnsHostCandidate(init)) {
    counters.hiddenRemoteHost += 1;
    counters.guessesAdded += list.length - 1;
  }
  await addAll(pc, list);
}

// Adds only the guesses for mDNS candidates embedded in SDP (the originals arrive with the SDP).
export async function addSdpGuesses(
  pc: CandidateSink,
  sdp: string,
  counters: CandidateCounters,
): Promise<void> {
  for (const init of candidatesFromSdp(sdp)) {
    const guesses = guessCandidates(init);
    if (guesses.length === 0) continue;
    counters.hiddenRemoteHost += 1;
    counters.guessesAdded += guesses.length;
    await addAll(pc, guesses);
  }
}
