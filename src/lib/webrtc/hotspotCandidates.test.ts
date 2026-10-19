import { describe, it, expect } from "vitest";
import { HOTSPOT_GUESSES, parseCandidate, isMdnsHostCandidate, guessCandidates, expandCandidate, candidatesFromSdp } from "@/lib/webrtc/hotspotCandidates";

const mdns = { candidate: "candidate:1 1 udp 2113937151 abcd-1234.local 61234 typ host generation 0 ufrag Xk9Q network-cost 999", sdpMid: "0", sdpMLineIndex: 0 };
const ip   = { candidate: "candidate:1 1 udp 2113937151 192.168.1.20 61234 typ host generation 0", sdpMid: "0", sdpMLineIndex: 0 };
const tcp  = { candidate: "candidate:2 1 tcp 1518280447 abcd-1234.local 9 typ host tcptype active", sdpMid: "0", sdpMLineIndex: 0 };
const srflx= { candidate: "candidate:3 1 udp 1677729535 203.0.113.5 61234 typ srflx raddr 0.0.0.0 rport 0", sdpMid: "0", sdpMLineIndex: 0 };
const v6   = { candidate: "candidate:4 1 udp 2113937151 fe80::1 61234 typ host", sdpMid: "0", sdpMLineIndex: 0 };

describe("HOTSPOT_GUESSES", () => {
  it("has the 18 spec addresses in order", () => {
    expect(HOTSPOT_GUESSES[0]).toBe("172.20.10.1");
    expect(HOTSPOT_GUESSES.slice(1, 14)).toEqual(Array.from({ length: 13 }, (_, i) => `172.20.10.${i + 2}`));
    expect(HOTSPOT_GUESSES.slice(14)).toEqual(["192.168.43.1", "192.168.137.1", "10.42.0.1", "192.168.2.1"]);
    expect(HOTSPOT_GUESSES).toHaveLength(18);
  });
});

describe("parseCandidate", () => {
  it("parses fields and keeps trailing attributes", () => {
    expect(parseCandidate(mdns.candidate)).toEqual({ foundation: "1", component: 1, protocol: "udp", priority: 2113937151, address: "abcd-1234.local", port: 61234, type: "host", rest: "generation 0 ufrag Xk9Q network-cost 999" });
  });
  it("returns null for malformed input", () => {
    expect(parseCandidate("")).toBeNull();
    expect(parseCandidate("candidate:1 1 udp notanumber host")).toBeNull();
  });
});

describe("isMdnsHostCandidate", () => {
  it("is true only for udp host .local", () => {
    expect(isMdnsHostCandidate(mdns)).toBe(true);
    expect(isMdnsHostCandidate(ip)).toBe(false);
    expect(isMdnsHostCandidate(tcp)).toBe(false);
    expect(isMdnsHostCandidate(srflx)).toBe(false);
    expect(isMdnsHostCandidate(v6)).toBe(false);
    expect(isMdnsHostCandidate({ candidate: "" })).toBe(false);
  });
});

describe("guessCandidates", () => {
  it("produces one candidate per guess with address swapped and the rest preserved", () => {
    const out = guessCandidates(mdns);
    expect(out).toHaveLength(18);
    expect(parseCandidate(out[0].candidate!)).toMatchObject({ address: "172.20.10.1", port: 61234, protocol: "udp", type: "host", rest: "generation 0 ufrag Xk9Q network-cost 999" });
    expect(out[0].sdpMid).toBe("0"); expect(out[0].sdpMLineIndex).toBe(0);
  });
  it("lowers priority by 1+n, clamped at 1, and gives distinct foundations", () => {
    const out = guessCandidates(mdns, ["10.0.0.1", "10.0.0.2"]);
    expect(parseCandidate(out[0].candidate!)).toMatchObject({ foundation: "1h1", priority: 2113937150 });
    expect(parseCandidate(out[1].candidate!)).toMatchObject({ foundation: "1h2", priority: 2113937149 });
    const low = guessCandidates({ ...mdns, candidate: mdns.candidate.replace("2113937151", "2") }, ["10.0.0.1", "10.0.0.2", "10.0.0.3"]);
    expect(low.map((c) => parseCandidate(c.candidate!)!.priority)).toEqual([1, 1, 1]);
  });
  it("returns [] for non-mDNS, tcp, srflx, IPv6 and malformed candidates", () => {
    for (const c of [ip, tcp, srflx, v6, { candidate: "garbage" }]) expect(guessCandidates(c)).toEqual([]);
  });
});

describe("expandCandidate", () => {
  it("returns the original first, then the guesses", () => {
    const out = expandCandidate(mdns);
    expect(out[0]).toBe(mdns);
    expect(out).toHaveLength(19);
    expect(expandCandidate(ip)).toEqual([ip]);
  });
});

describe("candidatesFromSdp", () => {
  const sdp = ["v=0", "o=- 1 1 IN IP4 127.0.0.1", "s=-", "t=0 0", "a=group:BUNDLE 0 1",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "a=mid:0", `a=${mdns.candidate}`, `a=${srflx.candidate}`,
    "m=audio 9 UDP/TLS/RTP/SAVPF 111", "a=mid:1", `a=${ip.candidate}`, ""].join("\r\n");
  it("extracts every candidate with the mid and index of its m-section", () => {
    expect(candidatesFromSdp(sdp)).toEqual([
      { candidate: mdns.candidate, sdpMid: "0", sdpMLineIndex: 0 },
      { candidate: srflx.candidate, sdpMid: "0", sdpMLineIndex: 0 },
      { candidate: ip.candidate, sdpMid: "1", sdpMLineIndex: 1 },
    ]);
  });
  it("returns [] when there are none", () => { expect(candidatesFromSdp("v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:0\r\n")).toEqual([]); });
});
