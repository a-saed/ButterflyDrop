import { describe, it, expect, vi } from "vitest";
import { addCandidateWithGuesses, addSdpGuesses, createCounters } from "@/lib/webrtc/applyCandidates";
const mdns = { candidate: "candidate:1 1 udp 2113937151 abcd.local 61234 typ host generation 0", sdpMid: "0", sdpMLineIndex: 0 };
const ip = { candidate: "candidate:1 1 udp 2113937151 192.168.1.20 61234 typ host", sdpMid: "0", sdpMLineIndex: 0 };

describe("addCandidateWithGuesses", () => {
  it("adds the original then 18 guesses for an mDNS host candidate and counts them", async () => {
    const pc = { addIceCandidate: vi.fn().mockResolvedValue(undefined) }; const c = createCounters();
    await addCandidateWithGuesses(pc, mdns, c);
    expect(pc.addIceCandidate).toHaveBeenCalledTimes(19);
    expect(pc.addIceCandidate.mock.calls[0][0]).toBe(mdns);
    expect(pc.addIceCandidate.mock.calls[1][0].candidate).toContain(" 172.20.10.1 61234 ");
    expect(c).toEqual({ hiddenRemoteHost: 1, guessesAdded: 18 });
  });
  it("adds only the original for an IP candidate", async () => {
    const pc = { addIceCandidate: vi.fn().mockResolvedValue(undefined) }; const c = createCounters();
    await addCandidateWithGuesses(pc, ip, c);
    expect(pc.addIceCandidate).toHaveBeenCalledTimes(1); expect(c).toEqual({ hiddenRemoteHost: 0, guessesAdded: 0 });
  });
  it("keeps going when one add rejects", async () => {
    const pc = { addIceCandidate: vi.fn().mockRejectedValueOnce(new Error("bad")).mockResolvedValue(undefined) };
    await expect(addCandidateWithGuesses(pc, mdns, createCounters())).resolves.toBeUndefined();
    expect(pc.addIceCandidate).toHaveBeenCalledTimes(19);
  });
});

describe("addSdpGuesses", () => {
  it("adds guesses, not originals, for mDNS candidates embedded in SDP", async () => {
    const sdp = `v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:0\r\na=${mdns.candidate}\r\na=${ip.candidate}\r\n`;
    const pc = { addIceCandidate: vi.fn().mockResolvedValue(undefined) }; const c = createCounters();
    await addSdpGuesses(pc, sdp, c);
    expect(pc.addIceCandidate).toHaveBeenCalledTimes(18);
    expect(pc.addIceCandidate.mock.calls.every(([x]) => !x.candidate.includes(".local"))).toBe(true);
    expect(c).toEqual({ hiddenRemoteHost: 1, guessesAdded: 18 });
  });
});
